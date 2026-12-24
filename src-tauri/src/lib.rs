use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const PORT: u16 = 4080;
const BRIDGE_SCRIPT: &str = include_str!("desktop-bridge.js");
const WINDOW_STATE_FILE: &str = "window-state.json";
const DEFAULT_WINDOW_WIDTH: u32 = 1440;
const DEFAULT_WINDOW_HEIGHT: u32 = 900;
const MIN_WINDOW_WIDTH: u32 = 1024;
const MIN_WINDOW_HEIGHT: u32 = 680;
const MAX_WINDOW_DIMENSION: u32 = 16_384;
const MAX_WINDOW_COORDINATE: i32 = 1_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct WindowState {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    #[serde(default)]
    maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            x: 0,
            y: 0,
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            maximized: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MonitorBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

fn validate_window_state(state: &WindowState) -> bool {
    state.width > 0
        && state.height > 0
        && state.width <= MAX_WINDOW_DIMENSION
        && state.height <= MAX_WINDOW_DIMENSION
        && (state.x as i64).abs() <= i64::from(MAX_WINDOW_COORDINATE)
        && (state.y as i64).abs() <= i64::from(MAX_WINDOW_COORDINATE)
}

fn parse_window_state(raw: &str) -> Option<WindowState> {
    let state: WindowState = serde_json::from_str(raw).ok()?;
    validate_window_state(&state).then_some(state)
}

fn serialize_window_state(state: &WindowState) -> String {
    serde_json::to_string_pretty(state).unwrap_or_default()
}

fn intersection_area(state: &WindowState, monitor: &MonitorBounds) -> u64 {
    let left = i64::from(state.x).max(i64::from(monitor.x));
    let top = i64::from(state.y).max(i64::from(monitor.y));
    let right = (i64::from(state.x) + i64::from(state.width))
        .min(i64::from(monitor.x) + i64::from(monitor.width));
    let bottom = (i64::from(state.y) + i64::from(state.height))
        .min(i64::from(monitor.y) + i64::from(monitor.height));
    if right <= left || bottom <= top {
        return 0;
    }
    ((right - left) as u64).saturating_mul((bottom - top) as u64)
}

fn select_monitor_index(state: &WindowState, monitors: &[MonitorBounds]) -> Option<usize> {
    if monitors.is_empty() {
        return None;
    }
    let center_x = i64::from(state.x) * 2 + i64::from(state.width);
    let center_y = i64::from(state.y) * 2 + i64::from(state.height);
    let mut best: Option<(usize, u64, i128)> = None;
    for (index, monitor) in monitors.iter().enumerate() {
        let area = intersection_area(state, monitor);
        let monitor_x = i64::from(monitor.x) * 2 + i64::from(monitor.width);
        let monitor_y = i64::from(monitor.y) * 2 + i64::from(monitor.height);
        let dx = i128::from(center_x - monitor_x);
        let dy = i128::from(center_y - monitor_y);
        let distance = dx * dx + dy * dy;
        let better = match best {
            None => true,
            Some((_, best_area, best_distance)) => {
                area > best_area || (area == best_area && distance < best_distance)
            }
        };
        if better {
            best = Some((index, area, distance));
        }
    }
    best.map(|(index, _, _)| index)
}

fn clamp_window_state_with_monitor(
    state: WindowState,
    monitors: &[MonitorBounds],
) -> Option<(WindowState, usize)> {
    let index = select_monitor_index(&state, monitors)?;
    let monitor = monitors[index];
    let monitor_width = monitor.width.max(1);
    let monitor_height = monitor.height.max(1);
    let min_width = MIN_WINDOW_WIDTH.min(monitor_width);
    let min_height = MIN_WINDOW_HEIGHT.min(monitor_height);
    let width = state.width.clamp(min_width, monitor_width);
    let height = state.height.clamp(min_height, monitor_height);
    let max_x = monitor
        .x
        .saturating_add(monitor.width.saturating_sub(width) as i32);
    let max_y = monitor
        .y
        .saturating_add(monitor.height.saturating_sub(height) as i32);
    let clamped = WindowState {
        x: state.x.clamp(monitor.x, max_x),
        y: state.y.clamp(monitor.y, max_y),
        width,
        height,
        maximized: state.maximized,
    };
    Some((clamped, index))
}

fn clamp_window_state(state: WindowState, monitors: &[MonitorBounds]) -> WindowState {
    clamp_window_state_with_monitor(state, monitors)
        .map(|(clamped, _)| clamped)
        .unwrap_or_default()
}

fn resolve_window_state_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(layout) = resolve_layout(app) {
        if let Some(dir) = layout.data_dir {
            return Some(dir.join(WINDOW_STATE_FILE));
        }
        if let Some(dir) = layout.log_dir {
            return Some(dir.join(WINDOW_STATE_FILE));
        }
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .map(simplify_path)
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    if let Some(dir) = desktop_env_path("RELAY_DESKTOP_DATA_DIR", exe_dir.as_deref()) {
        return Some(dir.join(WINDOW_STATE_FILE));
    }
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| simplify_path(dir).join("data").join(WINDOW_STATE_FILE))
}

