//! Server runtime: configuration, the shared store, the event fan-out and the
//! external `Runtime` type. The HTTP router (`app.rs`) and the runner both
//! operate on one `Arc<Runtime>`.

use crate::db::Store;
use crate::model::Data;
use crate::runner::is_batch;
pub use crate::runner::Runtime;
use crate::util::hide_console_async;
use axum::{
    http::StatusCode,
    response::{IntoResponse, Json, Response},
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::process::Command as AsyncCommand;
use tokio::sync::broadcast;

/// Process-wide shared state handed to every axum handler.
#[derive(Clone)]
pub struct AppState {
    pub runtime: Arc<Runtime>,
}

impl std::ops::Deref for AppState {
    type Target = Runtime;

    fn deref(&self) -> &Runtime {
        &self.runtime
    }
}

#[derive(Clone)]
pub struct RuntimeConfig {
    pub host: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub worktrees_root: PathBuf,
    pub allowed_roots: Vec<PathBuf>,
    pub logs_dir: PathBuf,
    pub artifacts_dir: PathBuf,
    pub web_dir: PathBuf,
    pub commands: HashMap<String, String>,
    pub auth_token: String,
    pub probe_on_start: bool,
    pub coordinator_enabled: bool,
}

impl RuntimeConfig {
    pub fn from_env(web_dir: PathBuf) -> Self {
        let current = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let data_dir = env::var("RELAY_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| current.join("data"));
        let worktrees_root = env::var("RELAY_WORKTREES_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|_| data_dir.join("worktrees"));
        let mut allowed_roots = vec![worktrees_root.clone()];
        if let Ok(raw) = env::var("RELAY_ALLOWED_WORKTREE_ROOTS") {
            for entry in raw
                .split(';')
                .map(|item| item.trim())
                .filter(|item| !item.is_empty())
            {
                allowed_roots.push(PathBuf::from(entry));
            }
        }
        let mut commands = HashMap::new();
        for (key, harness) in [
            ("RELAY_PI_COMMAND", "PI"),
            ("RELAY_DSH_COMMAND", "DSH"),
            ("RELAY_OPENCODE_COMMAND", "OPENCODE"),
        ] {
            if let Ok(value) = env::var(key) {
                commands.insert(harness.to_string(), value);
            }
        }
        Self {
            host: env::var("RELAY_HOST").unwrap_or_else(|_| "127.0.0.1".into()),
            port: env::var("RELAY_PORT")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or(4080),
            logs_dir: data_dir.join("logs"),
            artifacts_dir: data_dir.join("artifacts"),
            web_dir,
            data_dir,
            worktrees_root,
            allowed_roots,
            commands,
            auth_token: env::var("RELAY_AUTH_TOKEN").unwrap_or_default(),
            probe_on_start: env::var("RELAY_PROBE_ON_START")
                .map(|value| {
                    !matches!(
                        value.to_ascii_lowercase().as_str(),
                        "0" | "false" | "off" | "no"
                    )
                })
                .unwrap_or(true),
            coordinator_enabled: env::var("RELAY_COORDINATOR")
                .or_else(|_| env::var("RELAY_COORDINATOR_ENABLED"))
                .map(|value| {
                    !matches!(
                        value.to_ascii_lowercase().as_str(),
                        "0" | "false" | "off" | "no"
                    )
                })
                .unwrap_or(true),
        }
    }
}

/// Build the runtime for `config` against a fresh or existing database.
///
/// A restart cannot trust in-flight runs or stale writer locks: runs that were
/// `running` become `failed`, and every repository writer lock is released.
pub async fn start(config: RuntimeConfig, store: Arc<Store>) -> Result<Arc<Runtime>, String> {
    let _ = store
        .mutate(|data| {
            for run in data.runs.values_mut() {
                if run.state == "running" {
                    run.state = "failed".into();
                    run.result = Some("Server restarted while the run was active.".into());
                    run.pid = None;
                }
                // Older versions counted agent prose ("sandbox failed") as a
                // failing test. Re-parse affected run logs once with the
                // summary-only parser; a real failing suite still has its
                // machine-generated summary in the log.
                if run.evidence.tests_failed > 0 && !run.log_path.is_empty() {
                    if let Ok(log) = std::fs::read_to_string(&run.log_path) {
                        let (passed, failed) = crate::util::parse_tests(&log);
                        if passed != run.evidence.tests_passed
                            || failed != run.evidence.tests_failed
                        {
                            run.evidence.tests_passed = passed;
                            run.evidence.tests_failed = failed;
                        }
                    }
                }
            }
            for project in data.projects.values_mut() {
                project.writer_lock = None;
            }
        })
        .await;
    let (tx, _rx) = broadcast::channel(512);
    let runtime = Arc::new(Runtime {
        config,
        store,
        tx,
        pids: tokio::sync::Mutex::new(HashMap::new()),
    });
    crate::runner::spawn_scheduler(runtime.clone()).await;
    Ok(runtime)
}

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: String,
    pub message: String,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "ok": false,
                "error": {
                    "code": self.code,
                    "message": self.message,
                    "messageEn": self.message,
                },
                "serverTime": crate::util::now_iso(),
            })),
        )
            .into_response()
    }
}

pub fn err(status: StatusCode, code: &str, message: impl Into<String>) -> ApiError {
    ApiError {
        status,
        code: code.to_string(),
        message: message.into(),
    }
}

pub fn store_error(message: String) -> ApiError {
    err(StatusCode::INTERNAL_SERVER_ERROR, "STORE_ERROR", message)
}

pub fn ok(data: Value) -> Json<Value> {
    Json(json!({ "ok": true, "data": data, "serverTime": crate::util::now_iso() }))
}

pub fn required_str(body: &Value, key: &str) -> Result<String, String> {
    body.get(key)
        .and_then(|value| value.as_str())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{key} is required"))
}

pub fn optional_str(body: &Value, key: &str) -> Option<String> {
    body.get(key)
        .and_then(|value| value.as_str())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub fn optional_bool(body: &Value, key: &str) -> Option<bool> {
    body.get(key).and_then(|value| value.as_bool())
}

pub fn string_array(body: &Value, key: &str) -> Vec<String> {
    body.get(key)
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(|value| value.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

/// Ask one harness for its version. The probe is bounded in time so a hung
/// CLI cannot stall a request.
pub async fn probe_harness(config: &RuntimeConfig, harness: &str) -> (String, String) {
    let command = config
        .commands
        .get(harness)
        .cloned()
        .unwrap_or_else(|| harness.to_lowercase());
    let mut child = if is_batch(&command) {
        let mut child = AsyncCommand::new("cmd.exe");
        hide_console_async(&mut child);
        child.arg("/C").arg(&command);
        child
    } else {
        let mut child = AsyncCommand::new(&command);
        hide_console_async(&mut child);
        child
    };
    child.arg("--version");
    child.kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(5), child.output()).await;
    match output {
        Ok(Ok(output)) if output.status.success() => {
            let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
            ("online".into(), version)
        }
        Ok(Ok(output)) => (
            "offline".into(),
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ),
        Ok(Err(error)) => ("offline".into(), error.to_string()),
        Err(_) => ("offline".into(), "probe timed out".into()),
    }
}

pub async fn probe_harnesses(runtime: &Runtime, data: &Data) -> Vec<Value> {
    let mut harnesses = Vec::new();
    for item in &data.config.harnesses {
        let (status, version) = probe_harness(&runtime.config, &item.harness).await;
        harnesses.push(json!({
            "harness": item.harness,
            "status": status,
            "version": version,
            "latencyMs": 0,
            "queue": 0,
        }));
    }
    harnesses
}
