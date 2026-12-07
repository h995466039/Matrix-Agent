//! Compatibility views for the archived React console.
//!
//! The Rust control plane stores a compact internal model. The original
//! TypeScript UI expects a richer, denormalised shape (run events, steps,
//! embedded artifacts, structured results, ...). Everything in this module is
//! a *view*: it derives presentation fields from real state and never invents
//! run outcomes, evidence or approvals.

use crate::app::config_view;
use crate::model::{Approval, Artifact, Data, Edge, Message, Mission, Project, Run, Thread};
use crate::runtime::AppState;
use crate::util::parse_iso;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::sync::Arc;

pub fn project(project: &Project) -> Value {
    json!({
        "id": project.id,
        "code": project.code,
        "name": project.name,
        "nameEn": project.name,
        "path": project.path,
        "branch": project.branch,
        "writerLock": project.writer_lock,
        "allowedHarnesses": project.allowed_harnesses,
        "lastCommit": project.last_commit,
        "lastActivity": project.updated_at,
        "policy": project.policy,
        "policyEn": project.policy,
        "worktreeRoot": project.worktree_root,
        "autoCrossReview": project.auto_cross_review,
        "status": project.status,
        "version": project.version,
        "createdAt": project.created_at,
        "updatedAt": project.updated_at,
    })
}

/// Build the DAG view from real collaboration edges.
///
/// Edges created by `POST /missions/:id/edges` are the source of truth for
/// cross-repo dependencies. The legacy `mission.dependencies` field is only
/// written by the PATCH route (which also creates edges), so deriving the
/// view here keeps the rail map in sync with the collaboration room without
/// duplicating state in two tables.
fn dependency_views(data: &Data, mission: &Mission) -> Vec<Value> {
    let mut views = Vec::new();
    for edge in data
        .edges
        .values()
        .filter(|edge| edge.mission_id == mission.id)
    {
        let from = data
            .threads
            .get(&edge.from_thread_id)
            .map(|thread| thread.project_code.clone())
            .unwrap_or_default();
        let to = data
            .threads
            .get(&edge.to_thread_id)
            .map(|thread| thread.project_code.clone())
            .unwrap_or_default();
        if from.is_empty() || to.is_empty() {
            continue;
        }

        let downstream_active = data.runs.values().any(|run| {
            run.thread_id.as_deref() == Some(edge.to_thread_id.as_str())
                && ["queued", "running", "paused", "waiting", "blocked"]
                    .contains(&run.state.as_str())
        });
        let upstream_active = data.runs.values().any(|run| {
            run.thread_id.as_deref() == Some(edge.from_thread_id.as_str()) && run.state == "running"
        });
        let state = match edge.state.as_str() {
            "completed" => "completed",
            "frozen" if downstream_active => "active",
            "frozen" => "frozen",
            _ if upstream_active => "active",
            _ => "waiting",
        };
        let detail = edge.handoff_title.clone().unwrap_or_default();
        views.push(json!({
            "id": edge.id,
            "label": format!("{} → {}", from, to),
            "labelEn": format!("{} → {}", from, to),
            "from": from,
            "to": to,
            "state": state,
            "detail": detail,
            "detailEn": detail,
        }));
    }
    views
}

pub fn mission(data: &Data, mission: &Mission) -> Value {
    let active_runs = data
        .runs
        .values()
        .filter(|run| run.mission_id == mission.id && run.state == "running")
        .count();
    let blocked_items = data
        .runs
        .values()
        .filter(|run| run.mission_id == mission.id && run.state == "blocked")
        .count();
    let threads: Vec<Value> = data
        .threads
        .values()
        .filter(|thread| thread.mission_id == mission.id)
        .map(|thread| self::thread(data, thread))
        .collect();
    let edges: Vec<Value> = data
        .edges
        .values()
        .filter(|edge| edge.mission_id == mission.id)
        .map(|edge| self::edge(data, edge))
        .collect();
    json!({
        "id": mission.id,
        "code": mission.code,
        "name": mission.name,
        "nameEn": mission.name,
        "status": mission.status,
        "summary": mission.brief,
        "summaryEn": mission.brief,
        "brief": mission.brief,
        "briefEn": mission.brief,
        "owner": mission.owner,
        "ownerEn": mission.owner,
        "updated": mission.updated_at,
        "projectIds": mission.project_ids,
        "activeRuns": active_runs,
        "blockedItems": blocked_items,
        "dependencies": dependency_views(data, mission),
        "coordinator": mission.coordinator,
        "gates": [],
        "threads": threads,
        "edges": edges,
        "createdAt": mission.created_at,
        "updatedAt": mission.updated_at,
    })
}

