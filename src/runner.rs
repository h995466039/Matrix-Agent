use crate::db::Store;
use crate::model::{Approval, Artifact, Evidence, Message, Run, RunStep, StoredEvent};
use crate::runtime::RuntimeConfig;
use crate::util::{
    checkpoint, collect_diff, collect_strings, hide_console, hide_console_async, id, now_iso,
    parse_iso, parse_tests, run_git, sha256_hex,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command as AsyncCommand;
use tokio::sync::{broadcast, Mutex};

/// Everything the runner and the HTTP layer share. It is a plain struct so a
/// test can drive the same code paths over a scratch database.
pub struct Runtime {
    pub config: RuntimeConfig,
    pub store: Arc<Store>,
    pub tx: broadcast::Sender<StoredEvent>,
    pub pids: Mutex<HashMap<String, u32>>,
}

fn sanitize(value: &str) -> String {
    value
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string()
}

fn default_command(harness: &str) -> String {
    let base = harness.to_lowercase();
    let mut dirs: Vec<std::path::PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    // PATH is authoritative, but npm/Homebrew installs are commonly outside
    // the environment inherited by a GUI/desktop process. Scan the usual
    // machine-wide locations so a different machine is discovered on launch.
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(std::path::PathBuf::from(appdata).join("npm"));
        }
        if let Some(home) = std::env::var_os("USERPROFILE") {
            dirs.push(std::path::PathBuf::from(home).join("AppData/Roaming/npm"));
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            dirs.push(std::path::PathBuf::from(&home).join(".local/bin"));
            dirs.push(std::path::PathBuf::from(&home).join(".npm-global/bin"));
        }
        dirs.push(std::path::PathBuf::from("/usr/local/bin"));
        dirs.push(std::path::PathBuf::from("/opt/homebrew/bin"));
    }
    let extensions: &[&str] = if cfg!(windows) {
        &[".cmd", ".exe", ".bat", ""]
    } else {
        &["", ".exe"]
    };
    for dir in dirs {
        for ext in extensions {
            let candidate = dir.join(format!("{base}{ext}"));
            if candidate.is_file() {
                return candidate.to_string_lossy().to_string();
            }
        }
    }
    base
}

pub fn command_for(state: &Runtime, harness: &str) -> String {
    state
        .config
        .commands
        .get(harness)
        .cloned()
        .unwrap_or_else(|| default_command(harness))
}

pub fn is_batch(command: &str) -> bool {
    let lower = command.to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// Quote one `cmd.exe` argument. Arguments reach our shim unquoted, so spaces
/// and the shell metacharacters Windows gives special meaning to are escaped:
/// an unquoted `|`, `&` or `^` in a temp path would otherwise truncate or
/// mangle the command line. Quotes and backslashes before a quote are escaped
/// so the argument survives intact.
pub fn quote_cmd(arg: &str) -> String {
    let safe = !arg.is_empty()
        && arg
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "-_./:\\+=,:@".contains(ch));
    if safe {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 4);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => {
                backslashes += 1;
                out.push('\\');
            }
            '"' => {
                for _ in 0..=backslashes {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            // cmd.exe gives these meaning inside its own quoting; leaving the
            // quoted string and emitting the character bare neutralises it.
            // `%` is escaped by doubling instead.
            '^' | '&' | '|' | '<' | '>' | '(' | ')' => {
                out.push('"');
                out.push(ch);
                out.push('"');
                backslashes = 0;
            }
            '%' => {
                out.push('%');
                out.push('%');
                backslashes = 0;
            }
            other => {
                out.push(other);
                backslashes = 0;
            }
        }
    }
    out.push('"');
    out
}

pub async fn emit(
    state: &Arc<Runtime>,
    event_type: &str,
    payload: Value,
    run_id: Option<String>,
    mission_id: Option<String>,
    project_id: Option<String>,
) {
    let created = state
        .store
        .mutate(|data| {
            let mut event = StoredEvent {
                event_type: event_type.to_string(),
                payload,
                created_at: now_iso(),
                run_id,
                mission_id,
                project_id,
                ..StoredEvent::default()
            };
            data.push_event(&mut event);
            event
        })
        .await;
    if let Ok(event) = created {
        let _ = state.tx.send(event);
    }
}

pub async fn add_artifact(
    store: &Arc<Store>,
    run_id: &str,
    name: &str,
    kind: &str,
    content: String,
) -> String {
    let truncated: String = content.chars().take(200_000).collect();
    let artifact = Artifact {
        id: id("ART"),
        run_id: run_id.to_string(),
        name: name.to_string(),
        title: None,
        summary: None,
        kind: kind.to_string(),
        size: truncated.len() as u64,
        checksum: sha256_hex(truncated.as_bytes()),
        content: truncated,
        created_at: now_iso(),
    };
    let artifact_id = artifact.id.clone();
    let _ = store
        .mutate(|data| {
            data.artifacts.insert(artifact.id.clone(), artifact.clone());
        })
        .await;
    artifact_id
}

/// Stop a harness process and every child it spawned.
pub fn kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("taskkill");
        hide_console(&mut command);
        let _ = command
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .output();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .output();
    }
}

pub async fn spawn_scheduler(state: Arc<Runtime>) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_millis(750));
        loop {
            ticker.tick().await;
            let _ = try_start_queued(&state).await;
        }
    });
}

/// Promote every run that is allowed to start. The readiness check and the
/// promotion happen under one write lock, so two callers can never claim the
/// same run or the same repository writer lock.
pub async fn try_start_queued(state: &Arc<Runtime>) -> Result<(), String> {
    let started_now = state
        .store
        .mutate(|data| {
            let candidates: Vec<String> = data
                .runs
                .values()
                .filter(|run| {
                    run.state == "queued"
                        && run.turn_state.as_deref() != Some("pending_dependency")
                        && run.turn_state.as_deref() != Some("escalated")
                })
                .map(|run| run.id.clone())
                .collect();
            let mut starting = Vec::new();
            for run_id in candidates {
                let ready = {
                    let run = match data.runs.get(&run_id) {
                        Some(run) => run,
                        None => continue,
                    };
                    let project = match data.projects.get(&run.project_id) {
                        Some(project) => project,
                        None => continue,
                    };
                    let config = &data.config;
                    if !config.enabled(&run.harness) {
                        continue;
                    }
                    let running = data
                        .runs
                        .values()
                        .filter(|item| item.harness == run.harness && item.state == "running")
                        .count() as u32;
                    if running >= config.max_concurrency(&run.harness) {
                        continue;
                    }
                    let held_by_other = project
                        .writer_lock
                        .as_deref()
                        .map(|holder| holder != run_id)
                        .unwrap_or(false);
                    if config.one_writer_per_repo && held_by_other {
                        continue;
                    }
                    true
                };
                if !ready {
                    continue;
                }
                if let Some(run) = data.runs.get_mut(&run_id) {
                    run.state = "running".into();
                    run.phase = "Preparing isolated worktree".into();
                    run.updated_at = now_iso();
                    run.cancel_requested = false;
                }
                if let Some(project_id) = data.runs.get(&run_id).map(|run| run.project_id.clone()) {
                    if let Some(project) = data.projects.get_mut(&project_id) {
                        project.writer_lock = Some(run_id.clone());
                    }
                }
                starting.push(run_id);
            }
            starting
        })
        .await?;
    for run_id in started_now {
        let (mission_id, project_id) = state
            .store
            .read(|data| {
                data.runs
                    .get(&run_id)
                    .map(|run| (run.mission_id.clone(), run.project_id.clone()))
                    .unwrap_or_default()
            })
            .await;
        emit(
            state,
            "run.updated",
            json!({ "runId": run_id, "state": "running" }),
            Some(run_id.clone()),
            Some(mission_id),
            Some(project_id),
        )
        .await;
        let pipeline_state = state.clone();
        let pipeline_run = run_id.clone();
        tokio::spawn(async move {
            run_pipeline(pipeline_state, pipeline_run).await;
        });
    }
    Ok(())
}

