//! Resilient gateway tunnel controller orchestrating token refresh, pairing,
//! Yamux lifecycle, OS network change wakeups, and status snapshots.

use crate::config::{self, GatewayConfig, SealedCredentials};
use crate::proc::ProcContext;
use crate::tunnel::mux::{run_yamux_client, MuxSignal};
use crate::tunnel::wsio::connect_gateway_ws;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{mpsc, Notify, RwLock};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TunnelState {
    Stopped,
    Unpaired,
    Connecting,
    Connected,
    BackingOff,
    DisabledByServer,
    ReauthRequired,
}

#[derive(Debug, Clone, Serialize)]
pub struct GatewayStatusSnapshot {
    pub state: TunnelState,
    pub paired: bool,
    pub sid: Option<String>,
    pub acct: Option<String>,
    pub consent_granted: bool,
    pub autostart: bool,
    pub device_name: String,
    pub safe_dry_run: bool,
    pub gateway_disabled: bool,
    pub reauth_reason: Option<String>,
    pub last_error: Option<String>,
    pub allow_hosts: Vec<String>,
    pub vpn_allowed: bool,
    pub frames_processed: u64,
}

#[derive(Debug)]
pub enum GatewayCommand {
    Start,
    Stop,
    Pair { code: String, acct: Option<String> },
    Unpair,
    SetAutostart { enabled: bool },
    SetConsent { granted: bool },
    DeviceName { name: String },
}

#[derive(Clone)]
pub struct GatewayControllerHandle {
    data_dir: PathBuf,
    state: Arc<RwLock<GatewayStatusSnapshot>>,
    proc_ctx: Arc<ProcContext>,
    wake: Arc<Notify>,
    run_requested: Arc<RwLock<bool>>,
    session_cancel: Arc<RwLock<Option<CancellationToken>>>,
}

#[derive(Debug, Deserialize)]
struct PairResponse {
    success: bool,
    #[serde(default)]
    sid: String,
    #[serde(default)]
    acct: Option<String>,
    gateway_url: String,
    token: String,
    #[serde(default)]
    allow_hosts: Vec<String>,
    #[serde(default)]
    vpn_allowed: bool,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    gateway_url: String,
    token: String,
    #[serde(default)]
    allow_hosts: Vec<String>,
    #[serde(default)]
    vpn_allowed: bool,
    #[serde(default)]
    gateway_disabled: bool,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

impl GatewayControllerHandle {
    pub fn new_for_test(dir: &Path) -> Self {
        let cfg = config::load_config(dir).unwrap_or_default();
        let creds = config::load_credentials(dir).ok().flatten();
        Self {
            data_dir: dir.to_path_buf(),
            state: Arc::new(RwLock::new(initial_snapshot(&cfg, creds.as_ref()))),
            proc_ctx: Arc::new(ProcContext::new(cfg.safe_dry_run, cfg.ping_interval_ms)),
            wake: Arc::new(Notify::new()),
            run_requested: Arc::new(RwLock::new(false)),
            session_cancel: Arc::new(RwLock::new(None)),
        }
    }

    pub async fn snapshot(&self) -> GatewayStatusSnapshot {
        let mut snap = self.state.read().await.clone();
        snap.frames_processed = self.proc_ctx.frames_processed();
        snap
    }

    pub fn notify_network_change(&self) {
        self.wake.notify_one();
    }

