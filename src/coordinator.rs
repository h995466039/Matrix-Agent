//! Default collaboration coordinator.
//!
//! The coordinator is an engine-backed decision point, not a deterministic
//! rules engine. Before dispatch it reviews the mission graph and either allows
//! or blocks the turn. After a run reaches review it decides whether the
//! evidence is complete enough to accept or needs rework.

use crate::model::{Artifact, CoordinatorConfig, CoordinatorDecision, Data, Run};
use crate::runtime::Runtime;
use crate::util::{id, now_iso};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

const COORDINATOR_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_PROMPT: usize = 6_000;

struct Job {
    mission_id: String,
    mission_name: String,
    mission_brief: String,
    mission_status: String,
    coordinator: CoordinatorConfig,
    harness: String,
    provider: String,
    model: String,
    reasoning: String,
    context: Value,
    thread_id: Option<String>,
    run_id: Option<String>,
}

fn first_nonempty(values: &[String]) -> String {
    values
        .iter()
        .find(|value| !value.trim().is_empty())
        .cloned()
        .unwrap_or_default()
}

#[allow(clippy::too_many_arguments)]
fn resolve_job(
    data: &Data,
    mission_id: &str,
    phase: &str,
    thread_id: Option<&str>,
    run_id: Option<&str>,
    task: &str,
    prompt: &str,
    requested_harness: Option<&str>,
) -> Option<Job> {
    let mission = data.missions.get(mission_id)?.clone();
    if !mission.coordinator.enabled {
        return None;
    }
    let mut coordinator = mission.coordinator.clone();
    let harness = first_nonempty(&[
        coordinator.harness.clone(),
        requested_harness.unwrap_or("").to_string(),
        "PI".into(),
    ]);
    let engine = data
        .config
        .harnesses
        .iter()
        .find(|item| item.harness == harness)
        .cloned()
        .unwrap_or_else(|| crate::model::HarnessConfig {
            harness: harness.clone(),
            ..Default::default()
        });
    let native = crate::engine_config::native_defaults(&harness);
    coordinator.provider = first_nonempty(&[
        coordinator.provider.clone(),
        engine.provider.clone(),
        native.provider.clone(),
    ]);
    coordinator.model = first_nonempty(&[
        coordinator.model.clone(),
        engine.default_model.clone(),
        native.model.clone(),
    ]);
    coordinator.reasoning_effort = first_nonempty(&[
        coordinator.reasoning_effort.clone(),
        engine.reasoning_effort.clone(),
        native.reasoning.clone(),
    ]);

    let threads: Vec<Value> = data
        .threads
        .values()
        .filter(|thread| thread.mission_id == mission_id)
        .map(|thread| {
            json!({
                "id": thread.id,
                "projectCode": thread.project_code,
                "role": thread.role,
                "state": thread.state,
                "harness": thread.harness,
                "goalCompleted": thread.goal_completed,
            })
        })
        .collect();
    let edges: Vec<Value> = data
        .edges
        .values()
        .filter(|edge| edge.mission_id == mission_id)
        .map(|edge| {
            json!({
                "from": data.threads.get(&edge.from_thread_id).map(|thread| thread.project_code.clone()).unwrap_or_default(),
                "to": data.threads.get(&edge.to_thread_id).map(|thread| thread.project_code.clone()).unwrap_or_default(),
                "state": edge.state,
                "handoff": edge.handoff_title,
            })
        })
        .collect();
    let runs: Vec<Value> = data
        .runs
        .values()
        .filter(|run| run.mission_id == mission_id)
        .rev()
        .take(8)
        .map(|run| {
            json!({
                "id": run.id,
                "projectId": run.project_id,
                "state": run.state,
                "task": run.task,
                "result": run.result,
                "testsPassed": run.evidence.tests_passed,
                "testsFailed": run.evidence.tests_failed,
                "filesTouched": run.evidence.files_touched,
                "handoffArtifactId": run.handoff_artifact_id,
            })
        })
        .collect();
    let target_project = thread_id
        .and_then(|thread_id| data.threads.get(thread_id))
        .map(|thread| thread.project_code.clone());
    let mut context = json!({
        "mission": {
            "id": mission.id,
            "name": mission.name,
            "brief": mission.brief,
            "status": mission.status,
        },
        "threads": threads,
        "edges": edges,
        "recentRuns": runs,
        "targetThreadId": thread_id,
        "targetProject": target_project,
        "phase": phase,
        "task": task,
        "prompt": crate::runner::clip_for_prompt(prompt, MAX_PROMPT),
    });
    if let Some(run_id) = run_id {
        if let Some(run) = data.runs.get(run_id) {
            context["run"] = json!({
                "id": run.id,
                "state": run.state,
                "task": run.task,
                "result": run.result,
                "engineResult": run.engine_result,
                "testsPassed": run.evidence.tests_passed,
                "testsFailed": run.evidence.tests_failed,
                "filesTouched": run.evidence.files_touched,
                "handoffArtifactId": run.handoff_artifact_id,
                "steps": run.steps.len(),
            });
        }
    }
    Some(Job {
        mission_id: mission.id.clone(),
        mission_name: mission.name.clone(),
        mission_brief: mission.brief.clone(),
        mission_status: mission.status.clone(),
        provider: coordinator.provider.clone(),
        model: coordinator.model.clone(),
        reasoning: coordinator.reasoning_effort.clone(),
        coordinator,
        harness,
        context,
        thread_id: thread_id.map(str::to_string),
        run_id: run_id.map(str::to_string),
    })
}

