//! HTTP surface: the REST API, the SSE event stream and the static console.

use crate::legacy;
use crate::model::{
    Approval, Artifact, Config, Data, Dependency, Edge, Message, Mission, Project, Run,
    StoredEvent, Thread,
};
use crate::runner;
use crate::runner::emit;
use crate::runtime::{
    err, ok, optional_bool, optional_str, probe_harness, required_str, store_error, string_array,
    ApiError, AppState,
};
use crate::util::{id, now_iso, run_git, sha256_hex};
use axum::{
    body::Body,
    extract::{Path, Query, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{sse::Event, sse::KeepAlive, IntoResponse, Json, Response, Sse},
    routing::{delete, get, patch, post, put},
    Router,
};
use futures_util::{stream::Stream, StreamExt};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::convert::Infallible;
use std::fs;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use tokio_stream::wrappers::BroadcastStream;
use tower_http::cors::CorsLayer;

fn event_to_sse(event: StoredEvent) -> Event {
    Event::default()
        .id(event.seq.to_string())
        .event(event.event_type)
        .data(event.payload.to_string())
}

/// Every repository the mission touches has exactly one thread.
fn ensure_threads(data: &mut Data, mission: &Mission) {
    for project_id in &mission.project_ids {
        if data
            .threads
            .values()
            .any(|thread| thread.mission_id == mission.id && thread.project_id == *project_id)
        {
            continue;
        }
        let project = data.projects.get(project_id).cloned().unwrap_or_default();
        let thread = Thread {
            id: id("THR"),
            mission_id: mission.id.clone(),
            project_id: project_id.clone(),
            project_code: project.code.clone(),
            role: project.name.clone(),
            harness: project
                .allowed_harnesses
                .first()
                .cloned()
                .unwrap_or_else(|| "PI".into()),
            state: "idle".into(),
            created_at: now_iso(),
            updated_at: now_iso(),
            ..Thread::default()
        };
        data.threads.insert(thread.id.clone(), thread);
    }
}

fn inbox_items<'a>(data: &'a Data, state_filter: &str) -> Vec<&'a Message> {
    data.messages
        .values()
        .filter(|message| {
            message.requires_human
                && (state_filter == "all"
                    || (state_filter == "pending" && message.state == "pending")
                    || (state_filter == "resolved" && message.state != "pending"))
        })
        .collect()
}

#[allow(dead_code)]
pub fn config_view(state: &Arc<AppState>, data: &Data) -> Value {
    let harnesses: Vec<Value> = data
        .config
        .harnesses
        .iter()
        .map(|item| {
            let (status, version) = ("online", String::new());
            json!({
                "harness": item.harness,
                "enabled": item.enabled,
                "mode": item.mode,
                "defaultModel": item.default_model,
                "heartbeatSec": item.heartbeat_sec,
                "maxConcurrency": item.max_concurrency,
                "capabilities": item.capabilities,
                "resolvedCommand": crate::runner::command_for(&state.runtime, &item.harness),
                "status": status,
                "version": version,
            })
        })
        .collect();
    json!({
        "oneWriterPerRepo": data.config.one_writer_per_repo,
        "requireCrossReview": data.config.require_cross_review,
        "autoContextCapsule": data.config.auto_context_capsule,
        "autonomyLevel": data.config.autonomy_level,
        "heartbeatSec": data.config.heartbeat_sec,
        "approvalTriggers": data.config.approval_triggers,
        "harnesses": harnesses,
    })
}

async fn health(State(state): State<Arc<AppState>>) -> Json<Value> {
    let (active, projects, runs) = state
        .store
        .read(|data| {
            (
                data.runs
                    .values()
                    .filter(|run| run.state == "running")
                    .count(),
                data.projects.len(),
                data.runs.len(),
            )
        })
        .await;
    let db_ok = state.store.probe().is_ok();
    ok(json!({
        "status": if db_ok { "nominal" } else { "degraded" },
        "activeRuns": active,
        "dbOk": db_ok,
        "projects": projects,
        "runs": runs,
    }))
}

async fn bootstrap(State(state): State<Arc<AppState>>) -> Json<Value> {
    let result = state
        .store
        .read(|data| legacy::bootstrap(&state, data))
        .await;
    ok(result)
}

async fn get_config(State(state): State<Arc<AppState>>) -> Json<Value> {
    let data = state.store.read(|data| data.clone()).await;
    ok(legacy::config(&state, &data))
}

async fn put_config(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let incoming = body.get("config").cloned();
    let incoming = match incoming {
        Some(value) if value.is_object() => value,
        Some(_) => {
            return Err(err(
                StatusCode::BAD_REQUEST,
                "VALIDATION_ERROR",
                "config must be an object.",
            ))
        }
        None => body,
    };
    let result = state
        .store
        .mutate(|data| -> Result<(), String> {
            if let Some(value) = incoming.get("oneWriterPerRepo").and_then(|v| v.as_bool()) {
                data.config.one_writer_per_repo = value;
            }
            if let Some(value) = incoming.get("requireCrossReview").and_then(|v| v.as_bool()) {
                data.config.require_cross_review = value;
            }
            if let Some(value) = incoming.get("autoContextCapsule").and_then(|v| v.as_bool()) {
                data.config.auto_context_capsule = value;
            }
            if let Some(value) = incoming.get("autonomyLevel").and_then(|v| v.as_str()) {
                data.config.autonomy_level = value.to_string();
            }
            if let Some(value) = incoming.get("heartbeatSec").and_then(|v| v.as_u64()) {
                data.config.heartbeat_sec = value as u32;
            }
            if let Some(triggers) = incoming.get("approvalTriggers").and_then(|v| v.as_object()) {
                for (key, value) in triggers {
                    if let Some(flag) = value.as_bool() {
                        data.config.approval_triggers.insert(key.clone(), flag);
                    }
                }
            }
            if let Some(harnesses) = incoming.get("harnesses").and_then(|v| v.as_array()) {
                for item in harnesses {
                    let name = match item.get("harness").and_then(|v| v.as_str()) {
                        Some(name) => name,
                        None => continue,
                    };
                    if let Some(target) =
                        data.config.harnesses.iter_mut().find(|h| h.harness == name)
                    {
                        if let Some(value) = item.get("enabled").and_then(|v| v.as_bool()) {
                            target.enabled = value;
                        }
                        if let Some(value) = item.get("maxConcurrency").and_then(|v| v.as_u64()) {
                            target.max_concurrency = value as u32;
                        }
                        if let Some(value) = item.get("heartbeatSec").and_then(|v| v.as_u64()) {
                            target.heartbeat_sec = value as u32;
                        }
                        if let Some(value) = item.get("provider").and_then(|v| v.as_str()) {
                            target.provider = value.to_string();
                        }
                        if let Some(value) = item.get("defaultModel").and_then(|v| v.as_str()) {
                            target.default_model = value.to_string();
                        }
                        if let Some(value) = item.get("reasoningEffort").and_then(|v| v.as_str()) {
                            target.reasoning_effort = value.to_string();
                        }
                        // Only the implemented transport is accepted.
                        target.mode = "cli-stream".into();
                    }
                }
            }
            Ok(())
        })
        .await
        .map_err(store_error)?;
    result.map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let data = state.store.read(|data| data.clone()).await;
    Ok(ok(json!({ "config": legacy::config(&state, &data) })))
}

async fn config_reset(State(state): State<Arc<AppState>>) -> Result<Json<Value>, ApiError> {
    state
        .store
        .mutate(|data| {
            data.config = Config::default();
        })
        .await
        .map_err(store_error)?;
    let data = state.store.read(|data| data.clone()).await;
    Ok(ok(json!({ "config": legacy::config(&state, &data) })))
}

async fn engine_configs(State(state): State<Arc<AppState>>) -> Json<Value> {
    let data = state.store.read(|data| data.clone()).await;
    let mut engines = Vec::new();
    for item in &data.config.harnesses {
        let command = crate::runner::command_for(&state.runtime, &item.harness);
        let mut value =
            tokio::task::block_in_place(|| crate::engine_config::snapshot(&item.harness, &command));
        value["override"] = json!({
            "provider": item.provider,
            "model": item.default_model,
            "reasoningEffort": item.reasoning_effort,
        });
        engines.push(value);
    }
    ok(json!({ "engines": engines }))
}

