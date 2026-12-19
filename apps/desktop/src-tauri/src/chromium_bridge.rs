//! Localhost-authenticated Edge WebView2 Chromium bridge for executing
//! `seller.indiamart.com` requests with genuine Chromium TLS/HTTP2 fingerprints
//! and session cookies inside Tauri's WebView2 engine.

use leadbridge_tunnel_proto::PortalCookie;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use uuid::Uuid;

const BRIDGE_WINDOW_LABEL: &str = "indiamart-seller-bridge";
const BRIDGE_BLANK_URL: &str = "about:blank";
const BRIDGE_ORIGIN_URL: &str = "https://seller.indiamart.com/manifest.json";
const MAX_HTTP_HEADER_BYTES: usize = 32 * 1024;
const MAX_HTTP_BODY_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Deserialize)]
struct BridgeWarmRequest {
    #[serde(default)]
    cookies: Vec<PortalCookie>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChromiumBridgeDescriptor {
    pub url: String,
    pub token: String,
    pub pid: u32,
}

#[derive(Debug, Clone, Deserialize)]
struct BridgeHttpRequest {
    url: String,
    referer: String,
    payload: serde_json::Value,
    #[serde(default)]
    cookies: Vec<PortalCookie>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BridgeHttpResponse {
    status: u16,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    redirected: bool,
    #[serde(default)]
    final_url: String,
}

struct BridgeRuntimeState {
    ready_flag: Option<Arc<AtomicBool>>,
    last_cookie_hash: Option<u64>,
    last_glid: Option<String>,
}

impl Default for BridgeRuntimeState {
    fn default() -> Self {
        Self {
            ready_flag: None,
            last_cookie_hash: None,
            last_glid: None,
        }
    }
}

static BRIDGE_STATE: OnceLock<Mutex<BridgeRuntimeState>> = OnceLock::new();

fn bridge_state() -> &'static Mutex<BridgeRuntimeState> {
    BRIDGE_STATE.get_or_init(|| Mutex::new(BridgeRuntimeState::default()))
}

fn descriptor_path() -> PathBuf {
    crate::vault::resolve_app_data_dir().join("chromium-bridge.json")
}

fn bridge_profile_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|d| d.join("indiamart-seller-bridge-profile"))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn verify_bearer_header(auth_header: Option<&str>, expected_token: &str) -> bool {
    let Some(hdr) = auth_header else {
        return false;
    };
    let mut parts = hdr.trim().splitn(2, char::is_whitespace);
    let scheme = parts.next().unwrap_or("");
    let supplied = parts.next().unwrap_or("").trim();
    scheme.eq_ignore_ascii_case("bearer")
        && constant_time_eq(supplied.as_bytes(), expected_token.as_bytes())
}

fn hash_cookies(cookies: &[PortalCookie]) -> u64 {
    let mut hasher = DefaultHasher::new();
    for c in cookies {
        c.name.hash(&mut hasher);
        c.value.hash(&mut hasher);
        c.domain.hash(&mut hasher);
        c.path.hash(&mut hasher);
        c.http_only.hash(&mut hasher);
        c.secure.hash(&mut hasher);
    }
    hasher.finish()
}

fn extract_glid_from_cookies(cookies: &[PortalCookie]) -> Option<String> {
    for target_name in ["userDet", "ImeshVisitor"] {
        if let Some(c) = cookies.iter().find(|c| c.name == target_name) {
            let normalized = c
                .value
                .replace("%3D", "=")
                .replace("%3d", "=")
                .replace("%7C", "|")
                .replace("%7c", "|");
            if let Some(pos) = normalized.to_ascii_lowercase().find("glid=") {
                let tail = &normalized[pos + 5..];
                let glid: String = tail
                    .chars()
                    .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
                    .collect();
                if !glid.is_empty() {
                    return Some(glid);
                }
            }
        }
    }
    None
}

fn should_clear_cookies_before_set(
    last_hash: Option<u64>,
    last_glid: Option<&str>,
    next_glid: Option<&str>,
    force_reset: bool,
) -> bool {
    force_reset || last_hash.is_none() || last_glid != next_glid
}

