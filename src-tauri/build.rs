fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "desktop_minimize",
                "desktop_toggle_maximize",
                "desktop_close",
                "desktop_shell_info",
                "desktop_save_text_file",
                "desktop_notify",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