fn prompt_for(job: &Job, phase: &str, decision_path: &str) -> String {
    let allowed = if phase == "dispatch" {
        "\"allow\" or \"block\""
    } else {
        "\"approve\" or \"rework\""
    };
    let phase_rules = if phase == "dispatch" {
        "Before dispatch: allow only when the target thread is not already busy, its inbound dependencies are frozen, and the task matches the mission goal. Block when work would violate dependency order or duplicate an unfinished turn."
    } else {
        "Before completion: approve when the requested task is finished and either a handoff exists, tests passed, or changed files are clearly documented in engineResult (RELAY synthesizes a handoff draft for outbound dependencies in that case). Choose rework when evidence is missing, the run failed, or the result does not let the downstream repository start."
    };
    format!(
        r#"You are RELAY's default collaboration coordinator. You manage the team as a decision-maker.

Mission: {name} ({id})
Brief: {brief}
Mission status: {status}
Coordinator instructions: {instructions}
Decision phase: {phase}
{phase_rules}

Allowed decisions: {allowed}

You must write exactly one JSON object to this file:
{decision_path}

Schema:
{{
  "decision": {allowed},
  "reason": "one or two sentences explaining the decision",
  "guidance": "the next concrete action for the operator or team"
}}

Rules:
- Use only the supplied mission context.
- Write the reason and guidance in the language used by the mission brief.
- Do not modify any other file.
- Do not run tests or inspect repositories.
- After writing the file, reply with the same JSON object and nothing else.

Mission context:
{context}
"#,
        name = job.mission_name,
        id = job.mission_id,
        brief = job.mission_brief,
        status = job.mission_status,
        instructions = job.coordinator.instructions,
        phase = phase,
        phase_rules = phase_rules,
        allowed = allowed,
        decision_path = decision_path,
        context = serde_json::to_string_pretty(&job.context).unwrap_or_default(),
    )
}

fn fallback_decision(
    job: &Job,
    phase: &str,
    reason: String,
    latency_ms: u64,
) -> CoordinatorDecision {
    CoordinatorDecision {
        id: id("CDR"),
        phase: phase.into(),
        decision: if phase == "dispatch" {
            "allow".into()
        } else {
            "abstain".into()
        },
        reason,
        guidance: if phase == "dispatch" {
            "Dispatch continues because the coordinator was unavailable."
        } else {
            "A human should review the evidence; the coordinator did not decide."
        }
        .into(),
        created_at: now_iso(),
        thread_id: job.thread_id.clone(),
        run_id: job.run_id.clone(),
        model: format!("{} {}/{}", job.harness, job.provider, job.model),
        latency_ms,
    }
}