async fn put_engine_config(
    State(state): State<Arc<AppState>>,
    Path(harness): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let provider = optional_str(&body, "provider").unwrap_or_default();
    let model = required_str(&body, "model")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let reasoning = optional_str(&body, "reasoningEffort").unwrap_or_default();
    let sync_native = body
        .get("syncNative")
        .and_then(|value| value.as_bool())
        .unwrap_or(true);
    let exists = state
        .store
        .read(|data| {
            data.config
                .harnesses
                .iter()
                .any(|item| item.harness == harness)
        })
        .await;
    if !exists {
        return Err(err(
            StatusCode::NOT_FOUND,
            "RESOURCE_NOT_FOUND",
            "Engine not found.",
        ));
    }
    let notes = if sync_native {
        tokio::task::block_in_place(|| {
            crate::engine_config::write_native(&harness, &provider, &model, &reasoning)
        })
        .map_err(|message| err(StatusCode::BAD_REQUEST, "ENGINE_CONFIG_ERROR", message))?
    } else {
        Vec::new()
    };
    state
        .store
        .mutate(|data| {
            if let Some(target) = data
                .config
                .harnesses
                .iter_mut()
                .find(|item| item.harness == harness)
            {
                target.provider = provider.clone();
                target.default_model = model.clone();
                target.reasoning_effort = reasoning.clone();
            }
        })
        .await
        .map_err(store_error)?;
    let data = state.store.read(|data| data.clone()).await;
    let command = crate::runner::command_for(&state.runtime, &harness);
    let snapshot =
        tokio::task::block_in_place(|| crate::engine_config::snapshot(&harness, &command));
    Ok(ok(json!({
        "config": legacy::config(&state, &data),
        "engine": snapshot,
        "notes": notes,
    })))
}

async fn list_projects(State(state): State<Arc<AppState>>) -> Json<Value> {
    let projects = state
        .store
        .read(|data| data.projects.values().cloned().collect::<Vec<_>>())
        .await;
    // Refresh branch and commit from Git off the async threads.
    let refreshed = tokio::task::block_in_place(|| {
        projects
            .into_iter()
            .map(|mut project| {
                if let Ok(branch) = run_git(
                    Some(FsPath::new(&project.path)),
                    &["branch", "--show-current"],
                ) {
                    project.branch = branch.trim().to_string();
                }
                if let Ok(commit) =
                    run_git(Some(FsPath::new(&project.path)), &["rev-parse", "HEAD"])
                {
                    project.last_commit = commit.trim().to_string();
                }
                legacy::project(&project)
            })
            .collect::<Vec<_>>()
    });
    ok(json!({ "items": refreshed }))
}

async fn create_project(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let code = required_str(&body, "code")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?
        .to_uppercase();
    if code.is_empty() {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "VALIDATION_ERROR",
            "code is required",
        ));
    }
    let name = optional_str(&body, "name").unwrap_or_else(|| code.clone());
    let path_raw = required_str(&body, "path")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let canonical = fs::canonicalize(&path_raw).map_err(|_| {
        err(
            StatusCode::BAD_REQUEST,
            "VALIDATION_ERROR",
            "Project path does not exist.",
        )
    })?;
    // Windows canonicalize() returns a verbatim \\?\ path that Git for
    // Windows does not always accept as a working directory.
    let path = PathBuf::from(canonical.to_string_lossy().replace("\\\\?\\", ""));
    let branch = run_git(Some(&path), &["branch", "--show-current"])
        .map(|value| value.trim().to_string())
        .unwrap_or_else(|_| "main".into());
    let last_commit = run_git(Some(&path), &["rev-parse", "HEAD"])
        .map(|value| value.trim().to_string())
        .map_err(|error| err(StatusCode::BAD_REQUEST, "NOT_A_GIT_REPO", error))?;
    let allowed = {
        let value = string_array(&body, "allowedHarnesses");
        if value.is_empty() {
            vec!["PI".into(), "DSH".into(), "OPENCODE".into()]
        } else {
            value
        }
    };
    let worktree_root = optional_str(&body, "worktreeRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| state.config.worktrees_root.clone());
    if !state
        .config
        .allowed_roots
        .iter()
        .any(|root| worktree_root.starts_with(root))
    {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "VALIDATION_ERROR",
            "Worktree root is outside the configured allowlist.",
        ));
    }
    let project = Project {
        id: id("PRJ"),
        code: code.clone(),
        name,
        path: path.to_string_lossy().to_string(),
        branch,
        last_commit,
        allowed_harnesses: allowed.clone(),
        worktree_root: worktree_root.to_string_lossy().to_string(),
        status: "online".into(),
        version: "rust-port".into(),
        writer_lock: None,
        auto_cross_review: optional_bool(&body, "autoCrossReview").unwrap_or(false),
        policy: optional_str(&body, "policy").unwrap_or_else(|| "auto".into()),
        created_at: now_iso(),
        updated_at: now_iso(),
    };
    let result = state
        .store
        .mutate(|data| -> Result<Project, String> {
            if data.projects.values().any(|item| item.code == code) {
                return Err("Project code already exists.".into());
            }
            if data
                .projects
                .values()
                .any(|item| item.path.eq_ignore_ascii_case(&project.path))
            {
                return Err("This Git repository is already registered.".into());
            }
            data.projects.insert(project.id.clone(), project.clone());
            Ok(project.clone())
        })
        .await
        .map_err(store_error)?;
    let project =
        result.map_err(|message| err(StatusCode::CONFLICT, "RESOURCE_IN_USE", message))?;
    emit(
        &state.runtime,
        "project.created",
        legacy::project(&project),
        None,
        None,
        Some(project.id.clone()),
    )
    .await;
    Ok(ok(json!({ "project": project })))
}

async fn patch_project(
    State(state): State<Arc<AppState>>,
    Path(project_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let project = data
                .projects
                .get_mut(&project_id)
                .ok_or_else(|| "Project not found.".to_string())?;
            if let Some(harnesses) = body.get("allowedHarnesses").and_then(|v| v.as_array()) {
                project.allowed_harnesses = harnesses
                    .iter()
                    .filter_map(|item| item.as_str().map(|v| v.to_string()))
                    .collect();
            }
            if let Some(flag) = body.get("autoCrossReview").and_then(|v| v.as_bool()) {
                project.auto_cross_review = flag;
            }
            if let Some(root) = body.get("worktreeRoot").and_then(|v| v.as_str()) {
                project.worktree_root = root.to_string();
            }
            project.updated_at = now_iso();
            Ok(legacy::project(project))
        })
        .await
        .map_err(store_error)?;
    let project =
        result.map_err(|message| err(StatusCode::NOT_FOUND, "RESOURCE_NOT_FOUND", message))?;
    Ok(ok(json!({ "project": project })))
}

async fn probe_project(
    State(state): State<Arc<AppState>>,
    Path(project_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let harness = state
        .store
        .read(|data| {
            data.projects.get(&project_id).map(|project| {
                project
                    .allowed_harnesses
                    .first()
                    .cloned()
                    .unwrap_or_else(|| "PI".into())
            })
        })
        .await
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "RESOURCE_NOT_FOUND",
                "Project not found.",
            )
        })?;
    let (status, version) = probe_harness(&state.config, &harness).await;
    let updated = state
        .store
        .mutate(|data| {
            if let Some(item) = data.projects.get_mut(&project_id) {
                item.status = status.clone();
                item.version = version.clone();
                item.updated_at = now_iso();
                return legacy::project(item);
            }
            Value::Null
        })
        .await
        .map_err(store_error)?;
    Ok(ok(
        json!({ "project": updated, "status": status, "version": version }),
    ))
}

async fn unlock_project(
    State(state): State<Arc<AppState>>,
    Path(project_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let force = optional_bool(&body, "force").unwrap_or(false);
    let reason = optional_str(&body, "reason").unwrap_or_else(|| "Manual unlock requested.".into());
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let holder = data
                .projects
                .get(&project_id)
                .and_then(|project| project.writer_lock.clone())
                .ok_or_else(|| "No writer lock is held.".to_string())?;
            if force {
                let approval = Approval {
                    id: id("APR"),
                    run_id: holder.clone(),
                    mission_id: data
                        .runs
                        .get(&holder)
                        .map(|run| run.mission_id.clone())
                        .unwrap_or_default(),
                    project_code: data
                        .projects
                        .get(&project_id)
                        .map(|project| project.code.clone())
                        .unwrap_or_default(),
                    trigger_type: "lockRelease".into(),
                    state: "pending".into(),
                    reason: reason.clone(),
                    created_at: now_iso(),
                    decided_at: None,
                };
                if let Some(run) = data.runs.get_mut(&holder) {
                    run.state = "blocked".into();
                    run.phase = "Waiting for approval".into();
                    run.blocked_reason = Some("Waiting for force-unlock approval".into());
                    run.turn_state = Some("blocked".into());
                }
                data.approvals.insert(approval.id.clone(), approval.clone());
                return Ok(json!({ "approvalCreated": approval, "project": legacy::project(data.projects.get(&project_id).unwrap()) }));
            }
            if let Some(project) = data.projects.get_mut(&project_id) {
                project.writer_lock = None;
                project.updated_at = now_iso();
            }
            Ok(json!({ "approvalCreated": null, "project": legacy::project(data.projects.get(&project_id).unwrap()) }))
        })
        .await
        .map_err(store_error)?;
    let value =
        result.map_err(|message| err(StatusCode::CONFLICT, "WRITER_LOCK_CONFLICT", message))?;
    Ok(ok(value))
}