fn load_window_state(path: &Path) -> Option<WindowState> {
    let raw = fs::read_to_string(path).ok()?;
    parse_window_state(&raw)
}

fn save_window_state(path: &Path, state: &WindowState) {
    if let Some(parent) = path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    let json = serialize_window_state(state);
    let temp = path.with_extension("json.tmp");
    if fs::write(&temp, &json).is_ok() {
        if fs::rename(&temp, path).is_ok() {
            return;
        }
        let _ = fs::remove_file(&temp);
    }
    let _ = fs::write(path, json);
}

fn capture_window_state(window: &tauri::WebviewWindow) -> Option<WindowState> {
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    if size.width == 0 || size.height == 0 {
        return None;
    }
    let state = WindowState {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        maximized: window.is_maximized().unwrap_or(false),
    };
    validate_window_state(&state).then_some(state)
}

fn save_current_window_state(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Some(state) = capture_window_state(&window) else {
        return;
    };
    let Some(path) = resolve_window_state_path(app) else {
        return;
    };
    save_window_state(&path, &state);
}

fn monitor_bounds(monitor: &tauri::Monitor) -> MonitorBounds {
    let area = monitor.work_area();
    let width = if area.size.width > 0 {
        area.size.width
    } else {
        monitor.size().width
    };
    let height = if area.size.height > 0 {
        area.size.height
    } else {
        monitor.size().height
    };
    MonitorBounds {
        x: area.position.x,
        y: area.position.y,
        width,
        height,
    }
}

fn restored_window_layout(app: &tauri::AppHandle) -> Option<(WindowState, f64)> {
    let path = resolve_window_state_path(app)?;
    let state = load_window_state(&path)?;
    let monitors = app.available_monitors().ok()?;
    if monitors.is_empty() {
        return None;
    }
    let bounds: Vec<MonitorBounds> = monitors.iter().map(monitor_bounds).collect();
    let clamped = clamp_window_state(state, &bounds);
    let index = select_monitor_index(&clamped, &bounds).unwrap_or(0);
    let scale = monitors
        .get(index)
        .map(|monitor| monitor.scale_factor())
        .unwrap_or(1.0);
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    Some((clamped, scale))
}

struct BackendState {
    child: Option<Child>,
}

/// Shared close-request gate. The frontend pushes whether generations or
/// engineering attempts are still running; CloseRequested consults it before
/// letting the window disappear. The frontend owns the actual confirmation UI
/// (one modal for title bar, PageDialog, Alt+F4 and OS close requests).
#[derive(Default)]
struct CloseGuard {
    busy: AtomicBool,
    allow_close: AtomicBool,
    prompting: AtomicBool,
}

#[derive(Debug, PartialEq, Eq)]
enum CloseGateDecision {
    Allow,
    Block,
    Prompt,
}

