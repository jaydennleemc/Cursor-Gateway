use crate::config;
use crate::proxy::{read_capped_body, serve_bounded, HandlerSemaphore};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use tiny_http::{Header, Method, Response, Server, StatusCode};

/// Runtime log lines are short; 1 MiB per POST is generous and stops an
/// attacker-influenced body from ballooning memory.
const MAX_LOG_BODY_BYTES: u64 = 1024 * 1024;
/// Per-day log file cap (one file per day, count already pruned to 10).
const MAX_LOG_FILE_BYTES: u64 = 10 * 1024 * 1024;
const LOG_CAP_NOTICE: &str = "[Gateway] daily log size cap reached (10 MiB); further lines dropped";
/// Same saturation policy as the proxy: over the cap → immediate 503.
const MAX_CONCURRENT_HANDLERS: usize = 32;

static PORT: Mutex<u16> = Mutex::new(0);
static RUNNING: AtomicBool = AtomicBool::new(false);
static PATH_OVERRIDE: Mutex<Option<PathBuf>> = Mutex::new(None);
static SESSION_TOKEN: OnceLock<String> = OnceLock::new();
static HANDLER_SLOTS: OnceLock<Arc<HandlerSemaphore>> = OnceLock::new();

pub fn port() -> u16 {
    *PORT.lock().expect("log port mutex")
}

/// Per-session random token (256 bits, hex) guarding GET /config.
/// Baked into the inject via `AppConfig::to_inject_json` (`logToken`) and
/// required back as `x-cm-token` (or `?token=`) on live config fetches.
///
/// Entropy source: std seeds each thread's `RandomState` keys from the OS
/// CSPRNG, so four fresh threads give four independent 64-bit draws. This
/// avoids adding a direct rand/getrandom dependency (already vendored in
/// the lock file, but not reachable without a Cargo.toml change).
pub fn session_token() -> &'static str {
    SESSION_TOKEN.get_or_init(|| {
        use std::hash::{BuildHasher, Hasher};
        let mut handles = Vec::new();
        for i in 0..4u64 {
            handles.push(thread::spawn(move || {
                let mut h = std::collections::hash_map::RandomState::new().build_hasher();
                h.write_u64(i);
                h.finish()
            }));
        }
        let mut out = String::with_capacity(64);
        for (i, h) in handles.into_iter().enumerate() {
            let v = h.join().unwrap_or_else(|_| {
                // Degraded fallback: mix wall-clock nanos into a fresh hash.
                let mut hh = std::collections::hash_map::RandomState::new().build_hasher();
                hh.write_u64(i as u64);
                hh.write_u128(
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_nanos())
                        .unwrap_or(0),
                );
                hh.finish()
            });
            out.push_str(&format!("{v:016x}"));
        }
        out
    })
}

/// Only Cursor's own workbench renderer may read responses cross-origin.
/// Extension-host / Node fetches send no Origin header at all. Everything
/// else — http/https websites, and `null` (forgeable via sandboxed iframes)
/// — is denied. Shared with the :8117 CORS proxy.
pub(crate) fn origin_allowed(origin: Option<&str>) -> bool {
    match origin {
        None => true,
        Some(o) => o == "vscode-file://vscode-app",
    }
}

pub(crate) fn request_origin(request: &tiny_http::Request) -> Option<String> {
    request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Origin"))
        .map(|h| h.value.as_str().to_string())
}

#[cfg(test)]
pub fn set_log_path_override(path: PathBuf) {
    *PATH_OVERRIDE.lock().expect("log path mutex") = Some(path);
}

fn log_path() -> PathBuf {
    if let Some(path) = PATH_OVERRIDE.lock().expect("log path mutex").clone() {
        return path;
    }
    config::log_file_path().unwrap_or_default()
}