async fn list_missions(State(state): State<Arc<AppState>>) -> Json<Value> {
    let missions = state
        .store
        .read(|data| {
            data.missions
                .values()
                .map(|item| legacy::mission(data, item))
                .collect::<Vec<_>>()
        })
        .await;
    ok(json!({ "items": missions }))
}

async fn create_mission(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let name = required_str(&body, "name")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let project_ids = string_array(&body, "projectIds");
    if project_ids.is_empty() {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "VALIDATION_ERROR",
            "projectIds must contain at least one project.",
        ));
    }
    let mission = Mission {
        id: id("MSN"),
        code: id("MSN"),
        name,
        owner: optional_str(&body, "owner").unwrap_or_else(|| "Operator".into()),
        brief: optional_str(&body, "brief").unwrap_or_default(),
        project_ids,
        status: "planned".into(),
        dependencies: Vec::new(),
        coordinator: crate::model::CoordinatorConfig::default(),
        created_at: now_iso(),
        updated_at: now_iso(),
    };
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let mut seen = std::collections::BTreeSet::new();
            for project_id in &mission.project_ids {
                if !data.projects.contains_key(project_id) {
                    return Err(format!("Unknown project {project_id}"));
                }
                if !seen.insert(project_id.clone()) {
                    return Err(format!("Project {project_id} is listed twice."));
                }
            }
            data.missions.insert(mission.id.clone(), mission.clone());
            ensure_threads(data, &mission);
            Ok(legacy::mission(data, &mission))
        })
        .await
        .map_err(store_error)?;
    let value =
        result.map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    emit(
        &state.runtime,
        "mission.created",
        value.clone(),
        None,
        Some(mission.id.clone()),
        None,
    )
    .await;
    Ok(ok(json!({ "mission": value })))
}

async fn get_mission(
    State(state): State<Arc<AppState>>,
    Path(mission_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mission = state
        .store
        .read(|data| {
            data.missions
                .get(&mission_id)
                .map(|mission| legacy::mission(data, mission))
        })
        .await
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "RESOURCE_NOT_FOUND",
                "Mission not found.",
            )
        })?;
    Ok(ok(json!({ "mission": mission })))
}

async fn patch_mission(
    State(state): State<Arc<AppState>>,
    Path(mission_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let mission = data
                .missions
                .get_mut(&mission_id)
                .ok_or_else(|| "Mission not found.".to_string())?;
            if let Some(name) = optional_str(&body, "name") {
                mission.name = name;
            }
            if let Some(status) = optional_str(&body, "status") {
                mission.status = status;
            }
            if let Some(brief) = optional_str(&body, "brief") {
                mission.brief = brief;
            }
            if let Some(deps) = body.get("dependencies").and_then(|value| value.as_array()) {
                let mut dependencies = Vec::new();
                for item in deps {
                    let from = item
                        .get("from")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let to = item
                        .get("to")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let from_thread = data
                        .threads
                        .values()
                        .find(|thread| {
                            thread.mission_id == mission_id
                                && thread.project_code.eq_ignore_ascii_case(&from)
                        })
                        .map(|thread| thread.id.clone());
                    let to_thread = data
                        .threads
                        .values()
                        .find(|thread| {
                            thread.mission_id == mission_id
                                && thread.project_code.eq_ignore_ascii_case(&to)
                        })
                        .map(|thread| thread.id.clone());
                    let (Some(from_thread), Some(to_thread)) = (from_thread, to_thread) else {
                        return Err("Dependency endpoints must be threads in this mission.".into());
                    };
                    let existing = data
                        .edges
                        .values()
                        .find(|edge| {
                            edge.from_thread_id == from_thread && edge.to_thread_id == to_thread
                        })
                        .cloned();
                    let edge_id = if let Some(edge) = existing {
                        edge.id
                    } else {
                        let edge = Edge {
                            id: id("EDG"),
                            mission_id: mission_id.clone(),
                            from_thread_id: from_thread.clone(),
                            to_thread_id: to_thread.clone(),
                            state: "waiting".into(),
                            created_at: now_iso(),
                            updated_at: now_iso(),
                            ..Edge::default()
                        };
                        data.edges.insert(edge.id.clone(), edge.clone());
                        edge.id
                    };
                    dependencies.push(Dependency {
                        id: edge_id,
                        from,
                        to,
                        state: "active".into(),
                    });
                }
                let keep: Vec<String> = dependencies.iter().map(|item| item.id.clone()).collect();
                data.edges
                    .retain(|id, edge| edge.mission_id != mission_id || keep.contains(id));
                mission.dependencies = dependencies;
            }
            mission.updated_at = now_iso();
            let mid = mission.id.clone();
            Ok(legacy::mission(data, data.missions.get(&mid).unwrap()))
        })
        .await
        .map_err(store_error)?;
    let mission =
        result.map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    Ok(ok(json!({ "mission": mission })))
}

async fn collaboration_snapshot(
    State(state): State<Arc<AppState>>,
    Path(mission_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let value = state
        .store
        .read(|data| legacy::collaboration(data, &mission_id))
        .await
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "RESOURCE_NOT_FOUND",
                "Mission not found.",
            )
        })?;
    Ok(ok(value))
}

async fn create_edge(
    State(state): State<Arc<AppState>>,
    Path(mission_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let from = required_str(&body, "fromThreadId")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let to = required_str(&body, "toThreadId")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            if from == to {
                return Err("A dependency edge cannot point to the same thread.".into());
            }
            for thread_id in [&from, &to] {
                if !data
                    .threads
                    .get(thread_id)
                    .map(|thread| thread.mission_id == mission_id)
                    .unwrap_or(false)
                {
                    return Err("Edge endpoints must belong to this mission.".into());
                }
            }
            if let Some(existing) = data
                .edges
                .values()
                .find(|edge| edge.from_thread_id == from && edge.to_thread_id == to)
            {
                return Ok(legacy::edge(data, existing));
            }
            let edge = Edge {
                id: id("EDG"),
                mission_id: mission_id.clone(),
                from_thread_id: from.clone(),
                to_thread_id: to.clone(),
                state: "waiting".into(),
                created_at: now_iso(),
                updated_at: now_iso(),
                ..Edge::default()
            };
            data.edges.insert(edge.id.clone(), edge.clone());
            Ok(legacy::edge(data, &edge))
        })
        .await
        .map_err(store_error)?;
    let edge =
        result.map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    Ok(ok(json!({ "edge": edge })))
}

