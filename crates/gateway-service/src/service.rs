//! Windows Service Control Manager (SCM) integration for `LeadBridgeGateway`.

use crate::config;
use std::path::Path;
use thiserror::Error;

pub const SERVICE_NAME: &str = "LeadBridgeGateway";
pub const SERVICE_DISPLAY_NAME: &str = "LeadBridge Local Background Gateway";

#[derive(Debug, Error)]
pub enum ServiceError {
    #[error("win32 service error: {0}")]
    Win32(String),
    #[error("config error: {0}")]
    Config(#[from] config::ConfigError),
    #[error("windows SCM is only supported on Windows")]
    Unsupported,
}

pub fn prepare_dirs() -> Result<std::path::PathBuf, ServiceError> {
    let dir = config::resolve_data_dir(true);
    config::ensure_data_dir(&dir)?;
    Ok(dir)
}

#[cfg(windows)]
pub fn install_service(exe_path: &Path) -> Result<(), ServiceError> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Services::{
        CloseServiceHandle, CreateServiceW, OpenSCManagerW, SC_MANAGER_CREATE_SERVICE,
        SERVICE_AUTO_START, SERVICE_ERROR_NORMAL, SERVICE_WIN32_OWN_PROCESS,
    };

    let _ = prepare_dirs()?;
    let cmd = format!("\"{}\" run", exe_path.display());
    let name_w: Vec<u16> = SERVICE_NAME.encode_utf16().chain(Some(0)).collect();
    let display_w: Vec<u16> = SERVICE_DISPLAY_NAME.encode_utf16().chain(Some(0)).collect();
    let cmd_w: Vec<u16> = cmd.encode_utf16().chain(Some(0)).collect();

    unsafe {
        let scm = OpenSCManagerW(None, None, SC_MANAGER_CREATE_SERVICE)
            .map_err(|e| ServiceError::Win32(format!("OpenSCManagerW: {e}")))?;
        let svc_res = CreateServiceW(
            scm,
            PCWSTR(name_w.as_ptr()),
            PCWSTR(display_w.as_ptr()),
            windows::Win32::System::Services::SERVICE_ALL_ACCESS,
            SERVICE_WIN32_OWN_PROCESS,
            SERVICE_AUTO_START,
            SERVICE_ERROR_NORMAL,
            PCWSTR(cmd_w.as_ptr()),
            None,
            None,
            None,
            None,
            None,
        );
        let _ = CloseServiceHandle(scm);
        let svc = svc_res.map_err(|e| ServiceError::Win32(format!("CreateServiceW: {e}")))?;
        let _ = CloseServiceHandle(svc);
    }
    Ok(())
}

#[cfg(windows)]
pub fn repair_service(exe_path: &Path) -> Result<(), ServiceError> {
    let _ = prepare_dirs()?;
    if uninstall_service().is_ok() {
        std::thread::sleep(std::time::Duration::from_millis(400));
    }
    install_service(exe_path)?;
    start_registered_service()?;
    Ok(())
}

#[cfg(windows)]
pub fn start_registered_service() -> Result<(), ServiceError> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Services::{
        CloseServiceHandle, OpenSCManagerW, OpenServiceW, StartServiceW, SC_MANAGER_CONNECT,
        SERVICE_START,
    };

    let name_w: Vec<u16> = SERVICE_NAME.encode_utf16().chain(Some(0)).collect();
    unsafe {
        let scm = OpenSCManagerW(None, None, SC_MANAGER_CONNECT)
            .map_err(|e| ServiceError::Win32(format!("OpenSCManagerW: {e}")))?;
        let svc = OpenServiceW(scm, PCWSTR(name_w.as_ptr()), SERVICE_START);
        let _ = CloseServiceHandle(scm);
        let svc = svc.map_err(|e| ServiceError::Win32(format!("OpenServiceW: {e}")))?;
        let res = StartServiceW(svc, None);
        let _ = CloseServiceHandle(svc);
        res.map_err(|e| ServiceError::Win32(format!("StartServiceW: {e}")))?;
    }
    Ok(())
}

#[cfg(windows)]
pub fn uninstall_service() -> Result<(), ServiceError> {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::DELETE;
    use windows::Win32::System::Services::{
        CloseServiceHandle, ControlService, DeleteService, OpenSCManagerW, OpenServiceW,
        SC_MANAGER_CONNECT, SERVICE_CONTROL_STOP, SERVICE_STATUS, SERVICE_STOP,
    };

    let name_w: Vec<u16> = SERVICE_NAME.encode_utf16().chain(Some(0)).collect();
    unsafe {
        let scm = OpenSCManagerW(None, None, SC_MANAGER_CONNECT)
            .map_err(|e| ServiceError::Win32(format!("OpenSCManagerW: {e}")))?;
        let svc = OpenServiceW(scm, PCWSTR(name_w.as_ptr()), SERVICE_STOP | DELETE.0);
        let _ = CloseServiceHandle(scm);
        let svc = svc.map_err(|e| ServiceError::Win32(format!("OpenServiceW: {e}")))?;
        let mut status = SERVICE_STATUS::default();
        let _ = ControlService(svc, SERVICE_CONTROL_STOP, &mut status);
        let res = DeleteService(svc);
        let _ = CloseServiceHandle(svc);
        res.map_err(|e| ServiceError::Win32(format!("DeleteService: {e}")))?;
    }
    Ok(())
}

