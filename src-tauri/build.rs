fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "desktop_minimize",
                "desktop_toggle_maximize",
                "desktop_close",
                "desktop_request_close",
                "desktop_set_busy",
                "desktop_confirm_close",
                "desktop_close_cancelled",
                "desktop_shell_info",
                "desktop_diagnostics",
                "desktop_save_text_file",
                "desktop_notify",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