async fn delete_edge(
    State(state): State<Arc<AppState>>,
    Path((mission_id, edge_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let removed = state
        .store
        .mutate(|data| {
            let Some(edge) = data.edges.get(&edge_id) else {
                return false;
            };
            if edge.mission_id != mission_id {
                return false;
            }
            let from = edge.from_thread_id.clone();
            let to = edge.to_thread_id.clone();
            data.edges.remove(&edge_id);
            // A dependency that is gone must not keep downstream work frozen.
            if let Some(mission) = data.missions.get_mut(&mission_id) {
                mission.dependencies.retain(|dep| dep.id != edge_id);
            }
            let still_inbound = data
                .edges
                .values()
                .any(|edge| edge.to_thread_id == to && edge.state != "completed");
            if !still_inbound {
                if let Some(thread) = data.threads.get_mut(&to) {
                    for run in data.runs.values_mut() {
                        if run.thread_id.as_deref() == Some(&to)
                            && run.turn_state.as_deref() == Some("pending_dependency")
                        {
                            run.turn_state = Some("queued".into());
                        }
                    }
                    if thread.state == "waiting_dependency" || thread.state == "pending_dependency"
                    {
                        thread.state = "idle".into();
                    }
                }
            }
            let _ = from;
            true
        })
        .await
        .map_err(store_error)?;
    if !removed {
        return Err(err(
            StatusCode::NOT_FOUND,
            "RESOURCE_NOT_FOUND",
            "Edge not found.",
        ));
    }
    Ok(ok(json!({ "removed": true })))
}

async fn create_turn_inner(
    state: &Arc<AppState>,
    mission_id: &str,
    thread_id: &str,
    kind: &str,
    task: &str,
    prompt: &str,
    harness: Option<String>,
) -> Result<Value, ApiError> {
    let coordinator_decision = crate::coordinator::preflight(
        &state.runtime,
        mission_id,
        thread_id,
        task,
        prompt,
        harness.as_deref(),
    )
    .await
    .map_err(|message| {
        err(
            StatusCode::BAD_GATEWAY,
            "COORDINATOR_FAILED",
            format!("Coordinator could not decide: {message}"),
        )
    })?;
    if let Some(decision) = &coordinator_decision {
        if decision.decision == "block" {
            return Err(err(
                StatusCode::CONFLICT,
                "COORDINATOR_BLOCKED",
                format!("Coordinator blocked the dispatch: {}", decision.reason),
            ));
        }
    }
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let project_id = data
                .threads
                .get(thread_id)
                .filter(|thread| thread.mission_id == mission_id)
                .map(|thread| thread.project_id.clone())
                .ok_or_else(|| "Thread not found in mission.".to_string())?;
            // An open outbound edge is the normal upstream state: this turn is
            // what produces the handoff the downstream thread waits for. Only
            // downstream turns are held, through the inbound `pending_dependency`
            // state below.
            let thread = data.threads.get(thread_id).cloned().unwrap();
            if thread.state == "escalated" {
                return Err("Thread is escalated and needs a human decision.".into());
            }
            let unfinished = data.runs.values().any(|run| {
                run.thread_id.as_deref() == Some(thread_id)
                    && matches!(
                        run.state.as_str(),
                        "queued" | "running" | "waiting" | "blocked"
                    )
            });
            if unfinished {
                return Err("Thread already has an unfinished turn.".into());
            }
            if thread.turn_count >= 20 {
                return Err("Turn budget exceeded.".into());
            }
            let inbound = data.edges.values().any(|edge| {
                edge.to_thread_id == thread_id
                    && edge.state != "frozen"
                    && edge.state != "completed"
            });
            let project = data
                .projects
                .get(&project_id)
                .cloned()
                .ok_or_else(|| "Project missing".to_string())?;
            let turn_count = thread.turn_count + 1;
            let harness_name = harness.unwrap_or_else(|| thread.harness.clone());
            let engine = data
                .config
                .harnesses
                .iter()
                .find(|item| item.harness == harness_name)
                .cloned()
                .unwrap_or_else(|| crate::model::HarnessConfig {
                    harness: harness_name.clone(),
                    ..Default::default()
                });
            let native = crate::engine_config::native_defaults(&harness_name);
            // The registry snapshot can be stale when a repository changed
            // outside RELAY. Branch every run from the repository's current
            // HEAD so agents never start from an old scaffold.
            let head_commit =
                crate::util::run_git(Some(FsPath::new(&project.path)), &["rev-parse", "HEAD"])
                    .ok()
                    .map(|value| value.trim().to_string())
                    .filter(|value| !value.is_empty());
            let base_commit = head_commit
                .clone()
                .unwrap_or_else(|| project.last_commit.clone());
            if let Some(head) = head_commit {
                if let Some(stored) = data.projects.get_mut(&project_id) {
                    stored.last_commit = head;
                }
            }
            let run = Run {
                id: id("RUN"),
                mission_id: mission_id.to_string(),
                project_id: project.id.clone(),
                thread_id: Some(thread_id.to_string()),
                turn_index: Some(turn_count),
                turn_kind: Some(kind.to_string()),
                harness: harness_name,
                provider: if engine.provider.is_empty() {
                    native.provider
                } else {
                    engine.provider
                },
                model: if engine.default_model.is_empty() {
                    native.model
                } else {
                    engine.default_model
                },
                reasoning_effort: if engine.reasoning_effort.is_empty() {
                    native.reasoning
                } else {
                    engine.reasoning_effort
                },
                task: task.to_string(),
                prompt: prompt.to_string(),
                state: "queued".into(),
                phase: "Queued".into(),
                turn_state: Some(if inbound {
                    "pending_dependency".into()
                } else {
                    "queued".into()
                }),
                base_commit,
                created_at: now_iso(),
                updated_at: now_iso(),
                ..Run::default()
            };
            if let Some(thread) = data.threads.get_mut(thread_id) {
                thread.turn_count = turn_count;
                thread.harness = run.harness.clone();
                thread.state = if inbound {
                    "waiting_dependency"
                } else {
                    "active"
                }
                .into();
                thread.updated_at = now_iso();
            }
            data.runs.insert(run.id.clone(), run.clone());
            Ok(legacy::run(data, &run))
        })
        .await
        .map_err(store_error)?;
    let run = result.map_err(|message| err(StatusCode::CONFLICT, "TURN_CONFLICT", message))?;
    emit(
        &state.runtime,
        "turn.updated",
        run.clone(),
        None,
        Some(mission_id.to_string()),
        None,
    )
    .await;
    let _ = runner::try_start_queued(&state.runtime).await;
    Ok(run)
}

async fn patch_thread(
    State(state): State<Arc<AppState>>,
    Path((mission_id, thread_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let thread = data
                .threads
                .get_mut(&thread_id)
                .filter(|thread| thread.mission_id == mission_id)
                .ok_or_else(|| "Thread not found in mission.".to_string())?;
            if let Some(harness) = optional_str(&body, "harness") {
                thread.harness = harness;
            }
            if let Some(role) = optional_str(&body, "role") {
                thread.role = role;
            }
            if let Some(task) = optional_str(&body, "initialTask") {
                thread.initial_task = task;
            }
            if let Some(goal) = optional_str(&body, "currentGoal") {
                thread.current_goal = goal;
            }
            thread.updated_at = now_iso();
            let tid = thread.id.clone();
            Ok(legacy::thread(data, data.threads.get(&tid).unwrap()))
        })
        .await
        .map_err(store_error)?;
    let thread =
        result.map_err(|message| err(StatusCode::NOT_FOUND, "RESOURCE_NOT_FOUND", message))?;
    Ok(ok(json!({ "thread": thread })))
}

async fn create_turn(
    State(state): State<Arc<AppState>>,
    Path((mission_id, thread_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let kind = optional_str(&body, "kind").unwrap_or_else(|| "work".into());
    let task = optional_str(&body, "task").unwrap_or_else(|| "Work turn".into());
    let prompt = required_str(&body, "prompt")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let harness = optional_str(&body, "harness");
    let run = create_turn_inner(
        &state,
        &mission_id,
        &thread_id,
        &kind,
        &task,
        &prompt,
        harness,
    )
    .await?;
    Ok(ok(json!({ "run": run })))
}

async fn legacy_dispatch(
    State(state): State<Arc<AppState>>,
    Path(mission_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let project_id = required_str(&body, "projectId")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let (thread_id, allowed) = state
        .store
        .read(|data| {
            let thread_id = data
                .threads
                .values()
                .find(|thread| thread.mission_id == mission_id && thread.project_id == project_id)
                .map(|thread| thread.id.clone())?;
            let project = data.projects.get(&project_id)?;
            Some((thread_id, project.allowed_harnesses.clone()))
        })
        .await
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "RESOURCE_NOT_FOUND",
                "Project is not part of this mission.",
            )
        })?;
    if let Some(requested) = optional_str(&body, "harness") {
        if !allowed.contains(&requested) {
            return Err(err(
                StatusCode::BAD_REQUEST,
                "HARNESS_NOT_ALLOWED",
                format!("Harness {requested} is not allowed for this repository."),
            ));
        }
    }
    let task = optional_str(&body, "task").unwrap_or_else(|| "Legacy dispatch turn".into());
    let prompt = required_str(&body, "prompt")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let harness = optional_str(&body, "harness");
    let run = create_turn_inner(
        &state,
        &mission_id,
        &thread_id,
        "work",
        &task,
        &prompt,
        harness,
    )
    .await?;
    Ok(ok(
        json!({ "run": run, "lockAcquired": run["state"] == "running" }),
    ))
}