/// Harness argv for one run. The prompt is handed over through a file inside
/// the isolated worktree, never on the command line.
pub fn harness_args(run: &Run, prompt_file: &str) -> Vec<String> {
    match run.harness.as_str() {
        // `dsh` requires an explicit profile. `--json` is the headless event
        // stream; it must not be confused with the TUI's `--mode json`.
        // DSH has no model flags: its provider/model/reasoning are written to
        // the headless profile before the run starts.
        "DSH" => vec![
            "--profile".into(),
            "headless".into(),
            "--json".into(),
            "-".into(),
        ],
        // OpenCode session IDs are `ses…`; RELAY run IDs are `RUN…`, so a new
        // session must be created implicitly instead of passing `--session`.
        // `provider/model#variant` is the documented CLI way to select a
        // reasoning variant for one run.
        "OPENCODE" => {
            let mut args = vec![
                "run".into(),
                "--format".into(),
                "json".into(),
                "--auto".into(),
            ];
            if !run.model.is_empty() {
                let base = if run.provider.is_empty() {
                    run.model.clone()
                } else {
                    format!("{}/{}", run.provider, run.model)
                };
                let model_ref =
                    if !run.reasoning_effort.is_empty() && run.reasoning_effort != "default" {
                        format!("{base}#{}", run.reasoning_effort)
                    } else {
                        base
                    };
                args.push("--model".into());
                args.push(model_ref);
            }
            args.push(prompt_file.to_string());
            args
        }
        // PI needs `--print` for a non-interactive one-shot run. Without it
        // the CLI opens the TUI and never exits. Explicit provider/model keeps
        // the run independent from later changes to the global defaults.
        _ => {
            let mut args = vec![
                "--mode".into(),
                "json".into(),
                "--session-id".into(),
                run.id.clone(),
                "--approve".into(),
            ];
            if !run.provider.is_empty() && !run.model.is_empty() {
                args.push("--provider".into());
                args.push(run.provider.clone());
                args.push("--model".into());
                args.push(run.model.clone());
            } else if !run.model.is_empty() {
                args.push("--model".into());
                args.push(run.model.clone());
            }
            if !run.reasoning_effort.is_empty() && run.reasoning_effort != "default" {
                args.push("--thinking".into());
                args.push(run.reasoning_effort.clone());
            }
            args.push("-p".into());
            args.push(format!("@{prompt_file}"));
            args
        }
    }
}

/// Turn common provider/runtime failures into an actionable operator message
/// instead of a generic "exited non-zero" result.
fn classify_failure(log: &str) -> Option<String> {
    let lower = log.to_lowercase();
    if lower.contains("insufficient_quota")
        || lower.contains("quota")
        || lower.contains("额度已用尽")
        || lower.contains("429")
    {
        return Some(
            "引擎额度不足（429 / insufficient_quota）。请充值对应供应商，或在任务里切换引擎/模型。"
                .into(),
        );
    }
    if lower.contains("no api key")
        || lower.contains("unauthorized")
        || lower.contains("401")
        || lower.contains("not logged in")
        || lower.contains("no project session found")
    {
        return Some("引擎缺少可用凭证或未登录。请先在引擎中配置 API Key / 登录后再派发。".into());
    }
    if lower.contains("unknown model")
        || lower.contains("model not found")
        || lower.contains("invalid model")
        || lower.contains("models.json error")
    {
        return Some(
            "引擎模型配置无效。请检查 Settings → 执行引擎中的默认模型，或修复引擎自身的模型配置。"
                .into(),
        );
    }
    if lower.contains("context length")
        || lower.contains("context window")
        || lower.contains("maximum context")
        || lower.contains("too many tokens")
        || lower.contains("reduce the length")
        || lower.contains("prompt is too long")
    {
        return Some(
            "上下文超出模型限制。请缩小任务范围、减少附带文件，或切换到更大上下文的模型。".into(),
        );
    }
    if lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
        || lower.contains("overloaded")
        || lower.contains("service unavailable")
        || lower.contains("503")
    {
        return Some("引擎服务暂时不可用（限流或过载）。请稍后重试，或切换引擎/模型。".into());
    }
    if lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("etimedout")
        || lower.contains("econnrefused")
        || lower.contains("econnreset")
        || lower.contains("connection refused")
        || lower.contains("connection reset")
        || lower.contains("network error")
        || lower.contains("fetch failed")
        || lower.contains("enotfound")
    {
        return Some("引擎网络连接失败或超时。请检查代理、网络与引擎服务端状态后重试。".into());
    }
    if lower.contains("permission denied")
        || lower.contains("eacces")
        || lower.contains("eperm")
        || lower.contains("operation not permitted")
    {
        return Some("引擎没有文件或命令权限。请检查工作区权限、杀毒软件拦截或沙箱设置。".into());
    }
    if lower.contains("no space left") || lower.contains("enospc") || lower.contains("disk full") {
        return Some("磁盘空间不足。请清理磁盘后重试。".into());
    }
    if lower.contains("program not found")
        || lower.contains("is not recognized")
        || lower.contains("no such file")
        || lower.contains("command not found")
        || lower.contains("cannot find")
        || lower.contains("cannot find the file specified")
        || lower.contains("enoent")
    {
        return Some(
            "引擎命令不可用。请检查本机是否安装该 CLI，以及 Settings 中的命令通道。".into(),
        );
    }
    None
}

/// Append `line` verbatim to the Windows command line, bypassing the
/// standard-library escaping that would wrap the quotes meant for `cmd.exe`.
#[cfg(windows)]
fn append_raw(command: &mut std::process::Command, line: &str) {
    use std::os::windows::process::CommandExt;
    command.raw_arg(line);
}

#[cfg(not(windows))]
fn append_raw(command: &mut std::process::Command, line: &str) {
    command.arg(line);
}

pub(crate) fn build_child(
    state: &Runtime,
    run: &Run,
    prompt_path: &Path,
    worktree: &Path,
) -> std::io::Result<tokio::process::Child> {
    let command = command_for(state, &run.harness);
    let prompt_file = prompt_path.to_string_lossy().to_string();
    let args = harness_args(run, &prompt_file);
    let mut child = if is_batch(&command) {
        // cmd.exe re-parses raw.arg() strings through its own argument rules,
        // so batch shims get an explicitly quoted command line.
        let line = args
            .iter()
            .map(|arg| quote_cmd(arg))
            .collect::<Vec<_>>()
            .join(" ");
        let mut command_line = std::process::Command::new("cmd.exe");
        hide_console(&mut command_line);
        command_line.args(["/C", &command]);
        append_raw(&mut command_line, &line);
        AsyncCommand::from(command_line)
    } else {
        let mut async_command = AsyncCommand::new(&command);
        hide_console_async(&mut async_command);
        async_command.args(&args);
        async_command
    };
    child
        .current_dir(worktree)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .stdin(if run.harness == "DSH" {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        })
        .kill_on_drop(true);
    child.spawn()
}

pub fn clip_for_prompt(value: &str, limit: usize) -> String {
    clip(value, limit)
}

const STEP_TEXT_LIMIT: usize = 240;
const STEP_LABEL_LIMIT: usize = 60;

fn clip(value: &str, limit: usize) -> String {
    let trimmed = value.trim();
    let mut chars = trimmed.chars();
    let mut out = String::with_capacity(trimmed.len().min(limit * 4));
    for _ in 0..limit {
        match chars.next() {
            Some(ch) => out.push(ch),
            None => return out,
        }
    }
    if chars.next().is_some() {
        out.push('…');
    }
    out
}

fn value_text(value: &Value, depth: usize) -> String {
    if depth > 5 {
        return String::new();
    }
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| value_text(item, depth + 1))
            .filter(|text| !text.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(map) => {
            for key in [
                "text", "content", "delta", "output", "message", "result", "error", "kind",
                "reason", "status", "phase",
            ] {
                if let Some(inner) = map.get(key) {
                    let text = value_text(inner, depth + 1);
                    if !text.trim().is_empty() {
                        return text;
                    }
                }
            }
            String::new()
        }
        _ => String::new(),
    }
}

/// First non-empty string (or textual nested value) among `keys`.
fn field_text(value: &Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(item) = value.get(*key) {
            if let Some(text) = item.as_str() {
                if !text.trim().is_empty() {
                    return text.trim().to_string();
                }
            }
            let nested = value_text(item, 0);
            if !nested.trim().is_empty() {
                return nested;
            }
        }
    }
    String::new()
}

fn tool_name(value: &Value) -> String {
    for key in ["toolName", "tool_name", "tool", "name"] {
        if let Some(text) = value.get(key).and_then(Value::as_str) {
            if !text.trim().is_empty() {
                return text.trim().to_string();
            }
        }
    }
    for key in ["tool", "function"] {
        if let Some(nested) = value.get(key).and_then(Value::as_object) {
            if let Some(text) = nested.get("name").and_then(Value::as_str) {
                if !text.trim().is_empty() {
                    return text.trim().to_string();
                }
            }
        }
    }
    String::new()
}

