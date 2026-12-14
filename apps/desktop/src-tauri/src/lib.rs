mod chromium_bridge;
mod gateway_plugin;
mod login;
mod net;
mod pipe_client;
mod vault;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            chromium_bridge::start_bridge(app.handle().clone());
            Ok(())
        })
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(gateway_plugin::init_gateway_plugin())
        .invoke_handler(tauri::generate_handler![
            net::native_request,
            login::indiamart_relogin,
            gateway_plugin::gateway_start_service,
            gateway_plugin::gateway_stop_for_update,
            gateway_plugin::gateway_sync,
            gateway_plugin::gateway_requests,
        ])
        .build(tauri::generate_context!())
        .expect("error while running LeadBridge desktop application")
        .run(|_app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                chromium_bridge::cleanup_bridge_descriptor();
            }
        });
}