async fn launch_mission(
    State(state): State<Arc<AppState>>,
    Path(mission_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mission_exists = state
        .store
        .read(|data| data.missions.contains_key(&mission_id))
        .await;
    if !mission_exists {
        return Err(err(
            StatusCode::NOT_FOUND,
            "RESOURCE_NOT_FOUND",
            "Mission not found.",
        ));
    }
    let targets: Vec<(String, String, String)> = state
        .store
        .read(|data| {
            data.threads
                .values()
                .filter(|thread| thread.mission_id == mission_id && thread.state != "escalated")
                .map(|thread| {
                    let goal = if thread.current_goal.is_empty() {
                        thread.initial_task.clone()
                    } else {
                        thread.current_goal.clone()
                    };
                    (thread.id.clone(), goal, thread.harness.clone())
                })
                .filter(|(_, goal, _)| !goal.is_empty())
                .collect()
        })
        .await;
    let mut runs = Vec::new();
    for (thread_id, goal, harness) in targets {
        if let Ok(run) = create_turn_inner(
            &state,
            &mission_id,
            &thread_id,
            "work",
            "Launch goal",
            &goal,
            Some(harness),
        )
        .await
        {
            runs.push(run);
        }
    }
    Ok(ok(json!({ "runs": runs })))
}

async fn send_message(
    State(state): State<Arc<AppState>>,
    Path(mission_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let mission_exists = state
        .store
        .read(|data| data.missions.contains_key(&mission_id))
        .await;
    if !mission_exists {
        return Err(err(
            StatusCode::NOT_FOUND,
            "RESOURCE_NOT_FOUND",
            "Mission not found.",
        ));
    }
    let body_text = required_str(&body, "body")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let message_type = optional_str(&body, "type").unwrap_or_else(|| "note".into());
    let message = Message {
        id: id("MSG"),
        mission_id: mission_id.clone(),
        thread_id: optional_str(&body, "toThreadId"),
        to_thread_id: optional_str(&body, "toThreadId"),
        author_type: "human".into(),
        author_name: "Operator".into(),
        // The console calls the open-question type "question"; the domain
        // stores it as an open "question".
        message_type: if message_type == "question" {
            "question".into()
        } else {
            message_type.clone()
        },
        body: body_text,
        // A question stays open until someone answers it.
        state: if message_type == "question" {
            "pending".into()
        } else {
            "resolved".into()
        },
        requires_human: message_type == "question",
        source_key: id("SRC"),
        created_at: now_iso(),
        ..Message::default()
    };
    let view = state
        .store
        .mutate(|data| {
            data.messages.insert(message.id.clone(), message.clone());
            legacy::message(data, &message)
        })
        .await
        .map_err(store_error)?;
    emit(
        &state.runtime,
        "collaboration.message",
        view.clone(),
        None,
        Some(mission_id),
        None,
    )
    .await;
    Ok(ok(json!({ "message": view })))
}

async fn reply_to_message(
    State(state): State<Arc<AppState>>,
    Path(message_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let body_text = required_str(&body, "body")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let parent = data
                .messages
                .get(&message_id)
                .cloned()
                .ok_or_else(|| "Message not found.".to_string())?;
            let message = Message {
                id: id("MSG"),
                mission_id: parent.mission_id.clone(),
                thread_id: parent.thread_id.clone(),
                to_thread_id: parent.thread_id.clone().or(parent.to_thread_id.clone()),
                author_type: "human".into(),
                author_name: "Operator".into(),
                message_type: "answer".into(),
                body: body_text.clone(),
                parent_id: Some(message_id.clone()),
                state: "resolved".into(),
                source_key: format!("reply:{message_id}"),
                created_at: now_iso(),
                ..Message::default()
            };
            data.messages.insert(message.id.clone(), message.clone());
            if let Some(parent) = data.messages.get_mut(&message_id) {
                parent.state = "resolved".into();
            }
            Ok(legacy::message(data, &message))
        })
        .await
        .map_err(store_error)?;
    let view =
        result.map_err(|message| err(StatusCode::NOT_FOUND, "RESOURCE_NOT_FOUND", message))?;
    Ok(ok(json!({ "message": view })))
}

async fn create_escalation(
    State(state): State<Arc<AppState>>,
    Path(mission_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let thread_id = required_str(&body, "threadId")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let body_text = required_str(&body, "body")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let thread = data
                .threads
                .get_mut(&thread_id)
                .filter(|thread| thread.mission_id == mission_id)
                .ok_or_else(|| "Thread not found.".to_string())?;
            thread.state = "escalated".into();
            thread.updated_at = now_iso();
            let message = Message {
                id: id("MSG"),
                mission_id: mission_id.clone(),
                thread_id: Some(thread_id.clone()),
                author_type: "system".into(),
                author_name: "RELAY".into(),
                message_type: "escalation".into(),
                body: body_text.clone(),
                state: "pending".into(),
                requires_human: true,
                source_key: id("ESC"),
                created_at: now_iso(),
                ..Message::default()
            };
            for run in data.runs.values_mut() {
                if run.thread_id.as_deref() == Some(&thread_id)
                    && matches!(run.state.as_str(), "running" | "queued" | "waiting")
                {
                    run.state = "blocked".into();
                    run.phase = "Escalated to human".into();
                    run.blocked_reason = Some("Escalated to human".into());
                    run.turn_state = Some("escalated".into());
                }
            }
            data.messages.insert(message.id.clone(), message.clone());
            Ok(legacy::message(data, &message))
        })
        .await
        .map_err(store_error)?;
    let view =
        result.map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    emit(
        &state.runtime,
        "collaboration.escalation",
        view.clone(),
        None,
        Some(mission_id),
        None,
    )
    .await;
    Ok(ok(json!({ "escalation": view })))
}

async fn list_inbox(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    let filter = query
        .get("state")
        .cloned()
        .unwrap_or_else(|| "pending".into());
    let items = state
        .store
        .read(|data| {
            inbox_items(data, &filter)
                .iter()
                .map(|message| legacy::inbox(data, message))
                .collect::<Vec<_>>()
        })
        .await;
    ok(json!({ "items": items }))
}

async fn decide_inbox(
    State(state): State<Arc<AppState>>,
    Path(item_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let answer = required_str(&body, "body")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let escalation = data
                .messages
                .get(&item_id)
                .cloned()
                .ok_or_else(|| "Inbox item not found.".to_string())?;
            if escalation.state != "pending" {
                return Err("Inbox item was already resolved.".to_string());
            }
            let reply = Message {
                id: id("MSG"),
                mission_id: escalation.mission_id.clone(),
                thread_id: escalation.thread_id.clone(),
                author_type: "human".into(),
                author_name: "Operator".into(),
                message_type: "answer".into(),
                body: answer.clone(),
                parent_id: Some(item_id.clone()),
                state: "resolved".into(),
                source_key: format!("decision:{item_id}"),
                created_at: now_iso(),
                ..Message::default()
            };
            data.messages.insert(reply.id.clone(), reply.clone());
            if let Some(item) = data.messages.get_mut(&item_id) {
                item.state = "resolved".into();
            }
            if let Some(thread_id) = escalation.thread_id.clone() {
                if let Some(thread) = data.threads.get_mut(&thread_id) {
                    if thread.state == "escalated" {
                        thread.state = if thread.goal_completed {
                            "completed"
                        } else {
                            "idle"
                        }
                        .into();
                    }
                }
                for run in data.runs.values_mut() {
                    if run.thread_id.as_deref() == Some(&thread_id) && run.state == "blocked" {
                        run.state = "waiting".into();
                        run.phase = "Waiting for acceptance".into();
                        run.blocked_reason = None;
                        run.turn_state = Some("review".into());
                    }
                }
            }
            let resolved = data
                .messages
                .get(&item_id)
                .map(|message| legacy::inbox(data, message))
                .unwrap_or_else(|| legacy::inbox(data, &escalation));
            Ok(json!({ "escalation": resolved, "messages": [legacy::message(data, &reply)] }))
        })
        .await
        .map_err(store_error)?;
    let value =
        result.map_err(|message| err(StatusCode::NOT_FOUND, "RESOURCE_NOT_FOUND", message))?;
    Ok(ok(value))
}

async fn list_runs(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    let limit = query
        .get("limit")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(300);
    let runs = state
        .store
        .read(|data| {
            data.runs
                .values()
                .take(limit)
                .map(|run| legacy::run(data, run))
                .collect::<Vec<_>>()
        })
        .await;
    ok(json!({ "items": runs }))
}

async fn get_run(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let run = state
        .store
        .read(|data| data.runs.get(&run_id).map(|run| legacy::run(data, run)))
        .await
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "RESOURCE_NOT_FOUND",
                "Run not found.",
            )
        })?;
    Ok(ok(json!({ "run": run })))
}

async fn run_logs(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let offset = query
        .get("offset")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(2000);
    let path = state
        .store
        .read(|data| data.runs.get(&run_id).map(|run| run.log_path.clone()))
        .await
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "RESOURCE_NOT_FOUND",
                "Run not found.",
            )
        })?;
    let content = if path.is_empty() {
        String::new()
    } else {
        fs::read_to_string(&path).unwrap_or_default()
    };
    let all: Vec<String> = content.lines().map(|line| line.to_string()).collect();
    let lines: Vec<String> = all.iter().skip(offset).take(limit).cloned().collect();
    let next_offset = offset + lines.len();
    Ok(ok(json!({ "lines": lines, "nextOffset": next_offset })))
}

