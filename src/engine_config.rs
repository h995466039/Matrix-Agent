//! Reads and writes the native configuration of the local coding engines.
//!
//! RELAY does not own the model catalogs: PI, DSH and OpenCode each keep their
//! own settings. This module reads those files (and, for OpenCode, the CLI's
//! model list) so the desktop UI can show the effective provider/model/
//! reasoning values instead of guessing. Writes are deliberately conservative:
//! the file is backed up first, only the engine-selection keys are touched, and
//! unknown keys/comments are left alone.

use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

const REASONING_ORDER: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Debug, Default)]
pub struct NativeDefaults {
    pub provider: String,
    pub model: String,
    pub reasoning: String,
    pub config_path: Option<PathBuf>,
    pub config_paths: Vec<PathBuf>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct EngineSnapshot {
    pub defaults: NativeDefaults,
    pub providers: Vec<Value>,
    pub reasoning_options: Vec<String>,
    pub notes: Vec<String>,
    pub supports_write: bool,
    pub supports_reasoning: bool,
}

pub fn snapshot(harness: &str, command: &str) -> Value {
    let snapshot = match harness {
        "PI" => pi_snapshot(),
        "DSH" => dsh_snapshot(),
        "OPENCODE" => opencode_snapshot(command),
        _ => EngineSnapshot::default(),
    };
    let defaults = &snapshot.defaults;
    let mut providers = snapshot.providers;
    ensure_current_provider(
        &mut providers,
        &defaults.provider,
        &defaults.model,
        &snapshot.reasoning_options,
    );
    json!({
        "harness": harness,
        "native": {
            "provider": defaults.provider,
            "model": defaults.model,
            "reasoningEffort": defaults.reasoning,
            "configPath": defaults.config_path.as_ref().map(|path| path_text(path)),
            "configPaths": defaults
                .config_paths
                .iter()
                .map(|path| path_text(path))
                .collect::<Vec<_>>(),
            "warnings": defaults.warnings,
        },
        "providers": providers,
        "reasoningOptions": snapshot.reasoning_options,
        "notes": snapshot.notes,
        "supportsNativeWrite": snapshot.supports_write,
        "supportsNativeReasoning": snapshot.supports_reasoning,
    })
}

pub fn native_defaults(harness: &str) -> NativeDefaults {
    match harness {
        "PI" => pi_read().defaults,
        "DSH" => dsh_read().defaults,
        "OPENCODE" => opencode_read().defaults,
        _ => NativeDefaults::default(),
    }
}

pub fn write_native(
    harness: &str,
    provider: &str,
    model: &str,
    reasoning: &str,
) -> Result<Vec<String>, String> {
    match harness {
        "PI" => pi_write(provider, model, reasoning),
        "DSH" => dsh_write(provider, model, reasoning),
        "OPENCODE" => opencode_write(provider, model, reasoning),
        _ => Err(format!(
            "Engine {harness} does not expose a native config writer."
        )),
    }
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn read_json(path: &Path) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|error| format!("{}: {error}", path.display()))?;
    serde_json::from_str(&text).map_err(|error| format!("{}: {error}", path.display()))
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let mut text = serde_json::to_string_pretty(value)
        .map_err(|error| format!("serialize config: {error}"))?;
    text.push('\n');
    fs::write(path, text).map_err(|error| format!("{}: {error}", path.display()))
}

fn backup(path: &Path) -> Result<PathBuf, String> {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("config");
    let backup = path.with_file_name(format!("{name}.relay-bak-{stamp}"));
    fs::copy(path, &backup).map_err(|error| format!("back up {}: {error}", path.display()))?;
    Ok(backup)
}

fn canonical_reasoning(options: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut set: BTreeMap<String, String> = BTreeMap::new();
    for option in options {
        let clean = option.trim().to_lowercase();
        if !clean.is_empty() {
            set.insert(clean.clone(), clean);
        }
    }
    let mut ordered: Vec<String> = REASONING_ORDER
        .iter()
        .filter_map(|key| set.remove(*key))
        .collect();
    ordered.extend(set.into_values());
    ordered
}