    pub async fn send_command(&self, cmd: GatewayCommand) -> Result<GatewayStatusSnapshot, String> {
        let mut cfg = config::load_config(&self.data_dir).map_err(|e| e.to_string())?;
        match cmd {
            GatewayCommand::SetConsent { granted } => {
                cfg.consent_granted = granted;
                config::save_config(&self.data_dir, &cfg).map_err(|e| e.to_string())?;
                self.state.write().await.consent_granted = granted;
                if !granted {
                    *self.run_requested.write().await = false;
                    self.cancel_active_session().await;
                }
            }
            GatewayCommand::SetAutostart { enabled } => {
                cfg.autostart = enabled;
                config::save_config(&self.data_dir, &cfg).map_err(|e| e.to_string())?;
                self.state.write().await.autostart = enabled;
            }
            GatewayCommand::DeviceName { name } => {
                cfg.device_name = name.clone();
                config::save_config(&self.data_dir, &cfg).map_err(|e| e.to_string())?;
                self.state.write().await.device_name = name;
            }
            GatewayCommand::Start => {
                if !cfg.consent_granted {
                    return Err("explicit user consent required before starting gateway".into());
                }
                *self.run_requested.write().await = true;
                self.wake.notify_one();
            }
            GatewayCommand::Stop => {
                *self.run_requested.write().await = false;
                self.cancel_active_session().await;
                let mut st = self.state.write().await;
                st.state = if st.paired {
                    TunnelState::Stopped
                } else {
                    TunnelState::Unpaired
                };
            }
            GatewayCommand::Unpair => {
                *self.run_requested.write().await = false;
                self.cancel_active_session().await;
                config::clear_credentials(&self.data_dir).map_err(|e| e.to_string())?;
                let mut st = self.state.write().await;
                st.paired = false;
                st.sid = None;
                st.acct = None;
                st.state = TunnelState::Unpaired;
                st.last_error = None;
            }
            GatewayCommand::Pair { code, acct } => {
                if !cfg.consent_granted {
                    return Err("explicit user consent required before pairing gateway".into());
                }
                let client = config::build_api_http_client(&cfg).map_err(|e| e.to_string())?;
                let url = format!("{}/api/device/gateway/pair", cfg.api_origin.trim_end_matches('/'));
                let resp = client
                    .post(&url)
                    .json(&serde_json::json!({
                        "code": code,
                        "acct": acct,
                        "platform": "windows",
                        "app_version": env!("CARGO_PKG_VERSION"),
                        "device_name": cfg.device_name,
                    }))
                    .send()
                    .await
                    .map_err(|e| format!("pair request failed: {}", format_error_chain(&e)))?;
                let body: PairResponse = resp
                    .json()
                    .await
                    .map_err(|e| format!("invalid pair response: {e}"))?;
                if !body.success {
                    return Err(body.error.unwrap_or_else(|| "pairing rejected".into()));
                }
                let creds = SealedCredentials {
                    sid: body.sid.clone(),
                    acct: body.acct.clone(),
                    gateway_url: body.gateway_url,
                    token: body.token,
                    allow_hosts: if body.allow_hosts.is_empty() {
                        cfg.allow_hosts.clone()
                    } else {
                        body.allow_hosts.clone()
                    },
                    vpn_allowed: body.vpn_allowed,
                };
                config::save_credentials(&self.data_dir, &creds).map_err(|e| e.to_string())?;
                {
                    let mut st = self.state.write().await;
                    st.paired = true;
                    st.sid = Some(creds.sid);
                    st.acct = creds.acct;
                    st.allow_hosts = creds.allow_hosts;
                    st.vpn_allowed = creds.vpn_allowed;
                    st.last_error = None;
                    st.state = TunnelState::Connecting;
                }
                *self.run_requested.write().await = true;
                self.cancel_active_session().await;
                self.wake.notify_one();
            }
        }
        Ok(self.snapshot().await)
    }

    async fn cancel_active_session(&self) {
        if let Some(tok) = self.session_cancel.write().await.take() {
            tok.cancel();
        }
    }
}

fn initial_snapshot(cfg: &GatewayConfig, creds: Option<&SealedCredentials>) -> GatewayStatusSnapshot {
    GatewayStatusSnapshot {
        state: if creds.is_some() {
            TunnelState::Stopped
        } else {
            TunnelState::Unpaired
        },
        paired: creds.is_some(),
        sid: creds.map(|c| c.sid.clone()),
        acct: creds.and_then(|c| c.acct.clone()),
        consent_granted: cfg.consent_granted,
        autostart: cfg.autostart,
        device_name: cfg.device_name.clone(),
        safe_dry_run: cfg.safe_dry_run,
        gateway_disabled: cfg.gateway_disabled,
        reauth_reason: None,
        last_error: None,
        allow_hosts: creds
            .map(|c| c.allow_hosts.clone())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| cfg.allow_hosts.clone()),
        vpn_allowed: creds.map(|c| c.vpn_allowed).unwrap_or(false),
        frames_processed: 0,
    }
}