async fn run_diff(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let value = state
        .store
        .read(|data| {
            data.runs.get(&run_id).map(|run| {
                json!({
                    "filesTouched": run.evidence.files_touched,
                    "insertions": run.evidence.insertions,
                    "deletions": run.evidence.deletions,
                    "diffFiles": run.evidence.diff_files.iter().map(|path| {
                        json!({ "path": path, "additions": 0, "deletions": 0, "status": "added", "hunks": "" })
                    }).collect::<Vec<_>>(),
                })
            })
        })
        .await
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "RESOURCE_NOT_FOUND", "Run not found."))?;
    Ok(ok(value))
}

async fn cancel_run(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let pid = state
        .store
        .mutate(|data| -> Result<Option<u32>, String> {
            let run = data
                .runs
                .get_mut(&run_id)
                .ok_or_else(|| "Run not found.".to_string())?;
            if matches!(
                run.state.as_str(),
                "passed" | "failed" | "canceled" | "completed"
            ) {
                return Err("Run already finished.".into());
            }
            // A queued/parked run has no process, so waiting for a watchdog
            // would leave it visible as active forever. Cancel it immediately.
            if run.state == "queued" {
                run.state = "canceled".into();
                run.phase = "Canceled".into();
                run.turn_state = Some("canceled".into());
                run.cancel_requested = false;
                run.updated_at = now_iso();
                return Ok(None);
            }
            run.cancel_requested = true;
            run.updated_at = now_iso();
            Ok(run.pid)
        })
        .await
        .map_err(store_error)?
        .map_err(|message| err(StatusCode::CONFLICT, "INVALID_STATE_TRANSITION", message))?;
    if let Some(pid) = pid {
        runner::kill_pid(pid);
    }
    Ok(ok(json!({ "runId": run_id, "cancelRequested": true })))
}

async fn retry_run(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let run = data
                .runs
                .get_mut(&run_id)
                .ok_or_else(|| "Run not found.".to_string())?;
            if run.state == "running" || run.state == "queued" {
                return Err("Run is still active.".into());
            }
            run.state = "queued".into();
            run.phase = "Queued for retry".into();
            run.attempt += 1;
            run.cancel_requested = false;
            run.result = None;
            run.blocked_reason = None;
            run.turn_state = Some("queued".into());
            run.updated_at = now_iso();
            let rid = run.id.clone();
            Ok(legacy::run(data, data.runs.get(&rid).unwrap()))
        })
        .await
        .map_err(store_error)?;
    let run =
        result.map_err(|message| err(StatusCode::CONFLICT, "INVALID_STATE_TRANSITION", message))?;
    let _ = runner::try_start_queued(&state.runtime).await;
    Ok(ok(json!({ "run": run })))
}

async fn accept_evidence(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let run = data
                .runs
                .get(&run_id)
                .cloned()
                .ok_or_else(|| "Run not found.".to_string())?;
            if run.state != "waiting" {
                return Err("Run is not waiting for acceptance.".into());
            }
            if run.evidence.tests_passed == 0
                && run.handoff_artifact_id.is_none()
                && run.evidence.files_touched == 0
            {
                return Err("No passing tests, changed files or handoff are recorded.".into());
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
            if !outbound.is_empty() && run.handoff_artifact_id.is_none() {
                return Err("Downstream dependencies require a frozen handoff.".into());
            }
            let handoff = run
                .handoff_artifact_id
                .as_ref()
                .and_then(|artifact_id| data.artifacts.get(artifact_id));
            let handoff_title = handoff.and_then(|artifact| artifact.title.clone());
            let handoff_checksum = handoff.map(|artifact| artifact.checksum.clone());
            let fallback_title = run.task.clone();
            for edge_id in &outbound {
                if let Some(edge) = data.edges.get_mut(edge_id) {
                    edge.state = "frozen".into();
                    edge.handoff_artifact_id = run.handoff_artifact_id.clone();
                    // Keep the title the agent published or the operator edited.
                    // Only synthesize a fallback for legacy handoffs without one.
                    edge.handoff_title = Some(
                        handoff_title
                            .clone()
                            .or_else(|| edge.handoff_title.clone())
                            .unwrap_or_else(|| fallback_title.clone()),
                    );
                    edge.handoff_checksum = handoff_checksum.clone();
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
            if let Some(run) = data.runs.get_mut(&run_id) {
                run.state = "passed".into();
                run.phase = "Accepted".into();
                run.turn_state = Some("completed".into());
                run.updated_at = now_iso();
            }
            if let Some(thread_id) = run.thread_id.clone() {
                if let Some(thread) = data.threads.get_mut(&thread_id) {
                    thread.state = if thread.goal_completed {
                        "completed"
                    } else {
                        "idle"
                    }
                    .into();
                    thread.updated_at = now_iso();
                }
            }
            Ok(legacy::run(data, data.runs.get(&run_id).unwrap()))
        })
        .await
        .map_err(store_error)?;
    let run = result.map_err(|message| {
        err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "EVIDENCE_NOT_READY",
            message,
        )
    })?;
    emit(
        &state.runtime,
        "run.updated",
        run.clone(),
        Some(run_id.clone()),
        None,
        None,
    )
    .await;
    let _ = runner::try_start_queued(&state.runtime).await;
    Ok(ok(json!({ "run": run })))
}

async fn patch_handoff(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    // Handoff Markdown is passed through verbatim: trailing whitespace is
    // meaningful to the downstream diff and its checksum.
    let content = body
        .get("content")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(|value| value.to_string())
        .ok_or_else(|| {
            err(
                StatusCode::BAD_REQUEST,
                "VALIDATION_ERROR",
                "content is required",
            )
        })?;
    let requested_title = body
        .get("title")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string());
    let requested_summary = body
        .get("summary")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string());
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let run = data
                .runs
                .get(&run_id)
                .cloned()
                .ok_or_else(|| "Run not found.".to_string())?;
            if run.state != "waiting" {
                return Err("Handoff can only be edited while waiting for acceptance.".into());
            }
            let previous = run
                .handoff_artifact_id
                .as_ref()
                .and_then(|artifact_id| data.artifacts.get(artifact_id))
                .cloned();
            let title = requested_title
                .clone()
                .or_else(|| {
                    previous
                        .as_ref()
                        .and_then(|artifact| artifact.title.clone())
                })
                .unwrap_or_else(|| run.task.clone());
            let summary = requested_summary.clone().or_else(|| {
                previous
                    .as_ref()
                    .and_then(|artifact| artifact.summary.clone())
            });
            let name = previous
                .as_ref()
                .map(|artifact| artifact.name.clone())
                .unwrap_or_else(|| format!("{run_id}-handoff.md"));
            let artifact = Artifact {
                id: id("ART"),
                run_id: run_id.clone(),
                name,
                title: Some(title.clone()),
                summary,
                kind: "handoff".into(),
                size: content.len() as u64,
                checksum: sha256_hex(content.as_bytes()),
                content: content.clone(),
                created_at: now_iso(),
            };
            data.artifacts.insert(artifact.id.clone(), artifact.clone());
            if let Some(run) = data.runs.get_mut(&run_id) {
                run.handoff_artifact_id = Some(artifact.id.clone());
                run.updated_at = now_iso();
            }
            if let Some(thread_id) = run.thread_id.clone() {
                for edge in data.edges.values_mut() {
                    if edge.from_thread_id == thread_id {
                        edge.handoff_title = Some(title.clone());
                        edge.handoff_checksum = Some(artifact.checksum.clone());
                    }
                }
            }
            Ok(legacy::artifact(data, &artifact))
        })
        .await
        .map_err(store_error)?;
    let artifact =
        result.map_err(|message| err(StatusCode::CONFLICT, "INVALID_STATE_TRANSITION", message))?;
    Ok(ok(json!({ "artifact": artifact })))
}

