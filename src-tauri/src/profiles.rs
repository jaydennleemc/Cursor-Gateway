use crate::config::AppConfig;
use crate::error::{AppError, Result};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::fs;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProfilesState {
    #[serde(default)]
    pub active_profile: Option<String>,
    #[serde(default)]
    pub profiles: IndexMap<String, AppConfig>,
}

impl Default for ProfilesState {
    fn default() -> Self {
        Self {
            active_profile: None,
            profiles: IndexMap::new(),
        }
    }
}

fn profiles_file_path() -> Result<std::path::PathBuf> {
    Ok(crate::config::config_dir_path()?.join("profiles.json"))
}

pub fn load_profiles() -> Result<ProfilesState> {
    let path = profiles_file_path()?;
    if !path.exists() {
        return Ok(ProfilesState::default());
    }
    // profiles.json holds provider API keys; tighten legacy 0644 files.
    crate::config::tighten_secret_file(&path);
    let text = fs::read_to_string(&path)?;
    Ok(serde_json::from_str(&text)?)
}

pub fn save_profiles(state: &ProfilesState) -> Result<std::path::PathBuf> {
    let path = profiles_file_path()?;
    if let Some(parent) = path.parent() {
        // 0700 dir + 0600 file on Unix (Windows keeps default user ACLs).
        crate::config::ensure_private_dir(parent)?;
    }
    let text = serde_json::to_string_pretty(state)?;
    fs::write(&path, text)?;
    // Re-tighten on every save: fs::write keeps an existing file's mode.
    crate::config::tighten_secret_file(&path);
    Ok(path)
}

pub fn list_profiles() -> Result<ProfilesState> {
    load_profiles()
}

pub fn save_profile(name: &str, config: &AppConfig) -> Result<ProfilesState> {
    let mut state = load_profiles()?;
    state.profiles.insert(name.to_string(), config.clone());
    state.active_profile = Some(name.to_string());
    save_profiles(&state)?;
    Ok(state)
}

/// Load a profile by name. If found, it sets the active profile internally,
/// so the caller does not need to call `set_active_profile` separately.
pub fn load_and_activate(name: &str) -> Result<(AppConfig, ProfilesState)> {
    let mut state = load_profiles()?;
    let config = state
        .profiles
        .get(name)
        .cloned()
        .ok_or_else(|| AppError::msg(format!("Profile '{name}' not found")))?;
    state.active_profile = Some(name.to_string());
    save_profiles(&state)?;
    Ok((config, state))
}

pub fn delete_profile(name: &str) -> Result<ProfilesState> {
    let mut state = load_profiles()?;
    state.profiles.shift_remove(name);
    if state.active_profile.as_deref() == Some(name) {
        state.active_profile = None;
    }
    save_profiles(&state)?;
    Ok(state)
}

pub fn set_active_profile(name: &str) -> Result<ProfilesState> {
    let mut state = load_profiles()?;
    if !state.profiles.contains_key(name) {
        return Err(AppError::msg(format!("Profile '{name}' not found")).into());
    }
    state.active_profile = Some(name.to_string());
    save_profiles(&state)?;
    Ok(state)
}

pub fn rename_profile(from: &str, to: &str) -> Result<ProfilesState> {
    let from = from.trim();
    let to = to.trim();
    if from.is_empty() || to.is_empty() {
        return Err(AppError::msg("Profile name is empty"));
    }
    let mut state = load_profiles()?;
    apply_rename(&mut state, from, to)?;
    save_profiles(&state)?;
    Ok(state)
}

fn apply_rename(state: &mut ProfilesState, from: &str, to: &str) -> Result<()> {
    if from == to {
        return Ok(());
    }
    if !state.profiles.contains_key(from) {
        return Err(AppError::msg(format!("Profile '{from}' not found")));
    }
    if state.profiles.contains_key(to) {
        return Err(AppError::msg(format!("Profile '{to}' already exists")));
    }
    let idx = state.profiles.get_index_of(from).unwrap_or(0);
    let config = state.profiles.shift_remove(from).expect("key checked");
    state.profiles.shift_insert(idx, to.to_string(), config);
    if state.active_profile.as_deref() == Some(from) {
        state.active_profile = Some(to.to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_profiles_is_empty() {
        let state = ProfilesState::default();
        assert!(state.profiles.is_empty());
        assert!(state.active_profile.is_none());
    }

    #[test]
    fn profile_roundtrip() {
        let mut state = ProfilesState::default();
        let cfg = AppConfig::default();
        state.profiles.insert("test".into(), cfg.clone());
        state.active_profile = Some("test".into());

        let json = serde_json::to_string(&state).unwrap();
        let back: ProfilesState = serde_json::from_str(&json).unwrap();
        assert_eq!(state, back);
    }

    #[test]
    fn rename_keeps_order_and_active() {
        let mut state = ProfilesState::default();
        let cfg = AppConfig::default();
        state.profiles.insert("a".into(), cfg.clone());
        state.profiles.insert("b".into(), cfg.clone());
        state.profiles.insert("c".into(), cfg);
        state.active_profile = Some("b".into());

        apply_rename(&mut state, "b", "work").unwrap();
        let keys: Vec<_> = state.profiles.keys().cloned().collect();
        assert_eq!(keys, vec!["a", "work", "c"]);
        assert_eq!(state.active_profile.as_deref(), Some("work"));
    }

    #[test]
    fn rename_rejects_collision() {
        let mut state = ProfilesState::default();
        let cfg = AppConfig::default();
        state.profiles.insert("a".into(), cfg.clone());
        state.profiles.insert("b".into(), cfg);
        let err = apply_rename(&mut state, "a", "b").unwrap_err();
        assert!(err.to_string().contains("already exists"));
    }

    #[cfg(unix)]
    #[test]
    fn profiles_file_written_0600_and_dir_0700() {
        use std::os::unix::fs::PermissionsExt;
        // Exercises the same helpers save_profiles/load_profiles use, on a
        // temp path so the real ~/.config profiles.json is never touched.
        let dir = std::env::temp_dir().join(format!("ccm-prof-perm-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("profiles.json");

        crate::config::ensure_private_dir(&dir).unwrap();
        let mut state = ProfilesState::default();
        state.profiles.insert("p".into(), AppConfig::default());
        fs::write(&path, serde_json::to_string_pretty(&state).unwrap()).unwrap();
        crate::config::tighten_secret_file(&path);

        let file_mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600, "profiles file mode: {file_mode:o}");
        assert_eq!(dir_mode, 0o700, "profiles dir mode: {dir_mode:o}");

        // Legacy 0644 gets tightened again on the next save.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        fs::write(&path, serde_json::to_string_pretty(&state).unwrap()).unwrap();
        crate::config::tighten_secret_file(&path);
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "re-save must tighten 0644 → 0600: {mode:o}");

        let _ = fs::remove_dir_all(&dir);
    }
}