fn ensure_current_provider(
    providers: &mut Vec<Value>,
    provider: &str,
    model: &str,
    reasoning: &[String],
) {
    if provider.is_empty() || model.is_empty() {
        return;
    }
    let existing = providers.iter_mut().find(|item| {
        item.get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| id == provider)
    });
    match existing {
        Some(entry) => {
            let models = entry
                .as_object_mut()
                .and_then(|object| object.get_mut("models"))
                .and_then(Value::as_array_mut);
            if let Some(models) = models {
                let has_model = models.iter().any(|item| {
                    item.get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| id == model)
                });
                if !has_model {
                    models.push(json!({
                        "id": model,
                        "name": model,
                        "reasoning": reasoning,
                    }));
                }
            }
        }
        None => providers.push(json!({
            "id": provider,
            "models": [{
                "id": model,
                "name": model,
                "reasoning": reasoning,
            }],
        })),
    }
}

// --------------------------------------------------------------------- PI

fn pi_dir() -> Option<PathBuf> {
    std::env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| home_dir().map(|home| home.join(".pi").join("agent")))
}

fn pi_read() -> EngineSnapshot {
    let Some(dir) = pi_dir() else {
        return EngineSnapshot::default();
    };
    let settings_path = dir.join("settings.json");
    let models_path = dir.join("models.json");
    let mut defaults = NativeDefaults {
        config_path: Some(settings_path.clone()),
        config_paths: vec![settings_path.clone(), models_path.clone()],
        ..NativeDefaults::default()
    };
    let settings = match read_json(&settings_path) {
        Ok(value) => value,
        Err(error) => {
            defaults.warnings.push(error);
            Value::Object(Map::new())
        }
    };
    defaults.provider = settings
        .get("defaultProvider")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    defaults.model = settings
        .get("defaultModel")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let model_key = if defaults.provider.is_empty() {
        defaults.model.clone()
    } else {
        format!("{}/{}", defaults.provider, defaults.model)
    };
    defaults.reasoning = settings
        .get("modelThinkingLevels")
        .and_then(Value::as_object)
        .and_then(|levels| levels.get(&model_key))
        .and_then(Value::as_str)
        .or_else(|| settings.get("defaultThinkingLevel").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();

    let models = match read_json(&models_path) {
        Ok(value) => value,
        Err(error) => {
            defaults.warnings.push(error);
            Value::Object(Map::new())
        }
    };
    let mut providers = Vec::new();
    let mut reasoning_options: Vec<String> = Vec::new();
    let mut invalid_thinking_formats = 0usize;
    if let Some(map) = models.get("providers").and_then(Value::as_object) {
        for (provider, entry) in map {
            let mut items = Vec::new();
            if let Some(models) = entry.get("models").and_then(Value::as_array) {
                for model in models {
                    let Some(id) = model.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let name = model.get("name").and_then(Value::as_str).unwrap_or(id);
                    if model
                        .pointer("/compat/thinkingFormat")
                        .and_then(Value::as_str)
                        == Some("reasoning_effort")
                    {
                        invalid_thinking_formats += 1;
                    }
                    let mut options = Vec::new();
                    if let Some(levels) = model.get("thinkingLevelMap").and_then(Value::as_object) {
                        for (level, mapped) in levels {
                            if !mapped.is_null() {
                                options.push(level.clone());
                            }
                        }
                    }
                    if options.is_empty()
                        && model.get("reasoning").and_then(Value::as_bool) == Some(true)
                    {
                        options = REASONING_ORDER
                            .iter()
                            .map(|value| (*value).to_string())
                            .collect();
                    }
                    reasoning_options.extend(options.iter().cloned());
                    items.push(json!({
                        "id": id,
                        "name": name,
                        "reasoning": canonical_reasoning(options),
                    }));
                }
            }
            providers.push(json!({ "id": provider, "models": items }));
        }
    }
    if invalid_thinking_formats > 0 {
        defaults.warnings.push(format!(
            "{invalid_thinking_formats} 个 PI 模型使用了不支持的 compat.thinkingFormat='reasoning_effort'；点击“保存到引擎”会自动修复为 'openai'，否则 PI 不会识别这些供应商。"
        ));
    }
    let mut reasoning_options = canonical_reasoning(reasoning_options);
    if reasoning_options.is_empty() {
        reasoning_options = canonical_reasoning(
            REASONING_ORDER
                .iter()
                .map(|value| (*value).to_string())
                .collect::<Vec<_>>(),
        );
    }
    EngineSnapshot {
        defaults,
        providers,
        reasoning_options,
        notes: vec![
            "PI 会在每次启动时读取 settings.json 中的 defaultProvider/defaultModel/defaultThinkingLevel。"
                .into(),
            "RELAY 下发时显式追加 --provider/--model/--thinking；保存到引擎会同时写入 settings.json 并修复 models.json 中旧的 thinkingFormat 值。"
                .into(),
        ],
        supports_write: settings_path.exists(),
        supports_reasoning: true,
    }
}

fn pi_snapshot() -> EngineSnapshot {
    pi_read()
}

fn normalize_pi_models(path: &Path) -> Result<Option<PathBuf>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let mut models = read_json(path)?;
    let mut changed = 0usize;
    if let Some(providers) = models.get_mut("providers").and_then(Value::as_object_mut) {
        for entry in providers.values_mut() {
            if let Some(items) = entry.get_mut("models").and_then(Value::as_array_mut) {
                for model in items {
                    let Some(compat) = model.get_mut("compat").and_then(Value::as_object_mut)
                    else {
                        continue;
                    };
                    let Some(format) = compat.get_mut("thinkingFormat") else {
                        continue;
                    };
                    if format.as_str() == Some("reasoning_effort") {
                        *format = json!("openai");
                        changed += 1;
                    }
                }
            }
        }
    }
    if changed == 0 {
        return Ok(None);
    }
    let backup_path = backup(path)?;
    write_json(path, &models)?;
    Ok(Some(backup_path))
}

