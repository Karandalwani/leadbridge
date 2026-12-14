//! Windows IP Helper network change watcher (`NotifyIpInterfaceChange` and
//! `NotifyUnicastIpAddressChange`) waking the tunnel controller on network shifts.

use tokio::sync::mpsc;

#[derive(Debug, Clone, Copy)]
pub enum NetChangeEvent {
    IpInterfaceChanged,
    UnicastAddressChanged,
}

#[cfg(windows)]
pub struct NetworkWatcher {
    iface_handle: windows::Win32::Foundation::HANDLE,
    addr_handle: windows::Win32::Foundation::HANDLE,
    _ctx: Box<WatcherContext>,
}

#[cfg(windows)]
struct WatcherContext {
    tx: mpsc::UnboundedSender<NetChangeEvent>,
}

#[cfg(windows)]
unsafe impl Send for NetworkWatcher {}
#[cfg(windows)]
unsafe impl Sync for NetworkWatcher {}

#[cfg(windows)]
impl NetworkWatcher {
    pub fn start() -> Result<(Self, mpsc::UnboundedReceiver<NetChangeEvent>), String> {
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::NetworkManagement::IpHelper::{
            NotifyIpInterfaceChange, NotifyUnicastIpAddressChange, MIB_IPINTERFACE_ROW,
            MIB_NOTIFICATION_TYPE, MIB_UNICASTIPADDRESS_ROW,
        };
        use windows::Win32::Networking::WinSock::AF_UNSPEC;

        let (tx, rx) = mpsc::unbounded_channel();
        let mut ctx = Box::new(WatcherContext { tx });
        let ctx_ptr = (&mut *ctx) as *mut WatcherContext as *const core::ffi::c_void;

        unsafe extern "system" fn on_iface_change(
            caller_context: *const core::ffi::c_void,
            _row: *const MIB_IPINTERFACE_ROW,
            _notification_type: MIB_NOTIFICATION_TYPE,
        ) {
            if !caller_context.is_null() {
                let ctx = &*(caller_context as *const WatcherContext);
                let _ = ctx.tx.send(NetChangeEvent::IpInterfaceChanged);
            }
        }

        unsafe extern "system" fn on_addr_change(
            caller_context: *const core::ffi::c_void,
            _row: *const MIB_UNICASTIPADDRESS_ROW,
            _notification_type: MIB_NOTIFICATION_TYPE,
        ) {
            if !caller_context.is_null() {
                let ctx = &*(caller_context as *const WatcherContext);
                let _ = ctx.tx.send(NetChangeEvent::UnicastAddressChanged);
            }
        }

        let mut iface_handle = HANDLE::default();
        let mut addr_handle = HANDLE::default();

        unsafe {
            let err1 = NotifyIpInterfaceChange(
                AF_UNSPEC,
                Some(on_iface_change),
                Some(ctx_ptr),
                false,
                &mut iface_handle,
            );
            if err1.0 != 0 {
                return Err(format!("NotifyIpInterfaceChange failed: {}", err1.0));
            }
            let err2 = NotifyUnicastIpAddressChange(
                AF_UNSPEC,
                Some(on_addr_change),
                Some(ctx_ptr),
                false,
                &mut addr_handle,
            );
            if err2.0 != 0 {
                return Err(format!("NotifyUnicastIpAddressChange failed: {}", err2.0));
            }
        }

        Ok((
            Self {
                iface_handle,
                addr_handle,
                _ctx: ctx,
            },
            rx,
        ))
    }
}

#[cfg(windows)]
impl Drop for NetworkWatcher {
    fn drop(&mut self) {
        use windows::Win32::NetworkManagement::IpHelper::CancelMibChangeNotify2;
        unsafe {
            if !self.iface_handle.is_invalid() {
                let _ = CancelMibChangeNotify2(self.iface_handle);
            }
            if !self.addr_handle.is_invalid() {
                let _ = CancelMibChangeNotify2(self.addr_handle);
            }
        }
    }
}
