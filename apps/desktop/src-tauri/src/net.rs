//! Pinned HTTP/HTTPS client (`native_request`) enforcing API path traversal guards,
//! route allowlists, DPAPI `x-session-token` injection, and TLS trust-anchor pinning.

use crate::vault;
use base64::Engine;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use url::Url;

pub const DEFAULT_BACKEND_ORIGIN: &str = "http://127.0.0.1:4000";

#[derive(Debug, Clone, Deserialize)]
pub struct NativeHttpRequest {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body_b64: Option<String>,
    #[serde(default)]
    pub frontend_route: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body_b64: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoutePolicy {
    Public,
    Authenticated,
}

const PUBLIC_PATHS: &[&str] = &[
    "/api/health",
    "/api/auth/email/login",
    "/api/auth/firebase/signup",
    "/api/auth/firebase/login",
    "/api/auth/firebase/exchange",
    "/api/auth/password-reset",
    "/api/notifications/global/logged-out",
    "/api/updates/latest.json",
    "/api/updates/windows-x86_64/latest.json",
];

const AUTH_EXACT_OR_PREFIX: &[&str] = &[
    "/api/auth/me",
    "/api/auth/logout",
    "/api/auth/refresh-subscription",
    "/api/auth/socket-ticket",
    "/api/auth/change-password",
    "/api/auth/sessions",
    "/api/auth/sessions/",
    "/api/autopick/cookies",
    "/api/autopick/account-details",
    "/api/autopick/settings",
    "/api/autopick/reset-preferences",
    "/api/autopick/behavior",
    "/api/autopick/autopilot",
    "/api/autopick/autoreply",
    "/api/autopick/counters",
    "/api/autopick/live-leads",
    "/api/autopick/lead-history",
    "/api/autopick/leads-by-day",
    "/api/autopick/rejected-leads",
    "/api/autopick/interested-leads",
    "/api/autopick/manual-leads",
    "/api/autopick/leads/",
    "/api/autopick/poll-live",
    "/api/autopick/refresh-balance",
    "/api/indiamart/subscriptions",
    "/api/indiamart/accounts-live-status",
    "/api/device/gateway/covers",
    "/api/device/gateway/pair-code",
    "/api/gateway/device-name",
    "/api/gateway/inspector",
    "/api/dev/simulate-lead",
    "/api/dev/subscription-state",
];

/// Validates that `path` begins with `/api/`, contains no traversal/encoding tricks,
/// and matches an explicitly permitted public or authenticated route.
pub fn validate_api_path(path: &str) -> Result<RoutePolicy, String> {
    if !path.starts_with("/api/") {
        return Err("path must start with /api/".into());
    }

    let lc = path.to_ascii_lowercase();
    for forbidden in ["..", "%2e", "%2f", "\\", "%5c", "://", "//", "\r", "\n", "\0"] {
        if lc.contains(forbidden) {
            return Err(format!("path rejected: forbidden sequence '{forbidden}'"));
        }
    }

    let route_only = path.split('?').next().unwrap_or(path);
    if PUBLIC_PATHS.contains(&route_only) {
        return Ok(RoutePolicy::Public);
    }

    if AUTH_EXACT_OR_PREFIX.iter().any(|allowed| {
        if allowed.ends_with('/') {
            route_only.starts_with(allowed)
        } else {
            route_only == *allowed
        }
    }) {
        return Ok(RoutePolicy::Authenticated);
    }

    Err("path not allowed".into())
}

pub fn resolve_api_origin() -> String {
    if let Ok(runtime) = std::env::var("LEADBRIDGE_API_ORIGIN") {
        let trimmed = runtime.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some(baked) = option_env!("LEADBRIDGE_API_ORIGIN") {
        let trimmed = baked.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    DEFAULT_BACKEND_ORIGIN.to_string()
}

fn is_loopback_host(url: &Url) -> bool {
    matches!(
        url.host_str(),
        Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("[::1]")
    )
}

fn resolve_ca_cert_path() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("LEADBRIDGE_TLS_CA_CERT") {
        if !explicit.trim().is_empty() {
            return Some(PathBuf::from(explicit));
        }
    }
    if std::env::var("ENABLE_LOCAL_TLS").as_deref() == Ok("1") {
        let default_ca = PathBuf::from(".data").join("tls").join("ca.cert.pem");
        if default_ca.exists() {
            return Some(default_ca);
        }
    }
    None
}

/// Validates origin security policy (`http://` allowed ONLY for loopback + `ALLOW_LOOPBACK_HTTP=1`)
/// and applies TLS trust-anchor pinning when `https://` + CA cert is configured.
pub fn build_pinned_client(origin: &str, allow_loopback_http: bool) -> Result<reqwest::Client, String> {
    let parsed = Url::parse(origin).map_err(|e| format!("invalid API origin: {e}"))?;
    match parsed.scheme() {
        "http" => {
            if !(allow_loopback_http && is_loopback_host(&parsed)) {
                return Err("http:// rejected for non-loopback or when ALLOW_LOOPBACK_HTTP!=1".into());
            }
        }
        "https" => {}
        other => return Err(format!("unsupported scheme '{other}'")),
    }

    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none());

    if let Some(ca_path) = resolve_ca_cert_path() {
        let pem = fs::read(&ca_path).map_err(|e| format!("read pinned CA cert: {e}"))?;
        let cert = reqwest::Certificate::from_pem(&pem)
            .map_err(|e| format!("invalid PEM trust anchor: {e}"))?;
        builder = builder
            .tls_built_in_root_certs(false)
            .add_root_certificate(cert);
    }

    builder
        .build()
        .map_err(|e| format!("build http client: {e}"))
}

pub async fn execute_native_request(req: NativeHttpRequest) -> Result<NativeHttpResponse, String> {
    let policy = validate_api_path(&req.path)?;
    let origin = resolve_api_origin();
    let allow_loopback_http = std::env::var("ALLOW_LOOPBACK_HTTP")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(true);

    let client = build_pinned_client(&origin, allow_loopback_http)?;
    let url = format!("{}{}", origin.trim_end_matches('/'), req.path);

    let method = reqwest::Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
        .map_err(|e| format!("invalid method: {e}"))?;

    let mut header_map = HeaderMap::new();
    for (k, v) in &req.headers {
        let lower = k.to_ascii_lowercase();
        if lower == "host" || lower == "x-session-token" {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            header_map.insert(hn, hv);
        }
    }

    let route = req
        .frontend_route
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("/");
    if let Ok(hv) = HeaderValue::from_str(route) {
        header_map.insert(HeaderName::from_static("x-frontend-route"), hv);
    }

    if policy == RoutePolicy::Authenticated {
        let vault_data = vault::load_vault();
        if let Some(tok) = vault_data.session_token {
            if let Ok(hv) = HeaderValue::from_str(&tok) {
                header_map.insert(HeaderName::from_static("x-session-token"), hv);
            }
        }
    }

    let mut builder = client.request(method, &url).headers(header_map);
    if let Some(b64) = req.body_b64 {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("invalid body_b64: {e}"))?;
        if !bytes.is_empty() {
            builder = builder.body(bytes);
        }
    }

