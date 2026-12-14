//! Configuration, DPAPI-sealed credential persistence, and TLS/loopback HTTP client factory.

use crate::dpapi;
use leadbridge_tunnel_proto::GATEWAY_VAULT_ENTROPY;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use thiserror::Error;
use url::Url;

pub const DEFAULT_API_ORIGIN: &str = "http://127.0.0.1:4000";

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("dpapi error: {0}")]
    Dpapi(#[from] dpapi::DpapiError),
    #[error("invalid api origin '{0}': {1}")]
    InvalidOrigin(String, String),
    #[error("http client error: {0}")]
    Http(#[from] reqwest::Error),
}

/// Non-secret configuration stored in `config.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct GatewayConfig {
    pub api_origin: String,
    pub allow_loopback_http: bool,
    pub tls_ca_cert_path: Option<String>,
    pub allow_hosts: Vec<String>,
    pub safe_dry_run: bool,
    pub consent_granted: bool,
    pub autostart: bool,
    pub device_name: String,
    pub ping_interval_ms: u64,
    pub gateway_disabled: bool,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        let host_name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "LeadBridge-PC".into());
        let resolved_origin = std::env::var("LEADBRIDGE_API_ORIGIN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                option_env!("LEADBRIDGE_API_ORIGIN")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| DEFAULT_API_ORIGIN.to_string());
        let resolved_dry_run = std::env::var("SAFE_DRY_RUN")
            .ok()
            .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
            .unwrap_or_else(|| {
                option_env!("SAFE_DRY_RUN")
                    .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
                    .unwrap_or(true)
            });
        Self {
            api_origin: resolved_origin,
            allow_loopback_http: std::env::var("ALLOW_LOOPBACK_HTTP")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(true),
            tls_ca_cert_path: std::env::var("LEADBRIDGE_TLS_CA_CERT").ok(),
            allow_hosts: std::env::var("LEADBRIDGE_ALLOW_HOSTS")
                .map(|v| {
                    v.split(',')
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_else(|_| {
                    vec![
                        "seller.indiamart.com".to_string(),
                        "mapi.indiamart.com".to_string(),
                        "indiamart.com".to_string(),
                    ]
                }),
            safe_dry_run: resolved_dry_run,
            consent_granted: false,
            autostart: false,
            device_name: host_name,
            ping_interval_ms: std::env::var("LM_LINK_PING_MS")
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(15_000),
            gateway_disabled: false,
        }
    }
}

/// Sensitive gateway pairing state sealed via DPAPI into `credentials.bin`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SealedCredentials {
    pub sid: String,
    pub acct: Option<String>,
    pub gateway_url: String,
    pub token: String,
    pub allow_hosts: Vec<String>,
    pub vpn_allowed: bool,
}

/// Resolves the active data directory (`%LOCALAPPDATA%\LeadBridge` in dev/console,
/// `%ProgramData%\LeadBridge` in service mode, or `LEADBRIDGE_DATA_DIR` override).
pub fn resolve_data_dir(service_mode: bool) -> PathBuf {
    if let Ok(override_dir) = std::env::var("LEADBRIDGE_DATA_DIR") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    if service_mode {
        if let Ok(program_data) = std::env::var("ProgramData") {
            return PathBuf::from(program_data).join("LeadBridge");
        }
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local_app_data).join("LeadBridge");
    }
    PathBuf::from(".data").join("gateway")
}

pub fn ensure_data_dir(dir: &Path) -> Result<(), ConfigError> {
    fs::create_dir_all(dir)?;
    Ok(())
}

pub fn load_config(dir: &Path) -> Result<GatewayConfig, ConfigError> {
    let path = dir.join("config.json");
    if !path.exists() {
        let mut cfg = GatewayConfig::default();
        // Ensure env overrides always take precedence when explicitly supplied
        apply_env_overrides(&mut cfg);
        save_config(dir, &cfg)?;
        return Ok(cfg);
    }
    let raw = fs::read_to_string(&path)?;
    let mut cfg: GatewayConfig = serde_json::from_str(&raw)?;
    apply_env_overrides(&mut cfg);
    Ok(cfg)
}