fn pi_write(provider: &str, model: &str, reasoning: &str) -> Result<Vec<String>, String> {
    if model.is_empty() {
        return Err("PI model cannot be empty.".into());
    }
    let dir = pi_dir().ok_or_else(|| "Cannot locate the PI agent directory.".to_string())?;
    let path = dir.join("settings.json");
    let models_path = dir.join("models.json");
    let mut notes = Vec::new();
    if let Some(backup_path) = normalize_pi_models(&models_path)? {
        notes.push(format!(
            "PI models.json 的 thinkingFormat 已修复为 openai（备份 {}）。",
            backup_path.display()
        ));
    }
    let mut settings = read_json(&path)?;
    let backup_path = backup(&path)?;
    if !provider.is_empty() {
        settings["defaultProvider"] = json!(provider);
    }
    settings["defaultModel"] = json!(model);
    let model_key = if provider.is_empty() {
        model.to_string()
    } else {
        format!("{provider}/{model}")
    };
    if let Some(levels) = settings
        .get_mut("modelThinkingLevels")
        .and_then(Value::as_object_mut)
    {
        if reasoning.is_empty() || reasoning == "default" {
            levels.remove(&model_key);
        } else {
            levels.insert(model_key, json!(reasoning));
        }
    } else if !reasoning.is_empty() && reasoning != "default" {
        settings["modelThinkingLevels"] = json!({ model_key: reasoning });
    }
    if !reasoning.is_empty() && reasoning != "default" {
        settings["defaultThinkingLevel"] = json!(reasoning);
    }
    write_json(&path, &settings)?;
    notes.push(format!(
        "PI 设置已写入 {}（备份 {}）。",
        path.display(),
        backup_path.display()
    ));
    Ok(notes)
}

// -------------------------------------------------------------------- DSH

fn dsh_home() -> Option<PathBuf> {
    std::env::var_os("DSH_HOME")
        .map(PathBuf::from)
        .or_else(|| home_dir().map(|home| home.join(".dsh")))
}

#[derive(Clone, Debug, Default)]
struct DshModel {
    id: String,
    name: String,
    reasoning: Vec<String>,
}

#[derive(Clone, Debug, Default)]
struct DshProvider {
    id: String,
    models: Vec<DshModel>,
}