/// CORS for the log/config server: echo only allowlisted Origins, never `*`.
/// `Access-Control-Allow-Private-Network` mirrors the :8117 proxy policy:
/// granted only on PREFLIGHTS from allowlisted origins that request it
/// (Chromium PNA for vscode-file://vscode-app → loopback). Actual responses
/// never carry it, and websites must not be able to reach loopback config.
fn cors_headers(origin: Option<&str>, pna: bool) -> Vec<Header> {
    let mut v = vec![
        Header::from_bytes(&b"Access-Control-Allow-Methods"[..], &b"GET, POST, OPTIONS"[..]).unwrap(),
        Header::from_bytes(
            &b"Access-Control-Allow-Headers"[..],
            &b"content-type, x-cm-token"[..],
        )
        .unwrap(),
        Header::from_bytes(&b"Connection"[..], &b"close"[..]).unwrap(),
    ];
    if let Some(o) = origin {
        if origin_allowed(Some(o)) {
            if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Origin"[..], o.as_bytes()) {
                v.push(h);
            }
            v.push(Header::from_bytes(&b"Vary"[..], &b"Origin"[..]).unwrap());
            if pna {
                v.push(
                    Header::from_bytes(
                        &b"Access-Control-Allow-Private-Network"[..],
                        &b"true"[..],
                    )
                    .unwrap(),
                );
            }
        }
    }
    v
}

fn respond(request: tiny_http::Request, status: u16, origin: Option<&str>) {
    let mut res = Response::empty(StatusCode(status));
    for h in cors_headers(origin, false) {
        res = res.with_header(h);
    }
    let _ = request.respond(res);
}

fn append_log(body: &str) {
    let body = body.trim();
    if body.is_empty() {
        return;
    }
    let path = log_path();
    if path.as_os_str().is_empty() {
        eprintln!("[Gateway] log path unresolved; dropping runtime log");
        return;
    }
    if let Some(parent) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            eprintln!("[Gateway] log dir create failed: {e}");
            return;
        }
    }
    append_log_to(&path, body);
}

/// Append one line with a per-file size cap (files rotate daily). Once the
/// cap would be crossed, a single notice line is written — padded with
/// spaces so the file lands at cap+1 bytes and every later append hits the
/// `size >= cap` fast path. The notice is therefore never repeated.
/// Serialized across handler threads so the size check → write sequence
/// cannot interleave (duplicate or skipped cap notice).
fn append_log_to(path: &std::path::Path, body: &str) {
    static APPEND_LOCK: Mutex<()> = Mutex::new(());
    let _guard = APPEND_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut file = match std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        Ok(f) => f,
        Err(e) => {
            eprintln!("[Gateway] log open failed: {e} ({})", path.display());
            return;
        }
    };
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    if size >= MAX_LOG_FILE_BYTES {
        return;
    }
    let line_len = body.len() as u64 + 1;
    if size + line_len > MAX_LOG_FILE_BYTES {
        let notice_len = LOG_CAP_NOTICE.len() as u64 + 1;
        let pad = (MAX_LOG_FILE_BYTES + 1).saturating_sub(size + notice_len);
        if let Err(e) = writeln!(file, "{LOG_CAP_NOTICE}{:width$}", "", width = pad as usize) {
            eprintln!("[Gateway] log write failed: {e}");
        }
        return;
    }
    if let Err(e) = writeln!(file, "{body}") {
        eprintln!("[Gateway] log write failed: {e}");
    }
}

fn request_path(request: &tiny_http::Request) -> &str {
    request.url().split('?').next().unwrap_or("/")
}

