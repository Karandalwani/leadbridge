//! Mutually verified Windows Named Pipe server (`\\.\pipe\leadbridge-gateway`).
//!
//! Enforces:
//! - Restrictive SDDL ACL (SYSTEM, Built-in Administrators, and Owner/Current User).
//! - Client process identification via `GetNamedPipeClientProcessId` -> `OpenProcess`
//!   -> `QueryFullProcessImageNameW`.
//! - Mutating commands (`start`, `stop`, `pair`, `unpair`, `set_autostart`, `set_consent`,
//!   `device_name`) are strictly restricted to `leadbridge-client.exe`; other callers are
//!   denied mutations (`unauthorized_caller`).

use crate::tunnel::controller::{GatewayCommand, GatewayControllerHandle, GatewayStatusSnapshot};
use leadbridge_tunnel_proto::GATEWAY_PIPE_PATH;
use serde::{Deserialize, Serialize};
use std::path::Path;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum PipeRequest {
    Status,
    Start,
    Stop,
    Pair { code: String, acct: Option<String> },
    Unpair,
    SetAutostart { enabled: bool },
    SetConsent { granted: bool },
    DeviceName { name: String },
}

#[derive(Debug, Serialize)]
pub struct PipeResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_exe: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_verified: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<GatewayStatusSnapshot>,
}

impl PipeRequest {
    pub fn is_mutating(&self) -> bool {
        !matches!(self, PipeRequest::Status)
    }
}

