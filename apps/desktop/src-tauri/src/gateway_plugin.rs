//! Internal Tauri v2 `gateway` plugin (`plugin:gateway|*`) plus top-level
//! `gateway_start_service`, `gateway_sync`, and `gateway_requests` commands.

use crate::login::{run_indiamart_relogin, ReloginResult};
use crate::net::{execute_native_request, NativeHttpRequest};
use crate::pipe_client::{send_pipe_command, GatewayPipeStatus};
use crate::vault;
use base64::Engine;
use serde::Serialize;
use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle,
};

#[derive(Debug, Serialize)]
pub struct GatewaySyncResult {
    pub synced: bool,
    pub paired: bool,
    pub sid: Option<String>,
    pub acct: Option<String>,
    pub gateway_disabled: bool,
    pub pipe_status: Option<GatewayPipeStatus>,
    pub message: String,
}

async fn api_json(method: &str, path: &str, body: Option<serde_json::Value>) -> Result<(u16, serde_json::Value), String> {
    let body_b64 = body.map(|v| {
        base64::engine::general_purpose::STANDARD.encode(serde_json::to_vec(&v).unwrap_or_default())
    });
    let resp = execute_native_request(NativeHttpRequest {
        method: method.into(),
        path: path.into(),
        headers: [("Content-Type".to_string(), "application/json".to_string())]
            .into_iter()
            .collect(),
        body_b64,
        frontend_route: Some("/gateway".into()),
    })
    .await?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&resp.body_b64)
        .unwrap_or_default();
    let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    Ok((resp.status, json))
}

fn spawn_bundled_gateway_console(sibling: &std::path::Path) -> Result<(), String> {
    let mut cmd = std::process::Command::new(sibling);
    cmd.arg("--console");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if !cfg!(debug_assertions) {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
    }
    cmd.spawn()
        .map_err(|e| format!("spawn {} --console: {e}", sibling.display()))?;
    Ok(())
}

#[tauri::command]
pub async fn gateway_start_service() -> Result<serde_json::Value, String> {
    if send_pipe_command(serde_json::json!({ "cmd": "status" })).await.is_ok() {
        return Ok(serde_json::json!({ "started": true, "mode": "already_running" }));
    }

    let dev_mode = std::env::var("GATEWAY_DEV_MODE")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(true);

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let sibling = exe_dir
        .map(|d| d.join("leadbridge-gateway.exe"))
        .filter(|p| p.exists());

    if dev_mode {
        if let Some(bin) = &sibling {
            spawn_bundled_gateway_console(bin)?;
        } else {
            std::process::Command::new("cargo")
                .args(["run", "-p", "leadbridge-gateway", "--", "--console"])
                .spawn()
                .map_err(|e| format!("spawn cargo leadbridge-gateway --console: {e}"))?;
        }
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
        return Ok(serde_json::json!({ "started": true, "mode": "console_dev" }));
    }

    let sc = std::process::Command::new("sc.exe")
        .args(["start", "LeadBridgeGateway"])
        .output();

    if let Ok(out) = sc {
        if out.status.success() {
            return Ok(serde_json::json!({ "started": true, "mode": "windows_service" }));
        }
    }

    if let Some(bin) = &sibling {
        spawn_bundled_gateway_console(bin)?;
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
        return Ok(serde_json::json!({ "started": true, "mode": "bundled_sidecar" }));
    }

    let exe_path = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("leadbridge-gateway.exe")))
        .unwrap_or_else(|| std::path::PathBuf::from("leadbridge-gateway.exe"));

    let ps_cmd = format!(
        "Start-Process -FilePath '{}' -ArgumentList 'repair' -Verb RunAs",
        exe_path.display().to_string().replace('\'', "''")
    );
    let elevated = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &ps_cmd])
        .status()
        .map_err(|e| format!("elevated repair launch failed: {e}"))?;

    if !elevated.success() {
        return Err("User declined elevation or service repair failed".into());
    }
    Ok(serde_json::json!({ "started": true, "mode": "elevated_repair" }))
}