fn parse_decision(
    raw: &str,
    job: &Job,
    phase: &str,
    latency_ms: u64,
) -> Option<CoordinatorDecision> {
    let value: Value = serde_json::from_str(raw.trim()).ok()?;
    let decision = value.get("decision")?.as_str()?.trim().to_ascii_lowercase();
    let allowed = if phase == "dispatch" {
        matches!(decision.as_str(), "allow" | "block")
    } else {
        matches!(decision.as_str(), "approve" | "rework" | "abstain")
    };
    if !allowed {
        return None;
    }
    Some(CoordinatorDecision {
        id: id("CDR"),
        phase: phase.into(),
        decision,
        reason: value
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("Coordinator decision")
            .to_string(),
        guidance: value
            .get("guidance")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        created_at: now_iso(),
        thread_id: job.thread_id.clone(),
        run_id: job.run_id.clone(),
        model: format!("{} {}/{}", job.harness, job.provider, job.model),
        latency_ms,
    })
}

fn extract_json(text: &str) -> Option<String> {
    let start = text.find("{\"decision\"")?;
    let end = text.rfind('}')?;
    if end <= start {
        return None;
    }
    Some(text[start..=end].to_string())
}

async fn record(state: &Arc<Runtime>, decision: &CoordinatorDecision, job: &Job) {
    let decision = decision.clone();
    let mission_id = job.mission_id.clone();
    let provider = job.provider.clone();
    let model = job.model.clone();
    let reasoning = job.reasoning.clone();
    let _ = state
        .store
        .mutate(move |data| {
            if let Some(mission) = data.missions.get_mut(&mission_id) {
                mission.coordinator.provider = provider;
                mission.coordinator.model = model;
                mission.coordinator.reasoning_effort = reasoning;
                mission.coordinator.last_decision = Some(decision.clone());
                mission.coordinator.history.push(decision.clone());
                if mission.coordinator.history.len() > 20 {
                    let extra = mission.coordinator.history.len() - 20;
                    mission.coordinator.history.drain(0..extra);
                }
                mission.updated_at = now_iso();
            }
            if let Some(run_id) = &decision.run_id {
                if let Some(run) = data.runs.get_mut(run_id) {
                    run.coordinator = Some(decision.clone());
                    run.updated_at = now_iso();
                }
            }
        })
        .await;
}

async fn decide(state: &Arc<Runtime>, job: &Job, phase: &str) -> CoordinatorDecision {
    let started = Instant::now();
    let dir = state.config.data_dir.join("coordinator").join(id("DEC"));
    let _ = std::fs::create_dir_all(&dir);
    let prompt_path = dir.join("prompt.md");
    let decision_path = dir.join("decision.json");
    let decision_text = decision_path.to_string_lossy().to_string();
    let prompt = prompt_for(job, phase, &decision_text);
    if let Err(error) = std::fs::write(&prompt_path, &prompt) {
        return fallback_decision(
            job,
            phase,
            format!("Cannot prepare coordinator prompt: {error}"),
            started.elapsed().as_millis() as u64,
        );
    }
    let run = Run {
        id: id("COORD"),
        harness: job.harness.clone(),
        provider: job.provider.clone(),
        model: job.model.clone(),
        reasoning_effort: job.reasoning.clone(),
        ..Run::default()
    };
    let mut child = match crate::runner::build_child(state, &run, &prompt_path, &dir) {
        Ok(child) => child,
        Err(error) => {
            return fallback_decision(
                job,
                phase,
                format!("Cannot start coordinator engine: {error}"),
                started.elapsed().as_millis() as u64,
            )
        }
    };
    if job.harness == "DSH" {
        if let Some(stdin) = child.stdin.as_mut() {
            let _ = stdin.write_all(prompt.as_bytes()).await;
        }
        child.stdin.take();
    }
    let output = tokio::time::timeout(COORDINATOR_TIMEOUT, child.wait_with_output()).await;
    let latency = started.elapsed().as_millis() as u64;
    if output.is_err() {
        return fallback_decision(
            job,
            phase,
            "Coordinator engine timed out after 120s.".into(),
            latency,
        );
    }
    let raw_file = std::fs::read_to_string(&decision_path).unwrap_or_default();
    let raw = if raw_file.trim().is_empty() {
        output
            .ok()
            .and_then(Result::ok)
            .map(|value| String::from_utf8_lossy(&value.stdout).to_string())
            .and_then(|text| extract_json(&text))
            .unwrap_or_default()
    } else {
        raw_file
    };
    if let Some(decision) = parse_decision(&raw, job, phase, latency) {
        return decision;
    }
    fallback_decision(
        job,
        phase,
        "Coordinator returned no valid decision JSON.".into(),
        latency,
    )
}