fn line_indent(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

fn entry_bounds(lines: &[&str], id: &str) -> Option<(usize, usize)> {
    let start = lines.iter().position(|line| {
        let trimmed = line.trim_start();
        trimmed.starts_with("- id:") && trimmed.contains(id)
    })?;
    let indent = line_indent(lines[start]);
    let end = lines
        .iter()
        .enumerate()
        .skip(start + 1)
        .find(|(_, line)| {
            let trimmed = line.trim_start();
            line_indent(line) <= indent && (trimmed.starts_with("- ") || trimmed.starts_with("-"))
        })
        .map(|(index, _)| index)
        .unwrap_or(lines.len());
    Some((start, end))
}

fn yaml_value(line: &str) -> String {
    let Some((_, value)) = line.split_once(':') else {
        return String::new();
    };
    let value = value.split(" #").next().unwrap_or(value).trim();
    value
        .trim_matches(|ch| ch == '"' || ch == '\'')
        .trim()
        .to_string()
}

fn yaml_scalar(value: &str) -> String {
    if value.is_empty() {
        return "''".into();
    }
    if value
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || "-_./[]".contains(ch))
    {
        value.to_string()
    } else {
        format!("'{}'", value.replace('\'', "''"))
    }
}

fn parse_dsh_patch(text: &str) -> (Vec<DshProvider>, String, String, String) {
    let lines: Vec<&str> = text.lines().collect();
    let mut providers = Vec::new();
    if let Some((start, end)) = entry_bounds(&lines, "llm-pi-ai") {
        if let Some(providers_index) =
            (start..end).find(|index| lines[*index].trim() == "providers:")
        {
            let providers_indent = line_indent(lines[providers_index]);
            let mut index = providers_index + 1;
            while index < end {
                let line = lines[index];
                let indent = line_indent(line);
                if !line.trim().is_empty() && indent <= providers_indent {
                    break;
                }
                let trimmed = line.trim();
                if indent == providers_indent + 2
                    && trimmed.ends_with(':')
                    && !trimmed.starts_with('#')
                {
                    let provider_id = trimmed.trim_end_matches(':').trim().to_string();
                    let mut provider_end = index + 1;
                    while provider_end < end {
                        let candidate = lines[provider_end];
                        if !candidate.trim().is_empty() && line_indent(candidate) <= indent {
                            break;
                        }
                        provider_end += 1;
                    }
                    let mut provider = DshProvider {
                        id: provider_id,
                        models: Vec::new(),
                    };
                    let provider_lines = &lines[index..provider_end];
                    if let Some(models_index) = provider_lines
                        .iter()
                        .position(|candidate| candidate.trim() == "models:")
                    {
                        let models_index = index + models_index;
                        let models_indent = line_indent(lines[models_index]);
                        let mut model_index = models_index + 1;
                        while model_index < provider_end {
                            let model_line = lines[model_index];
                            let model_indent = line_indent(model_line);
                            if !model_line.trim().is_empty() && model_indent <= models_indent {
                                break;
                            }
                            let model_trimmed = model_line.trim();
                            if model_indent == models_indent + 2
                                && model_trimmed.starts_with("- id:")
                            {
                                let id =
                                    model_trimmed.trim_start_matches("- id:").trim().to_string();
                                let model_end = lines
                                    .iter()
                                    .enumerate()
                                    .skip(model_index + 1)
                                    .find(|(position, _)| {
                                        *position < provider_end
                                            && !lines[*position].trim().is_empty()
                                            && line_indent(lines[*position]) <= model_indent
                                    })
                                    .map(|(position, _)| position)
                                    .unwrap_or(provider_end);
                                let mut model = DshModel {
                                    id,
                                    name: String::new(),
                                    reasoning: Vec::new(),
                                };
                                for line in &lines[model_index..model_end] {
                                    let trimmed = line.trim_start();
                                    if trimmed.starts_with("name:") {
                                        model.name = yaml_value(trimmed);
                                    }
                                }
                                if let Some(reasoning_index) = (model_index..model_end)
                                    .find(|position| lines[*position].trim() == "reasoningEfforts:")
                                {
                                    let reasoning_indent = line_indent(lines[reasoning_index]);
                                    for line in &lines[reasoning_index + 1..model_end] {
                                        let trimmed = line.trim();
                                        if trimmed.is_empty() {
                                            continue;
                                        }
                                        if line_indent(line) <= reasoning_indent {
                                            break;
                                        }
                                        if let Some((key, _)) = trimmed.split_once(':') {
                                            model.reasoning.push(
                                                key.trim()
                                                    .trim_matches(|ch| ch == '"' || ch == '\'')
                                                    .to_string(),
                                            );
                                        }
                                    }
                                }
                                provider.models.push(model);
                                model_index = model_end;
                                continue;
                            }
                            model_index += 1;
                        }
                    }
                    providers.push(provider);
                    index = provider_end;
                    continue;
                }
                index += 1;
            }
        }
    }

    let mut provider = String::new();
    let mut model = String::new();
    let mut reasoning = String::new();
    if let Some((start, end)) = entry_bounds(&lines, "agent-default-model") {
        for line in &lines[start..end] {
            let trimmed = line.trim_start();
            if trimmed.starts_with("provider:") {
                provider = yaml_value(trimmed);
            } else if trimmed.starts_with("model:") {
                model = yaml_value(trimmed);
            } else if trimmed.starts_with("reasoningEffort:") {
                reasoning = yaml_value(trimmed);
            }
        }
    }
    (providers, provider, model, reasoning)
}

