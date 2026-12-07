// Shared scaffolding for the in-process integration tests: a scratch data
// directory, a real Git repository, the fake harness CLIs, and a control
// plane runtime wired exactly like `main` does it.
#![allow(dead_code)]

use relay::runtime::Runtime;
use relay::{build_router, runtime, RuntimeConfig};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;

pub struct Harness {
    pub root: PathBuf,
    pub config: RuntimeConfig,
    pub runtime: std::sync::Arc<Runtime>,
}

fn fixture(relative: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(relative)
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .expect("bind ephemeral port")
        .local_addr()
        .expect("local addr")
        .port()
}

fn git(dir: &Path, args: &[&str]) {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("git available");
    assert!(
        output.status.success(),
        "git {args:?} in {} failed: {}{}",
        dir.display(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Serialize repository creation: concurrent `git init`/`commit` calls into
/// sibling directories race on Windows file-system events.
fn git_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

/// Create an empty Git repository with one commit. Scenario cases share the
/// harness root, so this is idempotent: an already-initialized repository is
/// returned untouched instead of being re-initialized.
pub fn init_repo(root: &Path, name: &str) -> PathBuf {
    let _guard = git_lock()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let repo = root.join("repos").join(name);
    if repo.join(".git").exists() {
        return repo;
    }
    std::fs::create_dir_all(&repo).expect("repo dir");
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("README.md"), format!("# {name}\n")).expect("readme");
    git(&repo, &["add", "."]);
    let mut commit = Command::new("git");
    commit
        .arg("-C")
        .arg(&repo)
        .env("GIT_AUTHOR_NAME", "Relay Test")
        .env("GIT_AUTHOR_EMAIL", "relay-test@local")
        .env("GIT_COMMITTER_NAME", "Relay Test")
        .env("GIT_COMMITTER_EMAIL", "relay-test@local")
        .args(["commit", "-q", "-m", "initial"]);
    let output = commit.output().expect("git available");
    assert!(
        output.status.success(),
        "commit in {} failed: {}{}",
        repo.display(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    repo
}

/// Build a runnable fake-harness command. Windows uses the checked-in `.cmd`
/// shims; Unix gets a tiny generated `sh` wrapper so the `.mjs` fixtures work
/// without relying on executable bits or a global shebang lookup.
#[cfg(windows)]
fn harness_command(_root: &Path, _harness: &str, script: &str) -> String {
    fixture(&format!("tests/harness/{script}.cmd"))
        .to_string_lossy()
        .to_string()
}

#[cfg(unix)]
fn harness_command(root: &Path, harness: &str, script: &str) -> String {
    use std::os::unix::fs::PermissionsExt;
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).expect("harness bin dir");
    let wrapper = bin.join(format!("fake-{}.sh", harness.to_ascii_lowercase()));
    let script = fixture(&format!("tests/harness/{script}.mjs"));
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nexec {} {} \"$@\"\n",
            shell_quote(&std::env::var("NODE").unwrap_or_else(|_| "node".into())),
            shell_quote(&script.to_string_lossy())
        ),
    )
    .expect("write harness wrapper");
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755))
        .expect("chmod harness wrapper");
    wrapper.to_string_lossy().to_string()
}

#[cfg(unix)]
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub async fn start() -> Harness {
    // `keep()` yields a verbatim `\?\` path on Windows, which Git for
    // Windows rejects as a working directory; canonicalize first.
    let kept = tempfile::tempdir().expect("temp dir").keep();
    let canonical = std::fs::canonicalize(&kept).unwrap_or(kept);
    // Windows canonicalize returns a verbatim `\\?\` path; Git for Windows
    // rejects it as a worktree target, so normalize to a plain drive path.
    let root =
        PathBuf::from(canonical.to_string_lossy().replace("\\\\?\\", "")).join("relay-harness");
    std::fs::create_dir_all(&root).expect("harness root");
    let data_dir = root.join("data");
    let config = RuntimeConfig {
        host: "127.0.0.1".into(),
        port: free_port(),
        data_dir: data_dir.clone(),
        worktrees_root: root.join("worktrees"),
        allowed_roots: vec![root.join("worktrees")],
        logs_dir: data_dir.join("logs"),
        artifacts_dir: data_dir.join("artifacts"),
        web_dir: fixture("web/dist"),
        commands: [
            ("PI", "fake-pi"),
            ("DSH", "fake-dsh"),
            ("OPENCODE", "fake-opencode"),
        ]
        .iter()
        .map(|(harness, script)| (harness.to_string(), harness_command(&root, harness, script)))
        .collect(),
        auth_token: String::new(),
        probe_on_start: false,
        coordinator_enabled: false,
    };
    std::fs::create_dir_all(&config.worktrees_root).expect("worktrees");
    std::fs::create_dir_all(&config.logs_dir).expect("logs");
    std::fs::create_dir_all(&config.artifacts_dir).expect("artifacts");
    let store = relay::db::Store::open(&data_dir.join("state.db")).expect("open store");
    let runtime = runtime::start(config.clone(), store)
        .await
        .expect("start runtime");
    Harness {
        root,
        config,
        runtime,
    }
}

impl Harness {
    pub fn router(&self) -> axum::Router {
        build_router(std::sync::Arc::new(runtime::AppState {
            runtime: self.runtime.clone(),
        }))
    }

    pub fn repo(&self, name: &str) -> PathBuf {
        init_repo(&self.root, name)
    }

    /// Read state straight from the store.
    pub async fn read<R>(&self, f: impl FnOnce(&relay::model::Data) -> R) -> R {
        self.runtime.store.read(f).await
    }

    /// Poll until `predicate` holds for the stored run, or panic after ~30s.
    pub async fn wait_run(
        &self,
        run_id: &str,
        what: &str,
        predicate: impl Fn(&relay::model::Run) -> bool,
    ) -> relay::model::Run {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            let run = self
                .read(|data| data.runs.get(run_id).cloned())
                .await
                .unwrap_or_else(|| panic!("run {run_id} disappeared"));
            if predicate(&run) {
                return run;
            }
            if std::time::Instant::now() > deadline {
                panic!(
                    "run {run_id} never reached {what}; state={} phase={} result={:?}",
                    run.state, run.phase, run.result
                );
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    pub async fn wait_state(&self, run_id: &str, states: &[&str]) -> relay::model::Run {
        self.wait_run(run_id, &format!("one of {states:?}"), |run| {
            states.contains(&run.state.as_str())
        })
        .await
    }
}

/// `data` of a success envelope, or a panic with the error body.
pub fn data(body: &Value) -> &Value {
    assert_eq!(body["ok"], true, "expected success, got {body}");
    &body["data"]
}

pub fn error_code(body: &Value) -> String {
    body["error"]["code"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}
