use crate::error::{AppError, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentContext {
    #[serde(default = "default_true")]
    pub env: bool,
    #[serde(default = "default_true")]
    pub rules: bool,
    #[serde(default = "default_true")]
    pub repo: bool,
    #[serde(default = "default_true")]
    pub layout: bool,
    #[serde(default = "default_layout_depth")]
    pub layout_max_depth: u32,
    #[serde(default = "default_layout_lines")]
    pub layout_max_lines: u32,
    #[serde(default = "default_true")]
    pub mcp: bool,
    #[serde(default)]
    pub mcp_tool_schemas: bool,
}

impl Default for AgentContext {
    fn default() -> Self {
        Self {
            env: true,
            rules: true,
            repo: true,
            layout: true,
            layout_max_depth: default_layout_depth(),
            layout_max_lines: default_layout_lines(),
            mcp: true,
            mcp_tool_schemas: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_base_url")]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_model")]
    pub default_model: String,
    #[serde(default = "default_mapping")]
    pub model_mapping: HashMap<String, String>,
    #[serde(default = "default_intercept")]
    pub intercept_methods: Vec<String>,
    #[serde(default)]
    pub extra_headers: HashMap<String, String>,
    #[serde(default = "default_true")]
    pub block_usage_gate: bool,
    #[serde(default = "default_true")]
    pub agent_tools: bool,
    #[serde(default = "default_timeout")]
    pub agent_tool_timeout_ms: u32,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
    #[serde(default)]
    pub agent_context: AgentContext,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            base_url: default_base_url(),
            api_key: String::new(),
            default_model: default_model(),
            model_mapping: default_mapping(),
            intercept_methods: default_intercept(),
            extra_headers: HashMap::new(),
            block_usage_gate: true,
            agent_tools: true,
            agent_tool_timeout_ms: default_timeout(),
            max_tokens: default_max_tokens(),
            agent_context: AgentContext::default(),
        }
    }
}

impl AppConfig {
    pub fn looks_unconfigured(&self) -> bool {
        if !self.enabled {
            return true;
        }
        if self.base_url.trim().is_empty() {
            return true;
        }
        if self.api_key.trim().is_empty() {
            return true;
        }
        self.api_key.to_ascii_lowercase().contains("your-")
    }

    pub fn to_inject_json(&self, log_port: u16) -> Result<String> {
        let mut v = serde_json::to_value(self)?;
        if let Some(obj) = v.as_object_mut() {
            obj.insert(
                "logPort".into(),
                serde_json::Value::Number(log_port.into()),
            );
            // Per-session token for GET /config on the log server. Including
            // it here means both the baked inject (patch.rs) and the live
            // /config response carry it without any patch.rs change.
            obj.insert(
                "logToken".into(),
                serde_json::Value::String(crate::log_server::session_token().to_string()),
            );
        }
        Ok(serde_json::to_string(&v)?)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProxySettings {
    #[serde(default = "default_proxy_upstream")]
    pub upstream: String,
    #[serde(default = "default_proxy_port")]
    pub port: u16,
}

impl Default for ProxySettings {
    fn default() -> Self {
        Self {
            upstream: default_proxy_upstream(),
            port: default_proxy_port(),
        }
    }
}

fn default_true() -> bool {
    true
}
fn default_base_url() -> String {
    "http://127.0.0.1:6446/v1".into()
}
fn default_model() -> String {
    "hy3-free".into()
}
fn default_layout_depth() -> u32 {
    4
}
fn default_layout_lines() -> u32 {
    160
}
fn default_timeout() -> u32 {
    120_000
}
fn default_max_tokens() -> u32 {
    32_768
}
fn default_proxy_upstream() -> String {
    "https://open.bigmodel.cn".into()
}
fn default_proxy_port() -> u16 {
    8117
}
fn default_mapping() -> HashMap<String, String> {
    let mut map = HashMap::new();
    map.insert("*".into(), default_model());
    map
}
pub fn default_intercept() -> Vec<String> {
    vec![
        "aiserver.v1.ChatService/StreamUnifiedChat".into(),
        "aiserver.v1.ChatService/StreamUnifiedChatWithTools".into(),
        "aiserver.v1.ChatService/StreamUnifiedChatWithToolsIdempotent".into(),
        "aiserver.v1.CmdKService/StreamCmdK".into(),
        "agent.v1.AgentService/Run".into(),
    ]
}

pub fn config_dir_path() -> Result<PathBuf> {
    let base = dirs::config_dir().ok_or_else(|| AppError::msg("Could not resolve the system config directory"))?;
    Ok(base.join("cursor-custom-model"))
}

pub fn config_file_path() -> Result<PathBuf> {
    Ok(config_dir_path()?.join("config.json"))
}

pub fn proxy_file_path() -> Result<PathBuf> {
    Ok(config_dir_path()?.join("proxy.json"))
}

pub fn log_file_path() -> Result<PathBuf> {
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    Ok(config_dir_path()?.join(format!("runtime-{today}.log")))
}

/// Keep the newest `keep` runtime logs; one file is created per day and they
/// otherwise accumulate forever.
pub fn prune_old_logs(keep: usize) {
    let Ok(dir) = config_dir_path() else { return };
    let Ok(entries) = fs::read_dir(&dir) else { return };
    let mut logs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| {
                    let n = n.to_string_lossy();
                    n.starts_with("runtime-") && n.ends_with(".log")
                })
                .unwrap_or(false)
        })
        .collect();
    logs.sort();
    if logs.len() <= keep {
        return;
    }
    for path in &logs[..logs.len() - keep] {
        let _ = fs::remove_file(path);
    }
}

