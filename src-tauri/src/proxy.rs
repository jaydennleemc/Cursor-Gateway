use crate::error::{AppError, Result};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use tiny_http::{Header, Method, Response, Server, StatusCode};

/// LLM payloads (long conversations, tool schemas) can be large; 64 MiB is
/// far above any real request but stops unbounded memory growth.
const MAX_BODY_BYTES: u64 = 64 * 1024 * 1024;
/// Saturation policy: when all handler slots are busy the accept loop keeps
/// running and immediately answers 503 (never queues unbounded threads).
const MAX_CONCURRENT_HANDLERS: usize = 32;

static HANDLER_SLOTS: OnceLock<Arc<HandlerSemaphore>> = OnceLock::new();

/// Counting semaphore (Mutex-guarded slots) bounding concurrent handler
/// threads without new dependencies. Shared shape with the log server.
pub(crate) struct HandlerSemaphore {
    state: Mutex<usize>,
    permits: usize,
}

/// RAII slot: releasing happens on Drop even if the handler panics.
pub(crate) struct Permit(Arc<HandlerSemaphore>);

impl Drop for Permit {
    fn drop(&mut self) {
        let mut n = self.0.state.lock().expect("handler semaphore");
        *n -= 1;
    }
}

impl HandlerSemaphore {
    pub(crate) fn new(permits: usize) -> Self {
        Self {
            state: Mutex::new(0),
            permits,
        }
    }

    pub(crate) fn try_acquire(self: &Arc<Self>) -> Option<Permit> {
        let mut n = self.state.lock().expect("handler semaphore");
        if *n >= self.permits {
            return None;
        }
        *n += 1;
        Some(Permit(self.clone()))
    }

    #[cfg(test)]
    fn active(&self) -> usize {
        *self.state.lock().expect("handler semaphore")
    }
}

/// Accept loop with bounded handler concurrency: one thread per request (an
/// SSE stream must not block the next preflight), but at most `sem.permits`
/// at once. Over the cap → immediate 503; the connection is closed cleanly.
/// `stop` (proxy shutdown) answers 503 and exits the loop so `stop()` can
/// join the accept thread.
pub(crate) fn serve_bounded<F>(
    server: Server,
    sem: Arc<HandlerSemaphore>,
    stop: Option<Arc<AtomicBool>>,
    handle: F,
) where
    F: Fn(tiny_http::Request) + Send + Sync + 'static,
{
    let handle = Arc::new(handle);
    for request in server.incoming_requests() {
        if stop.as_ref().is_some_and(|s| s.load(Ordering::SeqCst)) {
            let _ = request.respond(Response::empty(503));
            break;
        }
        let Some(permit) = sem.try_acquire() else {
            let _ = request.respond(Response::from_string("too many concurrent requests").with_status_code(503));
            continue;
        };
        let handle = handle.clone();
        thread::spawn(move || {
            let _permit = permit;
            handle(request);
        });
    }
}

/// Read a request body with a hard cap. Declared Content-Length over the cap
/// is rejected up front; chunked/lying bodies are cut by `Read::take` — one
/// extra byte is read to detect overflow. The caller answers 413 and drops
/// the request, which closes the connection.
pub(crate) fn read_capped_body(
    request: &mut tiny_http::Request,
    cap: u64,
) -> std::io::Result<Vec<u8>> {
    let declared = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Content-Length"))
        .and_then(|h| h.value.as_str().parse::<u64>().ok());
    if declared.is_some_and(|len| len > cap) {
        return Err(std::io::Error::other("body too large"));
    }
    let mut body = Vec::new();
    let reader: &mut dyn std::io::Read = request.as_reader();
    let mut limited = std::io::Read::take(reader, cap + 1);
    std::io::Read::read_to_end(&mut limited, &mut body)?;
    if body.len() as u64 > cap {
        return Err(std::io::Error::other("body too large"));
    }
    Ok(body)
}

const NO_CORS_HOSTS: &[&str] = &[
    "open.bigmodel.cn",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "api.minimax.io",
];