impl CloseGuard {
    fn request(&self) -> CloseGateDecision {
        if self.allow_close.swap(false, Ordering::SeqCst) {
            self.prompting.store(false, Ordering::SeqCst);
            return CloseGateDecision::Allow;
        }
        if !self.busy.load(Ordering::SeqCst) {
            return CloseGateDecision::Allow;
        }
        if self.prompting.swap(true, Ordering::SeqCst) {
            return CloseGateDecision::Block;
        }
        CloseGateDecision::Prompt
    }

    fn prompt_failed(&self) {
        self.prompting.store(false, Ordering::SeqCst);
    }

    fn begin_confirm(&self) {
        self.allow_close.store(true, Ordering::SeqCst);
        self.prompting.store(false, Ordering::SeqCst);
    }

    fn confirm_failed(&self) {
        self.allow_close.store(false, Ordering::SeqCst);
    }

    fn cancel_prompt(&self) {
        self.prompting.store(false, Ordering::SeqCst);
    }
}

impl Drop for BackendState {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            stop_child(&mut child);
        }
    }
}

struct LaunchLayout {
    node: PathBuf,
    script: PathBuf,
    cwd: PathBuf,
    data_dir: Option<PathBuf>,
    log_dir: Option<PathBuf>,
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Portable copies live in arbitrary directories and are upgraded by replacing
/// the folder. Scope the official single-instance mutex/window key to the
/// canonical executable path + app version so a second launch only reuses the
/// exact same portable copy. Installed builds keep the configured identifier.
fn scoped_single_instance_identifier(base: &str) -> String {
    #[cfg(windows)]
    {
        let exe = match std::env::current_exe() {
            Ok(path) => simplify_path(fs::canonicalize(&path).unwrap_or(path)),
            Err(_) => return base.to_string(),
        };
        let exe_dir = exe.parent();
        let is_portable = exe_dir
            .map(|dir| dir.join("portable.json").is_file())
            .unwrap_or(false);
        if is_portable {
            let canonical = exe
                .to_string_lossy()
                .replace('\\', "/")
                .to_lowercase();
            let material = format!("{}\n{}\n{}", base, env!("CARGO_PKG_VERSION"), canonical);
            return format!("{base}.portable.{:016x}", fnv1a64(material.as_bytes()));
        }
    }
    let _ = base;
    base.to_string()
}

fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    // A quick second launch can arrive while the first instance is still
    // starting its backend and has not created the main window yet.
    let handle = app.clone();
    std::thread::spawn(move || {
        for _ in 0..50 {
            std::thread::sleep(Duration::from_millis(100));
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
                break;
            }
        }
    });
}

fn port_in_use_message() -> String {
    format!(
        "Matrix Agent 无法启动：本机端口 {PORT} 已被其他程序或另一个副本占用。\n\n\
         请关闭占用端口 {PORT} 的程序或副本后重试。\n\
         为避免数据混用，Matrix Agent 不会复用其他程序、其他目录或其他版本的 {PORT} 服务。"
    )
}

fn fail_and_exit<R: tauri::Runtime, M: Manager<R>>(app: &M, message: String, exit_code: i32) -> ! {
    eprintln!("[matrix-agent] {message}");
    app.dialog()
        .message(message)
        .title("Matrix Agent")
        .kind(MessageDialogKind::Error)
        .blocking_show();
    // Release the single-instance named mutex / event window before bypassing
    // Tauri's normal event-loop exit path.
    tauri_plugin_single_instance::destroy(app);
    std::process::exit(exit_code);
}

fn relay_healthy(port: u16) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(400);
    let mut stream = match TcpStream::connect_timeout(&address, timeout) {
        Ok(stream) => stream,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let request = format!(
        "GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = Vec::new();
    let _ = stream.read_to_end(&mut response);
    let text = String::from_utf8_lossy(&response);
    text.starts_with("HTTP/1.1 200") && text.contains("\"dbOk\"")
}

fn port_available(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

// Tauri's resource resolver returns extended-length Windows paths (\\?\F:\...).
// Node's module loader mis-parses the \\?\ prefix as a drive root, so strip it
// before handing paths to the bundled runtime.
fn simplify_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(text) = path.to_str() {
            if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{rest}"));
            }
            if let Some(rest) = text.strip_prefix(r"\\?\") {
                return PathBuf::from(rest);
            }
        }
    }
    path
}