fn tool_id(value: &Value) -> Option<String> {
    for key in ["toolCallId", "tool_call_id", "callId", "call_id", "id"] {
        if let Some(text) = value.get(key).and_then(Value::as_str) {
            if !text.trim().is_empty() {
                return Some(text.trim().to_string());
            }
        }
    }
    None
}

fn tool_detail(value: &Value) -> String {
    let source = value
        .get("args")
        .or_else(|| value.get("arguments"))
        .or_else(|| value.get("input"))
        .unwrap_or(value);
    if let Some(map) = source.as_object() {
        for key in [
            "command",
            "cmd",
            "path",
            "file",
            "filePath",
            "file_path",
            "pattern",
            "query",
            "url",
            "description",
        ] {
            if let Some(text) = map.get(key).and_then(Value::as_str) {
                if !text.trim().is_empty() {
                    return clip(text, 160);
                }
            }
        }
        return clip(&Value::Object(map.clone()).to_string(), 160);
    }
    if let Some(text) = source.as_str() {
        return clip(text, 160);
    }
    String::new()
}

pub fn format_step_duration(duration: Duration) -> String {
    let seconds = duration.as_secs();
    if seconds == 0 {
        "<1s".to_string()
    } else if seconds < 60 {
        format!("{seconds}s")
    } else {
        format!("{}m {}s", seconds / 60, seconds % 60)
    }
}

/// Turns engine JSON-lines events into the persistent run steps the console
/// renders. It only records steps the engine actually reported; an engine that
/// emits no recognised event leaves the collection empty.
#[derive(Debug, Default)]
pub struct StepTracker {
    steps: Vec<RunStep>,
    started: HashMap<String, Instant>,
    open_tools: HashMap<String, usize>,
    last_tool: Option<usize>,
    counter: usize,
    final_text: Option<String>,
}

impl StepTracker {
    pub fn steps(&self) -> &[RunStep] {
        &self.steps
    }

    pub fn final_text(&self) -> Option<&str> {
        self.final_text.as_deref()
    }

    pub fn finish(&mut self, state: &str) {
        self.finish_active(state);
    }

    fn complete_active(&mut self, state: &str) {
        let active: Vec<usize> = self
            .steps
            .iter()
            .enumerate()
            .filter(|(_, step)| step.state == "active")
            .map(|(index, _)| index)
            .collect();
        for index in active {
            self.complete(index, state, None);
        }
    }

    fn finish_active(&mut self, state: &str) {
        self.complete_active(state);
        self.last_tool = None;
        self.open_tools.clear();
    }

    fn complete(&mut self, index: usize, state: &str, summary: Option<String>) {
        let Some(step) = self.steps.get_mut(index) else {
            return;
        };
        if let Some(started) = self.started.remove(&step.id) {
            step.duration = format_step_duration(started.elapsed());
        }
        if step.state == "active" {
            step.state = state.to_string();
        } else if state == "failed" {
            step.state = "failed".to_string();
        }
        if let Some(summary) = summary {
            if !summary.trim().is_empty() {
                let clipped = clip(&summary, STEP_TEXT_LIMIT);
                step.summary = clipped.clone();
                step.summary_en = clipped;
            }
        }
    }

    fn push(&mut self, label: String, label_en: String, state: &str) -> usize {
        self.complete_active("done");
        self.counter += 1;
        let id = format!("STEP-{}", self.counter);
        self.steps.push(RunStep {
            id: id.clone(),
            label,
            label_en,
            state: state.to_string(),
            duration: String::new(),
            tool_calls: 0,
            summary: String::new(),
            summary_en: String::new(),
        });
        let index = self.steps.len() - 1;
        if state == "active" {
            self.started.insert(id, Instant::now());
        }
        index
    }

    fn push_tool(&mut self, tool: &str, detail: &str, call_id: Option<&str>, state: &str) -> usize {
        let label = if tool.is_empty() {
            "工具调用".to_string()
        } else {
            format!("工具 · {tool}")
        };
        let label_en = if tool.is_empty() {
            "Tool call".to_string()
        } else {
            format!("Tool · {tool}")
        };
        let index = self.push(label, label_en, "active");
        if let Some(step) = self.steps.get_mut(index) {
            step.tool_calls = 1;
            let detail = clip(detail, STEP_TEXT_LIMIT);
            step.summary = detail.clone();
            step.summary_en = detail;
        }
        if let Some(call_id) = call_id.filter(|value| !value.is_empty()) {
            self.open_tools.insert(call_id.to_string(), index);
        }
        self.last_tool = Some(index);
        if state != "active" {
            self.complete(index, state, None);
            self.last_tool = None;
            if let Some(call_id) = call_id {
                self.open_tools.remove(call_id);
            }
        }
        index
    }

    fn complete_tool(&mut self, call_id: Option<&str>, state: &str, summary: Option<String>) {
        let index = call_id
            .and_then(|call_id| self.open_tools.remove(call_id))
            .or_else(|| self.last_tool.take())
            .or_else(|| self.steps.iter().rposition(|step| step.state == "active"));
        if let Some(index) = index {
            self.complete(index, state, summary);
        }
    }

    fn push_text(&mut self, text: &str, label: String, label_en: String) -> usize {
        let index = self.push(label, label_en, "done");
        if let Some(step) = self.steps.get_mut(index) {
            let summary = clip(text, STEP_TEXT_LIMIT);
            step.summary = summary.clone();
            step.summary_en = summary;
        }
        index
    }

    fn text_step(&mut self, text: &str, fallback: (&str, &str)) -> usize {
        // Short engine messages make useful labels; long tool output belongs
        // only in the summary so a step name never becomes a paragraph.
        let trimmed = text.trim();
        let (label, label_en) =
            if !trimmed.is_empty() && trimmed.chars().count() <= STEP_LABEL_LIMIT {
                (trimmed.to_string(), trimmed.to_string())
            } else {
                (fallback.0.to_string(), fallback.1.to_string())
            };
        if !trimmed.is_empty() {
            self.final_text = Some(clip(trimmed, 2_000));
        }
        self.push_text(text, label, label_en)
    }

    /// Apply one parsed engine event. Returns whether the step collection
    /// changed and should eventually be persisted.
    pub fn apply(&mut self, harness: &str, event: &Value) -> bool {
        let mut kind = field_text(event, &["type", "event", "kind"]).to_ascii_lowercase();
        if kind.is_empty() {
            // OpenCode sometimes puts the event name on the `part` only.
            let part = event.get("part").or_else(|| event.get("data"));
            if let Some(part) = part {
                kind = field_text(part, &["type"]).to_ascii_lowercase();
            }
        }
        if kind.is_empty() {
            return false;
        }
        match harness.to_ascii_uppercase().as_str() {
            "PI" => self.apply_pi(&kind, event),
            "DSH" => self.apply_dsh(&kind, event),
            "OPENCODE" => self.apply_opencode(&kind, event),
            _ => false,
        }
    }