/// Rewrite a base URL through the local CORS proxy when the origin cannot
/// satisfy a Chromium preflight (loopback http, or known hosts like GLM).
/// Returns `(upstream_origin, rewritten_base_url)`.
pub fn cors_proxy_rewrite(base_url: &str, proxy_port: u16) -> Option<(String, String)> {
    let parsed = reqwest::Url::parse(base_url.trim()).ok()?;
    let host = parsed.host_str()?;
    if host == "127.0.0.1" && parsed.port() == Some(proxy_port) {
        return None;
    }
    let loopback = matches!(host, "127.0.0.1" | "localhost" | "0.0.0.0" | "::1");
    if loopback && parsed.scheme() != "http" {
        return None;
    }
    if !loopback && !NO_CORS_HOSTS.contains(&host) {
        return None;
    }
    let origin_port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    let origin = format!("{}://{host}{origin_port}", parsed.scheme());
    let path = parsed.path().trim_end_matches('/');
    let query = parsed
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let rewritten = format!("http://127.0.0.1:{proxy_port}{path}{query}");
    Some((origin, rewritten))
}

pub struct ProxyStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub upstream: Option<String>,
}

struct RunningProxy {
    stop: std::sync::Arc<AtomicBool>,
    thread: thread::JoinHandle<()>,
    port: u16,
    upstream: String,
}

static PROXY: Mutex<Option<RunningProxy>> = Mutex::new(None);

pub fn status() -> ProxyStatus {
    let guard = PROXY.lock().expect("proxy mutex");
    match guard.as_ref() {
        Some(p) => ProxyStatus {
            running: true,
            port: Some(p.port),
            upstream: Some(p.upstream.clone()),
        },
        None => ProxyStatus {
            running: false,
            port: None,
            upstream: None,
        },
    }
}

pub fn ensure_running(upstream: String, port: u16) -> Result<()> {
    let upstream = upstream.trim().trim_end_matches('/').to_string();
    {
        let guard = PROXY.lock().expect("proxy mutex");
        if let Some(running) = guard.as_ref() {
            if running.port == port && running.upstream == upstream {
                return Ok(());
            }
        }
    }
    let _ = stop();
    start(upstream, port)
}

pub fn start(upstream: String, port: u16) -> Result<()> {
    let mut guard = PROXY.lock().expect("proxy mutex");
    if guard.is_some() {
        return Err(AppError::msg("CORS proxy is already running"));
    }
    if !(1..=65535).contains(&port) {
        return Err(AppError::msg("Invalid port"));
    }
    let upstream = upstream.trim().trim_end_matches('/').to_string();
    if !(upstream.starts_with("http://") || upstream.starts_with("https://")) {
        return Err(AppError::msg("Upstream URL must start with http:// or https://"));
    }

    let stop = std::sync::Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let upstream_thread = upstream.clone();
    let (tx, rx) = mpsc::channel();

    let thread = thread::spawn(move || {
        let addr = format!("127.0.0.1:{port}");
        match Server::http(&addr) {
            Ok(server) => {
                let _ = tx.send(Ok(()));
                run_loop(server, &upstream_thread, stop_thread);
            }
            Err(e) => {
                let _ = tx.send(Err(e.to_string()));
            }
        }
    });

    match rx.recv_timeout(Duration::from_secs(2)) {
        Ok(Ok(())) => {
            *guard = Some(RunningProxy {
                stop,
                thread,
                port,
                upstream,
            });
            Ok(())
        }
        Ok(Err(e)) => Err(AppError::msg(format!("Could not listen on 127.0.0.1:{port}: {e}"))),
        Err(_) => Err(AppError::msg("Proxy start timed out")),
    }
}

pub fn stop() -> Result<()> {
    let mut guard = PROXY.lock().expect("proxy mutex");
    let Some(running) = guard.take() else {
        return Err(AppError::msg("Proxy is not running"));
    };
    running.stop.store(true, Ordering::SeqCst);
    let _ = std::net::TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], running.port)),
        Duration::from_millis(300),
    );
    let _ = running.thread.join();
    Ok(())
}

fn http_client() -> std::result::Result<reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c.clone());
    }
    let built = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(300))
        .pool_max_idle_per_host(8)
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;
    Ok(CLIENT.get_or_init(|| built).clone())
}

fn run_loop(server: Server, upstream: &str, stop: std::sync::Arc<AtomicBool>) {
    let sem = HANDLER_SLOTS
        .get_or_init(|| Arc::new(HandlerSemaphore::new(MAX_CONCURRENT_HANDLERS)))
        .clone();
    let upstream = upstream.to_string();
    serve_bounded(server, sem, Some(stop), move |request| {
        handle(request, &upstream);
    });
}