/// Extracts lowercased executable file name from a full Windows path.
pub fn extract_exe_basename(image_path: &str) -> String {
    Path::new(image_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Evaluates whether a connected named pipe client executable is authorized to execute
/// mutating gateway commands.
pub fn is_authorized_mutating_caller(image_path: &str, dev_mode: bool) -> bool {
    let name = extract_exe_basename(image_path);
    if name == "leadbridge-client.exe" {
        return true;
    }
    // In local dev mode, allow Tauri debug binary inside target\debug if explicitly built under that name.
    if dev_mode
        && (name == "leadbridge-desktop.exe" || name == "leadbridge-client.exe")
        && image_path.to_ascii_lowercase().contains("target")
    {
        return true;
    }
    false
}

/// Applies caller authorization rules before dispatching a pipe request.
pub async fn handle_pipe_request(
    req: PipeRequest,
    caller_exe: &str,
    dev_mode: bool,
    controller: &GatewayControllerHandle,
) -> PipeResponse {
    let caller_verified = is_authorized_mutating_caller(caller_exe, dev_mode);
    if req.is_mutating() && !caller_verified {
        return PipeResponse {
            ok: false,
            error: Some(format!(
                "unauthorized_caller: '{}' is not permitted to run mutating gateway commands (read-only only)",
                extract_exe_basename(caller_exe)
            )),
            caller_exe: Some(caller_exe.to_string()),
            caller_verified: Some(false),
            status: None,
        };
    }

    let result = match req {
        PipeRequest::Status => Ok(controller.snapshot().await),
        PipeRequest::Start => controller.send_command(GatewayCommand::Start).await,
        PipeRequest::Stop => controller.send_command(GatewayCommand::Stop).await,
        PipeRequest::Pair { code, acct } => {
            controller
                .send_command(GatewayCommand::Pair { code, acct })
                .await
        }
        PipeRequest::Unpair => controller.send_command(GatewayCommand::Unpair).await,
        PipeRequest::SetAutostart { enabled } => {
            controller
                .send_command(GatewayCommand::SetAutostart { enabled })
                .await
        }
        PipeRequest::SetConsent { granted } => {
            controller
                .send_command(GatewayCommand::SetConsent { granted })
                .await
        }
        PipeRequest::DeviceName { name } => {
            controller
                .send_command(GatewayCommand::DeviceName { name })
                .await
        }
    };

    match result {
        Ok(status) => PipeResponse {
            ok: true,
            error: None,
            caller_exe: Some(caller_exe.to_string()),
            caller_verified: Some(caller_verified),
            status: Some(status),
        },
        Err(err) => PipeResponse {
            ok: false,
            error: Some(err),
            caller_exe: Some(caller_exe.to_string()),
            caller_verified: Some(caller_verified),
            status: None,
        },
    }
}

#[cfg(windows)]
pub async fn serve_named_pipe(
    controller: GatewayControllerHandle,
    dev_mode: bool,
    shutdown: CancellationToken,
) -> Result<(), String> {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HANDLE, HLOCAL};
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows::Win32::Security::{
        GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
        TOKEN_USER,
    };
    use windows::Win32::System::Pipes::GetNamedPipeClientProcessId;
    use windows::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    fn current_user_sid_string() -> Option<String> {
        unsafe {
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
            let mut needed = 0u32;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
            let mut buf = vec![0u8; needed as usize];
            if GetTokenInformation(
                token,
                TokenUser,
                Some(buf.as_mut_ptr() as *mut c_void),
                needed,
                &mut needed,
            )
            .is_err()
            {
                let _ = windows::Win32::Foundation::CloseHandle(token);
                return None;
            }
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut str_ptr = windows::core::PWSTR::null();
            let res = if ConvertSidToStringSidW(user.User.Sid, &mut str_ptr).is_ok() {
                let s = str_ptr.to_string().ok();
                let _ = LocalFree(HLOCAL(str_ptr.0 as _));
                s
            } else {
                None
            };
            let _ = windows::Win32::Foundation::CloseHandle(token);
            res
        }
    }

    fn build_sddl_security_descriptor() -> Result<(PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES), String> {
        // SYSTEM full, Administrators full, and Creator/Current User read-write.
        let sddl = if let Some(user_sid) = current_user_sid_string() {
            format!("D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;{user_sid})")
        } else {
            "D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;OW)".to_string()
        };
        let sddl_w: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl_w.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
            .map_err(|e| format!("ConvertStringSecurityDescriptorToSecurityDescriptorW: {e}"))?;
        }
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: false.into(),
        };
        Ok((sd, sa))
    }

    fn query_client_image_path(pipe_raw: isize) -> Result<String, String> {
        unsafe {
            let mut pid = 0u32;
            GetNamedPipeClientProcessId(HANDLE(pipe_raw as _), &mut pid)
                .map_err(|e| format!("GetNamedPipeClientProcessId: {e}"))?;
            let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                .map_err(|e| format!("OpenProcess({pid}): {e}"))?;
            let mut buf = vec![0u16; 1024];
            let mut len = buf.len() as u32;
            let res = QueryFullProcessImageNameW(
                proc_handle,
                PROCESS_NAME_WIN32,
                windows::core::PWSTR(buf.as_mut_ptr()),
                &mut len,
            );
            let _ = windows::Win32::Foundation::CloseHandle(proc_handle);
            res.map_err(|e| format!("QueryFullProcessImageNameW: {e}"))?;
            Ok(String::from_utf16_lossy(&buf[..len as usize]))
        }
    }

    let create_instance = |first: bool| -> Result<tokio::net::windows::named_pipe::NamedPipeServer, String> {
        let (sd, mut sa) = build_sddl_security_descriptor()?;
        let server = unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .create_with_security_attributes_raw(
                    GATEWAY_PIPE_PATH,
                    (&mut sa as *mut SECURITY_ATTRIBUTES) as *mut c_void,
                )
        };
        unsafe {
            let _ = LocalFree(HLOCAL(sd.0));
        }
        server.map_err(|e| format!("NamedPipeServer create error: {e}"))
    };

    use futures::stream::{FuturesUnordered, StreamExt};

    let accept_next = |srv: tokio::net::windows::named_pipe::NamedPipeServer| async move {
        let res = srv.connect().await;
        (srv, res)
    };

    let mut pending = FuturesUnordered::new();
    for idx in 0..4 {
        let srv = create_instance(idx == 0)?;
        pending.push(accept_next(srv));
    }
    tracing::info!(
        pipe = GATEWAY_PIPE_PATH,
        "Named Pipe server listening with SDDL ACL (4 concurrent listeners)"
    );

    loop {
        let next = tokio::select! {
            _ = shutdown.cancelled() => break,
            item = pending.next() => item,
        };
        let Some((connected, accept_res)) = next else {
            break;
        };

        // Always keep 4 instances actively listening in ConnectNamedPipe so
        // overlapping UI polls and mutating commands never hit ERROR_PIPE_BUSY (231).
        match create_instance(false) {
            Ok(replacement) => pending.push(accept_next(replacement)),
            Err(err) => tracing::warn!(error = %err, "Failed creating replacement named pipe instance"),
        }

        if let Err(err) = accept_res {
            tracing::warn!(error = %err, "Named pipe connect error");
            continue;
        }
        let ctrl = controller.clone();

        tokio::spawn(async move {
                    let caller_exe = match query_client_image_path(connected.as_raw_handle() as isize) {
                        Ok(p) => p,
                        Err(e) => {
                            tracing::warn!(error = %e, "Failed to verify named pipe client process");
                            return;
                        }
                    };

                    let (read_half, mut write_half) = tokio::io::split(connected);
                    let mut reader = BufReader::new(read_half);
                    let mut line = String::new();

                    while let Ok(n) = reader.read_line(&mut line).await {
                        if n == 0 {
                            break;
                        }
                        let resp = match serde_json::from_str::<PipeRequest>(line.trim()) {
                            Ok(req) => handle_pipe_request(req, &caller_exe, dev_mode, &ctrl).await,
                            Err(e) => PipeResponse {
                                ok: false,
                                error: Some(format!("invalid pipe request: {e}")),
                                caller_exe: Some(caller_exe.clone()),
                                caller_verified: None,
                                status: None,
                            },
                        };
                        if let Ok(mut out) = serde_json::to_string(&resp) {
                            out.push('\n');
                            if write_half.write_all(out.as_bytes()).await.is_err() {
                                break;
                            }
                            let _ = write_half.flush().await;
                        }
                        line.clear();
                    }
                });
    }
    Ok(())
}

#[cfg(not(windows))]
pub async fn serve_named_pipe(
    _controller: GatewayControllerHandle,
    _dev_mode: bool,
    shutdown: CancellationToken,
) -> Result<(), String> {
    shutdown.cancelled().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unauthorized_caller_cannot_mutate_named_pipe() {
        let dir = tempfile::tempdir().unwrap();
        let handle = crate::tunnel::controller::GatewayControllerHandle::new_for_test(dir.path());

        let denied = handle_pipe_request(
            PipeRequest::Start,
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            false,
            &handle,
        )
        .await;
        assert!(!denied.ok);
        assert!(denied
            .error
            .as_deref()
            .unwrap_or("")
            .contains("unauthorized_caller"));
        assert_eq!(denied.caller_verified, Some(false));

        // Read-only status remains inspectable
        let status_ok = handle_pipe_request(
            PipeRequest::Status,
            r"C:\Windows\System32\cmd.exe",
            false,
            &handle,
        )
        .await;
        assert!(status_ok.ok);

        // Authorized binary may mutate
        let allowed = handle_pipe_request(
            PipeRequest::SetConsent { granted: true },
            r"C:\Program Files\LeadBridge\leadbridge-client.exe",
            false,
            &handle,
        )
        .await;
        assert!(allowed.ok);
        assert_eq!(allowed.caller_verified, Some(true));
    }
}