    fn apply_pi(&mut self, kind: &str, event: &Value) -> bool {
        match kind {
            "agent_start" => {
                self.push("Agent 启动".into(), "Agent started".into(), "active");
            }
            "turn_start" => {
                self.push("开始回合".into(), "Turn started".into(), "active");
            }
            "tool_execution_start" => {
                let tool = tool_name(event);
                let detail = tool_detail(event);
                self.push_tool(&tool, &detail, tool_id(event).as_deref(), "active");
            }
            "tool_execution_end" => {
                let failed = event
                    .get("isError")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let summary = value_text(
                    event
                        .get("result")
                        .or_else(|| event.get("output"))
                        .unwrap_or(&Value::Null),
                    0,
                );
                self.complete_tool(
                    tool_id(event).as_deref(),
                    if failed { "failed" } else { "done" },
                    Some(summary),
                );
            }
            "message_end" => {
                let message = event.get("message").unwrap_or(event);
                let stop_reason = field_text(message, &["stopReason"]);
                let error_message = field_text(message, &["errorMessage"]);
                if stop_reason == "error" || !error_message.is_empty() {
                    let summary = if error_message.is_empty() {
                        "Engine request failed".to_string()
                    } else {
                        error_message
                    };
                    self.final_text = Some(clip(&summary, 2_000));
                    let index = self.push("引擎失败".into(), "Engine failed".into(), "failed");
                    if let Some(step) = self.steps.get_mut(index) {
                        let summary = clip(&summary, STEP_TEXT_LIMIT);
                        step.summary = summary.clone();
                        step.summary_en = summary;
                    }
                    return true;
                }
                let has_tool = message
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items.iter().any(|item| {
                            matches!(
                                field_text(item, &["type"]).as_str(),
                                "toolCall" | "tool_call" | "toolResult" | "tool_result"
                            )
                        })
                    })
                    .unwrap_or(false);
                if has_tool {
                    return false;
                }
                let text = value_text(message, 0);
                if text.trim().is_empty() {
                    return false;
                }
                self.text_step(&text, ("助手回复", "Assistant reply"));
            }
            "agent_end" => {
                self.push("Agent 结束".into(), "Agent ended".into(), "done");
            }
            "agent_settled" => {
                let aborted = event
                    .get("aborted")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                self.push(
                    if aborted {
                        "Agent 已中止"
                    } else {
                        "Agent 已结束"
                    }
                    .into(),
                    if aborted {
                        "Agent aborted"
                    } else {
                        "Agent settled"
                    }
                    .into(),
                    if aborted { "failed" } else { "done" },
                );
            }
            _ => return false,
        }
        true
    }

    fn apply_dsh(&mut self, kind: &str, event: &Value) -> bool {
        match kind {
            "status" => {
                let phase = field_text(event, &["status", "phase", "stage"]);
                let message = field_text(event, &["message", "text", "detail"]);
                let lower = phase.to_ascii_lowercase();
                let ending = lower.ends_with("_end")
                    || lower.ends_with("_finish")
                    || matches!(lower.as_str(), "end" | "turn_end" | "step_end");
                let phase_label = match lower.as_str() {
                    "turn_start" => Some(("开始回合", "Turn started")),
                    "step_start" => Some(("开始步骤", "Step started")),
                    "turn_end" => Some(("回合完成", "Turn completed")),
                    "step_end" => Some(("步骤完成", "Step completed")),
                    _ => None,
                };
                if ending {
                    self.finish_active("done");
                    // Status ends are bookkeeping; do not create a new step
                    // unless the engine attached a human-readable message.
                    if !message.is_empty() {
                        let label = clip(&message, STEP_LABEL_LIMIT);
                        self.push(label.clone(), label, "done");
                    }
                } else {
                    let (label, label_en) = if let Some((zh, en)) = phase_label {
                        (zh.to_string(), en.to_string())
                    } else if !message.is_empty() {
                        let label = clip(&message, STEP_LABEL_LIMIT);
                        (label.clone(), label)
                    } else if !phase.is_empty() {
                        (phase.clone(), phase)
                    } else {
                        ("引擎状态".to_string(), "Engine status".to_string())
                    };
                    self.push(label, label_en, "active");
                }
            }
            "tool_call" => {
                let tool = tool_name(event);
                let detail = tool_detail(event);
                self.push_tool(&tool, &detail, tool_id(event).as_deref(), "active");
            }
            "tool_result" => {
                let summary = value_text(
                    event
                        .get("output")
                        .or_else(|| event.get("result"))
                        .or_else(|| event.get("content"))
                        .unwrap_or(&Value::Null),
                    0,
                );
                self.complete_tool(tool_id(event).as_deref(), "done", Some(summary));
            }
            "text" => {
                let text = value_text(event.get("part").unwrap_or(event), 0);
                self.text_step(&text, ("输出", "Output"));
            }
            "final" => {
                let text = field_text(event, &["text", "message"]);
                let reason_value = event.get("reason").unwrap_or(&Value::Null);
                let reason = field_text(event, &["reason"]);
                let reason_kind = reason_value
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let has_error = reason_value.get("error").is_some()
                    || event.get("error").is_some()
                    || !matches!(reason_kind.as_str(), "" | "completed" | "stop" | "success");
                let failed = has_error
                    || matches!(
                        reason.to_ascii_lowercase().as_str(),
                        "aborted"
                            | "abort"
                            | "error"
                            | "failed"
                            | "cancel"
                            | "canceled"
                            | "timeout"
                    );
                let summary = if text.is_empty() {
                    if reason.is_empty() {
                        reason_kind
                    } else {
                        reason
                    }
                } else {
                    text
                };
                let index = self.text_step(
                    &summary,
                    if failed {
                        ("引擎失败", "Engine failed")
                    } else {
                        ("最终结果", "Final result")
                    },
                );
                if failed {
                    if let Some(step) = self.steps.get_mut(index) {
                        step.state = "failed".to_string();
                    }
                }
            }
            _ => return false,
        }
        true
    }

    fn apply_opencode(&mut self, kind: &str, event: &Value) -> bool {
        let part = event
            .get("part")
            .or_else(|| event.get("data"))
            .unwrap_or(event);
        let part_type = part
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        match kind {
            "step_start" | "step-start" => {
                self.push("执行步骤".into(), "Processing step".into(), "active");
            }
            "step_finish" | "step-finish" => {
                let mut reason = field_text(event, &["reason"]);
                if reason.is_empty() {
                    reason = field_text(part, &["reason"]);
                }
                let lower = reason.to_ascii_lowercase();
                let failed = matches!(
                    lower.as_str(),
                    "error" | "failed" | "abort" | "aborted" | "cancel" | "canceled" | "timeout"
                );
                self.finish_active(if failed { "failed" } else { "done" });
                let (label, label_en) = if reason.is_empty() {
                    ("步骤完成".to_string(), "Step finished".to_string())
                } else {
                    (
                        format!("步骤完成 · {reason}"),
                        format!("Step finished · {reason}"),
                    )
                };
                self.push(label, label_en, if failed { "failed" } else { "done" });
            }
            "tool_call" | "tool" | "tool-start" | "tool_start" => {
                let tool = {
                    let name = tool_name(part);
                    if name.is_empty() {
                        tool_name(event)
                    } else {
                        name
                    }
                };
                let detail = {
                    let value = tool_detail(part);
                    if value.is_empty() {
                        tool_detail(event)
                    } else {
                        value
                    }
                };
                let status = part
                    .get("state")
                    .and_then(|state| state.get("status"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let failed = matches!(status, "error" | "failed");
                let completed = matches!(
                    status,
                    "completed" | "done" | "success" | "error" | "failed"
                );
                let state = if failed {
                    "failed"
                } else if completed {
                    "done"
                } else {
                    "active"
                };
                let index = self.push_tool(&tool, &detail, tool_id(event).as_deref(), state);
                if completed {
                    let output = value_text(
                        part.get("state")
                            .and_then(|state| state.get("output"))
                            .unwrap_or(&Value::Null),
                        0,
                    );
                    self.complete(index, state, Some(output));
                }
            }
            "tool_result" | "tool-result" => {
                let mut summary = value_text(event.get("output").unwrap_or(&Value::Null), 0);
                if summary.is_empty() {
                    summary = value_text(part.get("output").unwrap_or(&Value::Null), 0);
                }
                self.complete_tool(tool_id(event).as_deref(), "done", Some(summary));
            }
            "text" => {
                let mut text = value_text(part, 0);
                if text.is_empty() {
                    text = value_text(event, 0);
                }
                self.text_step(&text, ("输出", "Output"));
            }
            "error" => {
                let summary = event
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .or_else(|| event.get("message").and_then(Value::as_str))
                    .unwrap_or("")
                    .to_string();
                if !summary.is_empty() {
                    self.final_text = Some(clip(&summary, 2_000));
                }
                if let Some(index) = self.steps.iter().rposition(|step| step.state == "active") {
                    self.complete(index, "failed", Some(summary));
                } else {
                    let index = self.text_step(&summary, ("引擎失败", "Engine failed"));
                    if let Some(step) = self.steps.get_mut(index) {
                        step.state = "failed".to_string();
                    }
                }
            }
            "final" | "done" | "result" => {
                let text = field_text(event, &["text", "message"]);
                self.text_step(&text, ("最终结果", "Final result"));
            }
            _ => {
                if part_type == "tool" {
                    return self.apply_opencode("tool", event);
                }
                if part_type == "text" {
                    let text = value_text(part, 0);
                    self.text_step(&text, ("输出", "Output"));
                } else {
                    return false;
                }
            }
        }
        true
    }
}

/// Append-only log sink. One sink is shared by the stdout and stderr readers,
/// so line offsets stay monotonic in the same order chunks are emitted.
struct LogSink {
    file: Option<fs::File>,
    offset: u64,
}

impl LogSink {
    fn open(path: &str) -> Self {
        if let Some(parent) = Path::new(path).parent() {
            let _ = fs::create_dir_all(parent);
        }
        let file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(path)
            .ok();
        Self { file, offset: 0 }
    }

    fn append(&mut self, line: &str) -> u64 {
        if let Some(file) = self.file.as_mut() {
            let _ = writeln!(file, "{line}");
            let _ = file.flush();
        }
        let offset = self.offset;
        self.offset += 1;
        offset
    }
}

pub fn log_chunk_payload(run_id: &str, offset: u64, line: &str) -> Value {
    json!({ "runId": run_id, "offset": offset, "lines": [line] })
}

/// Write one engine line to the live log file and publish it to subscribers.
/// The sink lock is held across the emit so chunk offsets and event ordering
/// cannot cross each other when stdout and stderr arrive concurrently.
async fn stream_line(state: &Arc<Runtime>, sink: &Mutex<LogSink>, run: &Run, line: &str) {
    let guard = sink.lock().await;
    let mut sink = guard;
    let offset = sink.append(line);
    emit(
        state,
        "run.log.chunk",
        log_chunk_payload(&run.id, offset, line),
        Some(run.id.clone()),
        Some(run.mission_id.clone()),
        Some(run.project_id.clone()),
    )
    .await;
    drop(sink);
    touch_last_output(state, &run.id, line).await;
}

/// Persist `last_output_at` at most once per second. A chatty harness must not
/// turn every log line into a separate database transaction.
async fn touch_last_output(state: &Arc<Runtime>, run_id: &str, line: &str) {
    let now = chrono::Utc::now();
    let should_write = state
        .store
        .read(|data| {
            data.runs
                .get(run_id)
                .and_then(|run| run.last_output_at.as_deref())
                .and_then(parse_iso)
                .map(|previous| (now - previous).num_milliseconds() >= 1_000)
                .unwrap_or(true)
        })
        .await;
    if !should_write {
        return;
    }
    let stamp = now.to_rfc3339();
    let _ = state
        .store
        .mutate(|data| {
            if let Some(run) = data.runs.get_mut(run_id) {
                run.last_output_at = Some(stamp);
                run.last_output = Some(line.chars().take(400).collect());
            }
        })
        .await;
}

async fn persist_steps(state: &Arc<Runtime>, run_id: &str, steps: &[RunStep]) {
    let steps = steps.to_vec();
    let _ = state
        .store
        .mutate(|data| {
            if let Some(run) = data.runs.get_mut(run_id) {
                run.steps = steps;
                run.updated_at = now_iso();
            }
        })
        .await;
}

async fn prepare_worktree(
    state: &Arc<Runtime>,
    run: &Run,
) -> Result<(PathBuf, String, String), String> {
    let project = state
        .store
        .read(|data| data.projects.get(&run.project_id).cloned())
        .await
        .ok_or_else(|| "project missing".to_string())?;
    let root = if project.worktree_root.is_empty() {
        state.config.worktrees_root.clone()
    } else {
        PathBuf::from(project.worktree_root)
    };
    // Windows canonicalization can leave a verbatim `\\?\` prefix on the
    // configured root; Git for Windows cannot use that as a worktree target.
    let root = PathBuf::from(root.to_string_lossy().replace("\\\\?\\", ""));
    let worktree = root.join(sanitize(&project.code)).join(&run.id);
    let branch = format!(
        "relay/{}/{}/{}",
        sanitize(&run.mission_id),
        sanitize(&project.code),
        sanitize(&run.id)
    );
    let base = if project.last_commit.is_empty() {
        run_git(Some(Path::new(&project.path)), &["rev-parse", "HEAD"])?
            .trim()
            .to_string()
    } else {
        project.last_commit.clone()
    };
    fs::create_dir_all(&worktree).map_err(|error| error.to_string())?;
    let worktree_arg = worktree.to_string_lossy().to_string();
    run_git(
        Some(Path::new(&project.path)),
        &["worktree", "add", "-b", &branch, &worktree_arg, &base],
    )?;
    let _ = state
        .store
        .mutate(|data| {
            if let Some(current) = data.runs.get_mut(&run.id) {
                current.worktree = worktree_arg.clone();
                current.branch = branch.clone();
                current.base_commit = base.clone();
                current.updated_at = now_iso();
            }
        })
        .await;
    Ok((worktree, branch, base))
}

async fn read_outbox(state: &Arc<Runtime>, run: &Run, worktree: &Path) {
    let path = worktree.join(".relay/outbox.json");
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(_) => return,
    };
    let value: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(_) => return,
    };
    let status = value
        .get("status")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string();
    let summary = value
        .get("summary")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .to_string();
    let messages: Vec<Value> = value
        .get("messages")
        .and_then(|item| item.as_array())
        .cloned()
        .unwrap_or_default();
    let handoff = value.get("handoff").cloned().unwrap_or(Value::Null);
    let _ = state
        .store
        .mutate(|data| {
            if status == "completed" {
                if let Some(thread_id) = &run.thread_id {
                    if let Some(thread) = data.threads.get_mut(thread_id) {
                        thread.goal_completed = true;
                    }
                }
            }
            for item in &messages {
                let message_type = item
                    .get("type")
                    .and_then(|value| value.as_str())
                    .unwrap_or("note")
                    .to_string();
                let body = item
                    .get("body")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .to_string();
                if body.is_empty() {
                    continue;
                }
                let source_key = format!(
                    "{}:{}:{}",
                    run.id,
                    message_type,
                    sha256_hex(body.as_bytes())
                );
                if data
                    .messages
                    .values()
                    .any(|message| message.source_key == source_key)
                {
                    continue;
                }
                let message = Message {
                    id: id("MSG"),
                    mission_id: run.mission_id.clone(),
                    thread_id: run.thread_id.clone(),
                    to_thread_id: item
                        .get("to")
                        .and_then(|value| value.as_str())
                        .map(|value| value.to_string()),
                    author_type: "agent".into(),
                    author_name: run.harness.clone(),
                    message_type,
                    body,
                    state: "resolved".into(),
                    requires_human: false,
                    source_key,
                    ..Message::default()
                };
                data.messages.insert(message.id.clone(), message);
            }
            if !summary.is_empty() {
                let source_key = format!("{}:summary", run.id);
                if !data
                    .messages
                    .values()
                    .any(|message| message.source_key == source_key)
                {
                    let message = Message {
                        id: id("MSG"),
                        mission_id: run.mission_id.clone(),
                        thread_id: run.thread_id.clone(),
                        author_type: "agent".into(),
                        author_name: run.harness.clone(),
                        message_type: "note".into(),
                        body: summary,
                        state: "resolved".into(),
                        source_key,
                        ..Message::default()
                    };
                    data.messages.insert(message.id.clone(), message);
                }
            }
            // An agent can publish a handoff draft from its outbox. It stays
            // editable until the operator accepts the evidence, which freezes
            // it onto every outbound edge.
            let content = handoff
                .get("content")
                .and_then(|item| item.as_str())
                .unwrap_or("")
                .to_string();
            if !content.trim().is_empty() {
                let checksum = sha256_hex(content.as_bytes());
                let already = data.artifacts.values().any(|artifact| {
                    artifact.run_id == run.id
                        && artifact.kind == "handoff"
                        && artifact.checksum == checksum
                });
                if !already {
                    let kind = handoff
                        .get("kind")
                        .and_then(|item| item.as_str())
                        .filter(|kind| {
                            matches!(
                                *kind,
                                "handoff" | "design" | "contract" | "capsule" | "manifest"
                            )
                        })
                        .unwrap_or("handoff")
                        .to_string();
                    let title = handoff
                        .get("title")
                        .and_then(|item| item.as_str())
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(|value| value.to_string())
                        .unwrap_or_else(|| run.task.clone());
                    let summary = handoff
                        .get("summary")
                        .and_then(|item| item.as_str())
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(|value| value.to_string());
                    let artifact = Artifact {
                        id: id("ART"),
                        run_id: run.id.clone(),
                        name: format!("{}-handoff.md", run.id),
                        title: Some(title.clone()),
                        summary,
                        kind,
                        size: content.len() as u64,
                        checksum: checksum.clone(),
                        content,
                        created_at: now_iso(),
                    };
                    data.artifacts.insert(artifact.id.clone(), artifact.clone());
                    if let Some(current) = data.runs.get_mut(&run.id) {
                        current.handoff_artifact_id = Some(artifact.id.clone());
                        current.updated_at = now_iso();
                    }
                    if let Some(thread_id) = run.thread_id.clone() {
                        for edge in data.edges.values_mut() {
                            if edge.from_thread_id == thread_id {
                                edge.handoff_artifact_id = Some(artifact.id.clone());
                                edge.handoff_title = Some(title.clone());
                                edge.handoff_checksum = Some(checksum.clone());
                                edge.updated_at = now_iso();
                            }
                        }
                    }
                }
            }
        })
        .await;
}