pub fn thread(data: &Data, thread: &Thread) -> Value {
    let project_name = data
        .projects
        .get(&thread.project_id)
        .map(|project| project.name.clone())
        .unwrap_or_else(|| thread.project_code.clone());
    // Older databases stored the turn state on the thread. The console's
    // thread state machine calls it `waiting_dependency`; keep that contract
    // for the UI while accepting the legacy value.
    let state = if thread.state == "pending_dependency" {
        "waiting_dependency"
    } else {
        thread.state.as_str()
    };
    json!({
        "id": thread.id,
        "missionId": thread.mission_id,
        "projectId": thread.project_id,
        "projectCode": thread.project_code,
        "projectName": project_name,
        "role": thread.role,
        "harness": thread.harness,
        "state": state,
        "initialTask": thread.initial_task,
        "currentGoal": thread.current_goal,
        "goalCompleted": thread.goal_completed,
        "worktree": thread.worktree,
        "branch": thread.branch,
        "lastSeenSeq": 0,
        "turnBudget": 20,
        "roundGrants": 0,
        "createdAt": thread.created_at,
        "updatedAt": thread.updated_at,
    })
}

pub fn edge(data: &Data, edge: &Edge) -> Value {
    let from_code = data
        .threads
        .get(&edge.from_thread_id)
        .map(|thread| thread.project_code.clone())
        .unwrap_or_default();
    let to_code = data
        .threads
        .get(&edge.to_thread_id)
        .map(|thread| thread.project_code.clone())
        .unwrap_or_default();
    json!({
        "id": edge.id,
        "missionId": edge.mission_id,
        "fromThreadId": edge.from_thread_id,
        "toThreadId": edge.to_thread_id,
        "fromProjectCode": from_code,
        "toProjectCode": to_code,
        "gate": "upstream_passed",
        "state": edge.state,
        "handoffArtifactId": edge.handoff_artifact_id,
        "handoffTitle": edge.handoff_title,
        "handoffChecksum": edge.handoff_checksum,
        "frozenAt": edge.updated_at,
        "createdAt": edge.created_at,
        "updatedAt": edge.updated_at,
    })
}

pub fn message(data: &Data, message: &Message) -> Value {
    let to_project_code = message
        .to_thread_id
        .as_ref()
        .and_then(|id| data.threads.get(id))
        .map(|thread| thread.project_code.clone());
    json!({
        "id": message.id,
        "seq": 0,
        "missionId": message.mission_id,
        "threadId": message.thread_id,
        "authorType": message.author_type,
        "authorName": message.author_name,
        "toThreadId": message.to_thread_id,
        "toProjectCode": to_project_code,
        "type": message.message_type,
        "topic": message.id,
        "body": message.body,
        "artifactId": message.artifact_id,
        "parentId": message.parent_id,
        "state": message.state,
        "requiresHuman": message.requires_human,
        "round": 1,
        "createdAt": message.created_at,
        "resolvedAt": if message.state == "resolved" { Some(message.created_at.clone()) } else { None::<String> },
    })
}

pub fn inbox(data: &Data, message: &Message) -> Value {
    let mission = data.missions.get(&message.mission_id);
    let thread_role = message
        .thread_id
        .as_ref()
        .and_then(|id| data.threads.get(id))
        .map(|thread| thread.role.clone());
    let mut value = self::message(data, message);
    value["missionName"] = json!(mission.map(|item| item.name.clone()).unwrap_or_default());
    value["missionCode"] = json!(mission.map(|item| item.code.clone()).unwrap_or_default());
    value["threadRole"] = json!(thread_role.unwrap_or_default());
    value["waitingSince"] = json!(message.created_at);
    value
}