#[cfg(windows)]
async fn call_cdp_method(
    win: &WebviewWindow,
    method_name: &str,
    params_json: String,
) -> Result<String, String> {
    let method_owned = method_name.to_string();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    let sender = Arc::new(std::sync::Mutex::new(Some(tx)));
    let sender_invoke = Arc::clone(&sender);
    win.with_webview(move |platform_wv| {
        let sender_cb = Arc::clone(&sender_invoke);
        let result: Result<(), String> = (|| unsafe {
            let core = platform_wv
                .controller()
                .CoreWebView2()
                .map_err(|e| format!("CoreWebView2: {e}"))?;
            let method = webview2_com::CoTaskMemPWSTR::from(method_owned.as_str());
            let params = webview2_com::CoTaskMemPWSTR::from(params_json.as_str());
            let handler = webview2_com::CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                move |res, return_json| {
                    if let Some(ch) = sender_cb.lock().ok().and_then(|mut g| g.take()) {
                        match res {
                            Ok(()) => {
                                let _ = ch.send(Ok(return_json));
                            }
                            Err(e) => {
                                let _ = ch.send(Err(format!("CDP {method_owned} HRESULT: {e}")));
                            }
                        }
                    }
                    Ok(())
                },
            ));
            core.CallDevToolsProtocolMethod(
                *method.as_ref().as_pcwstr(),
                *params.as_ref().as_pcwstr(),
                &handler,
            )
            .map_err(|e| format!("CallDevToolsProtocolMethod: {e}"))?;
            Ok(())
        })();
        if let Err(err) = result {
            if let Some(ch) = sender_invoke.lock().ok().and_then(|mut g| g.take()) {
                let _ = ch.send(Err(err));
            }
        }
    })
    .map_err(|e| format!("with_webview: {e}"))?;

    tokio::time::timeout(Duration::from_millis(2400), rx)
        .await
        .map_err(|_| format!("WebView2 CDP {method_name} timed out"))?
        .map_err(|_| format!("WebView2 CDP {method_name} callback channel closed"))?
}

#[cfg(not(windows))]
async fn call_cdp_method(
    _win: &WebviewWindow,
    method_name: &str,
    _params_json: String,
) -> Result<String, String> {
    Err(format!("WebView2 CDP {method_name} is Windows-only"))
}

fn build_cdp_cookies_payload(cookies: &[PortalCookie]) -> String {
    let expires_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() + 30 * 86_400)
        .unwrap_or(1_850_000_000);

    let mut list: Vec<serde_json::Value> = cookies
        .iter()
        .filter(|c| !c.name.trim().is_empty())
        .map(|c| {
            let domain = if c.domain.trim().is_empty() {
                ".indiamart.com".to_string()
            } else {
                c.domain.trim().to_string()
            };
            let path = if c.path.trim().is_empty() {
                "/".to_string()
            } else {
                c.path.trim().to_string()
            };
            serde_json::json!({
                "name": c.name.trim(),
                "value": c.value,
                "domain": domain,
                "path": path,
                "secure": c.secure,
                "httpOnly": c.http_only,
                "expires": expires_unix,
            })
        })
        .collect();

    let has_vis = cookies
        .iter()
        .any(|c| c.name.eq_ignore_ascii_case("bl_tab_visibility") && !c.value.trim().is_empty());
    if !has_vis {
        list.push(serde_json::json!({
            "name": "bl_tab_visibility",
            "value": "visible",
            "domain": "seller.indiamart.com",
            "path": "/",
            "secure": true,
            "httpOnly": false,
            "expires": expires_unix,
        }));
    }

    serde_json::json!({ "cookies": list }).to_string()
}