async fn unsupported_control(
    State(_state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Err(err(
        StatusCode::UNPROCESSABLE_ENTITY,
        "CAPABILITY_UNSUPPORTED",
        format!("Run {run_id} uses a CLI-stream harness with no mid-run control channel."),
    ))
}

async fn list_artifacts(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    let kind = query.get("kind").cloned();
    let (items, counts) = state
        .store
        .read(|data| {
            let mut counts: BTreeMap<String, u32> = BTreeMap::new();
            for artifact in data.artifacts.values() {
                *counts.entry(artifact.kind.clone()).or_insert(0) += 1;
            }
            for required in [
                "patch",
                "test-report",
                "log",
                "contract",
                "capsule",
                "manifest",
                "handoff",
                "design",
            ] {
                counts.entry(required.into()).or_insert(0);
            }
            let items: Vec<Value> = data
                .artifacts
                .values()
                .filter(|artifact| {
                    kind.as_ref()
                        .map(|value| value == &artifact.kind)
                        .unwrap_or(true)
                })
                .map(|artifact| legacy::artifact(data, artifact))
                .collect();
            (items, counts)
        })
        .await;
    ok(json!({ "items": items, "total": items.len(), "kindCounts": counts }))
}

async fn get_artifact(
    State(state): State<Arc<AppState>>,
    Path(artifact_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let artifact = state
        .store
        .read(|data| {
            data.artifacts
                .get(&artifact_id)
                .map(|artifact| legacy::artifact(data, artifact))
        })
        .await
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "RESOURCE_NOT_FOUND",
                "Artifact not found.",
            )
        })?;
    Ok(ok(json!({ "artifact": artifact })))
}

async fn download_artifact(
    State(state): State<Arc<AppState>>,
    Path(artifact_id): Path<String>,
) -> Result<Response, ApiError> {
    let artifact = state
        .store
        .read(|data| data.artifacts.get(&artifact_id).cloned())
        .await
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "RESOURCE_NOT_FOUND",
                "Artifact not found.",
            )
        })?;
    Ok(Response::builder()
        .header("content-type", "application/octet-stream")
        .header(
            "content-disposition",
            format!(
                "attachment; filename=\"{}\"",
                artifact.name.replace('"', "")
            ),
        )
        .body(Body::from(artifact.content))
        .unwrap())
}

async fn list_approvals(State(state): State<Arc<AppState>>) -> Json<Value> {
    let approvals = state
        .store
        .read(|data| {
            data.approvals
                .values()
                .map(legacy::approval)
                .collect::<Vec<_>>()
        })
        .await;
    ok(json!({ "items": approvals }))
}

async fn decide_approval(
    State(state): State<Arc<AppState>>,
    Path(approval_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let decision = required_str(&body, "decision")
        .map_err(|message| err(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message))?;
    if !matches!(decision.as_str(), "approved" | "rejected") {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "VALIDATION_ERROR",
            "decision must be approved or rejected.",
        ));
    }
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let approval = data
                .approvals
                .get_mut(&approval_id)
                .ok_or_else(|| "Approval not found.".to_string())?;
            if approval.state != "pending" {
                return Err("Approval was already decided.".to_string());
            }
            approval.state = decision.clone();
            approval.decided_at = Some(now_iso());
            let run_id = approval.run_id.clone();
            if let Some(run) = data.runs.get_mut(&run_id) {
                if decision == "approved" {
                    if run.state == "blocked" {
                        run.state = "waiting".into();
                        run.phase = "Waiting for acceptance".into();
                        run.blocked_reason = None;
                        run.turn_state = Some("review".into());
                    }
                    if let Some(project) = data
                        .projects
                        .values_mut()
                        .find(|project| project.writer_lock.as_deref() == Some(&run_id))
                    {
                        project.writer_lock = None;
                    }
                } else {
                    run.state = "canceled".into();
                    run.phase = "Canceled".into();
                    run.blocked_reason = Some("Approval rejected".into());
                }
            }
            Ok(legacy::approval(approval))
        })
        .await
        .map_err(store_error)?;
    let approval =
        result.map_err(|message| err(StatusCode::NOT_FOUND, "RESOURCE_NOT_FOUND", message))?;
    let _ = runner::try_start_queued(&state.runtime).await;
    Ok(ok(json!({ "approval": approval })))
}

async fn events_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    let last = headers
        .get("last-event-id")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    let rx = state.tx.subscribe();
    let replay: Vec<StoredEvent> = state
        .store
        .read(|data| {
            data.events
                .iter()
                .filter(|event| event.seq > last)
                .take(5_000)
                .cloned()
                .collect()
        })
        .await;
    let replay_stream = futures_util::stream::iter(
        replay
            .into_iter()
            .map(|event| Ok::<Event, Infallible>(event_to_sse(event))),
    );
    let live = BroadcastStream::new(rx).filter_map(move |item| async move {
        match item {
            Ok(event) if event.seq > last => Some(Ok::<Event, Infallible>(event_to_sse(event))),
            _ => None,
        }
    });
    Ok(Sse::new(replay_stream.chain(live)).keep_alive(KeepAlive::default()))
}

async fn static_files(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let path = request.uri().path().trim_start_matches('/').to_string();
    let not_found = || {
        (
            StatusCode::NOT_FOUND,
            Json(json!({
                "ok": false,
                "error": { "code": "RESOURCE_NOT_FOUND", "message": "Resource not found." },
                "serverTime": now_iso(),
            })),
        )
            .into_response()
    };
    if path.starts_with("api/") || path.contains("..") {
        return not_found();
    }
    let root = &state.config.web_dir;
    let has_extension = path
        .rsplit('/')
        .next()
        .map(|segment| segment.contains('.'))
        .unwrap_or(false);
    let candidate = root.join(&path);
    let file = if candidate.is_file() {
        candidate
    } else if has_extension || path.is_empty() {
        if path.is_empty() {
            root.join("index.html")
        } else {
            return not_found();
        }
    } else {
        root.join("index.html")
    };
    let bytes = match fs::read(&file) {
        Ok(bytes) => bytes,
        Err(_) => return not_found(),
    };
    let content_type = match file.extension().and_then(|ext| ext.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript",
        "css" => "text/css",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "json" | "map" => "application/json",
        _ => "application/octet-stream",
    };
    Response::builder()
        .header("content-type", content_type)
        .body(Body::from(bytes))
        .unwrap()
}

async fn favicon() -> Response {
    const SVG: &str = concat!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">"##,
        r##"<rect width="32" height="32" rx="7" fill="#14191f"/>"##,
        r##"<path d="M9 22V10h7a4 4 0 0 1 0 8h-3l6 4" fill="none" stroke="#f3c96b" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>"##,
        r##"</svg>"##,
    );
    Response::builder()
        .header("content-type", "image/svg+xml")
        .header("cache-control", "public, max-age=86400")
        .body(Body::from(SVG))
        .unwrap()
}

async fn complete_thread(
    State(state): State<Arc<AppState>>,
    Path((mission_id, thread_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let thread = data
                .threads
                .get_mut(&thread_id)
                .filter(|thread| thread.mission_id == mission_id)
                .ok_or_else(|| "Thread not found.".to_string())?;
            thread.state = "completed".into();
            thread.goal_completed = true;
            thread.updated_at = now_iso();
            let tid = thread.id.clone();
            Ok(legacy::thread(data, data.threads.get(&tid).unwrap()))
        })
        .await
        .map_err(store_error)?;
    let thread =
        result.map_err(|message| err(StatusCode::NOT_FOUND, "RESOURCE_NOT_FOUND", message))?;
    Ok(ok(json!({ "thread": thread })))
}

async fn reopen_thread(
    State(state): State<Arc<AppState>>,
    Path((mission_id, thread_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let thread = data
                .threads
                .get_mut(&thread_id)
                .filter(|thread| thread.mission_id == mission_id)
                .ok_or_else(|| "Thread not found.".to_string())?;
            thread.state = "idle".into();
            thread.goal_completed = false;
            thread.updated_at = now_iso();
            let tid = thread.id.clone();
            Ok(legacy::thread(data, data.threads.get(&tid).unwrap()))
        })
        .await
        .map_err(store_error)?;
    let thread =
        result.map_err(|message| err(StatusCode::NOT_FOUND, "RESOURCE_NOT_FOUND", message))?;
    Ok(ok(json!({ "thread": thread })))
}

async fn reassign_run(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let harness = optional_str(&body, "harness").unwrap_or_else(|| "PI".into());
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let run = data
                .runs
                .get(&run_id)
                .ok_or_else(|| "Run not found.".to_string())?;
            if matches!(run.state.as_str(), "running" | "queued") {
                return Err("Pause or finish the run before reassigning its harness.".into());
            }
            let project_id = run.project_id.clone();
            if let Some(project) = data.projects.get(&project_id) {
                if !project.allowed_harnesses.contains(&harness) {
                    return Err(format!(
                        "Harness {harness} is not allowed for this repository."
                    ));
                }
            }
            if let Some(run) = data.runs.get_mut(&run_id) {
                run.harness = harness.clone();
                run.updated_at = now_iso();
            }
            let rid = run_id.clone();
            Ok(legacy::run(data, data.runs.get(&rid).unwrap()))
        })
        .await
        .map_err(store_error)?;
    let run =
        result.map_err(|message| err(StatusCode::CONFLICT, "INVALID_STATE_TRANSITION", message))?;
    Ok(ok(json!({ "run": run })))
}