fn desktop_env_path(name: &str, base: Option<&Path>) -> Option<PathBuf> {
    let value = std::env::var_os(name)?;
    if value.is_empty() {
        return None;
    }
    let raw = PathBuf::from(value);
    let resolved = if raw.is_absolute() {
        raw
    } else if let Some(base) = base {
        base.join(raw)
    } else {
        raw
    };
    Some(simplify_path(resolved))
}

fn resolve_layout(app: &tauri::AppHandle) -> Result<LaunchLayout, String> {
    if cfg!(debug_assertions) {
        let repo_root = std::env::var_os("RELAY_REPO_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| PathBuf::from("."))
            });
        let node = std::env::var_os("RELAY_NODE_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "node.exe" } else { "node" }));
        return Ok(LaunchLayout {
            node,
            script: repo_root.join("backend").join("scripts").join("start-local.mjs"),
            cwd: repo_root,
            data_dir: None,
            log_dir: None,
        });
    }

    let exe_dir = std::env::current_exe()
        .ok()
        .map(simplify_path)
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let resource_dir = app
        .path()
        .resource_dir()
        .map(simplify_path)
        .map_err(|error| format!("cannot resolve resource dir: {error}"))?;
    let resource_relay = resource_dir.join("relay");
    let relay_dir = exe_dir
        .as_ref()
        .map(|dir| dir.join("relay"))
        .into_iter()
        .chain(std::iter::once(resource_relay.clone()))
        .find(|dir| {
            dir.join("backend")
                .join("scripts")
                .join("start-local.mjs")
                .is_file()
        })
        .unwrap_or(resource_relay);
    let node = relay_dir
        .join("node")
        .join(if cfg!(windows) { "node.exe" } else { "node" });
    let script = relay_dir
        .join("backend")
        .join("scripts")
        .join("start-local.mjs");
    if !node.exists() {
        return Err(format!("bundled Node runtime is missing: {}", node.display()));
    }
    if !script.exists() {
        return Err(format!("bundled backend is missing: {}", script.display()));
    }
    let portable_root = exe_dir
        .as_deref()
        .filter(|dir| dir.join("portable.json").is_file());
    let (default_data_dir, default_log_dir) = if let Some(portable_root) = portable_root {
        (portable_root.join("data"), portable_root.join("logs"))
    } else {
        let app_data = app
            .path()
            .app_data_dir()
            .map(simplify_path)
            .map_err(|error| format!("cannot resolve app data dir: {error}"))?;
        (app_data.join("data"), app_data.join("logs"))
    };
    let data_dir =
        desktop_env_path("RELAY_DESKTOP_DATA_DIR", exe_dir.as_deref()).unwrap_or(default_data_dir);
    let log_dir =
        desktop_env_path("RELAY_DESKTOP_LOG_DIR", exe_dir.as_deref()).unwrap_or(default_log_dir);
    Ok(LaunchLayout {
        node,
        script,
        cwd: relay_dir.join("backend"),
        data_dir: Some(data_dir),
        log_dir: Some(log_dir),
    })
}

fn resolve_webview_data_dir(app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    let exe_dir = std::env::current_exe()
        .ok()
        .map(simplify_path)
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let override_dir = desktop_env_path("RELAY_DESKTOP_WEBVIEW_DIR", exe_dir.as_deref());
    let portable_root = exe_dir
        .as_deref()
        .filter(|dir| dir.join("portable.json").is_file());
    if let Some(portable_root) = portable_root {
        return Ok(Some(
            override_dir.unwrap_or_else(|| portable_root.join("webview")),
        ));
    }
    if override_dir.is_some() {
        return Ok(override_dir);
    }
    app.path()
        .app_local_data_dir()
        .map(|dir| Some(simplify_path(dir).join("webview")))
        .map_err(|error| format!("cannot resolve app local data dir: {error}"))
}