async fn sync_cookies_if_changed(win: &WebviewWindow, cookies: &[PortalCookie]) -> Result<(), String> {
    if cookies.is_empty() {
        return Ok(());
    }
    let h = hash_cookies(cookies);
    let next_glid = extract_glid_from_cookies(cookies);
    let should_clear = {
        let guard = bridge_state().lock().await;
        if guard.last_cookie_hash == Some(h) {
            return Ok(());
        }
        should_clear_cookies_before_set(
            guard.last_cookie_hash,
            guard.last_glid.as_deref(),
            next_glid.as_deref(),
            false,
        )
    };

    if should_clear {
        let _ = win.clear_all_browsing_data();
        let _ = call_cdp_method(win, "Network.clearBrowserCookies", "{}".into()).await;
    }

    let payload = build_cdp_cookies_payload(cookies);
    call_cdp_method(win, "Network.setCookies", payload).await?;

    let mut guard = bridge_state().lock().await;
    guard.last_cookie_hash = Some(h);
    guard.last_glid = next_glid;
    Ok(())
}

pub async fn reset_bridge_session(app: &AppHandle, new_cookies: &[PortalCookie]) {
    #[cfg(windows)]
    {
        if let Some(win) = app.get_webview_window(BRIDGE_WINDOW_LABEL) {
            let _ = win.clear_all_browsing_data();
            let _ = call_cdp_method(&win, "Network.clearBrowserCookies", "{}".into()).await;
            let mut guard = bridge_state().lock().await;
            guard.last_cookie_hash = None;
            guard.last_glid = None;
            drop(guard);
            if !new_cookies.is_empty() {
                let _ = sync_cookies_if_changed(&win, new_cookies).await;
            }
        } else {
            let mut guard = bridge_state().lock().await;
            guard.last_cookie_hash = None;
            guard.last_glid = None;
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, new_cookies);
    }
}

fn ensure_bridge_window_locked(
    app: &AppHandle,
    state: &mut BridgeRuntimeState,
    navigate_to_origin: bool,
) -> Result<(WebviewWindow, Arc<AtomicBool>), String> {
    if let Some(existing) = app.get_webview_window(BRIDGE_WINDOW_LABEL) {
        let flag = state
            .ready_flag
            .get_or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone();
        return Ok((existing, flag));
    }

    let initial_url: Url = (if navigate_to_origin {
        BRIDGE_ORIGIN_URL
    } else {
        BRIDGE_BLANK_URL
    })
    .parse()
    .map_err(|e| format!("invalid bridge URL: {e}"))?;
    let ready = Arc::new(AtomicBool::new(false));
    let ready_for_cb = Arc::clone(&ready);

    let mut builder =
        WebviewWindowBuilder::new(app, BRIDGE_WINDOW_LABEL, WebviewUrl::External(initial_url))
            .title("LeadBridge Seller Bridge")
            .inner_size(320.0, 240.0)
            .visible(false)
            .skip_taskbar(true)
            .focused(false)
            .incognito(false)
            .additional_browser_args(
                "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows",
            )
            .on_page_load(move |_wv, payload| {
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                    && payload.url().as_str().starts_with("https://seller.indiamart.com")
                {
                    ready_for_cb.store(true, Ordering::SeqCst);
                }
            });

    if let Some(profile_dir) = bridge_profile_dir(app) {
        let _ = std::fs::create_dir_all(&profile_dir);
        builder = builder.data_directory(profile_dir);
    }

    let win = builder
        .build()
        .map_err(|e| format!("failed creating {BRIDGE_WINDOW_LABEL} WebView2 window: {e}"))?;
    state.ready_flag = Some(Arc::clone(&ready));
    state.last_cookie_hash = None;
    state.last_glid = None;
    Ok((win, ready))
}