async fn apply_risk_gates(state: &Arc<Runtime>, run: &Run, diff_files: &[String], log: &str) {
    let (triggers, observe, project_code) = state
        .store
        .read(|data| {
            (
                data.config.approval_triggers.clone(),
                data.config.autonomy_level.clone(),
                data.projects
                    .get(&run.project_id)
                    .map(|project| project.code.clone())
                    .unwrap_or_default(),
            )
        })
        .await;
    let contract = diff_files
        .iter()
        .any(|path| path.contains("contracts/") || path.contains("openapi"));
    let push = log.contains("git push origin");
    let should_gate = observe == "observe"
        || (contract && triggers.get("contractChange").copied().unwrap_or(false))
        || (push && triggers.get("externalPush").copied().unwrap_or(false));
    if !should_gate {
        return;
    }
    let approval = Approval {
        id: id("APR"),
        run_id: run.id.clone(),
        mission_id: run.mission_id.clone(),
        project_code,
        trigger_type: if contract {
            "contractChange"
        } else {
            "externalPush"
        }
        .into(),
        state: "pending".into(),
        reason: "High-risk change requires human approval.".into(),
        created_at: now_iso(),
        decided_at: None,
    };
    let _ = state
        .store
        .mutate(|data| {
            if let Some(current) = data.runs.get_mut(&run.id) {
                current.state = "blocked".into();
                current.blocked_reason = Some("Waiting for approval".into());
            }
            data.approvals.insert(approval.id.clone(), approval.clone());
        })
        .await;
}

