use crate::checksum;
use crate::cursor::CursorInstall;
use crate::error::{AppError, Result};
use regex::Regex;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::process::Command;
use std::sync::Mutex;
use std::sync::OnceLock;
use std::time::Instant;

pub const MARKER: &str = "__CURSOR_CM__";
const PLACEHOLDER: &str = "__CM_CONFIG_PLACEHOLDER__";
const RUNTIME: &str = include_str!("../../runtime/cm-runtime.js");
const MIN_BAK_BYTES: u64 = 1_000_000;
/// Start of the appended runtime. Lets a config refresh keep the patched
/// body byte-for-byte and swap only the appended tail (written atomically).
const INJECT_HEAD: &[u8] = b" * Cursor Custom Models Runtime v";
/// Prefix for crash-safe write temp files. They live in the target's own
/// directory (same-volume rename) and are swept at the next patch start so
/// no persistent sidecar ever stays inside Cursor.app.
const TEMP_PREFIX: &str = ".cm-tmp-";

/// Matches `async transport(){try{return await FN(this._provider,AbortSignal.timeout(TO))}catch{…}}`
/// on both the pre-3.21 form (bare `throw new Error(...)`) and 3.21.13+ (structuredLog
/// warn then Error). Only the try-return is rewritten so the catch body is preserved.
const TRANSPORT_RE: &str = r#"(async transport\(\)\{try\{)return await ([A-Za-z_$][\w$]*)\(this\._provider,AbortSignal\.timeout\(([A-Za-z_$][\w$]*)\)\)(\}catch\{)"#;
const EXT_RE: &str = r#"registerConnectTransportProvider\(([A-Za-z_$][\w$]*)\)\{this\.([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*),this\._proxy\.\$registerAiConnectTransportProvider\(\)\}"#;
const EXT_TEMPLATE: &str = r#"registerConnectTransportProvider(__ARG__){this.__FIELD__=(function(t){if(!t||typeof Proxy==="undefined")return t;return new Proxy(t,{get:function(target,prop){if(prop==="unary"||prop==="stream"){return function(){var cm=globalThis.__CURSOR_CM__;if(cm&&cm.wrap){try{return cm.wrap(target)[prop].apply(target,arguments)}catch(e){}}var v=target[prop];return v.apply(target,arguments)};}var v=target[prop];return typeof v==="function"?v.bind(target):v;}});})(__ARG__),this._proxy.$registerAiConnectTransportProvider()}"#;
/// Free-plan helper that returns true only for confirmed FREE + no team.
/// Cursor then locks the composer model picker (`locked_picker`).
const CONFIRMED_FREE_RE: &str = r#"(\{membershipType:[A-Za-z_$][\w$]*,hasResolvedTeamMembership:[A-Za-z_$][\w$]*,teamId:[A-Za-z_$][\w$]*\}\)\{)return [A-Za-z_$][\w$]*===[A-Za-z_$][\w$]*\.FREE&&[A-Za-z_$][\w$]*&&[A-Za-z_$][\w$]*===void 0\}"#;
/// Full-picker gate: false while a free user is still "potentially locked".
const PICKER_ALLOW_RE: &str = r#"(\{isAuthSettling:[A-Za-z_$][\w$]*,isPotentiallyFreeUserModelPickerLocked:[A-Za-z_$][\w$]*,isFreeUserMembershipConfirmedToAllowFullPicker:[A-Za-z_$][\w$]*,isRestrictedModelPicker:[A-Za-z_$][\w$]*\}\)\{)return![A-Za-z_$][\w$]*&&![A-Za-z_$][\w$]*&&\(![A-Za-z_$][\w$]*\|\|[A-Za-z_$][\w$]*\)\}"#;
/// Policy mapper: eligible free users get `{kind:"locked"}` instead of the list.
/// Cursor 3.32+ adds extra properties to the kind objects (e.g.
/// `{kind:"locked",onUpgradeClick:i,upgradeLabel:n}`), so each branch allows
/// any number of additional `,<ident>:<simple value>` properties before `}`.
/// No hardcoded minified names; verified against the installed 3.32.24 bundles.
const LOCKED_PICKER_KIND_RE: &str = concat!(
    r#"[A-Za-z_$][\w$]*==="locked_picker"\?\{kind:"locked",onUpgradeClick:[A-Za-z_$][\w$]*"#,
    r#"(?:,[A-Za-z_$][\w$]*:(?:[A-Za-z_$][\w$]*|"[^"]*"|-?[0-9.]+|![01]))*"#,
    r#"\}:[A-Za-z_$][\w$]*==="grayed_models"\?\{kind:"models-disabled",onUpgradeClick:[A-Za-z_$][\w$]*"#,
    r#"(?:,[A-Za-z_$][\w$]*:(?:[A-Za-z_$][\w$]*|"[^"]*"|-?[0-9.]+|![01]))*"#,
    r#"\}:\{kind:"full"\}"#,
);
/// Already-applied forms of the picker anchors. Recognizing them keeps an
/// idempotent re-Start from reporting false "anchor missing" warnings.
const CONFIRMED_FREE_DONE_RE: &str = r#"\{membershipType:[A-Za-z_$][\w$]*,hasResolvedTeamMembership:[A-Za-z_$][\w$]*,teamId:[A-Za-z_$][\w$]*\}\)\{return!1\}"#;
const PICKER_ALLOW_DONE_RE: &str = r#"\{isAuthSettling:[A-Za-z_$][\w$]*,isPotentiallyFreeUserModelPickerLocked:[A-Za-z_$][\w$]*,isFreeUserMembershipConfirmedToAllowFullPicker:[A-Za-z_$][\w$]*,isRestrictedModelPicker:[A-Za-z_$][\w$]*\}\)\{return!0\}"#;
const PICKER_KIND_DONE_RE: &str = r#"[A-Za-z_$][\w$]*\?\{kind:"full"\}:\{kind:"full"\}"#;
/// Signatures of our own transport replacements (stable injected code, not
/// Cursor minified names) used to detect already-satisfied anchors.
const TRANSPORT_DONE_SIG: &str = "globalThis.__CURSOR_CM__.wrap(__cmT)";
const EXT_DONE_SIG: &str = "cm.wrap(target)[prop]";
const AGENT_HOST_DONE: &str = "isCursorAgentHostEnabled(){return!1}";
/// Cursor 3.21+ Statsig `cursor_agent_host`: Agent/Run goes through
/// `cursor-agent-host` with its own Connect transport, skipping our wrap.
/// Force the legacy path so Chat/Agent still hit the injected runtime.
/// Generic body match (no nested braces) covers the pre-3.32 body
/// `return this._agentHostEnabled` and the 3.32+ topology gate
/// `return this._topologyEnabled&&(this._isGlass||this._readPolicy()!=="denied")`.
/// The already-patched `return!1` also matches, but the replacement is then
/// identical so re-Start is a no-op (idempotent).
const AGENT_HOST_RE: &str = r#"isCursorAgentHostEnabled\(\)\{return [^{}]+\}"#;

fn patched_cache() -> &'static Mutex<HashMap<PathBuf, (bool, Instant)>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (bool, Instant)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

const CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(2);

fn sibling_bak(target: &Path) -> PathBuf {
    let mut s = target.as_os_str().to_os_string();
    s.push(".cm-bak");
    PathBuf::from(s)
}

fn is_inside_app_bundle(path: &Path) -> bool {
    path.components()
        .any(|c| c.as_os_str().to_string_lossy().ends_with(".app"))
}

fn external_backup_dir() -> Option<PathBuf> {
    crate::config::config_dir_path().ok().map(|p| p.join("backups"))
}

fn backup_version_path() -> Option<PathBuf> {
    crate::config::config_dir_path().ok().map(|p| p.join("backup-version.txt"))
}

/// The Cursor version the current backups were taken from, if recorded.
pub fn backed_up_version() -> Option<String> {
    backed_up_version_at(&backup_version_path()?)
}

fn backed_up_version_at(marker: &Path) -> Option<String> {
    let text = fs::read_to_string(marker).ok()?;
    let v = text.trim();
    if v.is_empty() { None } else { Some(v.to_string()) }
}