pub fn approval(approval: &Approval) -> Value {
    json!({
        "id": approval.id,
        "title": format!("审批 {} · {}", approval.project_code, approval.trigger_type),
        "titleEn": format!("Approval {} · {}", approval.project_code, approval.trigger_type),
        "runId": approval.run_id,
        "missionId": approval.mission_id,
        "projectCode": approval.project_code,
        "triggerType": approval.trigger_type,
        "requestedBy": "RELAY",
        "risk": if approval.trigger_type == "lockRelease" { "high" } else { "medium" },
        "state": approval.state,
        "requestedAction": approval.reason,
        "requestedActionEn": approval.reason,
        "rationale": approval.reason,
        "rationaleEn": approval.reason,
        "requestedAt": approval.created_at,
        "decidedAt": approval.decided_at,
        "evidence": [],
        "evidenceEn": [],
        "createdAt": approval.created_at,
    })
}

pub fn artifact(data: &Data, artifact: &Artifact) -> Value {
    let run = data.runs.get(&artifact.run_id);
    let project_code = run
        .and_then(|run| data.projects.get(&run.project_id))
        .map(|project| project.code.clone())
        .unwrap_or_default();
    let mission_id = run.map(|run| run.mission_id.clone()).unwrap_or_default();
    let harness = run.map(|run| run.harness.clone()).unwrap_or_default();
    let summary_zh = match artifact.kind.as_str() {
        "patch" => "代码补丁",
        "test-report" => "测试报告",
        "log" => "运行日志",
        "contract" => "契约快照",
        "capsule" => "上下文胶囊",
        "manifest" => "执行清单",
        "handoff" => "交接包",
        "design" => "设计方案",
        _ => "运行产物",
    };
    json!({
        "id": artifact.id,
        "runId": artifact.run_id,
        "missionId": mission_id,
        "projectCode": project_code,
        "harness": harness,
        "name": artifact.name,
        "title": artifact.title.clone().unwrap_or_else(|| artifact.name.clone()),
        "kind": artifact.kind,
        "size": format!("{} B", artifact.size),
        "createdAt": artifact.created_at,
        "checksum": artifact.checksum,
        "summary": artifact.summary.clone().unwrap_or_else(|| summary_zh.to_string()),
        "summaryEn": artifact
            .summary
            .clone()
            .unwrap_or_else(|| format!("{} artifact", artifact.kind)),
        "content": artifact.content,
    })
}

fn run_state_text(state: &str) -> (&'static str, &'static str) {
    match state {
        "queued" => ("已进入队列", "Queued"),
        "running" => ("开始执行", "Running"),
        "waiting" => ("等待人工验收", "Waiting for acceptance"),
        "paused" => ("已暂停", "Paused"),
        "blocked" => ("受阻", "Blocked"),
        "passed" => ("已通过", "Passed"),
        "failed" => ("执行失败", "Failed"),
        "canceled" => ("已取消", "Canceled"),
        "completed" => ("已完成", "Completed"),
        _ => ("状态更新", "State updated"),
    }
}

fn run_events(data: &Data, run_id: &str) -> Vec<Value> {
    data.events
        .iter()
        // Raw log chunks are streamed separately and would otherwise drown the
        // lifecycle timeline in the event ring.
        .filter(|event| event.event_type != "run.log.chunk")
        .filter(|event| event.run_id.as_deref() == Some(run_id))
        .take(50)
        .map(|event| {
            let harness_kind = event
                .payload
                .get("kind")
                .and_then(|value| value.as_str())
                .unwrap_or_default();
            let (kind, text, text_en) = if event.event_type == "run.updated" {
                let state = event
                    .payload
                    .get("state")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default();
                let (zh, en) = run_state_text(state);
                ("state", zh.to_string(), en.to_string())
            } else if event.event_type == "run.event.appended" {
                match harness_kind {
                    "tool_result" => (
                        "tool",
                        "工具返回结果".to_string(),
                        "Tool result".to_string(),
                    ),
                    "session" => (
                        "signal",
                        "Harness 会话就绪".to_string(),
                        "Harness session ready".to_string(),
                    ),
                    "message_end" => (
                        "signal",
                        "Harness 消息完成".to_string(),
                        "Harness message complete".to_string(),
                    ),
                    "final" | "step_finish" | "agent_settled" => (
                        "signal",
                        "回合阶段完成".to_string(),
                        "Turn phase complete".to_string(),
                    ),
                    _ => (
                        "signal",
                        "Harness 事件".to_string(),
                        "Harness event".to_string(),
                    ),
                }
            } else {
                ("signal", "运行事件".to_string(), "Run event".to_string())
            };
            json!({
                "id": format!("EV-{}", event.seq),
                "time": event.created_at,
                "kind": kind,
                "text": text,
                "textEn": text_en,
            })
        })
        .collect()
}