fn accept_run(data: &mut Data, run_id: &str, reason: &str) -> Result<(), String> {
    let run = data
        .runs
        .get(run_id)
        .cloned()
        .ok_or_else(|| "Run not found.".to_string())?;
    if run.state != "waiting" {
        return Err("Run is not waiting for acceptance.".into());
    }
    let outbound: Vec<String> = data
        .edges
        .values()
        .filter(|edge| {
            run.thread_id.as_deref() == Some(&edge.from_thread_id)
                && edge.state != "frozen"
                && edge.state != "completed"
        })
        .map(|edge| edge.id.clone())
        .collect();
    let mut handoff_id = run.handoff_artifact_id.clone();
    let mut handoff = handoff_id
        .as_ref()
        .and_then(|artifact_id| data.artifacts.get(artifact_id))
        .cloned();
    if handoff.is_none() && !outbound.is_empty() {
        let content = run
            .engine_result
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| run.task.clone());
        let checksum = crate::util::sha256_hex(content.as_bytes());
        let artifact = Artifact {
            id: id("ART"),
            run_id: run.id.clone(),
            name: format!("{}-handoff.md", run.id),
            title: Some(run.task.clone()),
            summary: Some("Coordinator-approved handoff".into()),
            kind: "handoff".into(),
            size: content.len() as u64,
            checksum,
            content,
            created_at: now_iso(),
        };
        handoff_id = Some(artifact.id.clone());
        handoff = Some(artifact.clone());
        data.artifacts.insert(artifact.id.clone(), artifact);
    }
    if run.evidence.tests_passed == 0 && handoff_id.is_none() && run.evidence.files_touched == 0 {
        return Err("No passing tests, changed files or handoff are recorded.".into());
    }
    if !outbound.is_empty() && handoff_id.is_none() {
        return Err("Downstream dependencies require a frozen handoff.".into());
    }
    let title = handoff.as_ref().and_then(|artifact| artifact.title.clone());
    let checksum = handoff.as_ref().map(|artifact| artifact.checksum.clone());
    if let Some(current) = data.runs.get_mut(run_id) {
        current.state = "passed".into();
        current.phase = "Accepted".into();
        current.result = Some(reason.to_string());
        current.review_required = false;
        current.handoff_artifact_id = handoff_id.clone();
        current.updated_at = now_iso();
        if let Some(thread_id) = current.thread_id.clone() {
            if let Some(thread) = data.threads.get_mut(&thread_id) {
                thread.state = "completed".into();
                thread.goal_completed = true;
                thread.updated_at = now_iso();
            }
        }
    }
    for edge_id in outbound {
        if let Some(edge) = data.edges.get_mut(&edge_id) {
            edge.state = "frozen".into();
            edge.handoff_artifact_id = handoff_id.clone();
            edge.handoff_title = title.clone().or_else(|| edge.handoff_title.clone());
            edge.handoff_checksum = checksum.clone();
            edge.updated_at = now_iso();
            let to_thread = edge.to_thread_id.clone();
            for queued in data.runs.values_mut() {
                if queued.thread_id.as_deref() == Some(&to_thread)
                    && queued.turn_state.as_deref() == Some("pending_dependency")
                {
                    queued.turn_state = Some("queued".into());
                    queued.state = "queued".into();
                }
            }
        }
    }
    let completed = data
        .threads
        .values()
        .filter(|thread| thread.mission_id == run.mission_id)
        .all(|thread| thread.state == "completed");
    if let Some(mission) = data.missions.get_mut(&run.mission_id) {
        if completed {
            mission.status = "completed".into();
        }
        mission.updated_at = now_iso();
    }
    Ok(())
}

