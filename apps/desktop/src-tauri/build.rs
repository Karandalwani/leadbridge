fn main() {
    let gateway_plugin = tauri_build::InlinedPlugin::new().commands(&[
        "status",
        "pair",
        "start",
        "stop",
        "unpair",
        "set_consent",
        "device_name",
        "indiamart_login",
    ]);

    tauri_build::try_build(tauri_build::Attributes::new().plugin("gateway", gateway_plugin))
        .expect("failed to build leadbridge tauri bindings");
}