fn run_steps(run: &Run) -> Vec<Value> {
    run.steps
        .iter()
        .map(|step| {
            // A run that died mid-step must not leave a spinner forever; the
            // stored run state is the source of truth for the final badge.
            let state = match (step.state.as_str(), run.state.as_str()) {
                ("active", "failed" | "canceled") => "failed",
                ("active", "completed" | "passed" | "waiting") => "done",
                (state, _) => state,
            };
            json!({
                "id": step.id,
                "label": step.label,
                "labelEn": step.label_en,
                "state": state,
                "duration": step.duration,
                "toolCalls": step.tool_calls,
                "summary": step.summary,
                "summaryEn": step.summary_en,
            })
        })
        .collect()
}

/// Active runs keep counting from their creation time; finished or parked
/// runs freeze at their last update. Timestamps are RFC 3339 in SQLite.
fn elapsed_seconds(run: &Run, now: DateTime<Utc>) -> i64 {
    let active = matches!(run.state.as_str(), "queued" | "running" | "paused");
    let end = if active {
        now
    } else {
        parse_iso(&run.updated_at).unwrap_or(now)
    };
    let start = parse_iso(&run.created_at).unwrap_or(end);
    (end - start).num_seconds().max(0)
}

/// Seconds since the last engine output. Only a running process is idle;
/// finished runs report zero because they are no longer expected to emit.
fn idle_seconds(run: &Run, now: DateTime<Utc>) -> i64 {
    if run.state != "running" {
        return 0;
    }
    let reference = run
        .last_output_at
        .as_deref()
        .and_then(parse_iso)
        .or_else(|| parse_iso(&run.updated_at))
        .or_else(|| parse_iso(&run.created_at));
    reference
        .map(|at| (now - at).num_seconds().max(0))
        .unwrap_or(0)
}

fn stall_threshold(heartbeat_sec: u32) -> i64 {
    let heartbeat = heartbeat_sec.max(1) as i64;
    (heartbeat * 4).max(60)
}

fn harness_heartbeat(data: &Data, harness: &str) -> u32 {
    data.config
        .harnesses
        .iter()
        .find(|item| item.harness == harness)
        .map(|item| item.heartbeat_sec)
        .unwrap_or(data.config.heartbeat_sec)
}

fn run_outcome_text(state: &str) -> (&'static str, &'static str) {
    match state {
        "passed" => ("执行成功，证据已通过验收。", "Completed and accepted."),
        "completed" => (
            "引擎执行完成，等待验收。",
            "Engine completed; awaiting review.",
        ),
        "waiting" => (
            "引擎执行完成，等待人工验收。",
            "Engine completed; waiting for acceptance.",
        ),
        "failed" => (
            "引擎执行失败，请查看日志。",
            "Engine failed; inspect the logs.",
        ),
        "canceled" => ("运行已取消。", "Run canceled."),
        "blocked" => (
            "运行已阻塞，等待人工处理。",
            "Run blocked; waiting for a human.",
        ),
        _ => ("运行进行中。", "Run in progress."),
    }
}

fn phase_text(phase: &str) -> (String, String) {
    let pair = match phase {
        "Queued" => ("排队中", "Queued"),
        "Preparing isolated worktree" => ("准备隔离工作区", "Preparing isolated worktree"),
        "Executing local harness" => ("执行本地引擎", "Executing local harness"),
        "Waiting for acceptance" => ("等待人工验收", "Waiting for acceptance"),
        "Waiting for approval" => ("等待人工审批", "Waiting for approval"),
        "Escalated to human" => ("已升级到人工收件箱", "Escalated to human"),
        "Queued for retry" => ("等待重试", "Queued for retry"),
        "Accepted" => ("已验收通过", "Accepted"),
        "Canceled" => ("已取消", "Canceled"),
        "Completed" => ("已完成", "Completed"),
        "Failed" => ("执行失败", "Failed"),
        other => (other, other),
    };
    (pair.0.to_string(), pair.1.to_string())
}

