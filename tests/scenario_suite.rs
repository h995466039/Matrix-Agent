//! Runs the shared scenario suite (`tests/scenarios/cases.mjs`) against an
//! in-process control plane: the real router, a scratch SQLite database,
//! scratch Git repositories and the fake harness CLIs.
//!
//! One Node driver process stays resident; each platform call from the
//! JavaScript case comes back to this test as an HTTP message, so the exact
//! same cases later drive a spawned binary in the UI run.

mod support;

use axum::body::Body;
use axum::http::Request;
use futures_util::StreamExt;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tower::ServiceExt;

fn node() -> String {
    std::env::var("NODE").unwrap_or_else(|_| "node".into())
}

fn scenarios_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/scenarios")
}

fn report_dir() -> PathBuf {
    std::env::var("RELAY_REPORT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir().join("relay-test-reports"))
}

async fn call(router: axum::Router, method: &str, path: &str, body: Option<Value>) -> Value {
    let payload = body.map(|value| value.to_string()).unwrap_or_default();
    let request = Request::builder()
        .method(method)
        .uri(format!("http://127.0.0.1{path}"))
        .header("content-type", "application/json")
        .header("content-length", payload.len().to_string())
        .body(Body::from(payload))
        .expect("request");
    let response = router.oneshot(request).await.expect("router");
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .filter_map(|(name, value)| {
            value
                .to_str()
                .ok()
                .map(|value| (name.to_string(), Value::String(value.to_string())))
        })
        .collect::<serde_json::Map<String, Value>>();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    let ok = parsed.get("ok").and_then(Value::as_bool).unwrap_or(false);
    json!({
        "status": status,
        "headers": headers,
        "body": if parsed.is_null() { Value::String(text.clone()) } else { parsed.clone() },
        "text": text,
        "ok": ok,
        "data": parsed.get("data").cloned().unwrap_or(Value::Null),
        "error": parsed.get("error").cloned().unwrap_or(Value::Null),
    })
}

async fn read_http_body(socket: &mut TcpStream) -> String {
    let mut raw = Vec::new();
    let mut buffer = [0u8; 65536];
    loop {
        let read = socket.read(&mut buffer).await.unwrap_or(0);
        if read == 0 {
            return String::new();
        }
        raw.extend_from_slice(&buffer[..read]);
        let text = String::from_utf8_lossy(&raw).to_string();
        if let Some(split) = text.find("\r\n\r\n") {
            let length = text[..split]
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            if text.len() >= split + 4 + length {
                return text[split + 4..].to_string();
            }
        }
    }
}

async fn answer(mut socket: TcpStream, value: &Value) {
    let payload = value.to_string();
    let head = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        payload.len()
    );
    let _ = socket.write_all(head.as_bytes()).await;
    let _ = socket.write_all(payload.as_bytes()).await;
    let _ = socket.shutdown().await;
}