/// A Cursor update replaces the app files wholesale, so backups taken from an
/// older version would restore old-version content into the new bundle and
/// skew it. Drop every .cm-bak when the recorded version no longer matches.
/// Called from Start (patch_install) and Stop (restore_install).
///
/// Unknown-version policy: when backups exist but the version marker is
/// missing/unreadable, the version is UNKNOWN. We do NOT silently skip the
/// guard: a warning is logged instead. Backups are kept (dropping them would
/// hard-block a Force restore); the Force path adds its own explicit
/// unknown-version warning (force_unknown_version_warning) so the risk is
/// visible without breaking recovery.
pub(crate) fn invalidate_stale_backups(install: &CursorInstall, current: &str, log: &mut Vec<String>) {
    let Some(marker) = backup_version_path() else { return };
    invalidate_stale_backups_at(install, current, &marker, external_backup_dir(), log);
}

pub(crate) fn invalidate_stale_backups_at(
    install: &CursorInstall,
    current: &str,
    marker: &Path,
    external_dir: Option<PathBuf>,
    log: &mut Vec<String>,
) {
    let prev = backed_up_version_at(marker);
    if prev.as_deref() == Some(current) {
        return;
    }
    let backups = existing_backup_paths(install, external_dir.as_deref());
    match prev {
        Some(prev) => {
            for path in &backups {
                let _ = fs::remove_file(path);
            }
            log.push(format!("cursor  updated {prev} → {current} — discarded stale backups"));
        }
        None => {
            if !backups.is_empty() {
                log.push(format!(
                    "cursor  warning — backup version UNKNOWN (marker missing: {}); {} backup(s) kept but cannot be verified against Cursor {current}. A Force restore may write mismatched-version files.",
                    marker.display(),
                    backups.len()
                ));
            }
        }
    }
}

/// Every .cm-bak currently on disk for this install: external backups plus
/// legacy sibling sidecars next to the targets and product.json.
fn existing_backup_paths(install: &CursorInstall, external_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(dir) = external_dir {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy().ends_with(".cm-bak") {
                    out.push(entry.path());
                }
            }
        }
    }
    for target in install.targets.iter().chain(std::iter::once(&install.product_json)) {
        let sibling = sibling_bak(target);
        if sibling.is_file() {
            out.push(sibling);
        }
    }
    out
}

/// Explicit Force-restore risk notice when the backup version is UNKNOWN
/// (see invalidate_stale_backups_at for the keep-and-warn policy).
pub(crate) fn force_unknown_version_warning(install: &CursorInstall) -> Option<String> {
    force_unknown_version_warning_at(install, &backup_version_path()?, external_backup_dir())
}

pub(crate) fn force_unknown_version_warning_at(
    install: &CursorInstall,
    marker: &Path,
    external_dir: Option<PathBuf>,
) -> Option<String> {
    if backed_up_version_at(marker).is_some() {
        return None;
    }
    let count = existing_backup_paths(install, external_dir.as_deref()).len();
    if count == 0 {
        return None;
    }
    Some(format!(
        "Force restore — backup version UNKNOWN ({count} backup(s), version marker missing); they may come from a different Cursor version and skew this bundle"
    ))
}

/// Record the version the fresh backups were taken from. Write failures are
/// surfaced in the Start log: without the marker the stale-backup guard can
/// only treat the version as UNKNOWN on the next Start/Stop.
fn record_backup_version_with(marker: Option<PathBuf>, current: &str, log: &mut Vec<String>) {
    let Some(marker) = marker else {
        log.push(
            "backup-version marker not written — config dir unresolvable; stale-backup guard will treat the version as UNKNOWN"
                .into(),
        );
        return;
    };
    if let Err(e) = record_backup_version_at(&marker, current) {
        log.push(format!(
            "backup-version marker write failed — {e}; stale-backup guard will treat the version as UNKNOWN"
        ));
    }
}

fn record_backup_version_at(marker: &Path, current: &str) -> Result<()> {
    if let Some(parent) = marker.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(marker, current)?;
    Ok(())
}

/// Checked backup location. For bundle targets the external backup dir MUST
/// resolve: a `.cm-bak` inside Cursor.app breaks the sealed signature and
/// macOS reports the app as damaged, so an unresolvable dir is a hard error
/// instead of a silent in-bundle fallback. Non-bundle targets keep the
/// sibling behavior.
pub fn checked_bak_path(target: &Path) -> Result<PathBuf> {
    checked_bak_path_with(target, external_backup_dir())
}

pub(crate) fn checked_bak_path_with(target: &Path, external_dir: Option<PathBuf>) -> Result<PathBuf> {
    if is_inside_app_bundle(target) {
        let dir = external_dir.ok_or_else(|| {
            AppError::msg(format!(
                "cannot resolve the external backup directory for {} — refusing to write .cm-bak inside Cursor.app (breaks the sealed signature)",
                target.display()
            ))
        })?;
        let name = target.file_name().ok_or_else(|| {
            AppError::msg(format!("cannot derive a backup file name for {}", target.display()))
        })?;
        return Ok(dir.join(format!("{}.cm-bak", name.to_string_lossy())));
    }
    Ok(sibling_bak(target))
}

/// Backups must not live inside Cursor.app — extra files invalidate the
/// sealed signature and macOS reports the app as damaged.
///
/// PathBuf-returning variant kept for read-side callers (existing_bak,
/// checksum.rs). Every WRITE goes through ensure_bak_parent, which refuses
/// in-bundle paths, so no code path can create a `.cm-bak` inside the bundle
/// even when the external dir is unresolvable. New write sites should use
/// checked_bak_path directly for an earlier, clearer error.
pub fn bak_path(target: &Path) -> PathBuf {
    checked_bak_path_with(target, external_backup_dir()).unwrap_or_else(|_| sibling_bak(target))
}

/// Prefer the external backup; fall back to a leftover sidecar next to the
/// target (pre-1.0.9 Start wrote those inside the bundle).
pub fn existing_bak(target: &Path) -> Option<PathBuf> {
    let preferred = bak_path(target);
    if preferred.is_file() {
        return Some(preferred);
    }
    let sibling = sibling_bak(target);
    if sibling.is_file() {
        return Some(sibling);
    }
    None
}

pub fn ensure_bak_parent(bak: &Path) -> Result<()> {
    // Choke point for every .cm-bak write (patch_one and checksum.rs): never
    // create a backup inside the signed bundle, whatever the caller computed.
    if is_inside_app_bundle(bak) {
        return Err(AppError::msg(format!(
            "refusing to write a backup inside the app bundle ({}) — extra files break Cursor's sealed signature",
            bak.display()
        )));
    }
    if let Some(parent) = bak.parent() {
        fs::create_dir_all(parent)?;
    }
    Ok(())
}

/// A symlinked backup could redirect the validate→copy sequence to an
/// arbitrary file (TOCTOU). Reject links before validation and again right
/// before the copy; other stat errors fall through to normal validation.
pub(crate) fn reject_symlink(path: &Path) -> Result<()> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(AppError::msg(format!(
                "backup is a symlink — refusing to use it: {}",
                path.display()
            )));
        }
    }
    Ok(())
}

/// Delete a `.cm-bak` that was left beside a signed bundle file.
pub fn remove_bundle_sidecar(target: &Path) {
    let sibling = sibling_bak(target);
    if is_inside_app_bundle(&sibling) && sibling.is_file() {
        let _ = fs::remove_file(&sibling);
    }
}

pub fn bak_intact(path: &Path) -> bool {
    // symlink_metadata: never follow a link — a symlinked .cm-bak is rejected
    // outright, and the size check applies to the link's own target only if
    // it is a regular file.
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() < MIN_BAK_BYTES {
        return false;
    }
    file_contains(path, b"async transport(") || file_contains(path, b"registerConnectTransportProvider")
}

fn file_contains(path: &Path, needle: &[u8]) -> bool {
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    if needle.is_empty() {
        return true;
    }
    let mut buf = vec![0u8; 1024 * 1024];
    let mut overlap: Vec<u8> = Vec::new();
    loop {
        let Ok(n) = file.read(&mut buf) else {
            return false;
        };
        if n == 0 {
            return false;
        }
        if !overlap.is_empty() {
            overlap.extend_from_slice(&buf[..n]);
            if memmem(&overlap, needle) {
                return true;
            }
        }
        if memmem(&buf[..n], needle) {
            return true;
        }
        let keep = needle.len().saturating_sub(1).min(n);
        overlap.clear();
        overlap.extend_from_slice(&buf[n - keep..n]);
    }
}