    let resp = builder
        .send()
        .await
        .map_err(|e| format!("backend request error: {e}"))?;

    let status = resp.status().as_u16();
    let mut resp_headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(val) = v.to_str() {
            resp_headers.insert(k.to_string(), val.to_string());
        }
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("read response bytes: {e}"))?;

    // Intercept login/signup/exchange/logout so the session token stays sealed in DPAPI vault
    let route_only = req.path.split('?').next().unwrap_or(&req.path);
    let is_auth_issue = matches!(
        route_only,
        "/api/auth/email/login"
            | "/api/auth/firebase/login"
            | "/api/auth/firebase/signup"
            | "/api/auth/firebase/exchange"
    );
    if is_auth_issue && (200..300).contains(&status) {
        if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if let Some(tok) = val.get("sessionToken").and_then(|s| s.as_str()) {
                vault::save_session_token(Some(tok.to_string()))?;
            }
        }
    } else if route_only == "/api/auth/logout" && (200..300).contains(&status) {
        let _ = vault::save_session_token(None);
    } else if status == 401 && policy == RoutePolicy::Authenticated {
        let _ = vault::save_session_token(None);
    }

    Ok(NativeHttpResponse {
        status,
        headers: resp_headers,
        body_b64: base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
}

#[tauri::command]
pub async fn native_request(req: NativeHttpRequest) -> Result<NativeHttpResponse, String> {
    execute_native_request(req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_path_traversal_and_unallowlisted_routes() {
        assert!(validate_api_path("/not-api/login").is_err());
        assert!(validate_api_path("/api/../etc/passwd").is_err());
        assert!(validate_api_path("/api/%2e%2e/secret").is_err());
        assert!(validate_api_path("/api/%2E%2Fsecret").is_err());
        assert!(validate_api_path(r"/api/autopick\cookies").is_err());
        assert!(validate_api_path("/api/autopick%5ccookies").is_err());
        assert!(validate_api_path("/api/autopick%5Ccookies").is_err());
        assert_eq!(validate_api_path("/api/internal/admin"), Err("path not allowed".into()));

        assert_eq!(
            validate_api_path("/api/auth/email/login"),
            Ok(RoutePolicy::Public)
        );
        assert_eq!(
            validate_api_path("/api/auth/firebase/signup"),
            Ok(RoutePolicy::Public)
        );
        assert_eq!(
            validate_api_path("/api/auth/firebase/login"),
            Ok(RoutePolicy::Public)
        );
        assert_eq!(
            validate_api_path("/api/auth/refresh-subscription"),
            Ok(RoutePolicy::Authenticated)
        );
        assert_eq!(
            validate_api_path("/api/autopick/live-leads?lastCursorA=1&lastCursorB=2"),
            Ok(RoutePolicy::Authenticated)
        );
    }

    #[test]
    fn enforces_loopback_http_restriction() {
        assert!(build_pinned_client("http://127.0.0.1:4000", true).is_ok());
        assert!(build_pinned_client("http://127.0.0.1:4000", false).is_err());
        assert!(build_pinned_client("http://api.example.com", true).is_err());
        assert!(build_pinned_client("https://api.example.com", false).is_ok());
    }
}
