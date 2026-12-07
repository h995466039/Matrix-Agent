#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use include_dir::{include_dir, Dir};
use std::path::Path;
use std::sync::Arc;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

static WEB_ASSETS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../web/dist");

const BRIDGE: &str = r#"
(function () {
  const invoke = (command) => {
    const core = window.__TAURI__ && window.__TAURI__.core;
    if (!core || typeof core.invoke !== 'function') return Promise.resolve();
    return core.invoke(command);
  };
  window.relayDesktop = {
    isDesktop: true,
    platform: 'windows',
    minimize: () => invoke('win_minimize'),
    toggleMaximize: () => invoke('win_toggle_maximize'),
    close: () => invoke('win_close'),
  };
})();
"#;

fn extract_web_dir(dir: &Dir<'_>, root: &Path) -> std::io::Result<()> {
    for file in dir.files() {
        let target = root.join(file.path());
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(target, file.contents())?;
    }
    for child in dir.dirs() {
        std::fs::create_dir_all(root.join(child.path()))?;
        extract_web_dir(child, root)?;
    }
    Ok(())
}

fn extract_web_assets(root: &Path) -> std::io::Result<()> {
    extract_web_dir(&WEB_ASSETS, root)
}

#[tauri::command]
fn win_minimize(window: tauri::WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|error| error.to_string())
}

#[tauri::command]
fn win_toggle_maximize(window: tauri::WebviewWindow) -> Result<(), String> {
    let maximized = window.is_maximized().map_err(|error| error.to_string())?;
    if maximized {
        window.unmaximize().map_err(|error| error.to_string())
    } else {
        window.maximize().map_err(|error| error.to_string())
    }
}

#[tauri::command]
fn win_close(window: tauri::WebviewWindow) -> Result<(), String> {
    window.close().map_err(|error| error.to_string())
}

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "relay=info,relay_desktop=info".into()),
        )
        .init();

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            win_minimize,
            win_toggle_maximize,
            win_close
        ])
        .setup(|app| {
            let app_data = app.path().app_data_dir()?;
            let data_dir = app_data.join("data");
            let web_dir = app_data.join("web");
            let worktrees = data_dir.join("worktrees");
            std::fs::create_dir_all(&data_dir)?;
            std::fs::create_dir_all(&worktrees)?;
            std::fs::create_dir_all(&web_dir)?;
            extract_web_assets(&web_dir)?;

            std::env::set_var("RELAY_DATA_DIR", &data_dir);
            std::env::set_var("RELAY_WORKTREES_ROOT", &worktrees);
            std::env::set_var("RELAY_ALLOWED_WORKTREE_ROOTS", &worktrees);
            std::env::set_var("RELAY_WEB_DIR", &web_dir);
            std::env::set_var("RELAY_PROBE_ON_START", "false");

            let config = relay::RuntimeConfig::from_env(web_dir);
            let store = relay::db::Store::open(&data_dir.join("state.db"))
                .map_err(std::io::Error::other)?;
            let running = tauri::async_runtime::block_on(relay::runtime::start(config, store))
                .map_err(std::io::Error::other)?;
            let state = Arc::new(relay::AppState { runtime: running });
            let router = relay::build_router(state);

            let std_listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
            std_listener.set_nonblocking(true)?;
            let port = std_listener.local_addr()?.port();
            tauri::async_runtime::spawn(async move {
                match tokio::net::TcpListener::from_std(std_listener) {
                    Ok(listener) => {
                        if let Err(error) = axum::serve(listener, router).await {
                            tracing::error!(%error, "relay backend stopped");
                        }
                    }
                    Err(error) => tracing::error!(%error, "failed to adopt relay listener"),
                }
            });

            let url = format!("http://127.0.0.1:{port}");
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse()?))
                .title("RELAY")
                .inner_size(1440.0, 900.0)
                .min_inner_size(1024.0, 700.0)
                .decorations(false)
                .initialization_script(BRIDGE)
                .build()?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running RELAY desktop");
}