pub fn run(data: &Data, run: &Run) -> Value {
    let project = data.projects.get(&run.project_id);
    let mission = data.missions.get(&run.mission_id);
    let artifacts: Vec<Value> = data
        .artifacts
        .values()
        .filter(|artifact| artifact.run_id == run.id)
        .map(|artifact| self::artifact(data, artifact))
        .collect();
    let diff_files: Vec<Value> = run
        .evidence
        .diff_files
        .iter()
        .map(|path| {
            json!({
                "path": path,
                "additions": 0,
                "deletions": 0,
                "status": "added",
                "hunks": "",
            })
        })
        .collect();
    let events = run_events(data, &run.id);
    let last_event = events
        .last()
        .and_then(|event| event.get("text"))
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let fallback_outcome = run_outcome_text(&run.state);
    let summary = run
        .result
        .clone()
        .unwrap_or_else(|| fallback_outcome.0.to_string());
    let summary_en = run
        .result
        .clone()
        .unwrap_or_else(|| fallback_outcome.1.to_string());
    let (phase_zh, phase_en) = phase_text(&run.phase);
    let now = Utc::now();
    let elapsed = elapsed_seconds(run, now);
    let heartbeat = harness_heartbeat(data, &run.harness);
    let idle = idle_seconds(run, now);
    let stalled = run.state == "running" && idle > stall_threshold(heartbeat);
    json!({
        "id": run.id,
        "taskId": format!("TSK-{}", run.id.trim_start_matches("RUN-")),
        "task": run.task,
        "taskEn": run.task,
        "prompt": run.prompt,
        "projectId": run.project_id,
        "projectCode": project.map(|item| item.code.clone()).unwrap_or_default(),
        "projectName": project.map(|item| item.name.clone()).unwrap_or_default(),
        "missionId": run.mission_id,
        "missionName": mission.map(|item| item.name.clone()).unwrap_or_default(),
        "missionNameEn": mission.map(|item| item.name.clone()).unwrap_or_default(),
        "harness": run.harness,
        "provider": run.provider,
        "model": run.model,
        "reasoningEffort": run.reasoning_effort,
        "phase": phase_zh.clone(),
        "phaseEn": phase_en.clone(),
        "state": run.state,
        "elapsedSeconds": elapsed,
        "lastOutputAt": run.last_output_at,
        "lastOutput": run.last_output,
        "engineResult": run.engine_result,
        "engineResultEn": run.engine_result,
        "coordinator": run.coordinator,
        "idleSeconds": idle,
        "stalled": stalled,
        "pid": run.pid,
        "startedAt": run.created_at,
        "startedAtEn": run.created_at,
        "branch": run.branch,
        "worktree": run.worktree,
        "capabilities": ["cancel", "evidence"],
        "currentActivity": phase_zh,
        "currentActivityEn": phase_en,
        "lastEvent": last_event,
        "lastEventEn": last_event,
        "events": events,
        "evidence": {
            "filesTouched": run.evidence.files_touched,
            "insertions": run.evidence.insertions,
            "deletions": run.evidence.deletions,
            "testsPassed": run.evidence.tests_passed,
            "testsFailed": run.evidence.tests_failed,
            "testsSkipped": 0,
            "commit": {
                "sha": run.checkpoint_commit.clone().unwrap_or_default(),
                "message": format!("relay({}): agent checkpoint", run.id),
                "messageEn": format!("relay({}): agent checkpoint", run.id),
                "time": run.updated_at,
            },
            "artifacts": artifacts,
            "diffFiles": diff_files,
        },
        "steps": run_steps(run),
        "result": {
            "summary": summary,
            "summaryEn": summary_en,
            "contractImpact": "none",
            "contractImpactEn": "none",
            "crossReview": {
                "reviewer": run.harness,
                "state": "pending",
                "note": "",
                "noteEn": "",
                "updatedAt": run.updated_at,
            },
            "acceptanceChecks": [],
            "testCases": [],
            "rawLogs": [],
        },
        "blockedReason": run.blocked_reason,
        "blockedReasonEn": run.blocked_reason,
        "threadId": run.thread_id,
        "turnIndex": run.turn_index,
        "turnKind": run.turn_kind,
        "turnState": run.turn_state,
        "reviewRequired": run.review_required,
        "checkpointCommit": run.checkpoint_commit,
        "handoffArtifactId": run.handoff_artifact_id,
        "attempt": run.attempt,
        "logPath": run.log_path,
        "createdAt": run.created_at,
        "updatedAt": run.updated_at,
    })
}