#[cfg(windows)]
pub fn run_windows_service<F>(run_fn: F) -> Result<(), ServiceError>
where
    F: FnOnce(tokio_util::sync::CancellationToken) + Send + 'static,
{
    use std::sync::{Mutex, OnceLock};
    use tokio_util::sync::CancellationToken;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::System::Services::{
        RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW,
        SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP, SERVICE_CONTROL_INTERROGATE,
        SERVICE_CONTROL_SHUTDOWN, SERVICE_CONTROL_STOP, SERVICE_RUNNING, SERVICE_START_PENDING,
        SERVICE_STATUS, SERVICE_STATUS_HANDLE, SERVICE_STOPPED, SERVICE_STOP_PENDING,
        SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
    };

    struct ServiceRuntime {
        status_handle_raw: usize,
        shutdown: CancellationToken,
    }

    static RUNTIME: OnceLock<Mutex<Option<ServiceRuntime>>> = OnceLock::new();
    static RUNNER: OnceLock<Mutex<Option<Box<dyn FnOnce(CancellationToken) + Send>>>> =
        OnceLock::new();

    unsafe extern "system" fn ctrl_handler(
        control: u32,
        _event_type: u32,
        _event_data: *mut core::ffi::c_void,
        _context: *mut core::ffi::c_void,
    ) -> u32 {
        match control {
            SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
                if let Some(lock) = RUNTIME.get() {
                    if let Ok(guard) = lock.lock() {
                        if let Some(rt) = guard.as_ref() {
                            let status = SERVICE_STATUS {
                                dwServiceType: SERVICE_WIN32_OWN_PROCESS,
                                dwCurrentState: SERVICE_STOP_PENDING,
                                dwWaitHint: 5000,
                                ..Default::default()
                            };
                            let _ = SetServiceStatus(
                                SERVICE_STATUS_HANDLE(rt.status_handle_raw as *mut core::ffi::c_void),
                                &status,
                            );
                            rt.shutdown.cancel();
                        }
                    }
                }
                0
            }
            SERVICE_CONTROL_INTERROGATE => 0,
            _ => 0,
        }
    }

    unsafe extern "system" fn service_main(_argc: u32, _argv: *mut PWSTR) {
        let name_w: Vec<u16> = SERVICE_NAME.encode_utf16().chain(Some(0)).collect();
        let Ok(handle) = RegisterServiceCtrlHandlerExW(
            PCWSTR(name_w.as_ptr()),
            Some(ctrl_handler),
            None,
        ) else {
            return;
        };

        let pending = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: SERVICE_START_PENDING,
            dwWaitHint: 3000,
            ..Default::default()
        };
        let _ = SetServiceStatus(handle, &pending);

        let token = CancellationToken::new();
        let _ = RUNTIME.get_or_init(|| Mutex::new(None)).lock().map(|mut g| {
            *g = Some(ServiceRuntime {
                status_handle_raw: handle.0 as usize,
                shutdown: token.clone(),
            });
        });

        let running = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: SERVICE_RUNNING,
            dwControlsAccepted: SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN,
            ..Default::default()
        };
        let _ = SetServiceStatus(handle, &running);

        if let Some(runner_cell) = RUNNER.get() {
            if let Ok(mut guard) = runner_cell.lock() {
                if let Some(f) = guard.take() {
                    f(token);
                }
            }
        }

        let stopped = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: SERVICE_STOPPED,
            ..Default::default()
        };
        let _ = SetServiceStatus(handle, &stopped);
    }

    let _ = RUNNER.get_or_init(|| Mutex::new(None)).lock().map(|mut g| {
        *g = Some(Box::new(run_fn));
    });

    let mut name_w: Vec<u16> = SERVICE_NAME.encode_utf16().chain(Some(0)).collect();
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(name_w.as_mut_ptr()),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];

    unsafe {
        StartServiceCtrlDispatcherW(table.as_ptr())
            .map_err(|e| ServiceError::Win32(format!("StartServiceCtrlDispatcherW: {e}")))?;
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn install_service(_exe_path: &Path) -> Result<(), ServiceError> {
    Err(ServiceError::Unsupported)
}

#[cfg(not(windows))]
pub fn repair_service(_exe_path: &Path) -> Result<(), ServiceError> {
    Err(ServiceError::Unsupported)
}

#[cfg(not(windows))]
pub fn uninstall_service() -> Result<(), ServiceError> {
    Err(ServiceError::Unsupported)
}

#[cfg(not(windows))]
pub fn run_windows_service<F>(_run_fn: F) -> Result<(), ServiceError>
where
    F: FnOnce(tokio_util::sync::CancellationToken) + Send + 'static,
{
    Err(ServiceError::Unsupported)
}