/// `redact` = tokenless caller (e.g. an already-patched Cursor still running
/// an old inject without `logToken`). Serve the config WITHOUT secrets so
/// the old runtime degrades gracefully: `apiKey` / `extraHeaders` / `logToken`
/// are omitted entirely (not emptied) — the runtime's applyLiveCfg skips
/// undefined keys, so it keeps its baked API key and keeps working.
fn live_config_json(redact: bool) -> String {
    let mut cfg = config::load_config().unwrap_or_default();
    if let Ok(px) = config::load_proxy() {
        if let Some((origin, rewritten)) = crate::proxy::cors_proxy_rewrite(&cfg.base_url, px.port) {
            let _ = crate::proxy::ensure_running(origin, px.port);
            cfg.base_url = rewritten;
        }
    }
    let json = cfg.to_inject_json(port()).unwrap_or_else(|_| "{}".into());
    if !redact {
        return json;
    }
    match serde_json::from_str::<serde_json::Value>(&json) {
        Ok(mut v) => {
            if let Some(obj) = v.as_object_mut() {
                obj.remove("apiKey");
                obj.remove("extraHeaders");
                obj.remove("logToken");
            }
            v.to_string()
        }
        Err(_) => "{}".into(),
    }
}

fn respond_json(request: tiny_http::Request, body: String, origin: Option<&str>) {
    let mut res = Response::from_string(body).with_status_code(StatusCode(200));
    if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]) {
        res = res.with_header(h);
    }
    for h in cors_headers(origin, false) {
        res = res.with_header(h);
    }
    let _ = request.respond(res);
}