pub fn start_controller(
    data_dir: PathBuf,
    shutdown: CancellationToken,
) -> (GatewayControllerHandle, tokio::task::JoinHandle<()>) {
    let cfg = config::load_config(&data_dir).unwrap_or_default();
    let creds = config::load_credentials(&data_dir).ok().flatten();
    let auto_start = cfg.consent_granted && cfg.autostart && creds.is_some() && !cfg.gateway_disabled;

    let handle = GatewayControllerHandle {
        data_dir,
        state: Arc::new(RwLock::new(initial_snapshot(&cfg, creds.as_ref()))),
        proc_ctx: Arc::new(ProcContext::new(cfg.safe_dry_run, cfg.ping_interval_ms)),
        wake: Arc::new(Notify::new()),
        run_requested: Arc::new(RwLock::new(auto_start)),
        session_cancel: Arc::new(RwLock::new(None)),
    };

    let task_handle = handle.clone();
    let task = tokio::spawn(async move {
        controller_loop(task_handle, shutdown).await;
    });

    (handle, task)
}

async fn controller_loop(handle: GatewayControllerHandle, shutdown: CancellationToken) {
    let mut backoff_secs = 1u64;

    loop {
        if shutdown.is_cancelled() {
            break;
        }

        let want_run = *handle.run_requested.read().await;
        let cfg = match config::load_config(&handle.data_dir) {
            Ok(c) => c,
            Err(e) => {
                handle.state.write().await.last_error = Some(e.to_string());
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                continue;
            }
        };

        if cfg.gateway_disabled {
            handle.state.write().await.state = TunnelState::DisabledByServer;
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = handle.wake.notified() => {}
                _ = tokio::time::sleep(std::time::Duration::from_secs(10)) => {}
            }
            continue;
        }

        let creds = match config::load_credentials(&handle.data_dir) {
            Ok(Some(c)) => c,
            Ok(None) => {
                handle.state.write().await.state = TunnelState::Unpaired;
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = handle.wake.notified() => {}
                }
                continue;
            }
            Err(e) => {
                handle.state.write().await.last_error = Some(format!("credentials unseal error: {e}"));
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = handle.wake.notified() => {}
                    _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => {}
                }
                continue;
            }
        };

        if !want_run || !cfg.consent_granted {
            handle.state.write().await.state = TunnelState::Stopped;
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = handle.wake.notified() => {}
            }
            continue;
        }

        handle.state.write().await.state = TunnelState::Connecting;

        match fetch_gateway_token(&cfg, &creds).await {
            Ok(tok_resp) => {
                if tok_resp.gateway_disabled {
                    handle.state.write().await.state = TunnelState::DisabledByServer;
                    handle.state.write().await.gateway_disabled = true;
                    continue;
                }

                let allow_hosts = if tok_resp.allow_hosts.is_empty() {
                    creds.allow_hosts.clone()
                } else {
                    tok_resp.allow_hosts.clone()
                };

                let sess_cancel = shutdown.child_token();
                *handle.session_cancel.write().await = Some(sess_cancel.clone());

                let connect_res = tokio::select! {
                    _ = sess_cancel.cancelled() => {
                        *handle.session_cancel.write().await = None;
                        continue;
                    }
                    r = connect_gateway_ws(
                        &tok_resp.gateway_url,
                        &tok_resp.token,
                        cfg.allow_loopback_http,
                        cfg.tls_ca_cert_path.as_deref(),
                    ) => r,
                };

                match connect_res {
                    Ok(ws) => {
                        backoff_secs = 1;
                        {
                            let mut st = handle.state.write().await;
                            st.state = TunnelState::Connected;
                            st.last_error = None;
                            st.reauth_reason = None;
                            st.allow_hosts = allow_hosts.clone();
                            st.vpn_allowed = tok_resp.vpn_allowed;
                        }

                        let (sig_tx, mut sig_rx) = mpsc::unbounded_channel();

                        let sig_handle = handle.clone();
                        let sig_cancel = sess_cancel.clone();
                        let sig_task = tokio::spawn(async move {
                            while let Some(sig) = sig_rx.recv().await {
                                match sig {
                                    MuxSignal::RefreshConfig(reason) => {
                                        tracing::info!(reason = %reason, "Server requested tunnel refresh");
                                        sig_cancel.cancel();
                                        break;
                                    }
                                    MuxSignal::ReauthRequired { acct, reason } => {
                                        let mut st = sig_handle.state.write().await;
                                        st.state = TunnelState::ReauthRequired;
                                        st.reauth_reason = Some(format!("{acct}: {reason}"));
                                    }
                                }
                            }
                        });

                        let res = run_yamux_client(
                            crate::tunnel::wsio::WsByteStream::new(ws),
                            allow_hosts,
                            tok_resp.vpn_allowed,
                            cfg.allow_loopback_http,
                            handle.proc_ctx.clone(),
                            sig_tx,
                            sess_cancel.clone(),
                        )
                        .await;

                        sess_cancel.cancel();
                        let _ = sig_task.await;
                        *handle.session_cancel.write().await = None;

                        if let Err(err) = res {
                            handle.state.write().await.last_error = Some(err);
                        }
                    }
                    Err(err) => {
                        *handle.session_cancel.write().await = None;
                        handle.state.write().await.last_error = Some(err);
                    }
                }
            }
            Err(TokenFetchError::Revoked(msg)) => {
                tracing::warn!(reason = %msg, "Device session revoked or not registered; clearing pairing");
                let _ = config::clear_credentials(&handle.data_dir);
                *handle.run_requested.write().await = false;
                let mut st = handle.state.write().await;
                st.paired = false;
                st.sid = None;
                st.state = TunnelState::Unpaired;
                st.last_error = Some(msg);
                continue;
            }
            Err(TokenFetchError::Transient(msg)) => {
                handle.state.write().await.last_error = Some(msg);
            }
        }

        handle.state.write().await.state = TunnelState::BackingOff;
        let delay = std::time::Duration::from_secs(backoff_secs);
        backoff_secs = (backoff_secs * 2).min(30);

        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = handle.wake.notified() => {
                backoff_secs = 1;
            }
            _ = tokio::time::sleep(delay) => {}
        }
    }
}

