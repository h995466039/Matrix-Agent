use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HarnessConfig {
    pub harness: String,
    pub enabled: bool,
    pub mode: String,
    pub provider: String,
    pub default_model: String,
    pub reasoning_effort: String,
    pub heartbeat_sec: u32,
    pub max_concurrency: u32,
    pub capabilities: Vec<String>,
}

impl Default for HarnessConfig {
    fn default() -> Self {
        Self {
            harness: "PI".into(),
            enabled: true,
            mode: "cli-stream".into(),
            provider: String::new(),
            default_model: String::new(),
            reasoning_effort: String::new(),
            heartbeat_sec: 15,
            max_concurrency: 1,
            capabilities: vec!["evidence".into()],
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub one_writer_per_repo: bool,
    pub require_cross_review: bool,
    pub auto_context_capsule: bool,
    pub autonomy_level: String,
    pub heartbeat_sec: u32,
    pub approval_triggers: BTreeMap<String, bool>,
    pub harnesses: Vec<HarnessConfig>,
}

impl Default for Config {
    fn default() -> Self {
        let mut approval_triggers = BTreeMap::new();
        approval_triggers.insert("lockRelease".into(), true);
        approval_triggers.insert("contractChange".into(), false);
        approval_triggers.insert("stagePromote".into(), false);
        approval_triggers.insert("externalPush".into(), false);
        Self {
            one_writer_per_repo: true,
            require_cross_review: true,
            auto_context_capsule: true,
            autonomy_level: "approve-critical".into(),
            heartbeat_sec: 15,
            approval_triggers,
            harnesses: ["PI", "DSH", "OPENCODE"]
                .iter()
                .map(|name| HarnessConfig {
                    harness: (*name).into(),
                    ..HarnessConfig::default()
                })
                .collect(),
        }
    }
}

impl Config {
    pub fn max_concurrency(&self, harness: &str) -> u32 {
        self.harnesses
            .iter()
            .find(|item| item.harness == harness)
            .map(|item| item.max_concurrency)
            .unwrap_or(1)
    }

    pub fn enabled(&self, harness: &str) -> bool {
        self.harnesses
            .iter()
            .find(|item| item.harness == harness)
            .map(|item| item.enabled)
            .unwrap_or(false)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Evidence {
    pub files_touched: u32,
    pub insertions: u32,
    pub deletions: u32,
    pub tests_passed: u32,
    pub tests_failed: u32,
    pub diff_files: Vec<String>,
    pub checksum: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Dependency {
    pub id: String,
    pub from: String,
    pub to: String,
    pub state: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub code: String,
    pub name: String,
    pub path: String,
    pub branch: String,
    pub last_commit: String,
    pub allowed_harnesses: Vec<String>,
    pub worktree_root: String,
    pub status: String,
    pub version: String,
    pub writer_lock: Option<String>,
    pub auto_cross_review: bool,
    pub policy: String,
    pub created_at: String,
    pub updated_at: String,
}

impl Default for Project {
    fn default() -> Self {
        Self {
            id: String::new(),
            code: String::new(),
            name: String::new(),
            path: String::new(),
            branch: "main".into(),
            last_commit: String::new(),
            allowed_harnesses: vec!["PI".into(), "DSH".into(), "OPENCODE".into()],
            worktree_root: String::new(),
            status: "offline".into(),
            version: String::new(),
            writer_lock: None,
            auto_cross_review: false,
            policy: "auto".into(),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CoordinatorDecision {
    pub id: String,
    pub phase: String,
    pub decision: String,
    pub reason: String,
    pub guidance: String,
    pub created_at: String,
    pub thread_id: Option<String>,
    pub run_id: Option<String>,
    pub model: String,
    pub latency_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CoordinatorConfig {
    pub enabled: bool,
    pub harness: String,
    pub provider: String,
    pub model: String,
    pub reasoning_effort: String,
    pub instructions: String,
    pub last_decision: Option<CoordinatorDecision>,
    pub history: Vec<CoordinatorDecision>,
}

impl Default for CoordinatorConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            harness: "PI".into(),
            provider: String::new(),
            model: String::new(),
            reasoning_effort: String::new(),
            instructions: "Review the mission state as the team coordinator. Protect dependency order, require a usable handoff before downstream work, and reject completion when evidence is missing or the task goal is not met.".into(),
            last_decision: None,
            history: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Mission {
    pub id: String,
    pub code: String,
    pub name: String,
    pub owner: String,
    pub brief: String,
    pub project_ids: Vec<String>,
    pub status: String,
    pub dependencies: Vec<Dependency>,
    pub coordinator: CoordinatorConfig,
    pub created_at: String,
    pub updated_at: String,
}

impl Default for Mission {
    fn default() -> Self {
        Self {
            id: String::new(),
            code: String::new(),
            name: String::new(),
            owner: "Operator".into(),
            brief: String::new(),
            project_ids: Vec::new(),
            status: "planned".into(),
            dependencies: Vec::new(),
            coordinator: CoordinatorConfig::default(),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Thread {
    pub id: String,
    pub mission_id: String,
    pub project_id: String,
    pub project_code: String,
    pub role: String,
    pub harness: String,
    pub state: String,
    pub branch: Option<String>,
    pub worktree: Option<String>,
    pub turn_count: u32,
    pub goal_completed: bool,
    pub initial_task: String,
    pub current_goal: String,
    pub created_at: String,
    pub updated_at: String,
}

impl Default for Thread {
    fn default() -> Self {
        Self {
            id: String::new(),
            mission_id: String::new(),
            project_id: String::new(),
            project_code: String::new(),
            role: String::new(),
            harness: "PI".into(),
            state: "idle".into(),
            branch: None,
            worktree: None,
            turn_count: 0,
            goal_completed: false,
            initial_task: String::new(),
            current_goal: String::new(),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Edge {
    pub id: String,
    pub mission_id: String,
    pub from_thread_id: String,
    pub to_thread_id: String,
    pub state: String,
    pub handoff_artifact_id: Option<String>,
    pub handoff_title: Option<String>,
    pub handoff_checksum: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl Default for Edge {
    fn default() -> Self {
        Self {
            id: String::new(),
            mission_id: String::new(),
            from_thread_id: String::new(),
            to_thread_id: String::new(),
            state: "waiting".into(),
            handoff_artifact_id: None,
            handoff_title: None,
            handoff_checksum: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub mission_id: String,
    pub thread_id: Option<String>,
    pub to_thread_id: Option<String>,
    pub author_type: String,
    pub author_name: String,
    pub message_type: String,
    pub body: String,
    pub parent_id: Option<String>,
    pub state: String,
    pub requires_human: bool,
    pub artifact_id: Option<String>,
    pub source_key: String,
    pub created_at: String,
}

impl Default for Message {
    fn default() -> Self {
        Self {
            id: String::new(),
            mission_id: String::new(),
            thread_id: None,
            to_thread_id: None,
            author_type: "human".into(),
            author_name: "Operator".into(),
            message_type: "note".into(),
            body: String::new(),
            parent_id: None,
            state: "resolved".into(),
            requires_human: false,
            artifact_id: None,
            source_key: String::new(),
            created_at: String::new(),
        }
    }
}

/// One step actually reported by the engine while a run executes.
///
/// Rows written by older RELAY versions have no `steps` field at all; serde
/// defaults make them load as an empty collection instead of failing.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RunStep {
    pub id: String,
    pub label: String,
    pub label_en: String,
    pub state: String,
    pub duration: String,
    pub tool_calls: u32,
    pub summary: String,
    pub summary_en: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub mission_id: String,
    pub project_id: String,
    pub thread_id: Option<String>,
    pub turn_index: Option<u32>,
    pub turn_kind: Option<String>,
    pub harness: String,
    pub provider: String,
    pub model: String,
    pub reasoning_effort: String,
    pub task: String,
    pub prompt: String,
    pub state: String,
    pub phase: String,
    pub branch: String,
    pub worktree: String,
    pub base_commit: String,
    pub checkpoint_commit: Option<String>,
    pub log_path: String,
    pub pid: Option<u32>,
    pub evidence: Evidence,
    pub result: Option<String>,
    pub review_required: bool,
    pub handoff_artifact_id: Option<String>,
    pub turn_state: Option<String>,
    pub attempt: u32,
    pub cancel_requested: bool,
    pub blocked_reason: Option<String>,
    pub last_output_at: Option<String>,
    pub last_output: Option<String>,
    pub engine_result: Option<String>,
    pub coordinator: Option<CoordinatorDecision>,
    pub steps: Vec<RunStep>,
    pub created_at: String,
    pub updated_at: String,
}

impl Default for Run {
    fn default() -> Self {
        Self {
            id: String::new(),
            mission_id: String::new(),
            project_id: String::new(),
            thread_id: None,
            turn_index: None,
            turn_kind: None,
            harness: "PI".into(),
            provider: String::new(),
            model: String::new(),
            reasoning_effort: String::new(),
            task: String::new(),
            prompt: String::new(),
            state: "queued".into(),
            phase: "Queued".into(),
            branch: String::new(),
            worktree: String::new(),
            base_commit: String::new(),
            checkpoint_commit: None,
            log_path: String::new(),
            pid: None,
            evidence: Evidence::default(),
            result: None,
            review_required: false,
            handoff_artifact_id: None,
            turn_state: None,
            attempt: 1,
            cancel_requested: false,
            blocked_reason: None,
            last_output_at: None,
            last_output: None,
            engine_result: None,
            coordinator: None,
            steps: Vec::new(),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Artifact {
    pub id: String,
    pub run_id: String,
    pub name: String,
    pub title: Option<String>,
    pub summary: Option<String>,
    pub kind: String,
    pub size: u64,
    pub checksum: String,
    pub content: String,
    pub created_at: String,
}

impl Default for Artifact {
    fn default() -> Self {
        Self {
            id: String::new(),
            run_id: String::new(),
            name: String::new(),
            title: None,
            summary: None,
            kind: "log".into(),
            size: 0,
            checksum: String::new(),
            content: String::new(),
            created_at: String::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Approval {
    pub id: String,
    pub run_id: String,
    pub mission_id: String,
    pub project_code: String,
    pub trigger_type: String,
    pub state: String,
    pub reason: String,
    pub created_at: String,
    pub decided_at: Option<String>,
}

impl Default for Approval {
    fn default() -> Self {
        Self {
            id: String::new(),
            run_id: String::new(),
            mission_id: String::new(),
            project_code: String::new(),
            trigger_type: "lockRelease".into(),
            state: "pending".into(),
            reason: String::new(),
            created_at: String::new(),
            decided_at: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StoredEvent {
    pub seq: u64,
    pub event_type: String,
    pub payload: Value,
    pub created_at: String,
    pub run_id: Option<String>,
    pub mission_id: Option<String>,
    pub project_id: Option<String>,
}

impl Default for StoredEvent {
    fn default() -> Self {
        Self {
            seq: 0,
            event_type: "signal".into(),
            payload: Value::Null,
            created_at: String::new(),
            run_id: None,
            mission_id: None,
            project_id: None,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Data {
    pub seq: u64,
    pub config: Config,
    pub projects: BTreeMap<String, Project>,
    pub missions: BTreeMap<String, Mission>,
    pub threads: BTreeMap<String, Thread>,
    pub edges: BTreeMap<String, Edge>,
    pub messages: BTreeMap<String, Message>,
    pub runs: BTreeMap<String, Run>,
    pub artifacts: BTreeMap<String, Artifact>,
    pub approvals: BTreeMap<String, Approval>,
    pub events: Vec<StoredEvent>,
}

impl Data {
    pub fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    pub fn push_event(&mut self, event: &mut StoredEvent) {
        event.seq = self.next_seq();
        event.created_at = crate::util::now_iso();
        self.events.push(event.clone());
        if self.events.len() > 5_000 {
            let excess = self.events.len() - 5_000;
            self.events.drain(0..excess);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_has_three_harnesses() {
        let config = Config::default();
        assert_eq!(config.harnesses.len(), 3);
        assert_eq!(config.max_concurrency("PI"), 1);
        assert!(config.approval_triggers["lockRelease"]);
    }

    #[test]
    fn event_ring_keeps_the_latest_five_thousand() {
        let mut data = Data::default();
        for _ in 0..5_010 {
            let mut event = StoredEvent::default();
            data.push_event(&mut event);
        }
        assert_eq!(data.events.len(), 5_000);
        assert_eq!(data.events.first().map(|event| event.seq), Some(11));
        assert_eq!(data.events.last().map(|event| event.seq), Some(5_010));
    }

    #[test]
    fn run_rows_from_before_steps_and_idle_tracking_still_load() {
        let raw = serde_json::json!({
            "id": "RUN-LEGACY",
            "harness": "PI",
            "state": "completed",
            "phase": "Completed",
            "createdAt": "2026-01-01T00:00:00+00:00",
            "updatedAt": "2026-01-01T00:01:00+00:00",
        });
        let run: Run = serde_json::from_value(raw).expect("legacy run row");
        assert!(run.steps.is_empty());
        assert_eq!(run.last_output_at, None);
    }

    #[test]
    fn run_steps_round_trip_with_camel_case_fields() {
        let step = RunStep {
            id: "STEP-1".into(),
            label: "工具 · bash".into(),
            label_en: "Tool · bash".into(),
            state: "done".into(),
            duration: "2s".into(),
            tool_calls: 1,
            summary: "npm test".into(),
            summary_en: "npm test".into(),
        };
        let raw = serde_json::to_value(&step).unwrap();
        assert_eq!(raw["labelEn"], "Tool · bash");
        assert_eq!(raw["toolCalls"], 1);
        let decoded: RunStep = serde_json::from_value(raw).unwrap();
        assert_eq!(decoded, step);
    }
}