fn request_token(request: &tiny_http::Request) -> Option<String> {
    if let Some(h) = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("x-cm-token"))
    {
        return Some(h.value.as_str().to_string());
    }
    let url = request.url();
    let query = url.split_once('?').map(|(_, q)| q).unwrap_or("");
    for pair in query.split('&') {
        if let Some(v) = pair.strip_prefix("token=") {
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn handle(mut request: tiny_http::Request) {
    let origin = request_origin(&request);
    // Cross-origin websites (and sandboxed `null` origins) get nothing.
    if !origin_allowed(origin.as_deref()) {
        respond(request, 403, None);
        return;
    }
    if request.method() == &Method::Options {
        // PNA approval on the preflight only, and only for an allowlisted
        // Origin that explicitly requests it (same gating as the proxy).
        let wants_pna = request.headers().iter().any(|h| {
            h.field.equiv("Access-Control-Request-Private-Network") && h.value.as_str() == "true"
        });
        let mut res = Response::empty(StatusCode(204));
        for h in cors_headers(origin.as_deref(), wants_pna && origin.is_some()) {
            res = res.with_header(h);
        }
        let _ = request.respond(res);
        return;
    }
    let path = request_path(&request);
    if request.method() == &Method::Get && (path == "/config" || path == "/config/") {
        match request_token(&request) {
            Some(t) if t == session_token() => {
                respond_json(request, live_config_json(false), origin.as_deref());
            }
            // A wrong token is an active probe, not an old inject: reject.
            Some(_) => respond(request, 403, origin.as_deref()),
            // Tokenless: graceful degradation for pre-1.6.18 injects.
            None => respond_json(request, live_config_json(true), origin.as_deref()),
        }
        return;
    }
    if request.method() != &Method::Post {
        respond(request, 204, origin.as_deref());
        return;
    }
    // Log append stays open (no token required): old injects must keep
    // logging, and log lines carry no secrets. CORS above still applies.
    let body = match read_capped_body(&mut request, MAX_LOG_BODY_BYTES) {
        Ok(b) => b,
        Err(_) => {
            respond(request, 413, origin.as_deref());
            return;
        }
    };
    if let Ok(text) = std::str::from_utf8(&body) {
        append_log(text);
    }
    respond(request, 200, origin.as_deref());
}

/// Bind on this thread so `port()` is non-zero before Start can inject config.
pub fn start() {
    if RUNNING.swap(true, Ordering::SeqCst) {
        // Another thread is already binding; wait until the port is
        // published so callers never see port 0 from a successful start.
        for _ in 0..200 {
            if port() != 0 {
                return;
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
        return;
    }
    let server = match Server::http("127.0.0.1:0") {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[Gateway] log server bind failed: {e}");
            RUNNING.store(false, Ordering::SeqCst);
            return;
        }
    };
    let port = server
        .server_addr()
        .to_ip()
        .map(|addr| addr.port())
        .unwrap_or(0);
    *PORT.lock().expect("log port mutex") = port;
    eprintln!("[Gateway] log server listening on 127.0.0.1:{port}");
    let sem = HANDLER_SLOTS
        .get_or_init(|| Arc::new(HandlerSemaphore::new(MAX_CONCURRENT_HANDLERS)))
        .clone();
    thread::spawn(move || {
        serve_bounded(server, sem, None, handle);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;

    /// Tests that swap PATH_OVERRIDE must not run concurrently.
    static PATH_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn wait_file(path: &std::path::Path, needle: &str) -> String {
        for _ in 0..50 {
            if let Ok(text) = std::fs::read_to_string(path) {
                if text.contains(needle) {
                    return text;
                }
            }
            thread::sleep(Duration::from_millis(20));
        }
        std::fs::read_to_string(path).unwrap_or_default()
    }

    #[test]
    fn start_publishes_port_and_writes_post_body() {
        let _guard = PATH_TEST_LOCK.lock().unwrap();
        start();
        let port = port();
        assert_ne!(port, 0, "log server must publish its port before returning");

        let dir = std::env::temp_dir().join(format!("ccm-log-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("runtime.log");
        let _ = std::fs::remove_file(&path);
        set_log_path_override(path.clone());

        let body = "2026-09-08T00:00:00.000Z [CustomModels] runtime active";
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(
            stream,
            "POST /log HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        stream.flush().unwrap();
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut buf = [0u8; 256];
        let _ = stream.read(&mut buf);

        let text = wait_file(&path, "runtime active");
        let _ = std::fs::remove_file(&path);
        assert!(
            text.contains("runtime active"),
            "expected log file to contain POST body, got {text:?}"
        );

        let mut cfg_stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(
            cfg_stream,
            "GET /config HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        cfg_stream.flush().unwrap();
        let _ = cfg_stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut cfg_buf = Vec::new();
        let _ = cfg_stream.read_to_end(&mut cfg_buf);
        let cfg_raw = String::from_utf8_lossy(&cfg_buf);
        let cfg_body = cfg_raw.split("\r\n\r\n").nth(1).unwrap_or("");
        assert!(
            cfg_body.contains("\"logPort\"") && cfg_body.contains("\"baseUrl\""),
            "GET /config body: {cfg_body:?}"
        );
        // Tokenless callers must never see secrets (old injects degrade).
        assert!(
            !cfg_body.contains("\"apiKey\"")
                && !cfg_body.contains("\"extraHeaders\"")
                && !cfg_body.contains("\"logToken\""),
            "tokenless /config leaked secrets: {cfg_body:?}"
        );
        assert!(
            !cfg_raw.to_ascii_lowercase().contains("access-control-allow-origin: *"),
            "wildcard CORS must be gone: {cfg_raw:?}"
        );
        assert!(
            !cfg_raw
                .to_ascii_lowercase()
                .contains("access-control-allow-private-network"),
            "PNA header must be gone from log server: {cfg_raw:?}"
        );
    }

    fn raw_get(port: u16, extra_headers: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(
            stream,
            "GET /config HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n{extra_headers}\r\n"
        )
        .unwrap();
        stream.flush().unwrap();
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    }

    #[test]
    fn config_token_auth_and_origin_policy() {
        start();
        let port = port();
        let token = session_token();
        assert_eq!(token.len(), 64, "token must be 64 hex chars");
        assert!(token.chars().all(|c| c.is_ascii_hexdigit()));

        // Valid token (header) → full config incl. apiKey + logToken.
        let ok = raw_get(port, &format!("x-cm-token: {token}\r\n"));
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok:?}");
        let body = ok.split("\r\n\r\n").nth(1).unwrap_or("");
        assert!(
            body.contains("\"apiKey\"") && body.contains(&format!("\"logToken\":\"{token}\"")),
            "authenticated /config body: {body:?}"
        );

        // Valid token (query param) works too.
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(
            stream,
            "GET /config?token={token} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        stream.flush().unwrap();
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf);
        let qraw = String::from_utf8_lossy(&buf);
        assert!(
            qraw.contains("\"apiKey\""),
            "query-token /config must be full: {qraw:?}"
        );

        // Wrong token → 403, no secrets.
        let bad = raw_get(port, "x-cm-token: not-the-token\r\n");
        assert!(bad.starts_with("HTTP/1.1 403"), "{bad:?}");
        assert!(!bad.contains("\"apiKey\""));

        // Website Origin → 403 even with the right token, and no ACAO echo.
        let evil = raw_get(
            port,
            &format!("Origin: https://evil.example\r\nx-cm-token: {token}\r\n"),
        );
        assert!(evil.starts_with("HTTP/1.1 403"), "{evil:?}");
        assert!(!evil.to_ascii_lowercase().contains("access-control-allow-origin"));

        // `null` origin (sandboxed iframe) is not trusted either.
        let null_origin = raw_get(port, "Origin: null\r\n");
        assert!(null_origin.starts_with("HTTP/1.1 403"), "{null_origin:?}");

        // Cursor renderer origin is echoed back, never `*`.
        let cursor = raw_get(port, "Origin: vscode-file://vscode-app\r\n");
        assert!(cursor.starts_with("HTTP/1.1 200"), "{cursor:?}");
        assert!(
            cursor
                .to_ascii_lowercase()
                .contains("access-control-allow-origin: vscode-file://vscode-app"),
            "{cursor:?}"
        );
    }

    #[test]
    fn pna_grant_is_preflight_only_and_origin_gated() {
        // Mirrors the proxy's cors_headers PNA gating tests.
        let header_names = |hs: &[Header]| -> Vec<String> {
            hs.iter()
                .map(|h| format!("{}: {}", h.field.as_str(), h.value.as_str()))
                .collect()
        };
        // Renderer preflight with PNA request → echo origin + PNA.
        let hs = header_names(&cors_headers(Some("vscode-file://vscode-app"), true));
        assert!(hs.iter().any(|h| h == "Access-Control-Allow-Origin: vscode-file://vscode-app"));
        assert!(hs.iter().any(|h| h == "Access-Control-Allow-Private-Network: true"));
        // Actual responses never carry PNA.
        let hs = header_names(&cors_headers(Some("vscode-file://vscode-app"), false));
        assert!(!hs.iter().any(|h| h.starts_with("Access-Control-Allow-Private-Network")));
        // No Origin → no ACAO at all, never `*`, no PNA.
        let hs = header_names(&cors_headers(None, true));
        assert!(!hs.iter().any(|h| h.starts_with("Access-Control-Allow-Origin")));
        assert!(!hs.iter().any(|h| h.starts_with("Access-Control-Allow-Private-Network")));
        // Disallowed origin → no ACAO, no PNA.
        let hs = header_names(&cors_headers(Some("https://evil.example"), true));
        assert!(!hs.iter().any(|h| h.starts_with("Access-Control-Allow-Origin")));
        assert!(!hs.iter().any(|h| h.starts_with("Access-Control-Allow-Private-Network")));
    }

    #[test]
    fn preflight_pna_over_the_wire_and_actual_responses_stay_clean() {
        start();
        let port = port();
        let raw = |req: String| -> String {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream.write_all(req.as_bytes()).unwrap();
            stream.flush().unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = Vec::new();
            let _ = stream.read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).into_owned()
        };

        // Cursor renderer preflight requesting PNA → 204 + PNA approval.
        let cursor = raw(format!(
            "OPTIONS /config HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: vscode-file://vscode-app\r\nAccess-Control-Request-Method: GET\r\nAccess-Control-Request-Headers: x-cm-token\r\nAccess-Control-Request-Private-Network: true\r\nConnection: close\r\n\r\n"
        ));
        assert!(cursor.starts_with("HTTP/1.1 204"), "{cursor:?}");
        let lower = cursor.to_ascii_lowercase();
        assert!(lower.contains("access-control-allow-origin: vscode-file://vscode-app"), "{cursor:?}");
        assert!(lower.contains("access-control-allow-private-network: true"), "{cursor:?}");
        assert!(lower.contains("access-control-allow-headers: content-type, x-cm-token"), "{cursor:?}");

        // Same preflight WITHOUT the PNA request header → no PNA grant.
        let no_pna = raw(format!(
            "OPTIONS /config HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: vscode-file://vscode-app\r\nAccess-Control-Request-Method: GET\r\nConnection: close\r\n\r\n"
        ));
        assert!(no_pna.starts_with("HTTP/1.1 204"), "{no_pna:?}");
        assert!(!no_pna.to_ascii_lowercase().contains("access-control-allow-private-network"), "{no_pna:?}");

        // Website preflight → 403, no CORS grant, no PNA.
        let evil = raw(format!(
            "OPTIONS /config HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nAccess-Control-Request-Method: GET\r\nAccess-Control-Request-Private-Network: true\r\nConnection: close\r\n\r\n"
        ));
        assert!(evil.starts_with("HTTP/1.1 403"), "{evil:?}");
        let lower = evil.to_ascii_lowercase();
        assert!(!lower.contains("access-control-allow-origin"), "{evil:?}");
        assert!(!lower.contains("access-control-allow-private-network"), "{evil:?}");

        // Actual GET /config from the renderer never carries PNA, even if
        // the request itself asks for it.
        let actual = raw(format!(
            "GET /config HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: vscode-file://vscode-app\r\nAccess-Control-Request-Private-Network: true\r\nConnection: close\r\n\r\n"
        ));
        assert!(actual.starts_with("HTTP/1.1 200"), "{actual:?}");
        assert!(!actual.to_ascii_lowercase().contains("access-control-allow-private-network"), "{actual:?}");
    }

    #[test]
    fn post_body_over_cap_gets_413_small_post_still_logs() {
        let _guard = PATH_TEST_LOCK.lock().unwrap();
        start();
        let port = port();

        let post = |declared: u64, body: &str| -> String {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(
                stream,
                "POST /log HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {declared}\r\nConnection: close\r\n\r\n{body}"
            )
            .unwrap();
            stream.flush().unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = Vec::new();
            let _ = stream.read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).into_owned()
        };

        // Declared body over 1 MiB → 413, nothing appended.
        let over = post(MAX_LOG_BODY_BYTES + 1, "");
        assert!(over.starts_with("HTTP/1.1 413"), "{over:?}");

        // A normal small POST still logs and gets 200.
        let dir = std::env::temp_dir().join(format!("ccm-log-413-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("runtime.log");
        let _ = std::fs::remove_file(&path);
        set_log_path_override(path.clone());
        let ok = post(13, "cap test line");
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok:?}");
        let text = wait_file(&path, "cap test line");
        assert!(text.contains("cap test line"), "{text:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn log_size_cap_writes_one_notice_then_drops() {
        // Direct append_log_to on a temp file: no server, no override, fully
        // deterministic.
        let dir = std::env::temp_dir().join(format!("ccm-logcap-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("runtime.log");
        let filler = vec![b'x'; (MAX_LOG_FILE_BYTES - 100) as usize];
        std::fs::write(&path, &filler).unwrap();

        // A line that still fits is appended.
        append_log_to(&path, "line that still fits");
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("line that still fits"));

        // Crossing the cap writes the one-time notice, not the body.
        append_log_to(&path, &"y".repeat(200));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("size cap reached"), "notice missing");
        assert!(!text.contains("yy"), "oversized body must be dropped");
        let size = std::fs::metadata(&path).unwrap().len();
        assert!(size >= MAX_LOG_FILE_BYTES, "notice must push file to the cap: {size}");

        // Every later append is dropped; the notice is never repeated.
        append_log_to(&path, "dropped line");
        append_log_to(&path, &"z".repeat(5000));
        assert_eq!(std::fs::metadata(&path).unwrap().len(), size);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("dropped line"));
        assert_eq!(text.matches("size cap reached").count(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
