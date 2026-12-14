//! Mutually verified Windows Named Pipe client (`\\.\pipe\leadbridge-gateway`).
//!
//! Before trusting pipe responses, verifies the pipe server owner SID via
//! `GetSecurityInfo` + `ConvertSidToStringSidW` against the current user SID,
//! `NT AUTHORITY\SYSTEM` (`S-1-5-18`), or `BUILTIN\Administrators` (`S-1-5-32-544`).

use leadbridge_tunnel_proto::GATEWAY_PIPE_PATH;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Debug, Clone, Serialize)]
pub struct PipeDiag {
    pub pipe_path: String,
    pub server_sid: Option<String>,
    pub sid_verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayPipeStatus {
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub caller_exe: Option<String>,
    #[serde(default)]
    pub caller_verified: Option<bool>,
    #[serde(default)]
    pub status: Option<serde_json::Value>,
    #[serde(default)]
    pub server_sid: Option<String>,
    #[serde(default)]
    pub sid_verified: bool,
}

pub fn is_trusted_pipe_server_sid(sid: &str, current_user_sid: Option<&str>) -> bool {
    if sid == "S-1-5-18" || sid == "S-1-5-32-544" {
        return true;
    }
    if let Some(me) = current_user_sid {
        if sid == me {
            return true;
        }
    }
    false
}

#[cfg(windows)]
fn current_user_sid() -> Option<String> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
        let mut buf = vec![0u8; needed as usize];
        let res = if GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut c_void),
            needed,
            &mut needed,
        )
        .is_ok()
        {
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut ptr = windows::core::PWSTR::null();
            if ConvertSidToStringSidW(user.User.Sid, &mut ptr).is_ok() {
                let s = ptr.to_string().ok();
                let _ = LocalFree(HLOCAL(ptr.0 as _));
                s
            } else {
                None
            }
        } else {
            None
        };
        let _ = CloseHandle(token);
        res
    }
}

#[cfg(windows)]
fn verify_pipe_server_sid(raw_handle: isize) -> Result<String, String> {
    use windows::Win32::Foundation::{LocalFree, HANDLE, HLOCAL};
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, GetSecurityInfo, SE_KERNEL_OBJECT,
    };
    use windows::Win32::Security::{OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID};

    unsafe {
        let mut owner_sid = PSID::default();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let err = GetSecurityInfo(
            HANDLE(raw_handle as _),
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            Some(&mut owner_sid),
            None,
            None,
            None,
            Some(&mut sd),
        );
        if err.0 != 0 {
            return Err(format!("GetSecurityInfo failed: {}", err.0));
        }

        let mut sid_ptr = windows::core::PWSTR::null();
        let conv = ConvertSidToStringSidW(owner_sid, &mut sid_ptr);
        let sid_str = if conv.is_ok() {
            let s = sid_ptr.to_string().map_err(|e| e.to_string());
            let _ = LocalFree(HLOCAL(sid_ptr.0 as _));
            s
        } else {
            Err("ConvertSidToStringSidW failed".into())
        };
        let _ = LocalFree(HLOCAL(sd.0));

        let sid_str = sid_str?;
        let me = current_user_sid();
        if !is_trusted_pipe_server_sid(&sid_str, me.as_deref()) {
            return Err(format!("untrusted pipe server SID: {sid_str}"));
        }
        Ok(sid_str)
    }
}

#[cfg(windows)]
fn is_pipe_busy_error(err: &std::io::Error) -> bool {
    err.raw_os_error() == Some(231)
}

#[cfg(windows)]
async fn open_pipe_with_retry() -> Result<tokio::net::windows::named_pipe::NamedPipeClient, String> {
    use tokio::net::windows::named_pipe::ClientOptions;

    let mut attempts = 0usize;
    loop {
        match ClientOptions::new().open(GATEWAY_PIPE_PATH) {
            Ok(client) => return Ok(client),
            Err(err) if is_pipe_busy_error(&err) && attempts < 40 => {
                attempts += 1;
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            Err(err) => {
                return Err(format!("gateway pipe unavailable ({GATEWAY_PIPE_PATH}): {err}"));
            }
        }
    }
}

#[cfg(windows)]
pub async fn send_pipe_command(payload: serde_json::Value) -> Result<GatewayPipeStatus, String> {
    use std::os::windows::io::AsRawHandle;

    let client = open_pipe_with_retry().await?;
    let server_sid = verify_pipe_server_sid(client.as_raw_handle() as isize)?;

    let (read_half, mut write_half) = tokio::io::split(client);
    let mut line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    line.push('\n');

    let exchange = async {
        write_half
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("pipe write: {e}"))?;
        write_half
            .flush()
            .await
            .map_err(|e| format!("pipe flush: {e}"))?;

        let mut reader = BufReader::new(read_half);
        let mut resp_line = String::new();
        reader
            .read_line(&mut resp_line)
            .await
            .map_err(|e| format!("pipe read: {e}"))?;
        Ok::<String, String>(resp_line)
    };

    let resp_line = tokio::time::timeout(std::time::Duration::from_secs(6), exchange)
        .await
        .map_err(|_| format!("gateway pipe request timed out ({GATEWAY_PIPE_PATH})"))??;

    let mut resp: GatewayPipeStatus =
        serde_json::from_str(resp_line.trim()).map_err(|e| format!("pipe json: {e}"))?;
    resp.server_sid = Some(server_sid);
    resp.sid_verified = true;
    Ok(resp)
}

#[cfg(not(windows))]
pub async fn send_pipe_command(_payload: serde_json::Value) -> Result<GatewayPipeStatus, String> {
    Err("Windows Named Pipe client is only supported on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trusts_system_admins_and_current_user_sid_only() {
        assert!(is_trusted_pipe_server_sid("S-1-5-18", None));
        assert!(is_trusted_pipe_server_sid("S-1-5-32-544", None));
        assert!(is_trusted_pipe_server_sid("S-1-5-21-100-200-300-1001", Some("S-1-5-21-100-200-300-1001")));
        assert!(!is_trusted_pipe_server_sid("S-1-5-21-999-888-777-1002", Some("S-1-5-21-100-200-300-1001")));
    }

    #[cfg(windows)]
    #[test]
    fn recognizes_pipe_busy_os_error_231() {
        assert!(is_pipe_busy_error(&std::io::Error::from_raw_os_error(231)));
        assert!(!is_pipe_busy_error(&std::io::Error::from_raw_os_error(2)));
    }
}