pub fn config(state: &Arc<AppState>, data: &Data) -> Value {
    let mut value = config_view(state, data);
    value["worktreeRoot"] = json!(state.config.worktrees_root.to_string_lossy().to_string());
    value["branchTemplate"] = json!("relay/{mission.code}/{project.code}/{task.id}");
    value["liveSimulation"] = json!(false);
    value["density"] = json!("comfortable");
    value["motionMode"] = json!("full");
    let triggers = json!({
        "lockRelease": data.config.approval_triggers.get("lockRelease").copied().unwrap_or(true),
        "contractChange": data.config.approval_triggers.get("contractChange").copied().unwrap_or(false),
        "stagePromote": data.config.approval_triggers.get("stagePromote").copied().unwrap_or(false),
        "externalPush": data.config.approval_triggers.get("externalPush").copied().unwrap_or(false),
    });
    value["approvalTriggers"] = triggers;
    let harnesses: Vec<Value> = data
        .config
        .harnesses
        .iter()
        .map(|item| {
            let native = crate::engine_config::native_defaults(&item.harness);
            let provider = if item.provider.is_empty() {
                native.provider
            } else {
                item.provider.clone()
            };
            let model = if item.default_model.is_empty() {
                native.model
            } else {
                item.default_model.clone()
            };
            let reasoning = if item.reasoning_effort.is_empty() {
                native.reasoning
            } else {
                item.reasoning_effort.clone()
            };
            json!({
                "harness": item.harness,
                "enabled": item.enabled,
                "mode": item.mode,
                "endpoint": "",
                "provider": provider,
                "defaultModel": model,
                "reasoningEffort": reasoning,
                "maxConcurrency": item.max_concurrency,
                "stallTimeoutSec": 120,
                "heartbeatSec": item.heartbeat_sec,
                "capabilities": {
                    "structuredEvents": true,
                    "midRunInput": false,
                    "pause": false,
                    "resume": false,
                    "approval": true,
                    "usage": false,
                },
                "status": "online",
                "latencyMs": 0,
                "queue": 0,
                "lastProbeAt": crate::util::now_iso(),
                "notes": "",
                "notesEn": "",
                "resolvedCommand": crate::runner::command_for(&state.runtime, &item.harness),
                "version": "rust-port",
            })
        })
        .collect();
    value["harnesses"] = json!(harnesses);
    value
}

pub fn bootstrap(state: &Arc<AppState>, data: &Data) -> Value {
    json!({
        "missions": data.missions.values().map(|item| mission(data, item)).collect::<Vec<_>>(),
        "runs": data.runs.values().map(|item| run(data, item)).collect::<Vec<_>>(),
        "approvals": data.approvals.values().map(approval).collect::<Vec<_>>(),
        "projects": data.projects.values().map(project).collect::<Vec<_>>(),
        "config": config(state, data),
        "ticker": [],
        "inbox": data.messages.values()
            .filter(|message| message.requires_human && message.state == "pending")
            .map(|message| inbox(data, message))
            .collect::<Vec<_>>(),
    })
}