pub fn load_config() -> Result<AppConfig> {
    load_or_default(&config_file_path()?)
}

pub fn save_config(config: &AppConfig) -> Result<PathBuf> {
    let path = config_file_path()?;
    write_json(&path, config)?;
    Ok(path)
}

pub fn load_proxy() -> Result<ProxySettings> {
    load_or_default(&proxy_file_path()?)
}

pub fn save_proxy(settings: &ProxySettings) -> Result<PathBuf> {
    let path = proxy_file_path()?;
    write_json(&path, settings)?;
    Ok(path)
}

fn load_or_default<T: Default + for<'de> Deserialize<'de>>(path: &Path) -> Result<T> {
    if !path.exists() {
        return Ok(T::default());
    }
    // Pre-existing installs may carry 0644 secret files; tighten on load.
    tighten_secret_file(path);
    let text = fs::read_to_string(path)?;
    Ok(serde_json::from_str(&text)?)
}

/// Create the config dir (and parents) with owner-only access on Unix.
/// `create_dir_all` alone would leave 0755 under the default umask.
/// Windows: default ACL inheritance from the user profile applies (the
/// per-user config dir is already private to the account); no change.
pub(crate) fn ensure_private_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Best-effort: tighten a secret-bearing file to 0600 on Unix. Failures are
/// ignored so a read-only or exotic filesystem never breaks load/save.
pub(crate) fn tighten_secret_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    let text = serde_json::to_string_pretty(value)?;
    fs::write(path, text)?;
    // Every save re-tightens: fs::write keeps the old mode of an existing
    // (possibly 0644) file, and new files inherit the umask.
    tighten_secret_file(path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_roundtrip() {
        let cfg = AppConfig::default();
        let json = serde_json::to_string(&cfg).unwrap();
        let back: AppConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(cfg, back);
        assert!(json.contains("baseUrl"));
        assert!(json.contains("interceptMethods"));
    }

    #[test]
    fn max_tokens_defaults() {
        // 新欄位缺席時走 serde default(32768)。舊 config 裡的 agentMaxToolRounds 被忽略。
        let cfg: AppConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(cfg.max_tokens, 32_768);
        let inject = cfg.to_inject_json(1).unwrap();
        assert!(inject.contains("\"maxTokens\":32768"), "{inject}");
        assert!(
            !inject.contains("agentMaxToolRounds"),
            "{inject}"
        );
        let legacy: AppConfig =
            serde_json::from_str(r#"{"agentMaxToolRounds":3,"maxTokens":8192}"#).unwrap();
        assert_eq!(legacy.max_tokens, 8192);
        let inject2 = legacy.to_inject_json(1).unwrap();
        assert!(inject2.contains("\"maxTokens\":8192"), "{inject2}");
        assert!(
            !inject2.contains("agentMaxToolRounds"),
            "{inject2}"
        );
    }

    #[test]
    fn inject_json_includes_log_port() {
        let json = AppConfig::default().to_inject_json(12345).unwrap();
        assert!(json.contains("\"logPort\":12345"), "{json}");
    }

    #[test]
    fn inject_json_includes_session_log_token() {
        let json = AppConfig::default().to_inject_json(1).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let token = v["logToken"].as_str().expect("logToken must be a string");
        assert_eq!(token.len(), 64, "256-bit hex token: {token}");
        assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
        // Stable within one Gateway session.
        let json2 = AppConfig::default().to_inject_json(2).unwrap();
        let v2: serde_json::Value = serde_json::from_str(&json2).unwrap();
        assert_eq!(token, v2["logToken"].as_str().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn secret_files_written_0600_and_dir_0700() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("ccm-perm-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("config.json");

        write_json(&path, &AppConfig::default()).unwrap();
        let file_mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600, "config file mode: {file_mode:o}");
        assert_eq!(dir_mode, 0o700, "config dir mode: {dir_mode:o}");

        // A pre-existing world-readable file must be tightened on re-save.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        write_json(&path, &AppConfig::default()).unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "re-save must tighten 0644 → 0600: {mode:o}");

        // Loading also tightens legacy 0644 files.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        let _: AppConfig = load_or_default(&path).unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "load must tighten 0644 → 0600: {mode:o}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn placeholder_key_is_unconfigured() {
        let mut cfg = AppConfig::default();
        cfg.api_key = "sk-YOUR-API-KEY-HERE".into();
        assert!(cfg.looks_unconfigured());
        cfg.api_key = "sk-real-key".into();
        assert!(!cfg.looks_unconfigured());
    }
}