pub async fn preflight(
    state: &Arc<Runtime>,
    mission_id: &str,
    thread_id: &str,
    task: &str,
    prompt: &str,
    harness: Option<&str>,
) -> Result<Option<CoordinatorDecision>, String> {
    if !state.config.coordinator_enabled {
        return Ok(None);
    }
    let job = state
        .store
        .read(|data| {
            resolve_job(
                data,
                mission_id,
                "dispatch",
                Some(thread_id),
                None,
                task,
                prompt,
                harness,
            )
        })
        .await;
    let Some(job) = job else {
        return Ok(None);
    };
    let decision = decide(state, &job, "dispatch").await;
    record(state, &decision, &job).await;
    Ok(Some(decision))
}

pub async fn review_run(state: Arc<Runtime>, run_id: String) {
    if !state.config.coordinator_enabled {
        return;
    }
    let job = state
        .store
        .read(|data| {
            let run = data.runs.get(&run_id)?;
            if run.state != "waiting" {
                return None;
            }
            let thread_id = run.thread_id.clone()?;
            let thread = data.threads.get(&thread_id)?;
            let mission = data.missions.get(&run.mission_id)?;
            if !mission.coordinator.enabled {
                return None;
            }
            resolve_job(
                data,
                &run.mission_id,
                "completion",
                Some(&thread_id),
                Some(&run_id),
                &run.task,
                &run.prompt,
                Some(&thread.harness),
            )
        })
        .await;
    let Some(job) = job else {
        return;
    };
    let decision = decide(&state, &job, "completion").await;
    record(&state, &decision, &job).await;
    if decision.decision == "approve" {
        let reason = format!("Coordinator approved: {}", decision.reason);
        let state_clone = Arc::clone(&state);
        let run_id_clone = run_id.clone();
        let accepted = state_clone
            .store
            .mutate(move |data| accept_run(data, &run_id_clone, &reason))
            .await;
        if let Err(error) = accepted {
            let state_clone = Arc::clone(&state);
            let run_id_clone = run_id.clone();
            let _ = state_clone
                .store
                .mutate(move |data| {
                    if let Some(run) = data.runs.get_mut(&run_id_clone) {
                        run.result = Some(format!(
                            "Coordinator approved, but evidence could not be accepted: {error}"
                        ));
                    }
                })
                .await;
        }
    } else if decision.decision == "rework" {
        let state_clone = Arc::clone(&state);
        let run_id_clone = run_id.clone();
        let reason = decision.reason.clone();
        let _ = state_clone
            .store
            .mutate(move |data| {
                if let Some(run) = data.runs.get_mut(&run_id_clone) {
                    run.result = Some(format!("Coordinator requested rework: {reason}"));
                    run.updated_at = now_iso();
                }
            })
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job() -> Job {
        Job {
            mission_id: "MSN-1".into(),
            mission_name: "Mission".into(),
            mission_brief: "Brief".into(),
            mission_status: "planned".into(),
            coordinator: CoordinatorConfig::default(),
            harness: "PI".into(),
            provider: "deepseek".into(),
            model: "deepseek-flash".into(),
            reasoning: "high".into(),
            context: Value::Null,
            thread_id: Some("THR-1".into()),
            run_id: None,
        }
    }

    #[test]
    fn parses_dispatch_decision() {
        let decision = parse_decision(
            r#"{"decision":"block","reason":"dependency is waiting","guidance":"wait"}"#,
            &job(),
            "dispatch",
            12,
        )
        .expect("decision");
        assert_eq!(decision.decision, "block");
        assert_eq!(decision.reason, "dependency is waiting");
        assert_eq!(decision.latency_ms, 12);
    }

    #[test]
    fn rejects_wrong_phase_or_invalid_json() {
        assert!(parse_decision(
            r#"{"decision":"approve","reason":"done"}"#,
            &job(),
            "dispatch",
            1
        )
        .is_none());
        assert!(parse_decision("not json", &job(), "completion", 1).is_none());
    }

    #[test]
    fn fallback_dispatch_allows_and_completion_abstains() {
        let dispatch = fallback_decision(&job(), "dispatch", "engine unavailable".into(), 4);
        assert_eq!(dispatch.decision, "allow");
        let completion = fallback_decision(&job(), "completion", "engine unavailable".into(), 4);
        assert_eq!(completion.decision, "abstain");
    }
}