fn dsh_read() -> EngineSnapshot {
    let Some(home) = dsh_home() else {
        return EngineSnapshot::default();
    };
    let path = home
        .join("profiles")
        .join("headless")
        .join("cordis.patch.yml");
    let mut defaults = NativeDefaults {
        config_path: Some(path.clone()),
        config_paths: vec![path.clone()],
        ..NativeDefaults::default()
    };
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) => {
            defaults
                .warnings
                .push(format!("{}: {error}", path.display()));
            return EngineSnapshot {
                defaults,
                supports_write: false,
                ..EngineSnapshot::default()
            };
        }
    };
    let (providers, provider, model, reasoning) = parse_dsh_patch(&text);
    defaults.provider = provider;
    defaults.model = model;
    defaults.reasoning = reasoning;
    let mut reasoning_options = Vec::new();
    for provider in &providers {
        for model in &provider.models {
            reasoning_options.extend(model.reasoning.iter().cloned());
        }
    }
    let reasoning_options = canonical_reasoning(reasoning_options);
    EngineSnapshot {
        defaults,
        providers: providers
            .into_iter()
            .map(|provider| {
                json!({
                    "id": provider.id,
                    "models": provider.models.into_iter().map(|model| json!({
                        "id": model.id,
                        "name": if model.name.is_empty() { model.id.clone() } else { model.name },
                        "reasoning": model.reasoning,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect(),
        reasoning_options: if reasoning_options.is_empty() {
            canonical_reasoning(REASONING_ORDER.iter().map(|value| (*value).to_string()))
        } else {
            reasoning_options
        },
        notes: vec![
            "DSH 没有模型命令行参数；RELAY 会写入 headless profile 的 agent-default-model 配置。"
                .into(),
            "reasoningEffort 会随 agent-default-model 一起写入，下一次任务生效。".into(),
        ],
        supports_write: true,
        supports_reasoning: true,
    }
}

fn dsh_snapshot() -> EngineSnapshot {
    dsh_read()
}

fn set_yaml_key(lines: &mut Vec<String>, start: usize, end: usize, key: &str, value: &str) {
    let block_end = end.min(lines.len());
    for line in lines[start..block_end].iter_mut() {
        let trimmed = line.trim_start();
        if trimmed.starts_with(&format!("{key}:")) {
            let indent = " ".repeat(line_indent(line));
            *line = format!("{indent}{key}: {}", yaml_scalar(value));
            return;
        }
    }
    let config_index = (start..block_end).find(|index| lines[*index].trim() == "config:");
    let insert_at = config_index.map(|index| index + 1).unwrap_or(start + 1);
    let indent = config_index
        .map(|index| line_indent(&lines[index]) + 2)
        .unwrap_or(4);
    lines.insert(
        insert_at,
        format!("{}{key}: {}", " ".repeat(indent), yaml_scalar(value)),
    );
}

fn dsh_write(provider: &str, model: &str, reasoning: &str) -> Result<Vec<String>, String> {
    if provider.is_empty() || model.is_empty() {
        return Err("DSH requires both a provider and a model.".into());
    }
    let home = dsh_home().ok_or_else(|| "Cannot locate the DSH home directory.".to_string())?;
    let path = home
        .join("profiles")
        .join("headless")
        .join("cordis.patch.yml");
    let text = fs::read_to_string(&path).map_err(|error| format!("{}: {error}", path.display()))?;
    let crlf = text.contains("\r\n");
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    let (start, mut end) = {
        let borrowed: Vec<&str> = lines.iter().map(String::as_str).collect();
        entry_bounds(&borrowed, "agent-default-model")
            .ok_or_else(|| "DSH headless profile has no agent-default-model entry.".to_string())?
    };
    let backup_path = backup(&path)?;
    set_yaml_key(&mut lines, start, end, "provider", provider);
    let borrowed: Vec<&str> = lines.iter().map(String::as_str).collect();
    end = entry_bounds(&borrowed, "agent-default-model")
        .map(|(_, end)| end)
        .unwrap_or(lines.len());
    set_yaml_key(&mut lines, start, end, "model", model);
    let borrowed: Vec<&str> = lines.iter().map(String::as_str).collect();
    end = entry_bounds(&borrowed, "agent-default-model")
        .map(|(_, end)| end)
        .unwrap_or(lines.len());
    if reasoning.is_empty() || reasoning == "default" {
        let block_end = end.min(lines.len());
        if let Some(index) = (start..block_end)
            .find(|index| lines[*index].trim_start().starts_with("reasoningEffort:"))
        {
            lines.remove(index);
        }
    } else {
        set_yaml_key(&mut lines, start, end, "reasoningEffort", reasoning);
    }
    let mut output = lines.join(if crlf { "\r\n" } else { "\n" });
    if text.ends_with('\n') {
        output.push_str(if crlf { "\r\n" } else { "\n" });
    }
    fs::write(&path, output).map_err(|error| format!("{}: {error}", path.display()))?;
    Ok(vec![format!(
        "DSH headless profile 已写入 {}（备份 {}）。",
        path.display(),
        backup_path.display()
    )])
}

// ---------------------------------------------------------------- OpenCode

fn opencode_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("OPENCODE_CONFIG") {
        return Some(PathBuf::from(path));
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| home_dir().map(|home| home.join(".config")));
    base.map(|base| base.join("opencode").join("opencode.json"))
}

fn split_model(value: &str) -> (String, String) {
    let clean = value.split('#').next().unwrap_or(value);
    match clean.split_once('/') {
        Some((provider, model)) => (provider.to_string(), model.to_string()),
        None => (String::new(), clean.to_string()),
    }
}

fn run_cli(command: &str, args: &[&str]) -> Result<String, String> {
    let (sender, receiver) = mpsc::channel();
    let command = command.to_string();
    let thread_command = command.clone();
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_string()).collect();
    std::thread::spawn(move || {
        #[cfg(windows)]
        let output = {
            use std::os::windows::process::CommandExt;
            let mut process = std::process::Command::new("cmd.exe");
            crate::util::hide_console(&mut process);
            process.arg("/C");
            let mut line = format!("\"{thread_command}\"");
            for arg in &args {
                line.push(' ');
                line.push_str(arg);
            }
            process.raw_arg(line);
            process.current_dir(std::env::temp_dir());
            process.output()
        };
        #[cfg(not(windows))]
        let output = {
            let mut process = std::process::Command::new(&thread_command);
            process
                .args(&args)
                .current_dir(std::env::temp_dir())
                .output()
        };
        let _ = sender.send(output);
    });
    match receiver.recv_timeout(Duration::from_secs(8)) {
        Ok(Ok(output)) if output.status.success() => {
            Ok(String::from_utf8_lossy(&output.stdout).into())
        }
        Ok(Ok(output)) => Err(format!(
            "{} exited with {}: {}",
            command,
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        )),
        Ok(Err(error)) => Err(format!("{command}: {error}")),
        Err(_) => Err(format!("{command} did not answer within 8s")),
    }
}

fn opencode_read() -> EngineSnapshot {
    let Some(path) = opencode_path() else {
        return EngineSnapshot::default();
    };
    let mut defaults = NativeDefaults {
        config_path: Some(path.clone()),
        config_paths: vec![path.clone()],
        ..NativeDefaults::default()
    };
    let config = match read_json(&path) {
        Ok(value) => value,
        Err(error) => {
            defaults.warnings.push(error);
            return EngineSnapshot {
                defaults,
                supports_write: false,
                ..EngineSnapshot::default()
            };
        }
    };
    let model_ref = config
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let (provider, model) = split_model(&model_ref);
    defaults.provider = provider;
    defaults.model = model;
    defaults.reasoning = config
        .get("agent")
        .and_then(Value::as_object)
        .and_then(|agents| agents.get("build"))
        .and_then(|build| build.get("reasoningEffort"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    EngineSnapshot {
        defaults,
        providers: Vec::new(),
        reasoning_options: canonical_reasoning(
            REASONING_ORDER
                .iter()
                .map(|value| (*value).to_string())
                .collect::<Vec<_>>(),
        ),
        notes: vec![
            "OpenCode 的原生配置只保存默认模型；RELAY 下发时会追加 --model provider/model#reasoning。".into(),
        ],
        supports_write: true,
        supports_reasoning: true,
    }
}

fn opencode_snapshot(command: &str) -> EngineSnapshot {
    let mut snapshot = opencode_read();
    match run_cli(command, &["models"]) {
        Ok(output) => {
            let mut providers: BTreeMap<String, Vec<Value>> = BTreeMap::new();
            for line in output.lines() {
                let line = line.trim();
                if line.is_empty() || !line.contains('/') || line.chars().any(char::is_whitespace) {
                    continue;
                }
                let (provider, model) = split_model(line);
                if provider.is_empty() || model.is_empty() {
                    continue;
                }
                providers.entry(provider).or_default().push(json!({
                    "id": model,
                    "name": model,
                    "reasoning": snapshot.reasoning_options,
                }));
            }
            snapshot.providers = providers
                .into_iter()
                .map(|(id, models)| json!({ "id": id, "models": models }))
                .collect();
            snapshot
                .notes
                .push(format!("模型目录来自 `{command} models`。"));
        }
        Err(error) => snapshot.defaults.warnings.push(error),
    }
    snapshot
}

fn opencode_write(provider: &str, model: &str, reasoning: &str) -> Result<Vec<String>, String> {
    if model.is_empty() {
        return Err("OpenCode model cannot be empty.".into());
    }
    let path = opencode_path().ok_or_else(|| "Cannot locate opencode.json.".to_string())?;
    let mut config = read_json(&path)?;
    let backup_path = backup(&path)?;
    let model_ref = if provider.is_empty() {
        model.to_string()
    } else {
        format!("{provider}/{model}")
    };
    config["model"] = json!(model_ref);
    write_json(&path, &config)?;
    let mut notes = vec![format!(
        "OpenCode 默认模型已写入 {}（备份 {}）。",
        path.display(),
        backup_path.display()
    )];
    if !reasoning.is_empty() && reasoning != "default" {
        notes.push(format!(
            "推理强度 {reasoning} 将在 RELAY 下发时通过 --model {model_ref}#{reasoning} 应用；OpenCode 原生配置没有等价的全局键。"
        ));
    }
    Ok(notes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dsh_patch_providers_and_defaults() {
        let text = r#"
- id: llm-pi-ai
  config:
    providers:
      magpie:
        models:
          - id: workbuddy/deepseek-v4.1-flash
            name: DeepSeek Flash
            reasoningEfforts:
              low: low
              high: high
          - id: auto/kimi
            name: Kimi
      second:
        models: []
- id: agent-default-model
  config:
    provider: magpie
    model: "workbuddy/deepseek-v4.1-flash"
    reasoningEffort: high
"#;
        let (providers, provider, model, reasoning) = parse_dsh_patch(text);
        assert_eq!(provider, "magpie");
        assert_eq!(model, "workbuddy/deepseek-v4.1-flash");
        assert_eq!(reasoning, "high");
        assert_eq!(providers.len(), 2);
        assert_eq!(providers[0].models.len(), 2);
        assert_eq!(providers[0].models[0].name, "DeepSeek Flash");
        assert_eq!(providers[0].models[0].reasoning, vec!["low", "high"]);
    }

    #[test]
    fn splits_opencode_provider_model_and_variant() {
        assert_eq!(
            split_model("magpie/workbuddy/hy4std#high"),
            ("magpie".into(), "workbuddy/hy4std".into())
        );
        assert_eq!(
            split_model("openai/gpt-5.4"),
            ("openai".into(), "gpt-5.4".into())
        );
    }

    #[test]
    fn canonical_reasoning_keeps_known_order() {
        assert_eq!(
            canonical_reasoning(vec!["max".into(), "off".into(), "high".into()]),
            vec!["off", "high", "max"]
        );
    }
}