/// Answer the driver exactly once: hand back a throwaway URL whose first
/// connection receives the SSE stream of `path`.
async fn stream_url(router: axum::Router, path: String) -> Value {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("stream listener");
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let Ok((mut socket, _)) = listener.accept().await else {
            return;
        };
        let _ = read_http_body(&mut socket).await;
        let response = router
            .oneshot(
                Request::builder()
                    .uri(format!("http://127.0.0.1{path}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .expect("stream router");
        let _ = socket
            .write_all(
                b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: keep-alive\r\ntransfer-encoding: chunked\r\n\r\n",
            )
            .await;
        let mut body = response.into_body().into_data_stream();
        while let Ok(Some(Ok(chunk))) =
            tokio::time::timeout(Duration::from_secs(20), body.next()).await
        {
            let framed = format!("{:x}\r\n", chunk.len());
            if socket.write_all(framed.as_bytes()).await.is_err()
                || socket.write_all(&chunk).await.is_err()
                || socket.write_all(b"\r\n").await.is_err()
            {
                break;
            }
        }
        let _ = socket.write_all(b"0\r\n\r\n").await;
    });
    json!({ "url": format!("http://{address}/events/stream") })
}

#[derive(serde::Deserialize, Default)]
struct DriverReport {
    file: String,
    #[serde(default)]
    passed: Vec<Value>,
    #[serde(default)]
    failures: Vec<DriverFailure>,
}

#[derive(serde::Deserialize)]
struct DriverFailure {
    #[serde(rename = "caseId")]
    case_id: String,
    step: String,
    error: String,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[allow(clippy::result_large_err)]
async fn scenario_suite() {
    let harness = support::start().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("callback");
    let callback = format!("http://{}", listener.local_addr().unwrap());
    let calls = Arc::new(AtomicUsize::new(0));
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
    {
        let calls = calls.clone();
        let shutdown_tx = shutdown_tx.clone();
        let root = harness.root.clone();
        let data_dir = harness.config.data_dir.clone();
        let store = harness.runtime.store.clone();
        let runtime = harness.runtime.clone();
        let template = harness.router();
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = tokio::select! {
                    _ = shutdown_rx.changed() => return,
                    accepted = listener.accept() => match accepted {
                        Ok(accepted) => accepted,
                        Err(_) => return,
                    },
                };
                let calls = calls.clone();
                let shutdown_tx = shutdown_tx.clone();
                let router = template.clone();
                let root = root.clone();
                let data_dir = data_dir.clone();
                let store = store.clone();
                let runtime = runtime.clone();
                tokio::spawn(async move {
                    let raw = read_http_body(&mut socket).await;
                    let message: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
                    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
                    if method == "api" {
                        let verb = message
                            .get("httpMethod")
                            .and_then(Value::as_str)
                            .unwrap_or("GET");
                        // The HTTP driver prefixes `/api/v1` itself; the Rust
                        // callback forwards the API-relative path unchanged.
                        // Paths outside the API namespace may be static console
                        // routes, so try the API first and fall back to the
                        // server's static handler when that lookup is a 404.
                        let raw_path = message.get("path").and_then(Value::as_str).unwrap_or("/");
                        let body = message
                            .get("body")
                            .cloned()
                            .filter(|value| !value.is_null());
                        if raw_path.starts_with("/api/") {
                            answer(socket, &call(router, verb, raw_path, body).await).await;
                            return;
                        }
                        let api_path = format!("/api/v1{raw_path}");
                        let api_result = call(router.clone(), verb, &api_path, body.clone()).await;
                        let wants_html = message
                            .get("headers")
                            .and_then(|headers| headers.get("accept"))
                            .and_then(Value::as_str)
                            .map(|value| value.contains("text/html"))
                            .unwrap_or(false);
                        if !wants_html {
                            answer(socket, &api_result).await;
                            return;
                        }
                        let static_result = call(router, verb, raw_path, body).await;
                        answer(socket, &static_result).await;
                        return;
                    }
                    if method == "quit" {
                        calls.fetch_add(1, Ordering::SeqCst);
                        answer(socket, &json!({ "ok": true })).await;
                        let pids: Vec<u32> = {
                            let guard = runtime.pids.lock().await;
                            guard.values().copied().collect()
                        };
                        for pid in pids {
                            relay::runner::kill_pid(pid);
                        }
                        let _ = shutdown_tx.send(true);
                        return;
                    }
                    let reply = match method {
                        // Each scenario case starts from a clean aggregate so
                        // codes such as ALPHA can be registered repeatedly.
                        "reset" => {
                            let pids: Vec<u32> = {
                                let guard = runtime.pids.lock().await;
                                guard.values().copied().collect()
                            };
                            for pid in pids {
                                relay::runner::kill_pid(pid);
                            }
                            match store.replace_all(relay::model::Data::default()).await {
                                Ok(()) => json!({ "ok": true }),
                                Err(error) => json!({ "error": error }),
                            }
                        }
                        "repo" => {
                            let name = message
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("repo");
                            let repo = support::init_repo(&root, name);
                            let path = std::fs::canonicalize(&repo)
                                .map(|path| path.to_string_lossy().to_string())
                                .unwrap_or_else(|_| repo.to_string_lossy().to_string());
                            json!({ "path": path })
                        }
                        "env" => json!({
                            "root": root.to_string_lossy(),
                            "dataDir": data_dir.to_string_lossy(),
                        }),
                        "stream" => {
                            let raw = message
                                .get("path")
                                .and_then(Value::as_str)
                                .unwrap_or("/events/stream");
                            let path = if raw.starts_with("/api/") {
                                raw.to_string()
                            } else {
                                format!("/api/v1{raw}")
                            };
                            let router = router.clone();
                            let (tx, rx) = oneshot::channel::<Value>();
                            tokio::spawn(async move {
                                let started = stream_url(router, path).await;
                                let _ = tx.send(started);
                            });
                            rx.await.unwrap_or(json!({ "url": "" }))
                        }
                        other => json!({ "error": format!("unknown method {other}") }),
                    };
                    answer(socket, &reply).await;
                });
            }
        });
    }

    let reports = report_dir();
    let _ = std::fs::create_dir_all(&reports);
    for entry in std::fs::read_dir(&reports).into_iter().flatten().flatten() {
        let _ = std::fs::remove_file(entry.path());
    }
    let mut child = Command::new(node())
        .arg(scenarios_dir().join("driver.mjs"))
        .arg("--rust")
        .arg(&callback)
        .arg(scenarios_dir())
        .env("RELAY_REPORT_DIR", &reports)
        .env("RELAY_TEST_ROOT", &harness.root)
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start node driver");
    let output = wait_with_output(&mut child).await;
    // Stop the callback listener and any harness child left behind by a
    // failing case so the test runtime can shut down deterministically.
    let _ = shutdown_tx.send(true);
    let pids: Vec<u32> = {
        let guard = harness.runtime.pids.lock().await;
        guard.values().copied().collect()
    };
    for pid in pids {
        relay::runner::kill_pid(pid);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    for line in stdout.lines().filter(|line| line.starts_with("FAIL")) {
        eprintln!("{line}");
    }
    if !stdout.contains("SUMMARY 0 passed, 0 failed") && stdout.contains("SUMMARY 0 passed") {
        panic!(
            "driver produced no results
{stdout}
{stderr}"
        );
    }

    let mut reports_found = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&reports) {
        for entry in entries.flatten() {
            let raw = std::fs::read_to_string(entry.path()).unwrap_or_default();
            if let Ok(report) = serde_json::from_str::<DriverReport>(&raw) {
                if report.file.starts_with("driver") {
                    reports_found.push(report);
                }
            }
        }
    }
    assert!(
        !reports_found.is_empty(),
        "driver report missing\n{stdout}\n{stderr}"
    );
    let mut failures = Vec::new();
    let mut passed = 0;
    for report in &reports_found {
        passed += report.passed.len();
        for failure in &report.failures {
            failures.push(format!(
                "{} » {}: {}\n    {}",
                failure.case_id, failure.step, failure.error, report.file
            ));
        }
    }
    eprintln!(
        "scenario suite: {passed} steps passed, {} failed",
        failures.len()
    );
    assert!(
        failures.is_empty(),
        "{} scenario step(s) failed:\n\n{}",
        failures.len(),
        failures.join("\n\n")
    );
}

async fn wait_with_output(child: &mut std::process::Child) -> std::process::Output {
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let (out, err, status) = tokio::join!(
        async {
            let mut buffer = Vec::new();
            if let Some(pipe) = stdout.as_mut() {
                let _ = std::io::Read::read_to_end(pipe, &mut buffer);
            }
            buffer
        },
        async {
            let mut buffer = Vec::new();
            if let Some(pipe) = stderr.as_mut() {
                let _ = std::io::Read::read_to_end(pipe, &mut buffer);
            }
            buffer
        },
        async {
            loop {
                if let Some(status) = child.try_wait().expect("wait driver") {
                    return status;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    );
    let _ = std::io::stdout().flush();
    std::process::Output {
        status,
        stdout: out,
        stderr: err,
    }
}
