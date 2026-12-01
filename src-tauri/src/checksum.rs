use crate::error::{AppError, Result};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

pub fn sha256_b64_nopad(bytes: &[u8]) -> String {
    let hash = Sha256::digest(bytes);
    STANDARD.encode(hash).trim_end_matches('=').to_string()
}

pub fn update_product_json(product_json: &Path, out_dir: &Path, targets: &[std::path::PathBuf]) -> Result<bool> {
    if !product_json.is_file() {
        return Ok(false);
    }
    let bak = crate::patch::bak_path(product_json);
    // A symlinked backup must never be written through or kept: bak.exists()
    // follows links, so check the link itself before any branch.
    crate::patch::reject_symlink(&bak)?;
    if !bak.exists() {
        crate::patch::ensure_bak_parent(&bak)?;
        crate::patch::reject_symlink(&bak)?;
        // O_EXCL: a symlink swapped in after the check cannot be written
        // through. If a regular backup appeared meanwhile, keep it (same
        // behavior as the exists() branch).
        match fs::OpenOptions::new().write(true).create_new(true).open(&bak) {
            Ok(mut dst) => {
                let mut src = fs::File::open(product_json)?;
                std::io::copy(&mut src, &mut dst)?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                crate::patch::reject_symlink(&bak)?;
            }
            Err(e) => return Err(e.into()),
        }
        crate::patch::remove_bundle_sidecar(product_json);
    }

    let mut text = fs::read_to_string(product_json)?;
    let mut changed = false;
    for target in targets {
        let rel = match target.strip_prefix(out_dir) {
            Ok(p) => p.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        let escaped = regex::escape(&rel);
        let pat = format!(r#""{escaped}":\s*"[^"]*""#);
        let re = Regex::new(&pat).expect("checksum path regex");
        if !re.is_match(&text) {
            continue;
        }
        let bytes = fs::read(target)?;
        let hash = sha256_b64_nopad(&bytes);
        let new_entry = format!(r#""{rel}": "{hash}""#);
        text = re.replace(&text, new_entry.as_str()).into_owned();
        changed = true;
    }
    if changed {
        fs::write(product_json, text)?;
    }
    Ok(changed)
}

/// Verify every checksum in product.json except the ones Gateway rewrites
/// (the patch targets). A mismatch among files we never touch means the
/// bundle mixes two Cursor versions — patching would mask that, so Start
/// refuses. Unreadable / unparseable product.json or a missing checksums
/// map fails closed (Err) instead of silently passing. Returns the
/// mismatched relative paths.
pub fn verify_unpatched_checksums(
    product_json: &Path,
    out_dir: &Path,
    targets: &[std::path::PathBuf],
) -> Result<Vec<String>> {
    let text = fs::read_to_string(product_json).map_err(|e| {
        AppError::msg(format!(
            "product.json missing or unreadable ({e}) — cannot verify bundle integrity"
        ))
    })?;
    let json = serde_json::from_str::<serde_json::Value>(&text).map_err(|e| {
        AppError::msg(format!(
            "product.json is not valid JSON ({e}) — cannot verify bundle integrity"
        ))
    })?;
    let Some(checksums) = json.get("checksums").and_then(|c| c.as_object()) else {
        return Err(AppError::msg(
            "product.json has no checksums map — cannot verify bundle integrity",
        ));
    };
    let target_rels: Vec<String> = targets
        .iter()
        .filter_map(|t| t.strip_prefix(out_dir).ok())
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .collect();
    let mut mismatched = Vec::new();
    for (rel, want) in checksums {
        if target_rels.iter().any(|t| t == rel) {
            continue;
        }
        let Some(want) = want.as_str() else { continue };
        let path = out_dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        let Ok(bytes) = fs::read(&path) else {
            mismatched.push(rel.clone());
            continue;
        };
        if sha256_b64_nopad(&bytes) != want {
            mismatched.push(rel.clone());
        }
    }
    Ok(mismatched)
}

pub fn restore_product_json(product_json: &Path) -> Result<bool> {
    let Some(bak) = crate::patch::existing_bak(product_json) else {
        return Ok(false);
    };
    // existing_bak's is_file() follows links — reject a symlinked backup
    // before reading it, and again right before the copy (TOCTOU).
    crate::patch::reject_symlink(&bak)?;
    let probe = fs::read_to_string(&bak)?;
    if serde_json::from_str::<serde_json::Value>(&probe).is_err() || !probe.contains("checksums") {
        return Ok(false);
    }
    crate::patch::reject_symlink(&bak)?;
    fs::copy(&bak, product_json)?;
    crate::patch::remove_bundle_sidecar(product_json);
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksum_has_no_padding() {
        let hash = sha256_b64_nopad(b"abc");
        assert!(!hash.contains('='));
        assert!(!hash.is_empty());
        assert_eq!(hash, sha256_b64_nopad(b"abc"));
    }

    #[test]
    fn verify_flags_mismatched_unpatched_file() {
        let dir = std::env::temp_dir().join(format!("ccm-verify-{}", std::process::id()));
        let out = dir.join("out/vs/workbench");
        fs::create_dir_all(&out).unwrap();
        let preload = out.join("preload.js");
        fs::write(&preload, b"new-version-content").unwrap();
        let target = out.join("workbench.desktop.main.js");
        fs::write(&target, b"patched-target").unwrap();
        let product = dir.join("product.json");
        let good = sha256_b64_nopad(b"old-version-content");
        let target_hash = sha256_b64_nopad(b"anything");
        fs::write(
            &product,
            format!(
                r#"{{"checksums": {{"vs/workbench/preload.js": "{good}", "vs/workbench/workbench.desktop.main.js": "{target_hash}"}}}}"#
            ),
        )
        .unwrap();
        let mismatched = verify_unpatched_checksums(&product, &dir.join("out"), &[target.clone()]).unwrap();
        assert_eq!(mismatched, vec!["vs/workbench/preload.js"]);

        // Target files are skipped: Gateway rewrites their checksums itself.
        fs::write(&product, format!(r#"{{"checksums": {{"vs/workbench/workbench.desktop.main.js": "{target_hash}"}}}}"#)).unwrap();
        assert!(verify_unpatched_checksums(&product, &dir.join("out"), &[target]).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_fails_closed_on_unverifiable_product_json() {
        let dir = std::env::temp_dir().join(format!("ccm-verify-fc-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let out = dir.join("out");
        fs::create_dir_all(&out).unwrap();

        // 1) product.json 不存在 → Err(不再靜默放行)
        let missing = verify_unpatched_checksums(&dir.join("nope.json"), &out, &[]);
        assert!(missing.is_err(), "missing product.json must fail closed");

        // 2) 無法解析的 JSON → Err
        let bad = dir.join("product.json");
        fs::write(&bad, "not-json{{").unwrap();
        let bad = verify_unpatched_checksums(&bad, &out, &[]);
        assert!(bad.is_err(), "invalid JSON must fail closed");

        // 3) 沒有 checksums 物件 → Err
        let nocheck = dir.join("product2.json");
        fs::write(&nocheck, r#"{"name":"cursor"}"#).unwrap();
        let nocheck = verify_unpatched_checksums(&nocheck, &out, &[]);
        assert!(nocheck.is_err(), "missing checksums map must fail closed");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn update_product_json_rejects_symlinked_backup() {
        let dir = std::env::temp_dir().join(format!("ccm-sym-prod-w-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let product = dir.join("product.json");
        let original = r#"{"checksums":{}}"#;
        fs::write(&product, original).unwrap();
        let victim = dir.join("victim.txt");
        fs::write(&victim, b"precious").unwrap();
        // Non-bundle target → bak_path is the sibling sidecar.
        let bak = crate::patch::bak_path(&product);
        std::os::unix::fs::symlink(&victim, &bak).unwrap();
        let err = update_product_json(&product, &dir, &[]).unwrap_err();
        assert!(err.to_string().contains("symlink"), "{err}");
        // Nothing was written through the link, product.json untouched.
        assert_eq!(fs::read(&victim).unwrap(), b"precious");
        assert_eq!(fs::read_to_string(&product).unwrap(), original);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn restore_product_json_rejects_symlinked_backup() {
        let dir = std::env::temp_dir().join(format!("ccm-sym-prod-r-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let product = dir.join("product.json");
        let patched = r#"{"checksums":{"x":"patched"}}"#;
        fs::write(&product, patched).unwrap();
        let real = dir.join("real-backup.json");
        let backup = r#"{"checksums":{"x":"original"}}"#;
        fs::write(&real, backup).unwrap();
        let bak = crate::patch::bak_path(&product);
        std::os::unix::fs::symlink(&real, &bak).unwrap();
        // existing_bak's is_file() follows the link, so the reject must fire.
        let err = restore_product_json(&product).unwrap_err();
        assert!(err.to_string().contains("symlink"), "{err}");
        assert_eq!(fs::read_to_string(&product).unwrap(), patched);
        // A regular backup at the same path still restores normally.
        fs::remove_file(&bak).unwrap();
        fs::write(&bak, backup).unwrap();
        assert!(restore_product_json(&product).unwrap());
        assert_eq!(fs::read_to_string(&product).unwrap(), backup);
        let _ = fs::remove_dir_all(&dir);
    }
}