/// The execution pipeline: isolated worktree, harness process, evidence,
/// outbox, risk gates and the final state transition.
pub async fn run_pipeline(state: Arc<Runtime>, run_id: String) {
    let run = match state
        .store
        .read(|data| data.runs.get(&run_id).cloned())
        .await
    {
        Some(run) => run,
        None => return,
    };
    // A retry reuses the run row; clear the previous attempt's streamed steps
    // and idle marker before the engine starts again.
    let _ = state
        .store
        .mutate(|data| {
            if let Some(current) = data.runs.get_mut(&run_id) {
                current.steps.clear();
                current.last_output_at = None;
                current.last_output = None;
                current.engine_result = None;
            }
        })
        .await;
    let (worktree, _branch, _base) = match prepare_worktree(&state, &run).await {
        Ok(value) => value,
        Err(error) => {
            finalize(
                &state,
                &run_id,
                "failed",
                Some(error),
                Evidence::default(),
                None,
            )
            .await;
            return;
        }
    };
    let relay_dir = worktree.join(".relay");
    let _ = fs::create_dir_all(&relay_dir);
    let prompt_path = relay_dir.join("prompt.md");
    if let Err(error) = fs::write(&prompt_path, &run.prompt) {
        finalize(
            &state,
            &run_id,
            "failed",
            Some(error.to_string()),
            Evidence::default(),
            None,
        )
        .await;
        return;
    }
    let context = json!({
        "schemaVersion": 1,
        "runId": run.id,
        "missionId": run.mission_id,
        "projectId": run.project_id,
        "threadId": run.thread_id,
        "task": run.task,
        "prompt": run.prompt,
    });
    let _ = fs::write(
        relay_dir.join("context.json"),
        serde_json::to_string_pretty(&context).unwrap_or_default(),
    );

    let log_path = state
        .config
        .logs_dir
        .join(format!("{run_id}.log"))
        .to_string_lossy()
        .to_string();
    let mut child = match build_child(&state, &run, &prompt_path, &worktree) {
        Ok(child) => child,
        Err(error) => {
            finalize(
                &state,
                &run_id,
                "failed",
                Some(error.to_string()),
                Evidence::default(),
                None,
            )
            .await;
            return;
        }
    };
    let pid = child.id();
    if let Some(pid) = pid {
        state.pids.lock().await.insert(run_id.clone(), pid);
    }
    let _ = state
        .store
        .mutate(|data| {
            if let Some(current) = data.runs.get_mut(&run_id) {
                current.pid = pid;
                current.phase = "Executing local harness".into();
                current.log_path = log_path.clone();
                current.updated_at = now_iso();
            }
        })
        .await;

    // The cancel endpoint may have run before the child PID was recorded.
    // Honor the request as soon as the process exists.
    let cancel_requested = state
        .store
        .read(|data| {
            data.runs
                .get(&run_id)
                .map(|run| run.cancel_requested)
                .unwrap_or(false)
        })
        .await;
    if cancel_requested {
        if let Some(pid) = pid {
            kill_pid(pid);
        }
    }

    if run.harness == "DSH" {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(run.prompt.as_bytes()).await;
        }
    }
    let stdout = child.stdout.take().expect("stdout configured as piped");
    let stderr = child.stderr.take();
    let sink = Arc::new(Mutex::new(LogSink::open(&log_path)));
    let stderr_state = state.clone();
    let stderr_run = run.clone();
    let stderr_sink = sink.clone();
    let stderr_task = tokio::spawn(async move {
        let mut text = String::new();
        if let Some(stderr) = stderr {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                stream_line(&stderr_state, &stderr_sink, &stderr_run, &line).await;
                if text.len() < 2_000_000 {
                    text.push_str(&line);
                    text.push('\n');
                }
            }
        }
        text
    });
    let mut reader = BufReader::new(stdout).lines();
    let mut log = String::new();
    let mut tracker = StepTracker::default();
    let mut last_steps_persist: Option<Instant> = None;
    let mut tests_passed = 0u32;
    let mut tests_failed = 0u32;
    let mut outcome_ok = true;
    let mut aborted = false;
    while let Ok(Some(line)) = reader.next_line().await {
        stream_line(&state, &sink, &run, &line).await;
        log.push_str(&line);
        log.push('\n');
        let value: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let kind = value
            .get("type")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string();
        if tracker.apply(&run.harness, &value) {
            let terminal = matches!(
                kind.as_str(),
                "agent_settled" | "final" | "step_finish" | "step-finish"
            );
            let due = last_steps_persist
                .map(|instant| instant.elapsed() >= Duration::from_secs(1))
                .unwrap_or(true);
            if terminal || due {
                persist_steps(&state, &run_id, tracker.steps()).await;
                last_steps_persist = Some(Instant::now());
            }
        }
        let mut strings = Vec::new();
        collect_strings(&value, &mut strings);
        for text in &strings {
            let (passed, failed) = parse_tests(text);
            tests_passed += passed;
            tests_failed += failed;
        }
        if kind == "error" {
            outcome_ok = false;
        }
        if value.pointer("/message/stopReason").and_then(Value::as_str) == Some("error")
            || value
                .pointer("/message/errorMessage")
                .and_then(Value::as_str)
                .is_some_and(|message| !message.is_empty())
        {
            outcome_ok = false;
        }
        if value
            .get("aborted")
            .and_then(|item| item.as_bool())
            .unwrap_or(false)
        {
            aborted = true;
        }
        if let Some(reason) = value.pointer("/reason/kind").and_then(|item| item.as_str()) {
            if reason == "aborted" {
                aborted = true;
            }
        }
        if [
            "session",
            "tool_result",
            "message_end",
            "final",
            "step_finish",
            "agent_settled",
        ]
        .contains(&kind.as_str())
        {
            emit(
                &state,
                "run.event.appended",
                json!({ "runId": run_id, "kind": kind, "line": line }),
                Some(run_id.clone()),
                Some(run.mission_id.clone()),
                Some(run.project_id.clone()),
            )
            .await;
        }
    }
    let status = child.wait().await;
    let stderr_text = stderr_task.await.unwrap_or_default();
    log.push_str(&stderr_text);
    let streamed = fs::read_to_string(&log_path).unwrap_or_default();
    let report_log = if streamed.trim().is_empty() {
        log
    } else {
        streamed
    };
    state.pids.lock().await.remove(&run_id);
    let exit_ok = status.map(|status| status.success()).unwrap_or(false) && outcome_ok;
    let cancelled = state
        .store
        .read(|data| {
            data.runs
                .get(&run_id)
                .map(|run| run.cancel_requested)
                .unwrap_or(false)
        })
        .await;
    tracker.finish(if cancelled || !exit_ok || aborted {
        "failed"
    } else {
        "done"
    });
    persist_steps(&state, &run_id, tracker.steps()).await;
    let engine_result = tracker.final_text().map(str::to_string);
    if let Some(text) = engine_result.clone() {
        let _ = state
            .store
            .mutate(|data| {
                if let Some(current) = data.runs.get_mut(&run_id) {
                    current.engine_result = Some(text);
                }
            })
            .await;
    }

    let diff = tokio::task::block_in_place(|| collect_diff(&worktree)).unwrap_or_default();
    let checkpoint_commit = if !diff.files.is_empty() {
        tokio::task::block_in_place(|| checkpoint(&worktree, &run_id))
            .ok()
            .flatten()
    } else {
        None
    };
    let evidence = Evidence {
        files_touched: diff.files.len() as u32,
        insertions: diff.insertions,
        deletions: diff.deletions,
        tests_passed,
        tests_failed,
        diff_files: diff.files.clone(),
        checksum: Some(sha256_hex(diff.patch.as_bytes())),
    };

    let _ = add_artifact(&state.store, &run_id, "patch", "patch", diff.patch.clone()).await;
    let _ = add_artifact(
        &state.store,
        &run_id,
        "test-report",
        "test-report",
        format!("passed={tests_passed}\nfailed={tests_failed}\n"),
    )
    .await;
    let _ = add_artifact(&state.store, &run_id, "log", "log", report_log.clone()).await;
    let _ = add_artifact(
        &state.store,
        &run_id,
        "manifest",
        "manifest",
        serde_json::to_string_pretty(&json!({
            "runId": run_id,
            "harness": run.harness,
            "diffFiles": diff.files,
            "testsPassed": tests_passed,
            "checkpointCommit": checkpoint_commit,
        }))
        .unwrap_or_default(),
    )
    .await;

    let _ = state
        .store
        .mutate(|data| {
            if let Some(current) = data.runs.get_mut(&run_id) {
                current.evidence = evidence.clone();
                current.checkpoint_commit = checkpoint_commit.clone();
            }
        })
        .await;

    read_outbox(&state, &run, &worktree).await;
    apply_risk_gates(&state, &run, &diff.files, &report_log).await;

    let gated = state
        .store
        .read(|data| {
            data.runs
                .get(&run_id)
                .map(|run| run.state == "blocked")
                .unwrap_or(false)
        })
        .await;
    let review_required = run.thread_id.is_some()
        && (tests_passed > 0 || evidence.files_touched > 0 || run.handoff_artifact_id.is_some());
    let final_state = if cancelled {
        "canceled"
    } else if gated {
        "blocked"
    } else if !exit_ok || aborted {
        "failed"
    } else if review_required {
        "waiting"
    } else {
        "completed"
    };
    let reason = if !exit_ok {
        Some(
            classify_failure(&report_log)
                .unwrap_or_else(|| "Local harness exited non-zero or reported an error.".into()),
        )
    } else if aborted {
        Some("Agent reported an aborted turn.".to_string())
    } else {
        None
    };
    finalize(
        &state,
        &run_id,
        final_state,
        reason,
        evidence,
        checkpoint_commit,
    )
    .await;
}