enum TokenFetchError {
    Revoked(String),
    Transient(String),
}

fn format_error_chain(err: &dyn std::error::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut cur = err.source();
    while let Some(src) = cur {
        let s = src.to_string();
        if parts.last().map(String::as_str) != Some(s.as_str()) {
            parts.push(s);
        }
        cur = src.source();
    }
    parts.join(": ")
}

async fn fetch_gateway_token(
    cfg: &GatewayConfig,
    creds: &SealedCredentials,
) -> Result<TokenResponse, TokenFetchError> {
    let client = config::build_api_http_client(cfg)
        .map_err(|e| TokenFetchError::Transient(e.to_string()))?;
    let url = format!("{}/api/device/gateway/token", cfg.api_origin.trim_end_matches('/'));
    let resp = client
        .post(&url)
        .json(&serde_json::json!({
            "sid": creds.sid,
            "token": creds.token,
        }))
        .send()
        .await
        .map_err(|e| {
            TokenFetchError::Transient(format!("token request failed: {}", format_error_chain(&e)))
        })?;

    let status = resp.status();
    let body: TokenResponse = resp
        .json()
        .await
        .map_err(|e| TokenFetchError::Transient(format!("invalid token response: {e}")))?;

    if matches!(body.code.as_deref(), Some("session_revoked") | Some("not_a_device"))
        || status == reqwest::StatusCode::UNAUTHORIZED
    {
        return Err(TokenFetchError::Revoked(
            body.error
                .or(body.code)
                .unwrap_or_else(|| "session_revoked".into()),
        ));
    }

    if !status.is_success() {
        return Err(TokenFetchError::Transient(
            body.error.unwrap_or_else(|| format!("HTTP {status}")),
        ));
    }

    Ok(body)
}
