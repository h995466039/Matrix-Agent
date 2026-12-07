use chrono::Utc;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use uuid::Uuid;

/// Hide the console window Windows creates for console-subsystem children.
/// RELAY is a GUI application; without this flag every `git`, probe or CLI
/// launch flashes a black command prompt over the desktop.
#[cfg(windows)]
pub fn hide_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
pub fn hide_console(_command: &mut Command) {}

#[cfg(windows)]
pub fn hide_console_async(command: &mut tokio::process::Command) {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
pub fn hide_console_async(_command: &mut tokio::process::Command) {}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339()
}

/// Parse a timestamp persisted by RELAY (RFC 3339). Returns `None` for empty
/// or malformed values so callers can fall back to a safe default.
pub fn parse_iso(value: &str) -> Option<chrono::DateTime<Utc>> {
    chrono::DateTime::parse_from_rfc3339(value.trim())
        .ok()
        .map(|value| value.with_timezone(&Utc))
}

pub fn id(prefix: &str) -> String {
    let raw = Uuid::new_v4().simple().to_string();
    format!("{}-{}", prefix, raw[..8].to_uppercase())
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn previous_number(tokens: &[&str], index: usize) -> Option<u32> {
    for back in 1..=3 {
        if index < back {
            break;
        }
        if let Ok(value) = tokens[index - back]
            .trim_matches(|c: char| !c.is_ascii_digit())
            .parse::<u32>()
        {
            return Some(value);
        }
    }
    None
}

pub fn parse_tests(text: &str) -> (u32, u32) {
    let tokens: Vec<&str> = text.split_whitespace().collect();
    let mut passed = 0;
    let mut failed = 0;
    for (index, token) in tokens.iter().enumerate() {
        let lower = token.to_ascii_lowercase();
        if lower.contains("passed") {
            passed += previous_number(&tokens, index).unwrap_or(0);
        }
        if lower.contains("failed") {
            failed += previous_number(&tokens, index).unwrap_or(0);
        }
    }
    (passed, failed)
}

pub fn collect_strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(text) => out.push(text.clone()),
        Value::Array(items) => {
            for item in items {
                collect_strings(item, out);
            }
        }
        Value::Object(map) => {
            for item in map.values() {
                collect_strings(item, out);
            }
        }
        _ => {}
    }
}

pub fn run_git(cwd: Option<&Path>, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new("git");
    hide_console(&mut command);
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    let output = command
        .args(args)
        .output()
        .map_err(|error| format!("git spawn failed: {error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if output.status.success() {
        Ok(stdout)
    } else {
        Err(format!(
            "git {} failed: {}{}",
            args.join(" "),
            stdout,
            stderr
        ))
    }
}

#[derive(Clone, Debug, Default)]
pub struct DiffInfo {
    pub files: Vec<String>,
    pub patch: String,
    pub insertions: u32,
    pub deletions: u32,
}

fn exclude_relay(worktree: &Path) -> Result<(), String> {
    let raw = run_git(Some(worktree), &["rev-parse", "--git-path", "info/exclude"])?;
    let exclude = {
        let candidate = PathBuf::from(raw.trim());
        if candidate.is_absolute() {
            candidate
        } else {
            worktree.join(candidate)
        }
    };
    if let Some(parent) = exclude.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let existing = fs::read_to_string(&exclude).unwrap_or_default();
    if !existing.lines().any(|line| line.trim() == ".relay/") {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&exclude)
            .map_err(|error| error.to_string())?;
        writeln!(file, ".relay/").map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn collect_diff(worktree: &Path) -> Result<DiffInfo, String> {
    exclude_relay(worktree)?;
    let status = run_git(Some(worktree), &["status", "--porcelain"])?;
    let mut files = Vec::new();
    for line in status.lines() {
        if line.trim().is_empty() {
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let path = line[3..].trim().trim_matches('"').to_string();
        if path.starts_with(".relay/") {
            continue;
        }
        files.push(path);
    }
    files.sort();
    files.dedup();

    let mut patch = run_git(
        Some(worktree),
        &["diff", "--no-color", "--unified=3", "HEAD", "--"],
    )
    .unwrap_or_default();
    for file in &files {
        let tracked = run_git(
            Some(worktree),
            &["ls-files", "--error-unmatch", file.as_str()],
        )
        .is_ok();
        if tracked {
            continue;
        }
        let path = worktree.join(file);
        if let Ok(content) = fs::read_to_string(&path) {
            patch.push_str(&format!("--- /dev/null\n+++ b/{file}\n"));
            for line in content.lines() {
                patch.push('+');
                patch.push_str(line);
                patch.push('\n');
            }
        }
    }
    let mut insertions = 0;
    let mut deletions = 0;
    for line in patch.lines() {
        if line.starts_with('+') && !line.starts_with("+++") {
            insertions += 1;
        } else if line.starts_with('-') && !line.starts_with("---") {
            deletions += 1;
        }
    }
    Ok(DiffInfo {
        files,
        patch,
        insertions,
        deletions,
    })
}

pub fn checkpoint(worktree: &Path, run_id: &str) -> Result<Option<String>, String> {
    exclude_relay(worktree)?;
    run_git(Some(worktree), &["add", "-A"])?;
    let status = run_git(Some(worktree), &["status", "--porcelain"])?;
    if status.trim().is_empty() {
        return Ok(None);
    }
    let message = format!("relay({run_id}): agent checkpoint");
    run_git(
        Some(worktree),
        &[
            "-c",
            "user.name=Relay",
            "-c",
            "user.email=relay@local",
            "commit",
            "-m",
            message.as_str(),
        ],
    )?;
    Ok(Some(
        run_git(Some(worktree), &["rev-parse", "HEAD"])?
            .trim()
            .to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_prefixed_and_uppercase() {
        let value = id("RUN");
        assert!(value.starts_with("RUN-"));
        assert_eq!(value.len(), 12);
    }

    #[test]
    fn checksum_is_stable() {
        assert_eq!(
            sha256_hex(b"relay"),
            "682fbae20f3428bcec4c117c57bea18d438c4758d972909b41dbe22884e0d6b8"
        );
    }

    #[test]
    fn parses_framework_test_summaries() {
        assert_eq!(parse_tests("Tests  3 passed (3)"), (3, 0));
        assert_eq!(parse_tests("2 passed (2)\n1 failed"), (2, 1));
        assert_eq!(parse_tests("no test output"), (0, 0));
    }

    #[test]
    fn collects_nested_strings() {
        let value = serde_json::json!({ "a": "passed 5", "b": [{ "c": "failed 2" }] });
        let mut strings = Vec::new();
        collect_strings(&value, &mut strings);
        assert_eq!(strings, vec!["passed 5", "failed 2"]);
    }

    #[test]
    fn parses_rfc3339_timestamps_only() {
        assert!(parse_iso("2026-01-01T00:00:00+00:00").is_some());
        assert!(parse_iso("2026-01-01T00:00:00Z").is_some());
        assert!(parse_iso("not a timestamp").is_none());
        assert!(parse_iso("").is_none());
    }
}