pub async fn finalize(
    state: &Arc<Runtime>,
    run_id: &str,
    final_state: &str,
    reason: Option<String>,
    evidence: Evidence,
    checkpoint_commit: Option<String>,
) {
    let run = state
        .store
        .read(|data| data.runs.get(run_id).cloned())
        .await;
    let run = match run {
        Some(run) => run,
        None => return,
    };
    let _ = state
        .store
        .mutate(|data| {
            if let Some(current) = data.runs.get_mut(run_id) {
                current.state = final_state.to_string();
                current.phase = match final_state {
                    "waiting" => "Waiting for acceptance",
                    "blocked" => "Waiting for approval",
                    "canceled" => "Canceled",
                    "completed" => "Completed",
                    _ => "Failed",
                }
                .to_string();
                current.result = reason.clone();
                current.blocked_reason = if final_state == "blocked" {
                    // Risk gates set an explanatory reason before finalize;
                    // keep it when the pipeline has no separate failure reason.
                    reason.clone().or_else(|| current.blocked_reason.clone())
                } else {
                    None
                };
                current.review_required = final_state == "waiting";
                current.pid = None;
                if let Some(commit) = checkpoint_commit.clone() {
                    current.checkpoint_commit = Some(commit);
                }
                if evidence.files_touched > 0 || evidence.tests_passed > 0 {
                    current.evidence = evidence.clone();
                }
                current.updated_at = now_iso();
                if let Some(thread_id) = current.thread_id.clone() {
                    let turn_state = match final_state {
                        "waiting" => "review",
                        "completed" | "passed" => "completed",
                        "failed" => "failed",
                        "canceled" => "canceled",
                        "blocked" => "blocked",
                        _ => "queued",
                    };
                    current.turn_state = Some(turn_state.to_string());
                    if let Some(thread) = data.threads.get_mut(&thread_id) {
                        thread.state = match final_state {
                            "waiting" => "review",
                            "blocked" => "blocked",
                            "failed" => "failed",
                            _ => {
                                if thread.goal_completed {
                                    "completed"
                                } else {
                                    "idle"
                                }
                            }
                        }
                        .to_string();
                        thread.updated_at = now_iso();
                    }
                }
            }
            if let Some(project) = data.projects.get_mut(&run.project_id) {
                if project.writer_lock.as_deref() == Some(run_id) {
                    project.writer_lock = None;
                }
            }
        })
        .await;
    if final_state == "waiting" {
        let coordinator_state = Arc::clone(state);
        let coordinator_run = run_id.to_string();
        tokio::spawn(async move {
            crate::coordinator::review_run(coordinator_state, coordinator_run).await;
        });
    }
    emit(
        state,
        "run.updated",
        json!({ "runId": run_id, "state": final_state, "checkpointCommit": checkpoint_commit }),
        Some(run_id.to_string()),
        Some(run.mission_id.clone()),
        Some(run.project_id.clone()),
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_cmd_leaves_plain_arguments_alone() {
        assert_eq!(quote_cmd("RUN-ABC123"), "RUN-ABC123");
        assert_eq!(quote_cmd(r"F:\Temp\relay\p.md"), r"F:\Temp\relay\p.md");
    }

    #[test]
    fn quote_cmd_protects_spaces_and_metacharacters() {
        assert_eq!(
            quote_cmd(r"C:\Users\Jane Doe\prompt.md"),
            r#""C:\Users\Jane Doe\prompt.md""#
        );
        let quoted = quote_cmd(r"C:\a b|ck\p.md");
        assert!(quoted.starts_with('"') && quoted.ends_with('"'));
        assert!(quoted.contains(r#""|""#));
        assert!(!quoted.contains(" b|ck"));
        // A lone `%` is escaped by doubling.
        assert_eq!(quote_cmd("100%"), "\"100%%\"");
    }

    #[test]
    fn quote_cmd_keeps_escaped_quotes() {
        assert_eq!(quote_cmd(r#"a "b" c"#), r#""a \"b\" c""#);
    }

    #[test]
    fn harness_arguments_follow_the_harness_protocol() {
        let run = Run {
            id: "RUN-1".into(),
            harness: "PI".into(),
            provider: "relay".into(),
            model: "gpt-5.6-luna".into(),
            reasoning_effort: "high".into(),
            ..Run::default()
        };
        let pi = harness_args(&run, "/tmp/p.md");
        assert!(pi.contains(&"@/tmp/p.md".to_string()));
        assert!(pi.contains(&"-p".to_string()));
        assert!(pi.contains(&"--provider".to_string()));
        assert!(pi.contains(&"relay".to_string()));
        assert!(pi.contains(&"--model".to_string()));
        assert!(pi.contains(&"gpt-5.6-luna".to_string()));
        assert!(pi.contains(&"--thinking".to_string()));
        assert!(pi.contains(&"high".to_string()));
        let dsh = Run {
            harness: "DSH".into(),
            ..run.clone()
        };
        let dsh_args = harness_args(&dsh, "/tmp/p.md");
        assert_eq!(dsh_args.last().unwrap(), "-");
        assert!(dsh_args.contains(&"--profile".to_string()));
        assert!(dsh_args.contains(&"headless".to_string()));
        assert!(!dsh_args.contains(&"--session-id".to_string()));
        let opencode = Run {
            harness: "OPENCODE".into(),
            ..run
        };
        let opencode_args = harness_args(&opencode, "/tmp/p.md");
        assert!(!opencode_args.contains(&"--session".to_string()));
        assert_eq!(opencode_args.last().unwrap(), "/tmp/p.md");
        assert!(opencode_args.contains(&"--model".to_string()));
        assert!(opencode_args.contains(&"relay/gpt-5.6-luna#high".to_string()));
    }

    #[test]
    fn log_chunk_payload_matches_the_console_contract() {
        let payload = log_chunk_payload("RUN-1", 7, "hello");
        assert_eq!(payload["runId"], "RUN-1");
        assert_eq!(payload["offset"], 7);
        assert_eq!(payload["lines"], json!(["hello"]));
    }

    #[test]
    fn log_sink_streams_incrementally_with_monotonic_offsets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("run.log");
        let path_text = path.to_string_lossy().to_string();
        {
            let mut sink = LogSink::open(&path_text);
            assert_eq!(sink.append("first"), 0);
            // The file is readable before the run finishes.
            assert_eq!(fs::read_to_string(&path).unwrap(), "first\n");
            assert_eq!(sink.append("second"), 1);
            assert_eq!(sink.append(""), 2);
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), "first\nsecond\n\n");
        // A retry truncates the previous attempt instead of appending to it.
        let _sink = LogSink::open(&path_text);
        assert_eq!(fs::read_to_string(&path).unwrap(), "");
    }

    #[test]
    fn format_step_duration_is_readable() {
        assert_eq!(format_step_duration(Duration::from_millis(500)), "<1s");
        assert_eq!(format_step_duration(Duration::from_secs(7)), "7s");
        assert_eq!(format_step_duration(Duration::from_secs(75)), "1m 15s");
    }

    #[test]
    fn pi_events_become_real_steps_with_tool_counts() {
        let mut tracker = StepTracker::default();
        let events = [
            json!({ "type": "agent_start" }),
            json!({
                "type": "tool_execution_start",
                "toolCallId": "call-1",
                "toolName": "edit",
                "args": { "path": "src/lib.rs" },
            }),
            json!({
                "type": "tool_execution_end",
                "toolCallId": "call-1",
                "toolName": "edit",
                "result": { "content": [{ "type": "text", "text": "Edited src/lib.rs" }] },
                "isError": false,
            }),
            json!({
                "type": "message_end",
                "message": { "role": "assistant", "content": [{ "type": "text", "text": "All done." }] },
            }),
            json!({ "type": "agent_end" }),
            json!({ "type": "agent_settled", "aborted": false }),
        ];
        for event in &events {
            assert!(tracker.apply("PI", event));
        }
        let steps = tracker.steps();
        assert_eq!(steps.len(), 5);
        assert_eq!(steps[0].label, "Agent 启动");
        assert_eq!(steps[0].state, "done");
        assert!(steps[1].label.contains("edit"));
        assert_eq!(steps[1].tool_calls, 1);
        assert_eq!(steps[1].state, "done");
        assert!(steps[1].summary.contains("Edited src/lib.rs"));
        assert!(!steps[1].duration.is_empty());
        assert_eq!(steps[2].label, "All done.");
        assert_eq!(steps[4].label_en, "Agent settled");
    }

    #[test]
    fn dsh_status_tools_and_final_become_steps() {
        let mut tracker = StepTracker::default();
        let events = [
            json!({ "type": "status", "message": "Analyzing repository", "turn": 1 }),
            json!({ "type": "tool_call", "tool": "fs_write", "input": { "file": "dsh-change.txt" } }),
            json!({ "type": "tool_result", "tool": "bash", "result": "Tests  2 passed (2)" }),
            json!({ "type": "text", "text": "Applied requested DSH edits." }),
            json!({ "type": "final", "reason": { "kind": "completed" }, "text": "Done." }),
        ];
        for event in &events {
            assert!(tracker.apply("DSH", event));
        }
        let steps = tracker.steps();
        assert_eq!(steps.len(), 4);
        assert_eq!(steps[0].label, "Analyzing repository");
        assert_eq!(steps[0].state, "done");
        assert!(steps[1].label.contains("fs_write"));
        assert_eq!(steps[1].tool_calls, 1);
        assert!(steps[1].summary.contains("2 passed"));
        assert_eq!(steps[2].label, "Applied requested DSH edits.");
        assert_eq!(steps[3].label, "Done.");
    }

    #[test]
    fn dsh_status_labels_are_human_readable_and_errors_fail_the_step() {
        let mut tracker = StepTracker::default();
        tracker.apply("DSH", &json!({ "type": "status", "phase": "turn_start" }));
        tracker.apply("DSH", &json!({ "type": "status", "phase": "step_start" }));
        tracker.apply(
            "DSH",
            &json!({
                "type": "final",
                "reason": { "kind": "error", "error": { "code": "QUOTA" } },
                "text": "429 insufficient_quota"
            }),
        );
        let steps = tracker.steps();
        assert_eq!(steps[0].label, "开始回合");
        assert_eq!(steps[1].label, "开始步骤");
        assert_eq!(steps.last().unwrap().state, "failed");
        assert!(steps.last().unwrap().summary.contains("insufficient_quota"));
    }

    #[test]
    fn opencode_error_marks_the_active_step_failed() {
        let mut tracker = StepTracker::default();
        tracker.apply("OPENCODE", &json!({ "type": "step_start" }));
        tracker.apply(
            "OPENCODE",
            &json!({
                "type": "error",
                "error": { "message": "429 insufficient_quota" }
            }),
        );
        let steps = tracker.steps();
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].state, "failed");
        assert!(steps[0].summary.contains("insufficient_quota"));
    }

    #[test]
    fn opencode_events_and_part_style_tools_are_tracked() {
        let mut tracker = StepTracker::default();
        let events = [
            json!({ "type": "step_start", "part": { "type": "step-start" } }),
            json!({ "type": "tool_call", "tool": "edit", "input": { "file": "opencode-change.txt" } }),
            json!({ "type": "tool_result", "tool": "bash", "output": "Tests  4 passed (4)" }),
            json!({ "type": "text", "part": { "type": "text", "text": "OpenCode changes verified." } }),
            json!({ "type": "step_finish", "part": { "reason": "stop" } }),
        ];
        for event in &events {
            assert!(tracker.apply("OPENCODE", event));
        }
        let steps = tracker.steps();
        assert_eq!(steps.len(), 4);
        assert_eq!(steps[0].state, "done");
        assert!(steps[1].label.contains("edit"));
        assert!(steps[1].summary.contains("4 passed"));
        assert_eq!(steps[2].label, "OpenCode changes verified.");
        assert!(steps[3].label.contains("stop"));

        let mut completed = StepTracker::default();
        assert!(completed.apply(
            "OPENCODE",
            &json!({
                "type": "tool",
                "part": {
                    "type": "tool",
                    "tool": "bash",
                    "state": { "status": "completed", "output": "ok" },
                },
            })
        ));
        assert_eq!(completed.steps().len(), 1);
        assert_eq!(completed.steps()[0].state, "done");
        assert_eq!(completed.steps()[0].tool_calls, 1);
    }

    #[test]
    fn unknown_or_empty_engine_events_do_not_fabricate_steps() {
        let mut tracker = StepTracker::default();
        assert!(!tracker.apply("PI", &json!({ "type": "message_update" })));
        assert!(!tracker.apply("DSH", &json!({ "type": "unknown" })));
        assert!(!tracker.apply("OPENCODE", &json!({})));
        assert!(!tracker.apply("OTHER", &json!({ "type": "agent_start" })));
        assert!(tracker.steps().is_empty());
    }

    #[test]
    fn tracker_finishes_active_steps_with_the_run_outcome() {
        let mut tracker = StepTracker::default();
        tracker.apply("PI", &json!({ "type": "agent_start" }));
        tracker.finish("failed");
        assert_eq!(tracker.steps()[0].state, "failed");
    }

    #[test]
    fn classify_failure_keeps_actionable_messages() {
        assert!(classify_failure("Error: insufficient_quota (429)")
            .unwrap_or_default()
            .contains("额度不足"));
        assert!(classify_failure("No API key configured")
            .unwrap_or_default()
            .contains("凭证"));
        assert!(classify_failure("unknown model claude-x")
            .unwrap_or_default()
            .contains("模型配置"));
        assert!(
            classify_failure("'pi' is not recognized as an internal command")
                .unwrap_or_default()
                .contains("命令不可用")
        );
        assert!(classify_failure("Error: context length exceeded")
            .unwrap_or_default()
            .contains("上下文"));
        assert!(classify_failure("request timed out")
            .unwrap_or_default()
            .contains("网络"));
    }
}