fn memmem(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// Check whether a file has been patched. Uses an in-memory cache (2s TTL)
/// so repeated UI status polls do not re-read the tail of large workbench files.
pub fn file_is_patched(path: &Path) -> bool {
    // Check cache first
    if let Ok(cache) = patched_cache().lock() {
        if let Some((patched, at)) = cache.get(path) {
            if at.elapsed() < CACHE_TTL {
                return *patched;
            }
        }
    }

    let patched = file_is_patched_uncached(path);

    // Store in cache
    if let Ok(mut cache) = patched_cache().lock() {
        cache.insert(path.to_path_buf(), (patched, Instant::now()));
    }
    patched
}

fn file_is_patched_uncached(path: &Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    const TAIL: u64 = 512 * 1024;
    let start = meta.len().saturating_sub(TAIL);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return false;
    }
    let mut buf = Vec::new();
    if file.read_to_end(&mut buf).is_err() {
        return false;
    }
    String::from_utf8_lossy(&buf).contains(MARKER)
}

/// Invalidate the patched cache for a specific path (after write/modify).
pub fn invalidate_patched_cache(path: &Path) {
    if let Ok(mut cache) = patched_cache().lock() {
        cache.remove(path);
    }
}

pub fn inject_runtime(config_json: &str) -> Result<String> {
    if !RUNTIME.contains(PLACEHOLDER) {
        return Err(AppError::msg("cm-runtime.js is missing __CM_CONFIG_PLACEHOLDER__"));
    }
    Ok(RUNTIME.replace(PLACEHOLDER, config_json.trim()))
}

/// Per-anchor outcome of an apply_anchors pass.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum AnchorState {
    /// Anchor matched and was rewritten on this pass.
    Applied,
    /// The replacement is already present (idempotent re-Start).
    Satisfied,
    /// Neither the anchor nor its replacement was found.
    Missing,
}

pub struct AnchorResult {
    pub patched: bool,
    #[allow(dead_code)]
    pub detail: String,
    pub content: String,
    /// Per-anchor outcomes, checked against per-file expectations on Start.
    pub states: Vec<(&'static str, AnchorState)>,
}

impl AnchorResult {
    fn state(&self, name: &str) -> AnchorState {
        self.states
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, s)| *s)
            .unwrap_or(AnchorState::Missing)
    }
}

fn ext_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(EXT_RE).expect("ext regex"))
}

fn transport_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(TRANSPORT_RE).expect("transport regex"))
}

fn confirmed_free_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(CONFIRMED_FREE_RE).expect("confirmed-free regex"))
}

fn picker_allow_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(PICKER_ALLOW_RE).expect("picker-allow regex"))
}

fn locked_picker_kind_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(LOCKED_PICKER_KIND_RE).expect("locked-picker regex"))
}

fn agent_host_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(AGENT_HOST_RE).expect("agent-host regex"))
}

fn confirmed_free_done_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(CONFIRMED_FREE_DONE_RE).expect("confirmed-free done regex"))
}

fn picker_allow_done_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(PICKER_ALLOW_DONE_RE).expect("picker-allow done regex"))
}

fn picker_kind_done_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(PICKER_KIND_DONE_RE).expect("picker-kind done regex"))
}