fn apply_env_overrides(cfg: &mut GatewayConfig) {
    if let Ok(origin) = std::env::var("LEADBRIDGE_API_ORIGIN") {
        if !origin.trim().is_empty() {
            cfg.api_origin = origin;
        }
    }
    if let Ok(val) = std::env::var("ALLOW_LOOPBACK_HTTP") {
        cfg.allow_loopback_http = val == "1" || val.eq_ignore_ascii_case("true");
    }
    if let Ok(cert) = std::env::var("LEADBRIDGE_TLS_CA_CERT") {
        if !cert.trim().is_empty() {
            cfg.tls_ca_cert_path = Some(cert);
        }
    }
    if let Ok(val) = std::env::var("SAFE_DRY_RUN") {
        cfg.safe_dry_run = val != "0" && !val.eq_ignore_ascii_case("false");
    }
    if let Ok(ms) = std::env::var("LM_LINK_PING_MS") {
        if let Ok(parsed) = ms.parse::<u64>() {
            cfg.ping_interval_ms = parsed.max(1000);
        }
    }
}

pub fn save_config(dir: &Path, cfg: &GatewayConfig) -> Result<(), ConfigError> {
    ensure_data_dir(dir)?;
    let path = dir.join("config.json");
    let json = serde_json::to_string_pretty(cfg)?;
    fs::write(path, json)?;
    Ok(())
}

pub fn save_credentials(dir: &Path, creds: &SealedCredentials) -> Result<(), ConfigError> {
    ensure_data_dir(dir)?;
    let json = serde_json::to_vec(creds)?;
    let sealed = dpapi::protect(&json, GATEWAY_VAULT_ENTROPY)?;
    fs::write(dir.join("credentials.bin"), sealed)?;
    Ok(())
}

pub fn load_credentials(dir: &Path) -> Result<Option<SealedCredentials>, ConfigError> {
    let path = dir.join("credentials.bin");
    if !path.exists() {
        return Ok(None);
    }
    let sealed = fs::read(&path)?;
    let plain = dpapi::unprotect(&sealed, GATEWAY_VAULT_ENTROPY)?;
    let creds: SealedCredentials = serde_json::from_slice(&plain)?;
    Ok(Some(creds))
}

pub fn clear_credentials(dir: &Path) -> Result<(), ConfigError> {
    let path = dir.join("credentials.bin");
    if path.exists() {
        fs::remove_file(path)?;
    }
    Ok(())
}

pub fn is_loopback_url(url: &Url) -> bool {
    matches!(
        url.host_str(),
        Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("[::1]")
    )
}

/// Validates the configured origin (`http://` allowed ONLY for loopback + `allow_loopback_http`,
/// otherwise requires `https://`) and constructs a pinned `reqwest::Client`.
pub fn build_api_http_client(cfg: &GatewayConfig) -> Result<reqwest::Client, ConfigError> {
    let parsed = Url::parse(&cfg.api_origin)
        .map_err(|e| ConfigError::InvalidOrigin(cfg.api_origin.clone(), e.to_string()))?;

    match parsed.scheme() {
        "http" => {
            if !cfg.allow_loopback_http || !is_loopback_url(&parsed) {
                return Err(ConfigError::InvalidOrigin(
                    cfg.api_origin.clone(),
                    "plain http is restricted to loopback with ALLOW_LOOPBACK_HTTP=1".into(),
                ));
            }
        }
        "https" => {}
        other => {
            return Err(ConfigError::InvalidOrigin(
                cfg.api_origin.clone(),
                format!("unsupported scheme '{other}'"),
            ));
        }
    }

    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none());

    if let Some(ca_path) = &cfg.tls_ca_cert_path {
        let pem = fs::read(ca_path)?;
        let cert = reqwest::Certificate::from_pem(&pem)?;
        builder = builder
            .tls_built_in_root_certs(false)
            .add_root_certificate(cert);
    }

    Ok(builder.build()?)
}