#[tauri::command]
pub async fn gateway_sync() -> Result<GatewaySyncResult, String> {
    let pipe_status = match send_pipe_command(serde_json::json!({ "cmd": "status" })).await {
        Ok(st) => st,
        Err(_) => {
            let _ = gateway_start_service().await?;
            let mut last_err = String::from("Gateway named pipe did not respond after startup");
            let mut resolved = None;
            for _ in 0..8 {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                match send_pipe_command(serde_json::json!({ "cmd": "status" })).await {
                    Ok(st) => {
                        resolved = Some(st);
                        break;
                    }
                    Err(e) => last_err = e,
                }
            }
            resolved.ok_or(last_err)?
        }
    };

    let consent_granted = pipe_status
        .status
        .as_ref()
        .and_then(|s| s.get("consent_granted"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !consent_granted {
        return Err(
            "Explicit consent required before pairing gateway. Check the consent box or use Consent & Connect."
                .into(),
        );
    }

    let (me_status, me_json) = api_json("GET", "/api/auth/me", None).await?;
    if me_status != 200 {
        return Err(format!("GET /api/auth/me returned HTTP {me_status}"));
    }

    let acct = me_json
        .get("imGlid")
        .and_then(|v| v.as_str())
        .or_else(|| me_json.get("imAccountId").and_then(|v| v.as_str()))
        .map(String::from);
    let gateway_disabled = me_json
        .get("gateway_disabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if gateway_disabled {
        return Ok(GatewaySyncResult {
            synced: true,
            paired: false,
            sid: None,
            acct,
            gateway_disabled: true,
            pipe_status: Some(pipe_status),
            message: "Gateway disabled by backend policy".into(),
        });
    }

    let current_sid = pipe_status
        .status
        .as_ref()
        .and_then(|s| s.get("sid"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let current_paired = pipe_status
        .status
        .as_ref()
        .and_then(|s| s.get("paired"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut needs_pair = !current_paired || current_sid.is_none();
    if !needs_pair {
        if let Some(sid) = &current_sid {
            let q = format!(
                "/api/device/gateway/covers?sid={}&acct={}",
                sid,
                acct.as_deref().unwrap_or("")
            );
            let (_, cov) = api_json("GET", &q, None).await?;
            if cov.get("covered").and_then(|v| v.as_bool()) != Some(true) {
                let _ = send_pipe_command(serde_json::json!({ "cmd": "unpair" })).await;
                needs_pair = true;
            }
        }
    }

    let final_status = if needs_pair {
        let (_, code_json) = api_json(
            "POST",
            "/api/device/gateway/pair-code",
            Some(serde_json::json!({ "acct": acct })),
        )
        .await?;
        let code = code_json
            .get("code")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "missing pairing code from backend".to_string())?;
        send_pipe_command(serde_json::json!({
            "cmd": "pair",
            "code": code,
            "acct": acct,
        }))
        .await?
    } else {
        send_pipe_command(serde_json::json!({ "cmd": "start" })).await?
    };

    let sid = final_status
        .status
        .as_ref()
        .and_then(|s| s.get("sid"))
        .and_then(|v| v.as_str())
        .map(String::from);

    let device_name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "LeadBridge-PC".into());
    let _ = api_json(
        "PUT",
        "/api/gateway/device-name",
        Some(serde_json::json!({ "sid": sid, "deviceName": device_name })),
    )
    .await;

    Ok(GatewaySyncResult {
        synced: true,
        paired: final_status
            .status
            .as_ref()
            .and_then(|s| s.get("paired"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        sid,
        acct,
        gateway_disabled: false,
        pipe_status: Some(final_status),
        message: "Gateway synchronized and connected".into(),
    })
}

#[tauri::command]
pub async fn gateway_stop_for_update() -> Result<serde_json::Value, String> {
    let _ = send_pipe_command(serde_json::json!({ "cmd": "stop" })).await;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new("sc.exe")
            .args(["stop", "LeadBridgeGateway"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        let _ = std::process::Command::new("taskkill.exe")
            .args(["/F", "/IM", "leadbridge-gateway.exe"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    tokio::time::sleep(std::time::Duration::from_millis(350)).await;
    Ok(serde_json::json!({ "stopped": true }))
}

#[tauri::command]
pub async fn gateway_requests() -> Result<serde_json::Value, String> {
    let pipe = send_pipe_command(serde_json::json!({ "cmd": "status" })).await.ok();
    let (_, inspector) = api_json("GET", "/api/gateway/inspector", None).await?;
    Ok(serde_json::json!({
        "pipe": pipe,
        "inspector": inspector,
    }))
}

#[tauri::command]
async fn status() -> Result<GatewayPipeStatus, String> {
    send_pipe_command(serde_json::json!({ "cmd": "status" })).await
}

#[tauri::command]
async fn pair(code: String, acct: Option<String>) -> Result<GatewayPipeStatus, String> {
    send_pipe_command(serde_json::json!({ "cmd": "pair", "code": code, "acct": acct })).await
}

#[tauri::command]
async fn start() -> Result<GatewayPipeStatus, String> {
    send_pipe_command(serde_json::json!({ "cmd": "start" })).await
}

#[tauri::command]
async fn stop() -> Result<GatewayPipeStatus, String> {
    send_pipe_command(serde_json::json!({ "cmd": "stop" })).await
}

#[tauri::command]
async fn unpair() -> Result<GatewayPipeStatus, String> {
    send_pipe_command(serde_json::json!({ "cmd": "unpair" })).await
}

#[tauri::command]
async fn set_consent(granted: bool) -> Result<GatewayPipeStatus, String> {
    vault::set_vault_consent(granted)?;
    send_pipe_command(serde_json::json!({ "cmd": "set_consent", "granted": granted })).await
}

#[tauri::command]
async fn device_name(name: String) -> Result<GatewayPipeStatus, String> {
    send_pipe_command(serde_json::json!({ "cmd": "device_name", "name": name })).await
}

#[tauri::command]
async fn indiamart_login(app: AppHandle) -> Result<ReloginResult, String> {
    run_indiamart_relogin(app).await
}

pub fn init_gateway_plugin() -> TauriPlugin<tauri::Wry> {
    Builder::new("gateway")
        .invoke_handler(tauri::generate_handler![
            status,
            pair,
            start,
            stop,
            unpair,
            set_consent,
            device_name,
            indiamart_login,
        ])
        .build()
}
