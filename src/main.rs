//! RELAY control plane: one `axum` process serves the REST API, the SSE
//! stream, the Git-worktree execution engine and the React console.

use relay::{build_router, db, runtime, RuntimeConfig};
use std::path::PathBuf;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "relay=info,tower_http=info".into()),
        )
        .init();
    let executable_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|dir| dir.to_path_buf()));
    let config = RuntimeConfig::from_env(web_dir(executable_dir));
    std::fs::create_dir_all(&config.data_dir).expect("create data dir");
    std::fs::create_dir_all(&config.worktrees_root).expect("create worktree root");
    std::fs::create_dir_all(&config.logs_dir).expect("create logs dir");
    std::fs::create_dir_all(&config.artifacts_dir).expect("create artifacts dir");
    let store = db::Store::open(&config.data_dir.join("state.db")).expect("open state store");
    let running = runtime::start(config.clone(), store)
        .await
        .expect("start runtime");
    if config.probe_on_start {
        let data = running.store.read(|data| data.clone()).await;
        let probes = runtime::probe_harnesses(&running, &data).await;
        tracing::info!(?probes, "harness probes");
    }
    let state = std::sync::Arc::new(runtime::AppState { runtime: running });
    let app = build_router(state);
    let address = format!("{}:{}", config.host, config.port);
    let listener = tokio::net::TcpListener::bind(&address)
        .await
        .unwrap_or_else(|error| panic!("failed to bind {address}: {error}"));
    tracing::info!("RELAY Rust control plane listening on http://{address}");
    axum::serve(listener, app).await.expect("server failed");
}

/// `web/dist` lives next to the working directory in development and next to
/// the binary in a release bundle; `RELAY_WEB_DIR` overrides both.
fn web_dir(executable_dir: Option<PathBuf>) -> PathBuf {
    if let Ok(raw) = std::env::var("RELAY_WEB_DIR") {
        return PathBuf::from(raw);
    }
    if let Ok(current) = std::env::current_dir() {
        let candidate = current.join("web/dist");
        if candidate.is_dir() {
            return candidate;
        }
    }
    if let Some(dir) = executable_dir {
        for relative in ["web/dist", "../web/dist", "../../web/dist"] {
            let candidate = dir.join(relative);
            if candidate.join("index.html").is_file() {
                return candidate;
            }
        }
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("web/dist")
}