/// CORS for the proxy: never `*`. Only Cursor's own renderer origin is
/// echoed back; extension-host fetches carry no Origin and need no CORS
/// headers at all. `Access-Control-Allow-Private-Network` is granted only
/// on preflights from allowlisted origins — never to websites.
fn cors_headers(origin: Option<&str>, pna: bool) -> Vec<Header> {
    let mut v = vec![
        Header::from_bytes(
            &b"Access-Control-Allow-Methods"[..],
            &b"GET, POST, OPTIONS, PUT, PATCH, DELETE"[..],
        )
        .unwrap(),
        Header::from_bytes(&b"Access-Control-Max-Age"[..], &b"86400"[..]).unwrap(),
    ];
    if let Some(o) = origin {
        if crate::log_server::origin_allowed(Some(o)) {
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

fn handle(mut request: tiny_http::Request, upstream: &str) {
    let origin = crate::log_server::request_origin(&request);
    // Deny cross-origin website traffic before anything is forwarded.
    if !crate::log_server::origin_allowed(origin.as_deref()) {
        let _ = request.respond(Response::empty(403));
        return;
    }
    if request.method() == &Method::Options {
        let wants_pna = request.headers().iter().any(|h| {
            h.field.equiv("Access-Control-Request-Private-Network") && h.value.as_str() == "true"
        });
        let mut res = Response::empty(204);
        for h in cors_headers(origin.as_deref(), wants_pna && origin.is_some()) {
            res = res.with_header(h);
        }
        // Echo the requested headers (runtime sends content-type /
        // authorization / user extraHeaders); fall back to the common pair.
        let requested = request
            .headers()
            .iter()
            .find(|h| h.field.equiv("Access-Control-Request-Headers"))
            .map(|h| h.value.as_str().to_string())
            .unwrap_or_else(|| "content-type, authorization".to_string());
        if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Headers"[..], requested.as_bytes())
        {
            res = res.with_header(h);
        }
        let _ = request.respond(res);
        return;
    }

    let method = request.method().to_string();
    let url_path = request.url().to_string();
    let incoming_headers: Vec<(String, String)> = request
        .headers()
        .iter()
        .map(|h| (h.field.as_str().to_string(), h.value.as_str().to_string()))
        .collect();

    let body = match read_capped_body(&mut request, MAX_BODY_BYTES) {
        Ok(b) => b,
        Err(_) => {
            let mut res = Response::from_string("request body too large").with_status_code(413);
            for h in cors_headers(origin.as_deref(), false) {
                res = res.with_header(h);
            }
            let _ = request.respond(res);
            return;
        }
    };

    match forward(upstream, &method, &url_path, &incoming_headers, body) {
        Ok((status, headers, resp)) => {
            let mut all_headers = headers;
            all_headers.extend(cors_headers(origin.as_deref(), false));
            let res = Response::new(StatusCode(status), all_headers, resp, None, None);
            let _ = request.respond(res);
        }
        Err(e) => {
            let mut res = Response::from_string(format!("proxy error: {e}")).with_status_code(502);
            for h in cors_headers(origin.as_deref(), false) {
                res = res.with_header(h);
            }
            let _ = request.respond(res);
        }
    }
}

fn forward(
    upstream: &str,
    method: &str,
    url_path: &str,
    headers: &[(String, String)],
    body: Vec<u8>,
) -> std::result::Result<(u16, Vec<Header>, reqwest::blocking::Response), String> {
    let target = format!("{upstream}{url_path}");
    let client = http_client()?;
    let mut builder = client.request(
        reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?,
        &target,
    );
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "origin" | "referer" | "connection" | "content-length" | "transfer-encoding"
        ) {
            continue;
        }
        builder = builder.header(name, value);
    }
    if let Ok(url) = reqwest::Url::parse(&target) {
        if let Some(host) = url.host_str() {
            let host = if let Some(port) = url.port() {
                format!("{host}:{port}")
            } else {
                host.to_string()
            };
            builder = builder.header("host", host);
        }
    }
    if !body.is_empty() {
        builder = builder.body(body);
    }
    let resp = builder.send().map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let mut out_headers = Vec::new();
    for (name, value) in resp.headers().iter() {
        let lower = name.as_str().to_ascii_lowercase();
        // Strip upstream CORS grants entirely — the proxy decides its own
        // policy above; an upstream `*` must never leak through.
        if lower == "connection"
            || lower == "transfer-encoding"
            || lower.starts_with("access-control-")
        {
            continue;
        }
        if let Ok(h) = Header::from_bytes(name.as_str().as_bytes(), value.as_bytes()) {
            out_headers.push(h);
        }
    }
    Ok((status, out_headers, resp))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_loopback_v1() {
        let (origin, rewritten) =
            cors_proxy_rewrite("http://127.0.0.1:6446/v1", 8117).expect("rewrite");
        assert_eq!(origin, "http://127.0.0.1:6446");
        assert_eq!(rewritten, "http://127.0.0.1:8117/v1");
    }

    #[test]
    fn rewrites_glm_https_origin() {
        let (origin, rewritten) =
            cors_proxy_rewrite("https://open.bigmodel.cn/api/paas/v4", 8117).expect("rewrite");
        assert_eq!(origin, "https://open.bigmodel.cn");
        assert_eq!(rewritten, "http://127.0.0.1:8117/api/paas/v4");
    }

    #[test]
    fn ignores_https_and_already_proxied() {
        assert!(cors_proxy_rewrite("https://api.deepseek.com/v1", 8117).is_none());
        assert!(cors_proxy_rewrite("https://api.openai.com/v1", 8117).is_none());
        assert!(cors_proxy_rewrite("http://127.0.0.1:8117/v1", 8117).is_none());
        assert!(cors_proxy_rewrite("https://api.x.ai/v1", 8117).is_none());
        assert!(cors_proxy_rewrite("https://openrouter.ai/api/v1", 8117).is_none());
    }

    #[test]
    fn rewrites_known_no_cors_hosts() {
        let (origin, rewritten) =
            cors_proxy_rewrite("https://api.anthropic.com/v1", 8117).expect("rewrite");
        assert_eq!(origin, "https://api.anthropic.com");
        assert_eq!(rewritten, "http://127.0.0.1:8117/v1");

        let (origin, rewritten) = cors_proxy_rewrite(
            "https://generativelanguage.googleapis.com/v1beta/openai",
            8117,
        )
        .expect("rewrite");
        assert_eq!(origin, "https://generativelanguage.googleapis.com");
        assert_eq!(rewritten, "http://127.0.0.1:8117/v1beta/openai");

        let (origin, rewritten) =
            cors_proxy_rewrite("https://api.minimax.io/v1", 8117).expect("rewrite");
        assert_eq!(origin, "https://api.minimax.io");
        assert_eq!(rewritten, "http://127.0.0.1:8117/v1");
    }

    #[test]
    fn origin_policy_and_cors_headers() {
        // No Origin (extension host / Node fetch) and Cursor's renderer pass.
        assert!(crate::log_server::origin_allowed(None));
        assert!(crate::log_server::origin_allowed(Some("vscode-file://vscode-app")));
        // Websites and sandboxed-iframe `null` are denied.
        assert!(!crate::log_server::origin_allowed(Some("https://evil.example")));
        assert!(!crate::log_server::origin_allowed(Some("http://127.0.0.1:5173")));
        assert!(!crate::log_server::origin_allowed(Some("null")));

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
        // No Origin → no ACAO at all, never `*`.
        let hs = header_names(&cors_headers(None, true));
        assert!(!hs.iter().any(|h| h.starts_with("Access-Control-Allow-Origin")));
        // Disallowed origin → no ACAO, no PNA.
        let hs = header_names(&cors_headers(Some("https://evil.example"), true));
        assert!(!hs.iter().any(|h| h.starts_with("Access-Control-Allow-Origin")));
        assert!(!hs.iter().any(|h| h.starts_with("Access-Control-Allow-Private-Network")));
    }

    #[test]
    fn server_rejects_website_origin_and_serves_cursor_preflight() {
        use std::io::{Read, Write};
        // Local server + handle() directly: no global PROXY state, so this
        // cannot race with log_server tests calling ensure_running().
        // Upstream is a dead port: only preflight / reject paths run here.
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        thread::spawn(move || {
            for request in server.incoming_requests() {
                handle(request, "http://127.0.0.1:9");
            }
        });

        let raw_request = |req: String| -> String {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream.write_all(req.as_bytes()).unwrap();
            stream.flush().unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = Vec::new();
            let _ = stream.read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).into_owned()
        };

        // Website preflight → 403, no CORS grant, no PNA.
        let evil = raw_request(format!(
            "OPTIONS /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Private-Network: true\r\nConnection: close\r\n\r\n"
        ));
        assert!(evil.starts_with("HTTP/1.1 403"), "{evil:?}");
        let lower = evil.to_ascii_lowercase();
        assert!(!lower.contains("access-control-allow-origin"), "{evil:?}");
        assert!(!lower.contains("access-control-allow-private-network"), "{evil:?}");

        // Website POST is rejected before forwarding.
        let evil_post = raw_request(format!(
            "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ));
        assert!(evil_post.starts_with("HTTP/1.1 403"), "{evil_post:?}");

        // Cursor renderer preflight → 204 + echoed origin + PNA approval.
        let cursor = raw_request(format!(
            "OPTIONS /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: vscode-file://vscode-app\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: content-type, authorization\r\nAccess-Control-Request-Private-Network: true\r\nConnection: close\r\n\r\n"
        ));
        assert!(cursor.starts_with("HTTP/1.1 204"), "{cursor:?}");
        let lower = cursor.to_ascii_lowercase();
        assert!(lower.contains("access-control-allow-origin: vscode-file://vscode-app"), "{cursor:?}");
        assert!(lower.contains("access-control-allow-private-network: true"), "{cursor:?}");
        assert!(lower.contains("access-control-allow-headers: content-type, authorization"), "{cursor:?}");
        assert!(!lower.contains("access-control-allow-origin: *"), "{cursor:?}");
    }

    #[test]
    fn semaphore_bounds_and_releases_slots() {
        // Deterministic: no threads, no sleeps — just acquire/release order.
        let sem = Arc::new(HandlerSemaphore::new(2));
        let a = sem.try_acquire().expect("slot 1");
        let b = sem.try_acquire().expect("slot 2");
        assert_eq!(sem.active(), 2);
        assert!(sem.try_acquire().is_none(), "saturated semaphore must refuse");
        drop(a);
        assert_eq!(sem.active(), 1);
        let c = sem.try_acquire().expect("released slot is reusable");
        assert!(sem.try_acquire().is_none());
        drop(b);
        drop(c);
        assert_eq!(sem.active(), 0);
    }

    #[test]
    fn saturated_server_answers_503_then_recovers() {
        use std::io::{Read, Write};
        // Local semaphore pre-filled to the cap: the very first request must
        // get 503 without any handler running — no timing assumptions.
        let sem = Arc::new(HandlerSemaphore::new(1));
        let held = sem.try_acquire().expect("fill the only slot");
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let sem_loop = sem.clone();
        thread::spawn(move || {
            serve_bounded(server, sem_loop, None, |request| {
                let _ = request.respond(Response::from_string("handled").with_status_code(200));
            });
        });

        let raw_get = || -> String {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(
                stream,
                "GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            stream.flush().unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = Vec::new();
            let _ = stream.read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).into_owned()
        };

        let saturated = raw_get();
        assert!(saturated.starts_with("HTTP/1.1 503"), "{saturated:?}");
        assert!(!saturated.contains("handled"), "no handler may run at cap");

        // Releasing the slot lets the next request through.
        drop(held);
        let ok = raw_get();
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok:?}");
        assert!(ok.contains("handled"));
    }

    #[test]
    fn oversized_body_gets_413_and_boundary_passes() {
        use std::io::{Read, Write};
        // Local server + handle() directly; upstream is a dead port so an
        // accepted body fails forwarding with 502 — proving the cap passed.
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        thread::spawn(move || {
            for request in server.incoming_requests() {
                handle(request, "http://127.0.0.1:9");
            }
        });

        let post = |declared_len: u64, body: &[u8]| -> String {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(
                stream,
                "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {declared_len}\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            stream.write_all(body).unwrap();
            stream.flush().unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let mut buf = Vec::new();
            let _ = stream.read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).into_owned()
        };

        // Declared Content-Length over the cap → 413 without reading the body.
        let over = post(MAX_BODY_BYTES + 1, b"");
        assert!(over.starts_with("HTTP/1.1 413"), "{over:?}");

        // Chunked body (no Content-Length) over the cap: take(cap+1) must
        // cut it off. Send exactly cap+1 chunk-data bytes, then half-close,
        // so the server never sees unread bytes (no RST eating the 413).
        {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(
                stream,
                "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n",
                MAX_BODY_BYTES + 1
            )
            .unwrap();
            let big = vec![b'x'; (MAX_BODY_BYTES + 1) as usize];
            stream.write_all(&big).unwrap();
            stream.shutdown(std::net::Shutdown::Write).unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let mut buf = Vec::new();
            let _ = stream.read_to_end(&mut buf);
            let chunked = String::from_utf8_lossy(&buf);
            assert!(chunked.starts_with("HTTP/1.1 413"), "{:?}", &chunked[..chunked.len().min(64)]);
        }

        // Exactly at the cap passes the reader (then 502 from the dead upstream).
        let exact = vec![b'x'; MAX_BODY_BYTES as usize];
        let boundary = post(MAX_BODY_BYTES, &exact);
        assert!(boundary.starts_with("HTTP/1.1 502"), "{:?}", &boundary[..boundary.len().min(64)]);
    }
}