fn start_backend(app: &tauri::AppHandle) -> Result<BackendState, String> {
    // Only an instance we spawn may own port 4080 for this launch. Never
    // attach to an arbitrary healthy 4080 service: it may belong to another
    // program, another portable directory or another version.
    if !port_available(PORT) {
        return Err(port_in_use_message());
    }

    let layout = resolve_layout(app)?;
    let mut command = Command::new(&layout.node);
    command
        .arg(&layout.script)
        .current_dir(&layout.cwd)
        .env("RELAY_HOST", "127.0.0.1")
        .env("RELAY_PORT", PORT.to_string())
        .stdin(Stdio::null());

    if let Some(data_dir) = &layout.data_dir {
        fs::create_dir_all(data_dir)
            .map_err(|error| format!("cannot create data dir {}: {error}", data_dir.display()))?;
        command.env("RELAY_DATA_DIR", data_dir);
    }

    let mut log_path = None;
    if !cfg!(debug_assertions) {
        if let Some(log_dir) = &layout.log_dir {
            fs::create_dir_all(log_dir)
                .map_err(|error| format!("cannot create log dir {}: {error}", log_dir.display()))?;
            let path = log_dir.join("desktop-backend.log");
            let log = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .map_err(|error| format!("cannot open backend log {}: {error}", path.display()))?;
            let log_err = log
                .try_clone()
                .map_err(|error| format!("cannot duplicate backend log handle: {error}"))?;
            command.stdout(Stdio::from(log)).stderr(Stdio::from(log_err));
            log_path = Some(path);
        }
    }
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);

    let mut child = command
        .spawn()
        .map_err(|error| format!("cannot start backend ({}): {error}", layout.node.display()))?;

    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if relay_healthy(PORT) {
            return Ok(BackendState { child: Some(child) });
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                return Err(format!(
                    "backend exited before becoming ready ({status}).{}",
                    log_suffix(log_path.as_deref())
                ));
            }
            Ok(None) => {}
            Err(error) => {
                return Err(format!("cannot observe backend process: {error}"));
            }
        }
        if Instant::now() >= deadline {
            stop_child(&mut child);
            return Err(format!(
                "backend did not become ready within 30 seconds.{}",
                log_suffix(log_path.as_deref())
            ));
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

fn log_suffix(path: Option<&Path>) -> String {
    match path {
        Some(path) => format!(" See {}", path.display()),
        None => String::new(),
    }
}

fn stop_child(child: &mut Child) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn stop_backend(state: &Mutex<BackendState>) {
    if let Ok(mut guard) = state.lock() {
        if let Some(mut child) = guard.child.take() {
            stop_child(&mut child);
        }
    }
}

#[tauri::command]
fn desktop_minimize(window: tauri::WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
fn desktop_toggle_maximize(window: tauri::WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[tauri::command]
fn desktop_close(window: tauri::WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
fn desktop_request_close(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.close();
    }
}

#[tauri::command]
fn desktop_set_busy(guard: State<'_, Arc<CloseGuard>>, busy: bool) {
    guard.busy.store(busy, Ordering::SeqCst);
}

#[tauri::command]
fn desktop_confirm_close(app: tauri::AppHandle, guard: State<'_, Arc<CloseGuard>>) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    guard.begin_confirm();
    match window.close() {
        Ok(()) => true,
        Err(_) => {
            guard.confirm_failed();
            false
        }
    }
}

#[tauri::command]
fn desktop_close_cancelled(guard: State<'_, Arc<CloseGuard>>) {
    guard.cancel_prompt();
}

#[tauri::command]
fn desktop_shell_info() -> serde_json::Value {
    serde_json::json!({
        "platform": std::env::consts::OS,
        "version": env!("CARGO_PKG_VERSION")
    })
}

#[tauri::command]
fn desktop_diagnostics(app: tauri::AppHandle) -> serde_json::Value {
    let layout = resolve_layout(&app).ok();
    let layout_log_dir = layout.as_ref().and_then(|layout| layout.log_dir.clone());
    let backend_log = layout_log_dir
        .as_ref()
        .map(|dir| dir.join("desktop-backend.log"));
    let log_dir = layout_log_dir.or_else(|| {
        app.path()
            .app_log_dir()
            .ok()
            .map(simplify_path)
    });
    let text = |path: &Path| path.to_string_lossy().to_string();
    serde_json::json!({
        "platform": std::env::consts::OS,
        "version": env!("CARGO_PKG_VERSION"),
        "logDir": log_dir.as_deref().map(text),
        "backendLog": backend_log.as_deref().map(text),
    })
}

#[tauri::command]
async fn desktop_save_text_file(
    app: tauri::AppHandle,
    name: String,
    content: String,
) -> Result<bool, String> {
    let dialog_app = app.clone();
    let suggested = name.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .set_file_name(&suggested)
            .blocking_save_file()
    })
    .await
    .map_err(|error| format!("save dialog failed: {error}"))?;

    let Some(file_path) = selected else {
        return Ok(false);
    };
    let path = file_path
        .into_path()
        .map_err(|error| format!("invalid save path: {error}"))?;
    fs::write(&path, content).map_err(|error| format!("cannot write {}: {error}", path.display()))?;
    Ok(true)
}

#[tauri::command]
fn desktop_notify(app: tauri::AppHandle, title: String, body: String) {
    let _ = app.notification().builder().title(title).body(body).show();
}

pub fn run() {
    let mut context = tauri::generate_context!();
    let base_identifier = context.config().identifier.clone();
    context.config_mut().identifier = scoped_single_instance_identifier(&base_identifier);

    let app = tauri::Builder::default()
        // Must be registered first: on a duplicate launch this plugin exits
        // before any other plugin, backend spawn or WebView creation runs.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            restore_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            desktop_minimize,
            desktop_toggle_maximize,
            desktop_close,
            desktop_request_close,
            desktop_set_busy,
            desktop_confirm_close,
            desktop_close_cancelled,
            desktop_shell_info,
            desktop_diagnostics,
            desktop_save_text_file,
            desktop_notify,
        ])
        .setup(|app| {
            if !port_available(PORT) {
                fail_and_exit(&*app, port_in_use_message(), 0);
            }
            let backend = match start_backend(app.handle()) {
                Ok(state) => state,
                Err(message) => {
                    fail_and_exit(&*app, format!("Matrix Agent 启动失败：{message}"), 1);
                }
            };
            app.manage(Mutex::new(backend));
            let close_guard = Arc::new(CloseGuard::default());
            app.manage(close_guard.clone());

            let window_result = (|| -> Result<(), String> {
                let url = format!("http://127.0.0.1:{PORT}/")
                    .parse()
                    .map_err(|error| format!("invalid desktop URL: {error}"))?;
                let webview_data_dir = resolve_webview_data_dir(app.handle())?;
                if let Some(dir) = &webview_data_dir {
                    fs::create_dir_all(dir).map_err(|error| {
                        format!("cannot create WebView2 data dir {}: {error}", dir.display())
                    })?;
                }
                let restored_layout = restored_window_layout(app.handle());
                let mut builder =
                    WebviewWindowBuilder::new(app.handle(), "main", WebviewUrl::External(url))
                        .title("Matrix Agent")
                        .min_inner_size(MIN_WINDOW_WIDTH as f64, MIN_WINDOW_HEIGHT as f64)
                        .decorations(false)
                        .resizable(true)
                        .initialization_script(BRIDGE_SCRIPT);
                if let Some((state, scale_factor)) = restored_layout {
                    builder = builder
                        .position(state.x as f64 / scale_factor, state.y as f64 / scale_factor)
                        .inner_size(
                            state.width as f64 / scale_factor,
                            state.height as f64 / scale_factor,
                        );
                    if state.maximized {
                        builder = builder.maximized(true);
                    }
                } else {
                    builder = builder
                        .inner_size(DEFAULT_WINDOW_WIDTH as f64, DEFAULT_WINDOW_HEIGHT as f64)
                        .center();
                }
                if let Some(dir) = webview_data_dir {
                    builder = builder.data_directory(dir);
                }
                let window = builder
                    .build()
                    .map_err(|error| format!("cannot create desktop window: {error}"))?;
                let guard = close_guard.clone();
                let app_for_close = app.handle().clone();
                window.on_window_event(move |event| {
                    let WindowEvent::CloseRequested { api, .. } = event else {
                        return;
                    };
                    match guard.request() {
                        CloseGateDecision::Allow => {
                            save_current_window_state(&app_for_close);
                        }
                        CloseGateDecision::Block => api.prevent_close(),
                        CloseGateDecision::Prompt => {
                            api.prevent_close();
                            let dispatched = app_for_close
                                .get_webview_window("main")
                                .map(|window| {
                                    window.eval(
                                        "window.dispatchEvent(new Event('relay-desktop-close-requested'))",
                                    )
                                })
                                .map(|result| result.is_ok())
                                .unwrap_or(false);
                            if !dispatched {
                                guard.prompt_failed();
                            }
                        }
                    }
                });
                Ok(())
            })();
            if let Err(message) = window_result {
                if let Some(state) = app.try_state::<Mutex<BackendState>>() {
                    stop_backend(&state);
                }
                fail_and_exit(&*app, format!("Matrix Agent 启动失败：{message}"), 1);
            }
            Ok(())
        })
        .build(context)
        .unwrap_or_else(|error| {
            eprintln!("[matrix-agent] failed to build Matrix Agent: {error}");
            std::process::exit(1);
        });

    app.run(|app_handle, event| {
        if matches!(&event, RunEvent::ExitRequested { .. }) {
            save_current_window_state(app_handle);
        }
        if let RunEvent::Exit = event {
            save_current_window_state(app_handle);
            if let Some(state) = app_handle.try_state::<Mutex<BackendState>>() {
                stop_backend(&state);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_without_running_tasks_is_allowed_directly() {
        let guard = CloseGuard::default();
        assert_eq!(guard.request(), CloseGateDecision::Allow);
        assert_eq!(guard.request(), CloseGateDecision::Allow);
    }

    #[test]
    fn close_while_busy_prompts_once_and_confirm_allows_one_close() {
        let guard = CloseGuard::default();
        guard.busy.store(true, Ordering::SeqCst);
        assert_eq!(guard.request(), CloseGateDecision::Prompt);
        // Repeated Alt+F4 / OS close while the modal is open must not re-prompt.
        assert_eq!(guard.request(), CloseGateDecision::Block);
        guard.begin_confirm();
        assert_eq!(guard.request(), CloseGateDecision::Allow);
        // A later close request is gated again while still busy.
        assert_eq!(guard.request(), CloseGateDecision::Prompt);
    }

    #[test]
    fn cancel_prompt_keeps_window_open_and_allows_another_prompt() {
        let guard = CloseGuard::default();
        guard.busy.store(true, Ordering::SeqCst);
        assert_eq!(guard.request(), CloseGateDecision::Prompt);
        guard.cancel_prompt();
        assert_eq!(guard.request(), CloseGateDecision::Prompt);
    }

    #[test]
    fn tasks_finishing_remove_the_close_gate() {
        let guard = CloseGuard::default();
        guard.busy.store(true, Ordering::SeqCst);
        assert_eq!(guard.request(), CloseGateDecision::Prompt);
        guard.cancel_prompt();
        guard.busy.store(false, Ordering::SeqCst);
        assert_eq!(guard.request(), CloseGateDecision::Allow);
    }

    #[test]
    fn failed_prompt_or_confirm_does_not_leave_the_gate_open() {
        let guard = CloseGuard::default();
        guard.busy.store(true, Ordering::SeqCst);
        assert_eq!(guard.request(), CloseGateDecision::Prompt);
        guard.prompt_failed();
        assert_eq!(guard.request(), CloseGateDecision::Prompt);
        guard.begin_confirm();
        guard.confirm_failed();
        guard.cancel_prompt();
        assert_eq!(guard.request(), CloseGateDecision::Prompt);
    }

    fn monitor(x: i32, y: i32, width: u32, height: u32) -> MonitorBounds {
        MonitorBounds {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn window_state_parses_valid_json_and_defaults_to_1440x900() {
        let default = WindowState::default();
        assert_eq!(default.width, 1440);
        assert_eq!(default.height, 900);
        assert!(!default.maximized);
        assert!(validate_window_state(&default));

        let state = WindowState {
            x: -120,
            y: 48,
            width: 1600,
            height: 1000,
            maximized: true,
        };
        let parsed = parse_window_state(&serialize_window_state(&state)).unwrap();
        assert_eq!(parsed, state);

        let without_maximized =
            parse_window_state(r#"{"x":10,"y":20,"width":1200,"height":800}"#).unwrap();
        assert!(!without_maximized.maximized);
    }

    #[test]
    fn window_state_rejects_corrupt_or_out_of_range_json() {
        for raw in [
            "",
            "not json",
            "null",
            "[]",
            r#"{"x":10,"y":20,"width":1200}"#,
            r#"{"x":10,"y":20,"width":"1200","height":800}"#,
            r#"{"x":10,"y":20,"width":0,"height":800}"#,
            r#"{"x":10,"y":20,"width":1200,"height":0}"#,
            r#"{"x":2000000,"y":20,"width":1200,"height":800}"#,
            r#"{"x":10,"y":20,"width":20000,"height":800}"#,
        ] {
            assert!(
                parse_window_state(raw).is_none(),
                "accepted corrupt state: {raw}"
            );
        }

        assert!(!validate_window_state(&WindowState {
            x: 0,
            y: 0,
            width: 0,
            height: 900,
            maximized: false,
        }));
        assert!(!validate_window_state(&WindowState {
            x: 2_000_000,
            y: 0,
            width: 1440,
            height: 900,
            maximized: false,
        }));
    }

    #[test]
    fn window_state_clamps_to_monitor_bounds_and_minimum_size() {
        let monitors = [monitor(0, 0, 1920, 1040), monitor(1920, 0, 1920, 1040)];

        let clamped = clamp_window_state(
            WindowState {
                x: -5000,
                y: -5000,
                width: 100,
                height: 50,
                maximized: false,
            },
            &monitors,
        );
        assert_eq!(
            clamped,
            WindowState {
                x: 0,
                y: 0,
                width: MIN_WINDOW_WIDTH,
                height: MIN_WINDOW_HEIGHT,
                maximized: false,
            }
        );

        let moved_back = clamp_window_state(
            WindowState {
                x: 1800,
                y: 900,
                width: 1440,
                height: 900,
                maximized: true,
            },
            &monitors,
        );
        assert_eq!(
            moved_back,
            WindowState {
                x: 1920,
                y: 140,
                width: 1440,
                height: 900,
                maximized: true,
            }
        );

        let oversized = clamp_window_state(
            WindowState {
                x: 400,
                y: 300,
                width: 5000,
                height: 5000,
                maximized: false,
            },
            &monitors[..1],
        );
        assert_eq!(
            oversized,
            WindowState {
                x: 0,
                y: 0,
                width: 1920,
                height: 1040,
                maximized: false,
            }
        );

        // A display smaller than the normal minimum still yields a usable,
        // fully visible window rather than an out-of-bounds one.
        let tiny = [monitor(-800, 0, 800, 600)];
        let fitted = clamp_window_state(
            WindowState {
                x: 500,
                y: 500,
                width: 1440,
                height: 900,
                maximized: false,
            },
            &tiny,
        );
        assert_eq!(
            fitted,
            WindowState {
                x: -800,
                y: 0,
                width: 800,
                height: 600,
                maximized: false,
            }
        );
    }

    #[test]
    fn window_state_falls_back_when_no_monitors_are_available() {
        let state = WindowState {
            x: 10,
            y: 20,
            width: 1200,
            height: 800,
            maximized: true,
        };
        assert_eq!(clamp_window_state(state, &[]), WindowState::default());
    }
}