async fn create_capsule(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let result = state
        .store
        .mutate(|data| -> Result<Value, String> {
            let run = data
                .runs
                .get(&run_id)
                .cloned()
                .ok_or_else(|| "Run not found.".to_string())?;
            let content = serde_json::to_string_pretty(&json!({
                "runId": run.id,
                "harness": run.harness,
                "task": run.task,
                "state": run.state,
                "testsPassed": run.evidence.tests_passed,
                "filesTouched": run.evidence.files_touched,
            }))
            .unwrap_or_default();
            let artifact = Artifact {
                id: id("ART"),
                run_id: run_id.clone(),
                name: format!("{run_id}-capsule.json"),
                title: None,
                summary: None,
                kind: "capsule".into(),
                size: content.len() as u64,
                checksum: sha256_hex(content.as_bytes()),
                content,
                created_at: now_iso(),
            };
            let view = legacy::artifact(data, &artifact);
            data.artifacts.insert(artifact.id.clone(), artifact);
            Ok(view)
        })
        .await
        .map_err(store_error)?;
    let artifact =
        result.map_err(|message| err(StatusCode::NOT_FOUND, "RESOURCE_NOT_FOUND", message))?;
    Ok(ok(json!({ "artifact": artifact })))
}

/// Keep the console's full harness shape and overlay the probe result. The UI
/// stores this payload as its whole config, so returning only status/version
/// would drop the editable mode, capabilities and concurrency fields.
fn merge_probe(harness: &mut Value, status: &str, version: &str) {
    harness["status"] = json!(status);
    harness["version"] = json!(version);
    harness["latencyMs"] = json!(0);
    harness["queue"] = json!(0);
    harness["lastProbeAt"] = json!(now_iso());
}

async fn probe_all_harnesses(State(state): State<Arc<AppState>>) -> Json<Value> {
    let names: Vec<String> = state
        .store
        .read(|data| {
            data.config
                .harnesses
                .iter()
                .map(|item| item.harness.clone())
                .collect()
        })
        .await;
    let mut set = tokio::task::JoinSet::new();
    for name in names {
        let runtime = state.runtime.clone();
        set.spawn(async move {
            let (status, version) = probe_harness(&runtime.config, &name).await;
            (name, status, version)
        });
    }
    let mut results = Vec::new();
    while let Some(result) = set.join_next().await {
        if let Ok(value) = result {
            results.push(value);
        }
    }
    let base = state.store.read(|data| legacy::config(&state, data)).await;
    let mut harnesses = base
        .get("harnesses")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for harness in &mut harnesses {
        let name = harness
            .get("harness")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Some((_, status, version)) = results.iter().find(|(item, _, _)| *item == name) {
            merge_probe(harness, status, version);
        }
    }
    ok(json!({ "harnesses": harnesses, "probedAt": now_iso() }))
}

async fn probe_one(State(state): State<Arc<AppState>>, Path(harness): Path<String>) -> Json<Value> {
    let (status, version) = probe_harness(&state.config, &harness).await;
    let mut view = state
        .store
        .read(|data| legacy::config(&state, data))
        .await
        .get("harnesses")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("harness").and_then(Value::as_str) == Some(&harness))
                .cloned()
        })
        .unwrap_or_else(|| {
            json!({
                "harness": harness,
                "enabled": true,
                "mode": "cli-stream",
                "endpoint": "",
                "defaultModel": "",
                "maxConcurrency": 1,
                "stallTimeoutSec": 120,
                "heartbeatSec": 15,
                "capabilities": {
                    "structuredEvents": true,
                    "midRunInput": false,
                    "pause": false,
                    "resume": false,
                    "approval": true,
                    "usage": false,
                },
                "notes": "",
                "notesEn": "",
            })
        });
    merge_probe(&mut view, &status, &version);
    ok(json!({
        "harness": view,
        "probedAt": now_iso(),
    }))
}

async fn auth_middleware(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    if state.config.auth_token.is_empty() {
        return Ok(next.run(request).await);
    }
    let path = request.uri().path().to_string();
    if !path.starts_with("/api/") || path == "/api/v1/health" {
        return Ok(next.run(request).await);
    }
    // EventSource cannot set headers, so the stream accepts the token as a
    // query parameter; everything else must present a bearer token.
    let query_token = request.uri().query().and_then(|query| {
        query.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=')?;
            (key == "token").then(|| value.to_string())
        })
    });
    let expected = format!("Bearer {}", state.config.auth_token);
    let provided = request
        .headers()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let token_ok = path == "/api/v1/events/stream"
        && query_token.as_deref() == Some(state.config.auth_token.as_str());
    if provided == expected || token_ok {
        Ok(next.run(request).await)
    } else {
        Err(err(
            StatusCode::UNAUTHORIZED,
            "UNAUTHORIZED",
            "A valid bearer token is required.",
        ))
    }
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/favicon.ico", get(favicon))
        .route("/api/v1/health", get(health))
        .route("/api/v1/bootstrap", get(bootstrap))
        .route("/api/v1/config", get(get_config).put(put_config))
        .route("/api/v1/config/reset", post(config_reset))
        .route("/api/v1/engines/config", get(engine_configs))
        .route("/api/v1/engines/:harness/config", put(put_engine_config))
        .route("/api/v1/projects", get(list_projects).post(create_project))
        .route("/api/v1/projects/:project_id", patch(patch_project))
        .route("/api/v1/projects/:project_id/probe", post(probe_project))
        .route("/api/v1/projects/:project_id/unlock", post(unlock_project))
        .route("/api/v1/missions", get(list_missions).post(create_mission))
        .route(
            "/api/v1/missions/:mission_id",
            get(get_mission).patch(patch_mission),
        )
        .route(
            "/api/v1/missions/:mission_id/collaboration",
            get(collaboration_snapshot),
        )
        .route("/api/v1/missions/:mission_id/edges", post(create_edge))
        .route(
            "/api/v1/missions/:mission_id/edges/:edge_id",
            delete(delete_edge),
        )
        .route(
            "/api/v1/missions/:mission_id/threads/:thread_id",
            patch(patch_thread),
        )
        .route(
            "/api/v1/missions/:mission_id/threads/:thread_id/turns",
            post(create_turn),
        )
        .route(
            "/api/v1/missions/:mission_id/threads/:thread_id/complete",
            post(complete_thread),
        )
        .route(
            "/api/v1/missions/:mission_id/threads/:thread_id/reopen",
            post(reopen_thread),
        )
        .route("/api/v1/missions/:mission_id/runs", post(legacy_dispatch))
        .route("/api/v1/missions/:mission_id/launch", post(launch_mission))
        .route("/api/v1/missions/:mission_id/messages", post(send_message))
        .route(
            "/api/v1/missions/:mission_id/escalations",
            post(create_escalation),
        )
        .route("/api/v1/messages/:message_id/reply", post(reply_to_message))
        .route("/api/v1/inbox", get(list_inbox))
        .route("/api/v1/inbox/:item_id/decide", post(decide_inbox))
        .route("/api/v1/runs", get(list_runs))
        .route("/api/v1/runs/:run_id", get(get_run))
        .route("/api/v1/runs/:run_id/logs", get(run_logs))
        .route("/api/v1/runs/:run_id/diff", get(run_diff))
        .route("/api/v1/runs/:run_id/cancel", post(cancel_run))
        .route("/api/v1/runs/:run_id/retry", post(retry_run))
        .route(
            "/api/v1/runs/:run_id/accept-evidence",
            post(accept_evidence),
        )
        .route("/api/v1/runs/:run_id/handoff", patch(patch_handoff))
        .route("/api/v1/runs/:run_id/guide", post(unsupported_control))
        .route("/api/v1/runs/:run_id/pause", post(unsupported_control))
        .route("/api/v1/runs/:run_id/resume", post(unsupported_control))
        .route("/api/v1/runs/:run_id/reassign", post(reassign_run))
        .route("/api/v1/runs/:run_id/capsule", post(create_capsule))
        .route("/api/v1/artifacts", get(list_artifacts))
        .route("/api/v1/artifacts/:artifact_id", get(get_artifact))
        .route(
            "/api/v1/artifacts/:artifact_id/download",
            get(download_artifact),
        )
        .route("/api/v1/approvals", get(list_approvals))
        .route(
            "/api/v1/approvals/:approval_id/decide",
            post(decide_approval),
        )
        .route("/api/v1/events/stream", get(events_stream))
        .route("/api/v1/harnesses/probe", post(probe_all_harnesses))
        .route("/api/v1/harnesses/:harness/probe", post(probe_one))
        .fallback(static_files)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ))
        .layer(CorsLayer::permissive())
        .with_state(state)
}