async fn ensure_ready_window(
    app: &AppHandle,
    cookies: &[PortalCookie],
    navigate_origin_now: bool,
) -> Result<WebviewWindow, String> {
    let (win, ready) = {
        let mut guard = bridge_state().lock().await;
        ensure_bridge_window_locked(app, &mut guard, navigate_origin_now)?
    };

    if !navigate_origin_now {
        return Ok(win);
    }

    if !cookies.is_empty() && ready.load(Ordering::SeqCst) {
        sync_cookies_if_changed(&win, cookies).await?;
    }

    let current_is_origin = win
        .url()
        .map(|u| u.as_str().starts_with("https://seller.indiamart.com"))
        .unwrap_or(false);
    if !current_is_origin {
        ready.store(false, Ordering::SeqCst);
        if let Ok(origin_url) = BRIDGE_ORIGIN_URL.parse::<Url>() {
            let _ = win.navigate(origin_url);
        }
    } else if !ready.load(Ordering::SeqCst) {
        ready.store(true, Ordering::SeqCst);
    }

    if !ready.load(Ordering::SeqCst) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        while tokio::time::Instant::now() < deadline {
            if ready.load(Ordering::SeqCst) {
                break;
            }
            if let Ok(u) = win.url() {
                if u.as_str().starts_with("https://seller.indiamart.com") {
                    ready.store(true, Ordering::SeqCst);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    if !cookies.is_empty() {
        sync_cookies_if_changed(&win, cookies).await?;
    }

    Ok(win)
}

#[cfg(windows)]
async fn eval_fetch_in_webview(
    win: &WebviewWindow,
    req: &BridgeHttpRequest,
) -> Result<BridgeHttpResponse, String> {
    let url_lit = serde_json::to_string(&req.url).map_err(|e| format!("json url: {e}"))?;
    let referer_lit = serde_json::to_string(&req.referer).map_err(|e| format!("json referer: {e}"))?;
    let payload_lit = serde_json::to_string(&req.payload).map_err(|e| format!("json payload: {e}"))?;

    let expression = format!(
        r#"(async () => {{
  const resp = await fetch({url_lit}, {{
    method: 'POST',
    credentials: 'include',
    referrer: {referer_lit},
    headers: {{ 'Content-Type': 'application/json' }},
    body: JSON.stringify({payload_lit})
  }});
  const hdrs = [];
  for (const k of ['via', 'webhost', 'date', 'retry-after', 'content-type', 'x-powered-by']) {{
    const v = resp.headers.get(k);
    if (v) hdrs.push([k, v]);
  }}
  const body = await resp.text();
  return JSON.stringify({{
    status: resp.status,
    headers: hdrs,
    body,
    redirected: Boolean(resp.redirected),
    final_url: String(resp.url || '')
  }});
}})()"#
    );

    let cdp_params = serde_json::json!({
        "expression": expression,
        "awaitPromise": true,
        "returnByValue": true
    })
    .to_string();

    let cdp_raw = call_cdp_method(win, "Runtime.evaluate", cdp_params).await?;
    let cdp_val: serde_json::Value =
        serde_json::from_str(&cdp_raw).map_err(|e| format!("invalid CDP JSON: {e}"))?;
    if let Some(exc) = cdp_val.get("exceptionDetails") {
        return Err(format!("WebView2 JS exception: {exc}"));
    }
    let serialized = cdp_val
        .get("result")
        .and_then(|r| r.get("value"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("unexpected CDP result shape: {cdp_raw}"))?;
    let parsed: BridgeHttpResponse =
        serde_json::from_str(serialized).map_err(|e| format!("parse bridge fetch JSON: {e}"))?;
    if parsed.redirected {
        let mut guard = bridge_state().lock().await;
        guard.last_cookie_hash = None;
    }
    Ok(parsed)
}

#[cfg(not(windows))]
async fn eval_fetch_in_webview(
    _win: &WebviewWindow,
    _req: &BridgeHttpRequest,
) -> Result<BridgeHttpResponse, String> {
    Err("WebView2 bridge is Windows-only".into())
}

async fn write_http_json(stream: &mut TcpStream, status_line: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn handle_client_conn(
    mut stream: TcpStream,
    app: AppHandle,
    expected_token: Arc<String>,
) {
    let mut reader = BufReader::new(&mut stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await.unwrap_or(0) == 0 {
        return;
    }
    let mut parts = request_line.trim().split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    let mut content_length = 0usize;
    let mut auth_header: Option<String> = None;
    let mut total_hdr_bytes = request_line.len();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.unwrap_or(0);
        total_hdr_bytes += n;
        if n == 0 || total_hdr_bytes > MAX_HTTP_HEADER_BYTES {
            return;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().unwrap_or(0);
            } else if k.trim().eq_ignore_ascii_case("authorization") {
                auth_header = Some(v.trim().to_string());
            }
        }
    }

    if !verify_bearer_header(auth_header.as_deref(), &expected_token) {
        let inner = reader.into_inner();
        write_http_json(inner, "401 Unauthorized", r#"{"ok":false,"error":"unauthorized"}"#).await;
        return;
    }

    if method == "GET" && path == "/health" {
        let inner = reader.into_inner();
        write_http_json(inner, "200 OK", r#"{"ok":true}"#).await;
        return;
    }

    if method != "POST"
        || (path != "/contact-buy-now" && path != "/warm-bridge")
        || content_length == 0
        || content_length > MAX_HTTP_BODY_BYTES
    {
        let inner = reader.into_inner();
        write_http_json(inner, "400 Bad Request", r#"{"ok":false,"error":"invalid_request"}"#).await;
        return;
    }

    let mut body = vec![0u8; content_length];
    if reader.read_exact(&mut body).await.is_err() {
        return;
    }
    let inner = reader.into_inner();

    if path == "/warm-bridge" {
        let Ok(req) = serde_json::from_slice::<BridgeWarmRequest>(&body) else {
            write_http_json(inner, "400 Bad Request", r#"{"ok":false,"error":"invalid_json"}"#).await;
            return;
        };
        match ensure_ready_window(&app, &req.cookies, !req.cookies.is_empty()).await {
            Ok(_) => write_http_json(inner, "200 OK", r#"{"ok":true}"#).await,
            Err(e) => {
                let err_json = serde_json::json!({ "ok": false, "error": e }).to_string();
                write_http_json(inner, "502 Bad Gateway", &err_json).await;
            }
        }
        return;
    }

    let Ok(req) = serde_json::from_slice::<BridgeHttpRequest>(&body) else {
        write_http_json(inner, "400 Bad Request", r#"{"ok":false,"error":"invalid_json"}"#).await;
        return;
    };

    if !req.url.starts_with("https://seller.indiamart.com/") {
        write_http_json(inner, "403 Forbidden", r#"{"ok":false,"error":"forbidden_target"}"#).await;
        return;
    }

    let res = match ensure_ready_window(&app, &req.cookies, true).await {
        Ok(win) => eval_fetch_in_webview(&win, &req).await,
        Err(e) => Err(e),
    };

    match res {
        Ok(out) => {
            let json_str = serde_json::to_string(&out).unwrap_or_else(|_| "{}".into());
            write_http_json(inner, "200 OK", &json_str).await;
        }
        Err(err) => {
            let err_json = serde_json::json!({ "ok": false, "error": err }).to_string();
            write_http_json(inner, "502 Bad Gateway", &err_json).await;
        }
    }
}

pub fn start_bridge(app: AppHandle) {
    #[cfg(windows)]
    {
        let token = Arc::new(format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()));
        let token_for_srv = Arc::clone(&token);
        let app_for_srv = app.clone();

        tauri::async_runtime::spawn(async move {
            let Ok(listener) = TcpListener::bind("127.0.0.1:0").await else {
                return;
            };
            let Ok(addr) = listener.local_addr() else {
                return;
            };
            let cfg_path = descriptor_path();
            if let Some(parent) = cfg_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let desc = ChromiumBridgeDescriptor {
                url: format!("http://{}/contact-buy-now", addr),
                token: (*token_for_srv).clone(),
                pid: std::process::id(),
            };
            if let Ok(json_bytes) = serde_json::to_vec(&desc) {
                let tmp = cfg_path.with_extension("json.tmp");
                if std::fs::write(&tmp, json_bytes).is_ok() {
                    let _ = std::fs::rename(&tmp, &cfg_path);
                }
            }

            // Pre-warm hidden WebView2 document on seller.indiamart.com/manifest.json and
            // keep Chromium's HTTP/2 TLS socket warm via lightweight static /favicon.ico HEAD checks.
            let warm_app = app_for_srv.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(600)).await;
                let _ = ensure_ready_window(&warm_app, &[], true).await;
                let mut keepalive_interval = tokio::time::interval(Duration::from_secs(45));
                keepalive_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                keepalive_interval.tick().await;
                loop {
                    keepalive_interval.tick().await;
                    if let Some(win) = warm_app.get_webview_window(BRIDGE_WINDOW_LABEL) {
                        let on_origin = win
                            .url()
                            .map(|u| u.as_str().starts_with("https://seller.indiamart.com"))
                            .unwrap_or(false);
                        if on_origin {
                            let cdp_params = serde_json::json!({
                                "expression": "fetch('https://seller.indiamart.com/favicon.ico', { method: 'HEAD', credentials: 'include', cache: 'no-store' }).catch(() => {})",
                                "awaitPromise": false,
                                "returnByValue": false
                            })
                            .to_string();
                            let _ = call_cdp_method(&win, "Runtime.evaluate", cdp_params).await;
                        }
                    }
                }
            });

            loop {
                match listener.accept().await {
                    Ok((stream, _)) => {
                        let a = app_for_srv.clone();
                        let t = Arc::clone(&token_for_srv);
                        tauri::async_runtime::spawn(async move {
                            handle_client_conn(stream, a, t).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

pub fn cleanup_bridge_descriptor() {
    #[cfg(windows)]
    {
        let _ = std::fs::remove_file(descriptor_path());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verifies_bearer_token_and_cookie_hash() {
        assert!(verify_bearer_header(Some("Bearer abc123"), "abc123"));
        assert!(verify_bearer_header(Some("bearer abc123"), "abc123"));
        assert!(!verify_bearer_header(Some("Bearer wrong"), "abc123"));
        assert!(!verify_bearer_header(Some("Basic abc123"), "abc123"));
        assert!(!verify_bearer_header(None, "abc123"));

        let c1 = vec![PortalCookie {
            name: "im_iss".into(),
            value: "t=1".into(),
            domain: ".indiamart.com".into(),
            path: "/".into(),
            http_only: true,
            secure: true,
        }];
        let c2 = vec![PortalCookie {
            name: "im_iss".into(),
            value: "t=2".into(),
            domain: ".indiamart.com".into(),
            path: "/".into(),
            http_only: true,
            secure: true,
        }];
        assert_ne!(hash_cookies(&c1), hash_cookies(&c2));
        assert_eq!(hash_cookies(&c1), hash_cookies(&c1));

        let cdp_json: serde_json::Value =
            serde_json::from_str(&build_cdp_cookies_payload(&c1)).unwrap();
        let list = cdp_json["cookies"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["name"], "im_iss");
        assert_eq!(list[0]["domain"], ".indiamart.com");
        assert_eq!(list[0]["httpOnly"], true);
        assert_eq!(list[1]["name"], "bl_tab_visibility");
        assert_eq!(list[1]["value"], "visible");
    }

    #[test]
    fn extracts_glid_and_triggers_cookie_clear_on_account_switch() {
        let acct_a = vec![PortalCookie {
            name: "userDet".into(),
            value: "glid%3D268085021%7Cnm%3DVihaan".into(),
            domain: ".indiamart.com".into(),
            path: "/".into(),
            http_only: false,
            secure: true,
        }];
        let acct_b = vec![PortalCookie {
            name: "ImeshVisitor".into(),
            value: "glid=276798683|nm=KHUSHI".into(),
            domain: ".indiamart.com".into(),
            path: "/".into(),
            http_only: false,
            secure: true,
        }];
        assert_eq!(extract_glid_from_cookies(&acct_a).as_deref(), Some("268085021"));
        assert_eq!(extract_glid_from_cookies(&acct_b).as_deref(), Some("276798683"));
        // First sync on startup must clear persistent disk cookies
        assert!(should_clear_cookies_before_set(None, None, Some("268085021"), false));
        // Switching accounts (different GLID) must clear prior account cookies
        assert!(should_clear_cookies_before_set(
            Some(123),
            Some("268085021"),
            Some("276798683"),
            false
        ));
        // Token rotation on the SAME GLID keeps existing browser session cookies intact
        assert!(!should_clear_cookies_before_set(
            Some(123),
            Some("276798683"),
            Some("276798683"),
            false
        ));
    }
}