pub fn collaboration(data: &Data, mission_id: &str) -> Option<Value> {
    let mission_row = data.missions.get(mission_id)?;
    let threads: Vec<Value> = data
        .threads
        .values()
        .filter(|thread| thread.mission_id == mission_id)
        .map(|thread| self::thread(data, thread))
        .collect();
    let edges: Vec<Value> = data
        .edges
        .values()
        .filter(|edge| edge.mission_id == mission_id)
        .map(|edge| self::edge(data, edge))
        .collect();
    let messages: Vec<Value> = data
        .messages
        .values()
        .filter(|message| message.mission_id == mission_id)
        .map(|message| self::message(data, message))
        .collect();
    let escalations: Vec<Value> = data
        .messages
        .values()
        .filter(|message| {
            message.mission_id == mission_id && message.requires_human && message.state == "pending"
        })
        .map(|message| inbox(data, message))
        .collect();
    let turns: Vec<Value> = data
        .runs
        .values()
        .filter(|run| run.mission_id == mission_id)
        .map(|run| self::run(data, run))
        .collect();
    Some(json!({
        "mission": self::mission(data, mission_row),
        "threads": threads,
        "edges": edges,
        "messages": messages,
        "turns": turns,
        "escalations": escalations,
        "budget": { "maxTurnsPerThread": 20, "defaultRoundBudget": 4 },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::RunStep;

    fn at(value: &str) -> DateTime<Utc> {
        parse_iso(value).expect("timestamp")
    }

    #[test]
    fn elapsed_counts_from_created_at_while_active() {
        let run = Run {
            state: "running".into(),
            created_at: "2026-01-01T00:00:00+00:00".into(),
            updated_at: "2026-01-01T00:00:05+00:00".into(),
            ..Run::default()
        };
        assert_eq!(elapsed_seconds(&run, at("2026-01-01T00:01:30Z")), 90);
    }

    #[test]
    fn elapsed_freezes_at_updated_at_after_the_run_finishes() {
        let run = Run {
            state: "failed".into(),
            created_at: "2026-01-01T00:00:00+00:00".into(),
            updated_at: "2026-01-01T00:00:42+00:00".into(),
            ..Run::default()
        };
        assert_eq!(elapsed_seconds(&run, at("2026-01-02T00:00:00Z")), 42);
    }

    #[test]
    fn elapsed_handles_missing_or_invalid_timestamps() {
        let run = Run {
            state: "running".into(),
            created_at: "not a timestamp".into(),
            updated_at: String::new(),
            ..Run::default()
        };
        assert_eq!(elapsed_seconds(&run, at("2026-01-01T00:00:00Z")), 0);
    }

    #[test]
    fn idle_uses_last_output_and_only_applies_to_running_runs() {
        let mut run = Run {
            state: "running".into(),
            created_at: "2026-01-01T00:00:00+00:00".into(),
            updated_at: "2026-01-01T00:00:00+00:00".into(),
            last_output_at: Some("2026-01-01T00:00:09+00:00".into()),
            ..Run::default()
        };
        let now = at("2026-01-01T00:01:10Z");
        assert_eq!(idle_seconds(&run, now), 61);
        assert!(61 > stall_threshold(15));
        run.last_output_at = Some("2026-01-01T00:01:00+00:00".into());
        assert_eq!(idle_seconds(&run, now), 10);
        assert!(10 <= stall_threshold(15));
        run.state = "completed".into();
        assert_eq!(idle_seconds(&run, now), 0);
    }

    #[test]
    fn stall_threshold_is_at_least_a_minute() {
        assert_eq!(stall_threshold(1), 60);
        assert_eq!(stall_threshold(15), 60);
        assert_eq!(stall_threshold(30), 120);
    }

    #[test]
    fn run_view_returns_only_real_steps() {
        let data = Data::default();
        let empty = Run {
            id: "RUN-EMPTY".into(),
            state: "running".into(),
            created_at: "2026-01-01T00:00:00+00:00".into(),
            updated_at: "2026-01-01T00:00:00+00:00".into(),
            ..Run::default()
        };
        let view = self::run(&data, &empty);
        assert_eq!(view["steps"].as_array().map(Vec::len), Some(0));

        let with_steps = Run {
            steps: vec![RunStep {
                id: "STEP-1".into(),
                label: "工具 · bash".into(),
                label_en: "Tool · bash".into(),
                state: "done".into(),
                duration: "2s".into(),
                tool_calls: 1,
                summary: "npm test".into(),
                summary_en: "npm test".into(),
            }],
            ..empty
        };
        let view = self::run(&data, &with_steps);
        let steps = view["steps"].as_array().expect("steps array");
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0]["label"], "工具 · bash");
        assert_eq!(steps[0]["toolCalls"], 1);
        assert_eq!(view["phase"], "排队中");
    }

    #[test]
    fn stalled_only_fires_for_running_runs_past_the_threshold() {
        let data = Data::default();
        let now = Utc::now();
        let run = Run {
            id: "RUN-IDLE".into(),
            state: "running".into(),
            harness: "PI".into(),
            created_at: (now - chrono::Duration::seconds(180)).to_rfc3339(),
            updated_at: now.to_rfc3339(),
            last_output_at: Some((now - chrono::Duration::seconds(120)).to_rfc3339()),
            ..Run::default()
        };
        let view = self::run(&data, &run);
        assert!(view["idleSeconds"].as_i64().unwrap_or(0) >= 119);
        assert_eq!(view["stalled"], true);
        assert_eq!(
            view["lastOutputAt"],
            run.last_output_at.clone().unwrap_or_default()
        );
    }
}