/// Glass builds whose picker mapper has NO outer eligible guard collapse to
/// a bare `{kind:"full"}` after patching (the ternary done-regex cannot match
/// that). Recognize the bare form ONLY when no locked / models-disabled kind
/// object remains anywhere in the file: an UNpatched mapper always carries
/// `{kind:"locked…` / `{kind:"models-disabled…`, so a still-locked file is
/// never marked satisfied (it stays Missing → warning). Prefix match (no
/// closing quote) also catches renamed kind variants like `"locked_v2"`.
fn picker_kind_bare_done(text: &str) -> bool {
    text.contains(r#"{kind:"full"}"#)
        && !text.contains(r#"{kind:"locked"#)
        && !text.contains(r#"{kind:"models-disabled"#)
}

/// Disable Cursor's free-plan model-picker lock (stable property names, minified locals).
/// Records a per-anchor state so Start can tell a real miss from an
/// already-applied replacement.
fn unlock_model_picker(content: &str, states: &mut Vec<(&'static str, AnchorState)>) -> (String, bool) {
    let mut text = content.to_string();
    let mut changed = false;

    let next = confirmed_free_re().replace_all(&text, |caps: &regex::Captures| {
        format!("{}return!1}}", &caps[1])
    });
    if next.as_ref() != text.as_str() {
        text = next.into_owned();
        changed = true;
        states.push(("free-confirm", AnchorState::Applied));
    } else if confirmed_free_done_re().is_match(&text) {
        states.push(("free-confirm", AnchorState::Satisfied));
    } else {
        states.push(("free-confirm", AnchorState::Missing));
    }

    let next = picker_allow_re().replace_all(&text, |caps: &regex::Captures| {
        format!("{}return!0}}", &caps[1])
    });
    if next.as_ref() != text.as_str() {
        text = next.into_owned();
        changed = true;
        states.push(("picker-allow", AnchorState::Applied));
    } else if picker_allow_done_re().is_match(&text) {
        states.push(("picker-allow", AnchorState::Satisfied));
    } else {
        states.push(("picker-allow", AnchorState::Missing));
    }

    let next = locked_picker_kind_re().replace_all(&text, r#"{kind:"full"}"#);
    if next.as_ref() != text.as_str() {
        text = next.into_owned();
        changed = true;
        states.push(("picker-kind", AnchorState::Applied));
    } else if picker_kind_done_re().is_match(&text) || picker_kind_bare_done(&text) {
        states.push(("picker-kind", AnchorState::Satisfied));
    } else {
        states.push(("picker-kind", AnchorState::Missing));
    }

    (text, changed)
}

pub fn apply_anchors(content: &str) -> AnchorResult {
    let mut text = content.to_string();
    let mut detail = String::new();
    let mut patched = false;
    let mut states: Vec<(&'static str, AnchorState)> = Vec::new();

    let ext_out = ext_re().replace_all(&text, |caps: &regex::Captures| {
        if &caps[1] != &caps[3] {
            return caps.get(0).map(|m| m.as_str().to_string()).unwrap_or_default();
        }
        EXT_TEMPLATE
            .replace("__ARG__", &caps[1])
            .replace("__FIELD__", &caps[2])
    });
    if ext_out.as_ref() != text.as_str() {
        text = ext_out.into_owned();
        patched = true;
        detail.push_str("ext-provider; ");
        states.push(("ext-provider", AnchorState::Applied));
    } else if text.contains(EXT_DONE_SIG) {
        states.push(("ext-provider", AnchorState::Satisfied));
    } else {
        states.push(("ext-provider", AnchorState::Missing));
    }

    let t_out = transport_re().replace_all(&text, |caps: &regex::Captures| {
        format!(
            "{}const __cmT=await {}(this._provider,AbortSignal.timeout({}));try{{return(globalThis.__CURSOR_CM__&&globalThis.__CURSOR_CM__.wrap)?globalThis.__CURSOR_CM__.wrap(__cmT):__cmT}}catch(__cmE){{return __cmT}}{}",
            &caps[1],
            &caps[2],
            &caps[3],
            &caps[4]
        )
    });
    if t_out.as_ref() != text.as_str() {
        text = t_out.into_owned();
        patched = true;
        detail.push_str("transport; ");
        states.push(("transport", AnchorState::Applied));
    } else if text.contains(TRANSPORT_DONE_SIG) {
        states.push(("transport", AnchorState::Satisfied));
    } else {
        states.push(("transport", AnchorState::Missing));
    }

    let (unlocked, picker) = unlock_model_picker(&text, &mut states);
    if picker {
        text = unlocked;
        patched = true;
        detail.push_str("model-picker; ");
    }

    let host_out = agent_host_re().replace_all(&text, AGENT_HOST_DONE);
    if host_out.as_ref() != text.as_str() {
        text = host_out.into_owned();
        patched = true;
        detail.push_str("agent-host; ");
        states.push(("agent-host", AnchorState::Applied));
    } else if text.contains(AGENT_HOST_DONE) {
        states.push(("agent-host", AnchorState::Satisfied));
    } else {
        states.push(("agent-host", AnchorState::Missing));
    }

    AnchorResult {
        patched,
        detail,
        content: text,
        states,
    }
}

/// Anchors each target file is expected to carry after a successful Start.
/// The transport wraps (desktop/glass `transport`, ext-host provider) are the
/// content path; the picker/agent-host gates are auxiliary.
fn expected_anchors(target: &Path) -> &'static [&'static str] {
    if file_leaf(target) == "extensionHostProcess.js" {
        &["ext-provider"]
    } else {
        &["transport", "free-confirm", "picker-allow", "picker-kind", "agent-host"]
    }
}

/// Warning policy for missing expected anchors:
/// - transport / ext-provider missing = hard error. Without the Connect wrap
///   no content is intercepted, so a "success" would be a silent no-op.
/// - auxiliary anchors (free-confirm, picker-allow, picker-kind, agent-host)
///   missing = warning but proceed; the intercept still works.
/// Already-applied replacements count as satisfied, so an idempotent re-Start
/// never produces false warnings. Warnings travel through the same log
/// vector that Start returns to the UI (OpResult.log).
fn check_anchor_expectations(target: &Path, applied: &AnchorResult) -> Result<Vec<String>> {
    let leaf = file_leaf(target);
    let mut warnings = Vec::new();
    for &name in expected_anchors(target) {
        if applied.state(name) != AnchorState::Missing {
            continue;
        }
        if name == "transport" || name == "ext-provider" {
            return Err(AppError::msg(format!(
                "{name} anchor not found in {leaf} — Cursor changed its Connect transport code; the intercept would be broken. File left unchanged."
            )));
        }
        warnings.push(format!(
            "{leaf}  warning — {name} anchor not found (Cursor update?); that feature is left unpatched"
        ));
    }
    Ok(warnings)
}

pub fn patch_install(install: &CursorInstall, injected_json: &str, log: &mut Vec<String>) -> Result<()> {
    let runtime = inject_runtime(injected_json)?;
    if !runtime.contains(MARKER) {
        return Err(AppError::msg("Runtime inject failed: marker missing"));
    }

    if let Some(v) = crate::cursor::version(install) {
        invalidate_stale_backups(install, &v, log);
    }

    // Sweep crash-left temp files from a previous Start before writing new
    // ones, so no persistent sidecar stays inside the signed bundle.
    let mut swept: Vec<PathBuf> = Vec::new();
    for target in &install.targets {
        if let Some(parent) = target.parent() {
            let dir = parent.to_path_buf();
            if !swept.contains(&dir) {
                cleanup_stale_temps(&dir);
                swept.push(dir);
            }
        }
    }

    let mut any_ok = false;
    let mut failed: Vec<String> = Vec::new();
    for target in &install.targets {
        let leaf = file_leaf(target);
        match patch_one(target, &runtime) {
            Ok(warnings) => {
                any_ok = true;
                log.push(format!("{leaf}  patched"));
                log.extend(warnings);
            }
            Err(e) => {
                failed.push(leaf.clone());
                log.push(format!("{leaf}  failed — {e}"));
            }
        }
    }
    if !any_ok {
        return Err(AppError::msg("No files were patched"));
    }
    let checksum = checksum::update_product_json(&install.product_json, &install.out_dir, &install.targets);
    match &checksum {
        Ok(true) => log.push("product.json  checksums updated".into()),
        Ok(false) => log.push("product.json  unchanged".into()),
        Err(e) => log.push(format!("product.json  failed — {e}")),
    }
    for target in &install.targets {
        remove_bundle_sidecar(target);
    }
    remove_bundle_sidecar(&install.product_json);
    if let Some(v) = crate::cursor::version(install) {
        record_backup_version_with(backup_version_path(), &v, log);
    }
    resign_macos_app(install, log);
    finish_patch(&failed, checksum)
}

/// Combine per-file results into the final Start outcome. Cursor refuses to
/// load files whose product.json checksums are stale, and a half-patched
/// bundle (e.g. renderer wrapped but extension host not) silently degrades
/// the intercept — both must surface as Start failures, after backups have
/// been recorded and the bundle re-signed so Stop can still recover.
fn finish_patch(
    failed: &[String],
    checksum: std::result::Result<bool, AppError>,
) -> Result<()> {
    checksum.map_err(|e| AppError::msg(format!("product.json checksum update failed — {e}")))?;
    if !failed.is_empty() {
        return Err(AppError::msg(format!(
            "Partial patch: {} target file(s) failed ({}). Use Stop to restore, then check the log.",
            failed.len(),
            failed.join(", ")
        )));
    }
    Ok(())
}

/// `/…/Cursor.app/Contents/Resources/app` → `/…/Cursor.app`
fn cursor_app_bundle(install: &crate::cursor::CursorInstall) -> Option<PathBuf> {
    let app = install.root.parent()?.parent()?.parent()?;
    if app.extension().is_some_and(|e| e == "app") {
        Some(app.to_path_buf())
    } else {
        None
    }
}

/// Patching JS inside the bundle breaks the sealed Developer ID signature.
/// Ad-hoc re-sign so Gatekeeper does not report Cursor as damaged.
fn resign_macos_app(install: &crate::cursor::CursorInstall, log: &mut Vec<String>) {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (install, log);
    }
    #[cfg(target_os = "macos")]
    {
        let Some(app) = cursor_app_bundle(install) else {
            return;
        };
        let path = app.to_string_lossy().into_owned();
        let _ = Command::new("xattr").args(["-cr", &path]).status();
        match Command::new("codesign")
            .args(["--force", "--deep", "--sign", "-", &path])
            .output()
        {
            Ok(out) if out.status.success() => {
                log.push("macos  ad-hoc re-signed Cursor.app".into());
            }
            Ok(out) => {
                let err = String::from_utf8_lossy(&out.stderr);
                log.push(format!(
                    "macos  codesign failed — {}",
                    err.trim().chars().take(200).collect::<String>()
                ));
            }
            Err(e) => log.push(format!("macos  codesign error — {e}")),
        }
    }
}

fn file_leaf(path: &Path) -> String {
    path.file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

/// Crash-safe replacement: write the full new content to a temp file in the
/// SAME directory (rename must stay on one volume), then rename over the
/// target. A crash mid-write leaves either the old intact file or a
/// `.cm-tmp-…` leftover that the next Start sweeps — never a truncated
/// workbench that lost the __CURSOR_CM__ marker (which made Stop refuse).
fn atomic_write(target: &Path, content: &[u8]) -> Result<()> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(
        "{TEMP_PREFIX}{}.{}.{}",
        file_leaf(target),
        std::process::id(),
        nanos
    ));
    let result = (|| -> Result<()> {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(content)?;
        file.sync_all()?;
        // Keep the target's mode (bundle files are read-only-ish 0644).
        if let Ok(meta) = fs::metadata(target) {
            let _ = fs::set_permissions(&tmp, meta.permissions());
        }
        fs::rename(&tmp, target)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Remove crash-left `.cm-tmp-…` files at patch start. Same invariant as
/// .cm-bak: extra files inside Cursor.app break the sealed signature.
fn cleanup_stale_temps(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(TEMP_PREFIX) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Returns the warnings to surface in the Start log (auxiliary anchors that
/// were neither found nor already applied). A missing transport wrap is a
/// hard error instead, raised before anything is written.
fn patch_one(target: &Path, runtime: &str) -> Result<Vec<String>> {
    if file_is_patched(target) {
        let content = fs::read_to_string(target)?;
        // Re-apply anchors so a Cursor update that we already "patched"
        // via model-picker-only (3.21.13+ transport() shape) still gets
        // the Connect wrap on a later Start.
        let applied = apply_anchors(&content);
        let warnings = check_anchor_expectations(target, &applied)?;
        if applied.patched {
            atomic_write(target, applied.content.as_bytes())?;
            invalidate_patched_cache(target);
        }
        if replace_runtime_tail(target, runtime)? {
            return Ok(warnings);
        }
    }

    let mut content = fs::read_to_string(target)?;
    if content.contains(MARKER) {
        let bak = match existing_bak(target) {
            Some(b) => b,
            None => checked_bak_path(target)?,
        };
        reject_symlink(&bak)?;
        if !bak_intact(&bak) {
            return Err(AppError::msg(format!(
                "already patched but backup is invalid: {}",
                bak.display()
            )));
        }
        // Re-check immediately before the copy to narrow the validate→copy race.
        reject_symlink(&bak)?;
        fs::copy(&bak, target)?;
        content = fs::read_to_string(target)?;
        if content.len() < MIN_BAK_BYTES as usize {
            return Err(AppError::msg("file is invalid after restore from backup"));
        }
    }

    let applied = apply_anchors(&content);
    // Hard-error on a missing transport wrap before any write; auxiliary
    // misses become warnings. If nothing matched at all, the transport
    // expectation already failed above.
    let warnings = check_anchor_expectations(target, &applied)?;

    if !content.contains(MARKER) {
        // Fresh backups always use the checked path: a bundle target aborts
        // when the external dir is unresolvable instead of writing a sidecar.
        let bak = checked_bak_path(target)?;
        ensure_bak_parent(&bak)?;
        reject_symlink(&bak)?;
        // O_EXCL for fresh creation: never write through a symlink swapped in
        // after the check. An existing regular backup is still overwritten
        // (same behavior as the previous unconditional fs::write), re-checked
        // for a symlink right before the overwrite.
        match fs::OpenOptions::new().write(true).create_new(true).open(&bak) {
            Ok(mut file) => file.write_all(content.as_bytes())?,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                reject_symlink(&bak)?;
                fs::write(&bak, &content)?;
            }
            Err(e) => return Err(e.into()),
        }
        remove_bundle_sidecar(target);
    }

    atomic_write(target, format!("{}\n{runtime}\n", applied.content).as_bytes())?;
    // Invalidate cache after writing
    invalidate_patched_cache(target);
    Ok(warnings)
}

fn replace_runtime_tail(path: &Path, runtime: &str) -> Result<bool> {
    let data = fs::read(path)?;
    let len = data.len();
    if len < INJECT_HEAD.len() {
        return Ok(false);
    }
    let window = (512 * 1024).min(len);
    let buf = &data[len - window..];
    let Some(hit) = buf.windows(INJECT_HEAD.len()).position(|w| w == INJECT_HEAD) else {
        return Ok(false);
    };
    // Walk back over the banner line and the `/* ===` line, plus the separator newline.
    let mut rel = hit;
    let mut lines = 0u8;
    while rel > 0 {
        rel -= 1;
        if buf[rel] == b'\n' {
            lines += 1;
            if lines == 2 {
                break;
            }
        }
    }
    if buf.get(rel) == Some(&b'\n') {
        rel += 1;
    }
    while rel > 0 && (buf[rel - 1] == b'\n' || buf[rel - 1] == b'\r') {
        rel -= 1;
    }
    let keep = len - window + rel;
    // Keep the patched body byte-for-byte; swap only the appended tail.
    // Atomic replace instead of set_len-then-write: a crash can no longer
    // leave a truncated file that lost the runtime marker.
    let mut content = Vec::with_capacity(keep + runtime.len() + 2);
    content.extend_from_slice(&data[..keep]);
    content.extend_from_slice(b"\n");
    content.extend_from_slice(runtime.as_bytes());
    content.extend_from_slice(b"\n");
    atomic_write(path, &content)?;
    invalidate_patched_cache(path);
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_321_agent_host_gate_is_forced_off() {
        let src = r#"isCursorAgentHostEnabled(){return this._agentHostEnabled}},B8i=__decorate("#;
        let out = apply_anchors(src);
        assert!(out.patched);
        assert!(out.detail.contains("agent-host"));
        assert!(out.content.contains("isCursorAgentHostEnabled(){return!1}"));
        assert!(!out.content.contains("return this._agentHostEnabled"));
        let again = apply_anchors(&out.content);
        assert!(!again.detail.contains("agent-host"));
    }

    #[test]
    fn cursor_332_topology_agent_host_gate_is_forced_off() {
        // Exact body from Cursor 3.32.24 workbench.desktop.main.js and
        // workbench.glass.main.js (verified against the installed bundle).
        let src = r#"isCursorAgentHostEnabled(){return this._topologyEnabled&&(this._isGlass||this._readPolicy()!=="denied")}},B8i=__decorate("#;
        let out = apply_anchors(src);
        assert!(out.patched);
        assert!(out.detail.contains("agent-host"));
        assert!(out.content.contains("isCursorAgentHostEnabled(){return!1}"));
        assert!(!out.content.contains("_topologyEnabled"));
        assert!(!out.content.contains("_readPolicy"));
        // Surrounding code is preserved.
        assert!(out.content.contains("},B8i=__decorate("));
        // Idempotent: re-Start neither double-applies nor reports the anchor.
        let again = apply_anchors(&out.content);
        assert!(!again.detail.contains("agent-host"));
        assert_eq!(again.content, out.content);
    }

    #[test]
    fn agent_host_already_patched_is_noop() {
        let src = r#"x=1,isCursorAgentHostEnabled(){return!1},y=2"#;
        let out = apply_anchors(src);
        assert!(!out.patched);
        assert!(!out.detail.contains("agent-host"));
        assert_eq!(out.content, src);
    }

    #[test]
    fn agent_host_nested_brace_body_is_not_touched() {
        // A future body with nested braces must fail safe (no match), not
        // produce a truncated/broken replacement.
        let src = r#"isCursorAgentHostEnabled(){return this._x?{a:1}:!1}"#;
        let out = apply_anchors(src);
        assert!(!out.detail.contains("agent-host"));
        assert_eq!(out.content, src);
    }

    #[test]
    fn bak_path_stays_beside_file_outside_app_bundle() {
        let target = std::env::temp_dir().join("workbench.desktop.main.js");
        let bak = bak_path(&target);
        assert_eq!(bak, sibling_bak(&target));
    }

    #[test]
    fn bak_path_leaves_app_bundle() {
        let target = PathBuf::from(
            "/Applications/Cursor.app/Contents/Resources/app/out/vs/workbench/workbench.desktop.main.js",
        );
        let bak = bak_path(&target);
        assert!(
            !is_inside_app_bundle(&bak),
            "backup must not sit inside Cursor.app: {}",
            bak.display()
        );
        assert!(bak.ends_with("workbench.desktop.main.js.cm-bak"));
        assert!(bak.to_string_lossy().contains("cursor-custom-model"));
    }

    #[test]
    fn runtime_has_placeholder() {
        assert!(RUNTIME.contains(PLACEHOLDER));
        assert!(RUNTIME.contains(MARKER));
    }

    #[test]
    fn finish_patch_all_ok_is_success() {
        assert!(finish_patch(&[], Ok(true)).is_ok());
        assert!(finish_patch(&[], Ok(false)).is_ok());
    }

    #[test]
    fn finish_patch_partial_failure_is_error() {
        let err = finish_patch(&["extensionHostProcess.js".into()], Ok(true)).unwrap_err();
        assert!(err.to_string().contains("Partial patch"), "{err}");
        assert!(err.to_string().contains("extensionHostProcess.js"), "{err}");
    }

    #[test]
    fn finish_patch_checksum_failure_is_error() {
        let err = finish_patch(&[], Err(AppError::msg("disk full"))).unwrap_err();
        assert!(err.to_string().contains("checksum"), "{err}");
        // 校驗和失敗優先於 partial(兩者皆錯時先報 checksum)
        let err2 = finish_patch(&["a.js".into()], Err(AppError::msg("disk full"))).unwrap_err();
        assert!(err2.to_string().contains("checksum"), "{err2}");
    }

    #[test]
    fn inject_replaces_placeholder() {
        let out = inject_runtime(r#"{"enabled":true}"#).unwrap();
        assert!(!out.contains(PLACEHOLDER));
        assert!(out.contains(r#"{"enabled":true}"#));
    }

    #[test]
    fn transport_anchor_wraps_provider() {
        let src = r#"async transport(){try{return await gb(this._provider,AbortSignal.timeout(D3u))}catch{throw new Error("No Connect transport provider registered.")}}"#;
        let out = apply_anchors(src);
        assert!(out.patched);
        assert!(out.content.contains("__CURSOR_CM__.wrap"));
        assert!(out.content.contains("await gb("));
        assert!(out.content.contains("timeout(D3u)"));
        assert!(out.detail.contains("transport"));
    }

    #[test]
    fn transport_anchor_accepts_other_minified_names() {
        let src = r#"async transport(){try{return await xY9(this._provider,AbortSignal.timeout(Zz8))}catch{throw new Error("No Connect transport provider registered.")}}"#;
        let out = apply_anchors(src);
        assert!(out.patched);
        assert!(out.content.contains("await xY9("));
        assert!(out.content.contains("timeout(Zz8)"));
    }

    #[test]
    fn transport_anchor_wraps_32113_structured_log_catch() {
        // Cursor 3.21.13+ logs a wait timeout before throwing.
        let src = r#"async transport(){try{return await cv(this._provider,AbortSignal.timeout(RHs))}catch{throw this.structuredLogService.warn("transport","Connect transport did not register within the wait budget",{subkey:"connect_transport_wait_timeout",waitedMs:String(RHs),registrations:String(this._transportGeneration)}),new Error("No Connect transport provider registered.")}}"#;
        let out = apply_anchors(src);
        assert!(out.patched);
        assert!(out.detail.contains("transport"));
        assert!(out.content.contains("__CURSOR_CM__.wrap"));
        assert!(out.content.contains("await cv("));
        assert!(out.content.contains("timeout(RHs)"));
        assert!(out.content.contains("connect_transport_wait_timeout"));
        assert!(!out.content.contains("return await cv("));
        let again = apply_anchors(&out.content);
        assert!(!again.detail.contains("transport"));
        assert_eq!(again.content, out.content);
    }

    #[test]
    fn ext_provider_wraps_with_lazy_proxy() {
        let src = "registerConnectTransportProvider(n){this._provider=n,this._proxy.$registerAiConnectTransportProvider()}";
        let out = apply_anchors(src);
        assert!(out.patched);
        assert!(out.content.contains("new Proxy"));
        assert!(out.content.contains("this._provider="));
        assert!(out.detail.contains("ext-provider"));
    }

    #[test]
    fn unknown_content_is_not_patched() {
        let out = apply_anchors("hello world");
        assert!(!out.patched);
        assert_eq!(out.content, "hello world");
    }

    #[test]
    fn free_plan_model_picker_is_unlocked() {
        let src = concat!(
            r#"function dVv({membershipType:e,hasResolvedTeamMembership:t,teamId:n}){return e===yr.FREE&&t&&n===void 0}"#,
            r#"function pVv({isAuthSettling:e,isPotentiallyFreeUserModelPickerLocked:t,isFreeUserMembershipConfirmedToAllowFullPicker:n,isRestrictedModelPicker:i}){return!e&&!i&&(!t||n)}"#,
            r#"function JGv({allocation:e,eligible:t,onUpgradeClick:n}){return t?e==="locked_picker"?{kind:"locked",onUpgradeClick:n}:e==="grayed_models"?{kind:"models-disabled",onUpgradeClick:n}:{kind:"full"}:{kind:"full"}}"#,
        );
        let out = apply_anchors(src);
        assert!(out.patched);
        assert!(out.detail.contains("model-picker"));
        assert!(out.content.contains("teamId:n}){return!1}"));
        assert!(out.content.contains("isRestrictedModelPicker:i}){return!0}"));
        assert!(out.content.contains(r#"{return t?{kind:"full"}:{kind:"full"}}"#));
        assert!(!out.content.contains("locked_picker"));
        assert!(!out.content.contains("yr.FREE&&t&&n===void 0"));
        // Second apply is a no-op (idempotent).
        let again = apply_anchors(&out.content);
        assert!(!again.patched);
        assert_eq!(again.content, out.content);
    }

    #[test]
    fn free_plan_model_picker_accepts_glass_minified_names() {
        let src = concat!(
            r#"function x({membershipType:t,hasResolvedTeamMembership:e,teamId:n}){return t===ds.FREE&&e&&n===void 0}"#,
            r#"{isAuthSettling:t,isPotentiallyFreeUserModelPickerLocked:e,isFreeUserMembershipConfirmedToAllowFullPicker:n,isRestrictedModelPicker:i}){return!t&&!i&&(!e||n)}"#,
            r#"t==="locked_picker"?{kind:"locked",onUpgradeClick:n}:t==="grayed_models"?{kind:"models-disabled",onUpgradeClick:n}:{kind:"full"}"#,
        );
        let out = apply_anchors(src);
        assert!(out.patched);
        assert!(out.content.contains("teamId:n}){return!1}"));
        assert!(out.content.contains("isRestrictedModelPicker:i}){return!0}"));
        assert!(out.content.contains(r#"{kind:"full"}"#));
        assert!(!out.content.contains("locked_picker"));
    }

    #[test]
    fn stale_backups_dropped_only_on_version_change() {
        let dir = std::env::temp_dir().join(format!("ccm-stale-{}", std::process::id()));
        let ext = dir.join("backups");
        fs::create_dir_all(&ext).unwrap();
        fs::write(ext.join("product.json.cm-bak"), b"{}").unwrap();
        let target = dir.join("workbench.desktop.main.js");
        fs::write(&target, b"x").unwrap();
        fs::write(sibling_bak(&target), b"old").unwrap();
        let install = CursorInstall {
            root: dir.clone(),
            out_dir: dir.clone(),
            product_json: dir.join("product.json"),
            targets: vec![target.clone()],
        };
        let marker = dir.join("backup-version.txt");
        fs::write(&marker, "3.21.16").unwrap();

        // Same version: backups kept.
        let mut log = Vec::new();
        invalidate_stale_backups_at(&install, "3.21.16", &marker, Some(ext.clone()), &mut log);
        assert!(ext.join("product.json.cm-bak").is_file());
        assert!(sibling_bak(&target).is_file());
        assert!(log.is_empty());

        // Version changed: both external and sibling backups dropped.
        invalidate_stale_backups_at(&install, "3.21.18", &marker, Some(ext.clone()), &mut log);
        assert!(!ext.join("product.json.cm-bak").exists());
        assert!(!sibling_bak(&target).exists());
        assert!(log.iter().any(|l| l.contains("3.21.16") && l.contains("3.21.18")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bak_intact_finds_anchor_past_first_256kb() {
        let dir = std::env::temp_dir().join(format!("ccm-bak-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("workbench.js.cm-bak");
        let mut body = vec![b'x'; 400_000];
        body.extend_from_slice(b"async transport(){return 1}");
        body.extend_from_slice(&vec![b'y'; 700_000]);
        fs::write(&path, &body).unwrap();
        assert!(bak_intact(&path));
        fs::write(&path, vec![b'z'; 1_200_000]).unwrap();
        assert!(!bak_intact(&path));
        let _ = fs::remove_file(&path);
        let _ = fs::remove_dir(&dir);
    }

    #[test]
    fn cursor_332_picker_kind_with_upgrade_label_is_unlocked() {
        // Exact shapes from the installed Cursor 3.32.24 desktop and glass
        // bundles (verified read-only): kind objects now carry an extra
        // `upgradeLabel` property after onUpgradeClick.
        let desktop = r#"return t?e==="locked_picker"?{kind:"locked",onUpgradeClick:i,upgradeLabel:n}:e==="grayed_models"?{kind:"models-disabled",onUpgradeClick:i,upgradeLabel:n}:{kind:"full"}:{kind:"full"}}"#;
        let out = apply_anchors(desktop);
        assert!(out.patched);
        assert!(out.detail.contains("model-picker"));
        assert!(!out.content.contains("locked_picker"));
        assert!(!out.content.contains("upgradeLabel"));
        assert!(out.content.contains(r#"t?{kind:"full"}:{kind:"full"}"#));
        // Idempotent: second apply neither changes content nor re-reports.
        let again = apply_anchors(&out.content);
        assert!(!again.patched);
        assert_eq!(again.content, out.content);

        let glass = r#"t==="locked_picker"?{kind:"locked",onUpgradeClick:n,upgradeLabel:i}:t==="grayed_models"?{kind:"models-disabled",onUpgradeClick:n,upgradeLabel:i}:{kind:"full"}"#;
        let out = apply_anchors(glass);
        assert!(out.patched);
        assert!(!out.content.contains("locked_picker"));
        assert!(!out.content.contains("grayed_models"));
        assert!(out.content.contains(r#"{kind:"full"}"#));
    }

    #[test]
    fn picker_kind_allows_generic_extra_properties() {
        // Extra props are not limited to upgradeLabel identifiers: simple
        // string / number / boolean values must also match (no hardcoded
        // minified names).
        let src = r#"e==="locked_picker"?{kind:"locked",onUpgradeClick:i,upgradeLabel:"Upgrade",cta:!0}:e==="grayed_models"?{kind:"models-disabled",onUpgradeClick:i,rank:2}:{kind:"full"}"#;
        let out = apply_anchors(src);
        assert!(out.patched);
        assert!(!out.content.contains("locked_picker"));
        assert_eq!(out.content, r#"{kind:"full"}"#);
    }

    /// All five desktop/glass anchors in one synthetic body, using the
    /// 3.32 picker shape (with the outer eligible guard, as in the real
    /// bundles) and topology agent-host gate.
    const DESKTOP_ALL: &str = concat!(
        r#"async transport(){try{return await gb(this._provider,AbortSignal.timeout(D3u))}catch{throw new Error("No Connect transport provider registered.")}}"#,
        r#"function dVv({membershipType:e,hasResolvedTeamMembership:t,teamId:n}){return e===yr.FREE&&t&&n===void 0}"#,
        r#"function pVv({isAuthSettling:e,isPotentiallyFreeUserModelPickerLocked:t,isFreeUserMembershipConfirmedToAllowFullPicker:n,isRestrictedModelPicker:i}){return!e&&!i&&(!t||n)}"#,
        r#"return t?e==="locked_picker"?{kind:"locked",onUpgradeClick:n,upgradeLabel:i}:e==="grayed_models"?{kind:"models-disabled",onUpgradeClick:n,upgradeLabel:i}:{kind:"full"}:{kind:"full"}}"#,
        r#"isCursorAgentHostEnabled(){return this._topologyEnabled&&(this._isGlass||this._readPolicy()!=="denied")}"#,
    );

    #[test]
    fn missing_auxiliary_anchor_warns_but_proceeds() {
        // Everything except the agent-host gate: Start must still succeed
        // but surface a warning naming the missing anchor.
        let src = DESKTOP_ALL.replace(
            r#"isCursorAgentHostEnabled(){return this._topologyEnabled&&(this._isGlass||this._readPolicy()!=="denied")}"#,
            "",
        );
        let applied = apply_anchors(&src);
        assert!(applied.patched);
        let target = PathBuf::from("/x/workbench.desktop.main.js");
        let warnings = check_anchor_expectations(&target, &applied).unwrap();
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(warnings[0].contains("agent-host"), "{}", warnings[0]);
        assert!(warnings[0].contains("warning"), "{}", warnings[0]);
    }

    #[test]
    fn missing_transport_anchor_is_hard_error() {
        // Picker-only content: the old any-hit semantics reported success
        // while the Connect wrap silently no-opped. Now a hard error.
        let src = r#"t==="locked_picker"?{kind:"locked",onUpgradeClick:n}:t==="grayed_models"?{kind:"models-disabled",onUpgradeClick:n}:{kind:"full"}"#;
        let applied = apply_anchors(src);
        assert!(applied.patched);
        for leaf in ["workbench.desktop.main.js", "workbench.glass.main.js"] {
            let target = PathBuf::from(format!("/x/{leaf}"));
            let err = check_anchor_expectations(&target, &applied).unwrap_err();
            assert!(err.to_string().contains("transport"), "{err}");
            assert!(err.to_string().contains(leaf), "{err}");
        }
    }

    #[test]
    fn idempotent_restart_produces_no_false_warnings() {
        let target = PathBuf::from("/x/workbench.desktop.main.js");
        let once = apply_anchors(DESKTOP_ALL);
        assert!(once.patched);
        assert!(check_anchor_expectations(&target, &once).unwrap().is_empty());
        // Re-Start on the already-patched body: nothing applies, every
        // expected anchor is recognized as satisfied, zero warnings.
        let twice = apply_anchors(&once.content);
        assert!(!twice.patched);
        assert_eq!(twice.content, once.content);
        let warnings = check_anchor_expectations(&target, &twice).unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    #[test]
    fn ext_host_expectations_hard_error_and_idempotency() {
        let target = PathBuf::from("/x/extensionHostProcess.js");
        let src = "registerConnectTransportProvider(n){this._provider=n,this._proxy.$registerAiConnectTransportProvider()}";
        let once = apply_anchors(src);
        assert!(once.patched);
        assert!(check_anchor_expectations(&target, &once).unwrap().is_empty());
        let twice = apply_anchors(&once.content);
        assert!(!twice.patched);
        assert!(check_anchor_expectations(&target, &twice).unwrap().is_empty());
        // Missing ext wrap = hard error (it is the ext-host content path).
        let miss = apply_anchors("hello world");
        let err = check_anchor_expectations(&target, &miss).unwrap_err();
        assert!(err.to_string().contains("ext-provider"), "{err}");
    }

    #[test]
    fn atomic_write_replaces_content_and_leaves_no_temp() {
        let dir = std::env::temp_dir().join(format!("ccm-atomic-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let target = dir.join("workbench.js");
        fs::write(&target, b"old content").unwrap();
        atomic_write(&target, b"new content").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new content");
        let leftovers = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(TEMP_PREFIX))
            .count();
        assert_eq!(leftovers, 0, "temp file must not persist after rename");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_temp_leftovers_are_cleaned_at_patch_start() {
        let dir = std::env::temp_dir().join(format!("ccm-tmpclean-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let stale = dir.join(format!("{TEMP_PREFIX}workbench.js.123.456"));
        fs::write(&stale, b"partial crash write").unwrap();
        let keep = dir.join("workbench.js");
        fs::write(&keep, b"intact").unwrap();
        cleanup_stale_temps(&dir);
        assert!(!stale.exists(), "crash-left temp must be swept");
        assert!(keep.is_file(), "real files must survive the sweep");
        assert_eq!(fs::read(&keep).unwrap(), b"intact");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_runtime_tail_updates_config_without_full_rewrite() {
        let dir = std::env::temp_dir().join(format!("ccm-rt-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("workbench.js");
        let original = "async transport(){return 1}\n";
        let runtime_a = inject_runtime(r#"{"enabled":true,"tag":"a"}"#).unwrap();
        let runtime_b = inject_runtime(r#"{"enabled":true,"tag":"b"}"#).unwrap();
        fs::write(&path, format!("{original}\n{runtime_a}\n")).unwrap();
        assert!(file_is_patched(&path));
        assert!(replace_runtime_tail(&path, &runtime_b).unwrap());
        let out = fs::read_to_string(&path).unwrap();
        assert!(out.starts_with("async transport(){return 1}"));
        assert!(out.contains(r#""tag":"b""#));
        assert!(!out.contains(r#""tag":"a""#));
        // Atomic tail swap must not leave a temp sidecar behind.
        let leftovers = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(TEMP_PREFIX))
            .count();
        assert_eq!(leftovers, 0);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_dir(&dir);
    }

    #[test]
    fn bundle_bak_aborts_when_external_dir_unresolvable() {
        let target = PathBuf::from(
            "/Applications/Cursor.app/Contents/Resources/app/out/vs/workbench/workbench.desktop.main.js",
        );
        // No external dir → hard error, never an in-bundle sibling fallback.
        let err = checked_bak_path_with(&target, None).unwrap_err();
        assert!(err.to_string().contains("Cursor.app"), "{err}");
        assert!(err.to_string().contains("sealed signature"), "{err}");
        // Resolvable external dir still lands outside the bundle.
        let ext = PathBuf::from("/tmp/ccm-backups");
        let bak = checked_bak_path_with(&target, Some(ext.clone())).unwrap();
        assert_eq!(bak, ext.join("workbench.desktop.main.js.cm-bak"));
        assert!(!is_inside_app_bundle(&bak));
        // Non-bundle targets keep the sibling behavior even without a dir.
        let plain = std::env::temp_dir().join("workbench.desktop.main.js");
        assert_eq!(checked_bak_path_with(&plain, None).unwrap(), sibling_bak(&plain));
    }

    #[test]
    fn ensure_bak_parent_refuses_paths_inside_the_bundle() {
        // Choke point for every .cm-bak write, including checksum.rs which
        // still computes its path via the PathBuf-returning bak_path.
        let inside = PathBuf::from(
            "/Applications/Cursor.app/Contents/Resources/app/out/x.js.cm-bak",
        );
        let err = ensure_bak_parent(&inside).unwrap_err();
        assert!(err.to_string().contains("bundle"), "{err}");
        assert!(!inside.exists(), "no write may happen inside the bundle");
    }

    #[test]
    fn unknown_backup_version_warns_instead_of_silently_skipping() {
        let dir = std::env::temp_dir().join(format!("ccm-unknown-ver-{}", std::process::id()));
        let ext = dir.join("backups");
        fs::create_dir_all(&ext).unwrap();
        fs::write(ext.join("product.json.cm-bak"), b"{}").unwrap();
        let target = dir.join("workbench.desktop.main.js");
        fs::write(&target, b"x").unwrap();
        fs::write(sibling_bak(&target), b"old").unwrap();
        let install = CursorInstall {
            root: dir.clone(),
            out_dir: dir.clone(),
            product_json: dir.join("product.json"),
            targets: vec![target.clone()],
        };
        // Marker intentionally missing while backups exist.
        let marker = dir.join("backup-version.txt");
        let mut log = Vec::new();
        invalidate_stale_backups_at(&install, "3.32.24", &marker, Some(ext.clone()), &mut log);
        assert!(log.iter().any(|l| l.contains("UNKNOWN")), "{log:?}");
        // Backups kept so a Force restore stays functional.
        assert!(ext.join("product.json.cm-bak").is_file());
        assert!(sibling_bak(&target).is_file());
        // No backups at all → no warning noise.
        let _ = fs::remove_file(ext.join("product.json.cm-bak"));
        let _ = fs::remove_file(sibling_bak(&target));
        log.clear();
        invalidate_stale_backups_at(&install, "3.32.24", &marker, Some(ext.clone()), &mut log);
        assert!(log.is_empty(), "{log:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn force_restore_unknown_version_warning_is_explicit() {
        let dir = std::env::temp_dir().join(format!("ccm-force-ver-{}", std::process::id()));
        let ext = dir.join("backups");
        fs::create_dir_all(&ext).unwrap();
        let target = dir.join("workbench.desktop.main.js");
        fs::write(&target, b"x").unwrap();
        fs::write(sibling_bak(&target), b"old").unwrap();
        let install = CursorInstall {
            root: dir.clone(),
            out_dir: dir.clone(),
            product_json: dir.join("product.json"),
            targets: vec![target.clone()],
        };
        let marker = dir.join("backup-version.txt");
        // Backups + missing marker → explicit Force warning.
        let w = force_unknown_version_warning_at(&install, &marker, Some(ext.clone())).unwrap();
        assert!(w.contains("Force"), "{w}");
        assert!(w.contains("UNKNOWN"), "{w}");
        // Recorded version → no warning.
        fs::write(&marker, "3.32.24").unwrap();
        assert!(force_unknown_version_warning_at(&install, &marker, Some(ext.clone())).is_none());
        // Missing marker but no backups → no warning.
        let _ = fs::remove_file(&marker);
        let _ = fs::remove_file(sibling_bak(&target));
        assert!(force_unknown_version_warning_at(&install, &marker, Some(ext.clone())).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn marker_write_failure_is_surfaced_in_log() {
        let dir = std::env::temp_dir().join(format!("ccm-marker-fail-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        // Parent of the marker is a regular file → create_dir_all must fail.
        let blocker = dir.join("blocked");
        fs::write(&blocker, b"file").unwrap();
        let bad = blocker.join("backup-version.txt");
        assert!(record_backup_version_at(&bad, "3.32.24").is_err());
        let mut log = Vec::new();
        record_backup_version_with(Some(bad), "3.32.24", &mut log);
        assert!(
            log.iter().any(|l| l.contains("write failed") && l.contains("UNKNOWN")),
            "{log:?}"
        );
        // Unresolvable config dir is surfaced too, not silently ignored.
        log.clear();
        record_backup_version_with(None, "3.32.24", &mut log);
        assert!(log.iter().any(|l| l.contains("UNKNOWN")), "{log:?}");
        // Happy path round-trips through the version reader.
        log.clear();
        let ok = dir.join("backup-version.txt");
        record_backup_version_with(Some(ok.clone()), "3.32.24", &mut log);
        assert!(log.is_empty(), "{log:?}");
        assert_eq!(backed_up_version_at(&ok).as_deref(), Some("3.32.24"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn patch_one_rejects_symlinked_backup() {
        let dir = std::env::temp_dir().join(format!("ccm-sym-patch-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("workbench.desktop.main.js");
        // Marker present but outside the 512KB tail window → file_is_patched
        // is false, so patch_one takes the restore-from-backup branch.
        let mut body = b"__CURSOR_CM__\n".to_vec();
        body.extend(vec![b'x'; 1_200_000]);
        fs::write(&target, &body).unwrap();
        let real = dir.join("elsewhere.js");
        fs::write(&real, vec![b'y'; 1_200_000]).unwrap();
        std::os::unix::fs::symlink(&real, sibling_bak(&target)).unwrap();
        // bak_intact must not follow the link either.
        assert!(!bak_intact(&sibling_bak(&target)));
        let err = patch_one(&target, "runtime").unwrap_err();
        assert!(err.to_string().contains("symlink"), "{err}");
        // Target untouched.
        assert_eq!(fs::read(&target).unwrap(), body);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Glass-shaped body: the picker mapper has NO outer eligible guard, so
    /// after patching it collapses to a bare `{kind:"full"}` (verified against
    /// the glass fixture; the installed 3.32.24 glass ternary carries the
    /// guard, older/other glass builds do not).
    const GLASS_ALL: &str = concat!(
        r#"async transport(){try{return await gb(this._provider,AbortSignal.timeout(D3u))}catch{throw new Error("No Connect transport provider registered.")}}"#,
        r#"function x({membershipType:t,hasResolvedTeamMembership:e,teamId:n}){return t===ds.FREE&&e&&n===void 0}"#,
        r#"{isAuthSettling:t,isPotentiallyFreeUserModelPickerLocked:e,isFreeUserMembershipConfirmedToAllowFullPicker:n,isRestrictedModelPicker:i}){return!t&&!i&&(!e||n)}"#,
        r#"t==="locked_picker"?{kind:"locked",onUpgradeClick:n,upgradeLabel:i}:t==="grayed_models"?{kind:"models-disabled",onUpgradeClick:n,upgradeLabel:i}:{kind:"full"}"#,
        r#"isCursorAgentHostEnabled(){return this._topologyEnabled&&(this._isGlass||this._readPolicy()!=="denied")}"#,
    );

    #[test]
    fn glass_idempotent_restart_produces_no_false_warnings() {
        let target = PathBuf::from("/x/workbench.glass.main.js");
        let once = apply_anchors(GLASS_ALL);
        assert!(once.patched);
        assert!(check_anchor_expectations(&target, &once).unwrap().is_empty());
        // The no-guard glass ternary collapses to a bare {kind:"full"}.
        assert!(once.content.contains(r#"{kind:"full"}"#));
        assert!(!once.content.contains(r#"?{kind:"full"}:{kind:"full"}"#));
        // Re-Start: nothing applies, the bare form is recognized as satisfied,
        // zero warnings (the ternary done-regex alone would miss it).
        let twice = apply_anchors(&once.content);
        assert!(!twice.patched);
        assert_eq!(twice.content, once.content);
        assert_eq!(twice.state("picker-kind"), AnchorState::Satisfied);
        let warnings = check_anchor_expectations(&target, &twice).unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    #[test]
    fn bare_full_kind_with_remaining_locked_object_is_not_satisfied() {
        // A mapper our locked-kind regex cannot match (nested braces in the
        // locked branch) but which still contains the else `{kind:"full"}`:
        // the bare-form detection must NOT mark it satisfied.
        let src = r#"t==="locked_picker"?{kind:"locked",onUpgradeClick:{deep:!0}}:t==="grayed_models"?{kind:"models-disabled",onUpgradeClick:n}:{kind:"full"}"#;
        let out = apply_anchors(src);
        assert!(!out.content.contains(r#"return!1}"#));
        assert_eq!(out.state("picker-kind"), AnchorState::Missing);
        assert_eq!(out.content, src, "unmatched locked mapper must be left alone");
        // Renamed kind variants must not slip through the prefix check either.
        let renamed = r#"{kind:"full"}{kind:"locked_v2",onUpgradeClick:n}"#;
        assert!(!picker_kind_bare_done(renamed));
        assert!(picker_kind_bare_done(r#"return {kind:"full"}}"#));
    }

    #[cfg(unix)]
    #[test]
    fn patch_one_rejects_symlinked_fresh_backup_path() {
        let dir = std::env::temp_dir().join(format!("ccm-sym-fresh-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("workbench.desktop.main.js");
        // Unpatched content with a valid transport anchor: patch_one reaches
        // the fresh-backup write (no MARKER anywhere).
        let body = r#"async transport(){try{return await gb(this._provider,AbortSignal.timeout(D3u))}catch{throw new Error("No Connect transport provider registered.")}}"#;
        fs::write(&target, body).unwrap();
        let victim = dir.join("victim.txt");
        fs::write(&victim, b"precious").unwrap();
        std::os::unix::fs::symlink(&victim, sibling_bak(&target)).unwrap();
        let err = patch_one(&target, "runtime").unwrap_err();
        assert!(err.to_string().contains("symlink"), "{err}");
        // Neither the symlink target nor the patch target was written.
        assert_eq!(fs::read(&victim).unwrap(), b"precious");
        assert_eq!(fs::read_to_string(&target).unwrap(), body);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn patch_one_overwrites_existing_regular_fresh_backup() {
        // Preserve the pre-guard behavior: a legitimate regular backup at the
        // fresh-backup path is overwritten with the current target content.
        let dir = std::env::temp_dir().join(format!("ccm-fresh-reg-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("workbench.desktop.main.js");
        let body = r#"async transport(){try{return await gb(this._provider,AbortSignal.timeout(D3u))}catch{throw new Error("No Connect transport provider registered.")}}"#;
        fs::write(&target, body).unwrap();
        fs::write(sibling_bak(&target), b"stale regular backup").unwrap();
        patch_one(&target, "runtime").unwrap();
        assert_eq!(fs::read_to_string(sibling_bak(&target)).unwrap(), body);
        assert!(file_is_patched(&target));
        let _ = fs::remove_dir_all(&dir);
    }
}