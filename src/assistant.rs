//! The assistant's settings and where a command goes.
//!
//! The browser does the listening (the overlay, `ui/src/voice/`): it spots the
//! wake word through the network's Whisper model, records the command and
//! transcribes it. This file keeps the settings (`<plugin dir>/settings.json`)
//! and delivers a command to a plugin of this machine through the node's
//! `host_api`:
//!
//! - `chat`: the POM Chat, asked from the browser (host SDK 12 `chat.ask`),
//!   whose reply is spoken; nothing is sent from here;
//! - `harness`: a new agent of the Harness plugin, `harness.start_agent
//!   {kind, task}` (`POST /tools/call`);
//! - `plugin`: an event to another plugin, `plugin.message {type:
//!   "jarvis.command", payload}` (`POST /message`);
//! - `tool`: one of another plugin's MCP tools, the text in the argument the
//!   settings picked (`POST /tools/call`).
//!
//! The first start reads the Whisper plugin's `voice.json` once (where the
//! voice commands lived before), so the wake words and the personal
//! enrollment carry over. Nothing here records or keeps audio.

use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use crate::context::HostApi;

const FILE: &str = "settings.json";
/// Where the Whisper plugin kept the voice commands: `<its directory>/voice.json`,
/// beside this plugin's directory.
const WHISPER_DIR: &str = "whisper";
const WHISPER_FILE: &str = "voice.json";
const MAX_WORDS: usize = 8;
const MAX_VARIANTS: usize = 32;
const MAX_TEXT: usize = 16_000;
const MAX_ROUTINES: usize = 32;
const MAX_STEPS: usize = 8;
/// A tool call may take up to 10 s on the node; a little more here.
const CALL_TIMEOUT: Duration = Duration::from_secs(12);
/// The type of the event a `plugin` target receives.
pub const COMMAND_EVENT: &str = "jarvis.command";
/// The type of the event any plugin sends to make the assistant speak.
pub const SAY_EVENT: &str = "jarvis.say";
/// The Harness plugin's code and the tool that starts an agent.
pub const HARNESS: &str = "harness";
const HARNESS_TOOL: &str = "start_agent";
/// Deliveries the screen may still ask about.
const KEPT_DELIVERIES: usize = 16;

fn clean_words(value: &Value, max: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for word in value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let word: String = word
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(48)
            .collect();
        if !word.is_empty() && !out.iter().any(|kept| kept.eq_ignore_ascii_case(&word)) {
            out.push(word);
        }
        if out.len() >= max {
            break;
        }
    }
    out
}

fn slug(value: &Value, max: usize) -> String {
    value
        .as_str()
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '@'))
        .take(max)
        .collect()
}

fn text(value: &Value, max: usize) -> String {
    value
        .as_str()
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .take(max)
        .collect()
}

/// A target, validated: what is invalid falls back to the Chat.
fn sanitize_target(target: &Value) -> Value {
    let kind = target["kind"]
        .as_str()
        .filter(|kind| matches!(*kind, "chat" | "harness" | "plugin" | "tool"))
        .unwrap_or("chat");
    let agent = slug(&target["agent"], 32);
    json!({
        "kind": kind,
        "code": slug(&target["code"], 64),
        "tool": slug(&target["tool"], 48),
        "argument": slug(&target["argument"], 64),
        "agent": if agent.is_empty() { "pi".to_owned() } else { agent },
        "chat_model": text(&target["chat_model"], 128),
    })
}

/// The routines: a spoken phrase ("bom dia") that runs a list of steps, each
/// a text sent to a target of its own, instead of the default target.
fn sanitize_routines(value: &Value) -> Vec<Value> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .take(MAX_ROUTINES)
        .map(|routine| {
            let steps: Vec<Value> = routine["steps"]
                .as_array()
                .into_iter()
                .flatten()
                .take(MAX_STEPS)
                .map(|step| json!({"target": sanitize_target(&step["target"]), "text": text(&step["text"], 4000)}))
                .collect();
            json!({
                "id": slug(&routine["id"], 40),
                "name": text(&routine["name"], 80),
                "enabled": routine["enabled"].as_bool().unwrap_or(true),
                "phrases": clean_words(&routine["phrases"], MAX_WORDS),
                "reply": text(&routine["reply"], 400),
                "steps": steps,
            })
        })
        .filter(|routine| routine["phrases"].as_array().is_some_and(|p| !p.is_empty()))
        .collect()
}

/// The settings, validated: what is invalid falls back to the default.
pub fn sanitize(value: &Value) -> Value {
    json!({
        "enabled": value["enabled"].as_bool().unwrap_or(true),
        "wake_words": clean_words(&value["wake_words"], MAX_WORDS),
        "variants": clean_words(&value["variants"], MAX_VARIANTS),
        "model": text(&value["model"], 64),
        "language": slug(&value["language"], 8),
        "silence_ms": value["silence_ms"].as_u64().unwrap_or(1200).clamp(400, 5000),
        "max_seconds": value["max_seconds"].as_u64().unwrap_or(20).clamp(3, 120),
        "sensitivity": value["sensitivity"].as_f64().unwrap_or(0.5).clamp(0.0, 1.0),
        "speak": value["speak"].as_bool().unwrap_or(true),
        "voice": text(&value["voice"], 128),
        "rate": value["rate"].as_f64().unwrap_or(1.0).clamp(0.5, 2.0),
        // Short spoken replies: the screen sends an instruction with each
        // Chat turn; `instructions` replaces the default one when set.
        "brief": value["brief"].as_bool().unwrap_or(true),
        "instructions": text(&value["instructions"], 1000),
        // After a reply it keeps listening without the wake word this long
        // (seconds; 0 turns the conversation off).
        "follow_up_s": value["follow_up_s"].as_u64().unwrap_or(8).min(60),
        // Experimental full-duplex loop. It remains opt-in and is driven by the browser.
        "microturn_enabled": value["microturn_enabled"].as_bool().unwrap_or(false),
        "microturn_tick_s": value["microturn_tick_s"].as_f64().unwrap_or(0.6).clamp(0.2, 3.0),
        "microturn_listen_threshold": value["microturn_listen_threshold"].as_f64().unwrap_or(0.30).clamp(0.0, 1.0),
        "microturn_max_words": value["microturn_max_words"].as_u64().unwrap_or(3).clamp(1, 12),
        "target": sanitize_target(&value["target"]),
        "routines": sanitize_routines(&value["routines"]),
    })
}

/// The Whisper plugin's voice settings, in this plugin's shape: its Chat
/// target with an `@harness` prefix becomes the Harness target.
fn migrate(whisper: &Value) -> Value {
    let mut value = whisper.clone();
    let target = &whisper["target"];
    if target["kind"] == "chat" && target["prefix"] == "@harness" {
        value["target"] = json!({"kind": "harness"});
    }
    sanitize(&value)
}

pub fn load(base: &Path) -> Value {
    if let Ok(raw) = std::fs::read_to_string(base.join(FILE)) {
        return sanitize(&serde_json::from_str(&raw).unwrap_or(Value::Null));
    }
    // `base` may not exist yet on the first start: never resolve `..` through it.
    let whisper = base
        .parent()
        .map(|parent| parent.join(WHISPER_DIR).join(WHISPER_FILE));
    match whisper.map(std::fs::read_to_string) {
        Some(Ok(raw)) => migrate(&serde_json::from_str(&raw).unwrap_or(Value::Null)),
        _ => sanitize(&Value::Null),
    }
}

pub fn save(base: &Path, value: &Value) -> Result<Value, String> {
    let clean = sanitize(value);
    std::fs::create_dir_all(base).map_err(|e| format!("{}: {e}", base.display()))?;
    let path: PathBuf = base.join(FILE);
    let text = serde_json::to_string_pretty(&clean).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(clean)
}

/// A call to the node's `host_api`, over loopback.
fn host_call(
    api: &HostApi,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, String> {
    let rest = api.base_url.split("://").nth(1).ok_or("bad host_api URL")?;
    let (authority, prefix) = rest
        .split_once('/')
        .map(|(a, p)| (a, format!("/{p}")))
        .unwrap_or((rest, String::new()));
    let port: u16 = authority
        .rsplit(':')
        .next()
        .and_then(|p| p.parse().ok())
        .ok_or("bad host_api port")?;
    let bytes = body.map(|b| serde_json::to_vec(b).unwrap_or_default());
    let mut headers = vec![("x-pom-plugin-host-token", api.token.as_str())];
    if bytes.is_some() {
        headers.push(("content-type", "application/json"));
    }
    let response = crate::http::request(
        method,
        port,
        &format!("{prefix}{path}"),
        &headers,
        bytes.as_deref(),
        CALL_TIMEOUT,
    )
    .map_err(|e| format!("the node did not answer: {e}"))?;
    let status = response.status;
    let mut body = Vec::new();
    std::io::Read::read_to_end(&mut std::io::Read::take(response.body, 4 << 20), &mut body)
        .map_err(|e| e.to_string())?;
    let value: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    if status >= 300 {
        return Err(value["error"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("the node answered {status}")));
    }
    Ok(value)
}

/// The plugins of this machine a command may go to, with their MCP tools.
pub fn targets(api: Option<&HostApi>) -> Value {
    let Some(api) = api else {
        return json!({"plugins": [], "error": "no node around this plugin"});
    };
    let plugins = host_call(api, "GET", "/plugins", None).unwrap_or(Value::Null);
    let tools = host_call(api, "GET", "/tools", None).unwrap_or(Value::Null);
    let list: Vec<Value> = plugins["plugins"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["code"] != crate::PLUGIN_CODE)
        .map(|p| {
            let code = p["code"].as_str().unwrap_or_default();
            let group = tools["groups"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|g| g["code"] == code);
            let tools: Vec<Value> = group
                .and_then(|g| g["tools"].as_array())
                .into_iter()
                .flatten()
                .map(|t| json!({"name": t["name"], "description": t["description"], "arguments": text_arguments(&t["input_schema"])}))
                .collect();
            json!({"code": code, "running": p["running"], "tools": tools})
        })
        .collect();
    let harness = list.iter().any(|p| p["code"] == HARNESS);
    json!({"plugins": list, "harness": harness, "event_type": COMMAND_EVENT, "say_event": SAY_EVENT})
}

/// The string arguments of a tool's input schema, required ones first.
pub fn text_arguments(schema: &Value) -> Vec<String> {
    let required: Vec<&str> = schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let mut names: Vec<(bool, String)> = schema["properties"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, p)| p["type"] == "string")
        .map(|(name, _)| (!required.contains(&name.as_str()), name.clone()))
        .collect();
    names.sort();
    names.into_iter().map(|(_, name)| name).collect()
}

/// What one delivery sends: `(path, body)` on `host_api`.
pub fn delivery(config: &Value, command: &Value) -> Result<(&'static str, Value), String> {
    let text: String = command["text"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(MAX_TEXT)
        .collect();
    if text.trim().is_empty() {
        return Err("the command is empty".into());
    }
    // A routine's step names its own target; a plain command takes the default.
    let own;
    let target = if command["target"].is_object() {
        own = sanitize_target(&command["target"]);
        &own
    } else {
        &config["target"]
    };
    let code = target["code"].as_str().unwrap_or_default();
    let tool = target["tool"].as_str().unwrap_or_default();
    match target["kind"].as_str() {
        Some("harness") => Ok((
            "/tools/call",
            json!({
                "name": format!("{HARNESS}.{HARNESS_TOOL}"),
                "arguments": {"kind": target["agent"].as_str().unwrap_or("pi"), "task": text},
            }),
        )),
        Some("plugin") if !code.is_empty() => Ok((
            "/message",
            json!({"target": code, "type": COMMAND_EVENT, "payload": {
                "text": text,
                "wake_word": command["wake_word"],
                "language": command["language"],
                "at": command["at"],
            }}),
        )),
        Some("tool") if !code.is_empty() && !tool.is_empty() => {
            let argument = target["argument"]
                .as_str()
                .filter(|a| !a.is_empty())
                .unwrap_or("text");
            let mut arguments = serde_json::Map::new();
            arguments.insert(argument.to_owned(), Value::String(text));
            Ok((
                "/tools/call",
                json!({"name": format!("{code}.{tool}"), "arguments": arguments}),
            ))
        }
        Some("chat") => Err("the Chat is asked from the browser (chat.ask)".into()),
        _ => Err("no target chosen for the command".into()),
    }
}

/// The text of a tool's result: what the assistant may say about it.
fn result_text(reply: &Value) -> String {
    reply["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
        .chars()
        .take(2000)
        .collect()
}

/// The outcome of each recent delivery, by id, for the overlay to read.
#[derive(Default, Clone)]
pub struct Deliveries {
    recent: Arc<Mutex<VecDeque<(u64, Value)>>>,
    next: Arc<Mutex<u64>>,
}

impl Deliveries {
    pub fn get(&self, id: u64) -> Value {
        self.recent
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .find(|(kept, _)| *kept == id)
            .map(|(_, outcome)| outcome.clone())
            .unwrap_or_else(|| json!({"state": "unknown"}))
    }

    fn put(recent: &Mutex<VecDeque<(u64, Value)>>, id: u64, outcome: Value) {
        let mut recent = recent.lock().unwrap_or_else(PoisonError::into_inner);
        recent.retain(|(kept, _)| *kept != id);
        recent.push_front((id, outcome));
        recent.truncate(KEPT_DELIVERIES);
    }

    /// Sends on a thread of its own (a tool call may take seconds; an RPC
    /// must answer at once) and answers the id to ask about.
    pub fn send(
        &self,
        api: Option<HostApi>,
        config: &Value,
        command: &Value,
    ) -> Result<u64, String> {
        let api = api.ok_or("no node around this plugin")?;
        let (path, body) = delivery(config, command)?;
        let id = {
            let mut next = self.next.lock().unwrap_or_else(PoisonError::into_inner);
            *next += 1;
            *next
        };
        let recent = Arc::clone(&self.recent);
        let target = if command["target"].is_object() {
            sanitize_target(&command["target"])
        } else {
            config["target"].clone()
        };
        Self::put(&recent, id, json!({"state": "sending", "target": target}));
        std::thread::Builder::new()
            .name(format!("pom-plugin-{}-deliver", crate::PLUGIN_CODE))
            .spawn(move || {
                let outcome = match host_call(&api, "POST", path, Some(&body)) {
                    Ok(reply) if reply["is_error"] == true => {
                        json!({"state": "error", "target": target, "error": result_text(&reply)})
                    }
                    Ok(reply) => {
                        json!({"state": "sent", "target": target, "result": result_text(&reply)})
                    }
                    Err(error) => json!({"state": "error", "target": target, "error": error}),
                };
                Self::put(&recent, id, outcome);
            })
            .map_err(|e| e.to_string())?;
        Ok(id)
    }
}

/// How many items a `list_*` tool's result holds: a JSON array, or the one
/// array of a JSON object (`{"agents": [...]}`), else the non-empty lines.
pub fn count_items(result: &str) -> Option<u64> {
    let trimmed = result.trim();
    if trimmed.is_empty() {
        return Some(0);
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Array(items)) => Some(items.len() as u64),
        Ok(Value::Object(map)) => {
            let arrays: Vec<&Vec<Value>> = map.values().filter_map(Value::as_array).collect();
            (arrays.len() == 1).then(|| arrays[0].len() as u64)
        }
        Ok(_) => None,
        Err(_) => Some(trimmed.lines().filter(|l| !l.trim().is_empty()).count() as u64),
    }
}

/// The counters of the home screen: for each plugin of this machine with a
/// `list_*` MCP tool (the Harness's `list_agents`, OpenMausBot's
/// `list_bots`), how many items it lists. Refreshed on a thread (tool calls
/// take seconds, an RPC answers at once); the screen reads the last one.
#[derive(Default, Clone)]
pub struct Overview {
    last: Arc<Mutex<Value>>,
    busy: Arc<Mutex<bool>>,
}

/// Which `list_*` tool counts a plugin, the first one found in this order.
const COUNTED: &[&str] = &[
    "list_agents",
    "list_bots",
    "list_sessions",
    "list_models",
    "list_rooms",
];

impl Overview {
    pub fn read(&self, api: Option<HostApi>) -> Value {
        let last = self
            .last
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        if let Some(api) = api {
            let mut busy = self.busy.lock().unwrap_or_else(PoisonError::into_inner);
            if !*busy {
                *busy = true;
                let (store, flag) = (Arc::clone(&self.last), Arc::clone(&self.busy));
                let spawned = std::thread::Builder::new()
                    .name(format!("pom-plugin-{}-overview", crate::PLUGIN_CODE))
                    .spawn(move || {
                        let value = Self::collect(&api);
                        *store.lock().unwrap_or_else(PoisonError::into_inner) = value;
                        *flag.lock().unwrap_or_else(PoisonError::into_inner) = false;
                    });
                if spawned.is_err() {
                    *busy = false;
                }
            }
        }
        if last.is_null() {
            json!({"counters": [], "loading": true})
        } else {
            last
        }
    }

    fn collect(api: &HostApi) -> Value {
        let plugins = host_call(api, "GET", "/plugins", None).unwrap_or(Value::Null);
        let tools = host_call(api, "GET", "/tools", None).unwrap_or(Value::Null);
        let mut counters = Vec::new();
        for (code, tool) in counted_tools(&plugins, &tools) {
            let what = tool.trim_start_matches("list_");
            let reply = host_call(
                api,
                "POST",
                "/tools/call",
                Some(&json!({"name": format!("{code}.{tool}"), "arguments": {}})),
            );
            let count = match &reply {
                Ok(reply) if reply["is_error"] != true => count_items(&result_text_full(reply)),
                _ => None,
            };
            counters.push(json!({"code": code, "what": what, "count": count}));
        }
        let installed = plugins["plugins"].as_array().map(Vec::len).unwrap_or(0);
        let running = plugins["plugins"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| p["running"] == true)
            .count();
        json!({"counters": counters, "plugins": installed, "running": running, "at": now_seconds()})
    }
}

/// The `(plugin, list tool)` pairs the home screen counts: each plugin with a
/// `COUNTED` tool that is **running**. A tool call opens a stopped on-demand
/// plugin (and one the operator closed), so a plugin that is not running is
/// never asked: the counters must not reopen what the operator closed. With
/// no plugin list, nothing is asked.
fn counted_tools(plugins: &Value, tools: &Value) -> Vec<(String, &'static str)> {
    let running: Vec<&str> = plugins["plugins"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["running"] == true)
        .filter_map(|p| p["code"].as_str())
        .collect();
    let mut pairs = Vec::new();
    for group in tools["groups"].as_array().into_iter().flatten() {
        let code = group["code"].as_str().unwrap_or_default();
        if code.is_empty() || code == crate::PLUGIN_CODE || !running.contains(&code) {
            continue;
        }
        let names: Vec<&str> = group["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|t| t["name"].as_str())
            .collect();
        if let Some(tool) = COUNTED.iter().find(|wanted| names.contains(wanted)) {
            pairs.push((code.to_owned(), *tool));
        }
    }
    pairs
}

fn now_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// The whole text of a tool's result, for counting (not cut like `result_text`).
fn result_text_full(reply: &Value) -> String {
    reply["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pom-jarvis-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn settings_are_bounded_and_invalid_values_fall_back() {
        let clean = sanitize(&json!({
            "wake_words": ["Jarvis", "jarvis", " ", "Alexa\n"], "variants": ["Jarbas"],
            "silence_ms": 1, "max_seconds": 999, "rate": 9.0,
            "target": {"kind": "evil", "code": "har ness;"}
        }));
        assert_eq!(clean["wake_words"], json!(["Jarvis", "Alexa"]));
        assert_eq!(clean["silence_ms"], 400);
        assert_eq!(clean["max_seconds"], 120);
        assert_eq!(clean["rate"], 2.0);
        assert_eq!(clean["brief"], true);
        assert_eq!(clean["follow_up_s"], 8);
        assert_eq!(clean["microturn_enabled"], false);
        assert_eq!(clean["microturn_tick_s"], 0.6);
        assert_eq!(clean["microturn_listen_threshold"], 0.30);
        assert_eq!(clean["microturn_max_words"], 3);
        let custom = sanitize(
            &json!({"brief": false, "instructions": "Fale como um pirata.", "follow_up_s": 999}),
        );
        assert_eq!(custom["brief"], false);
        assert_eq!(custom["instructions"], "Fale como um pirata.");
        assert_eq!(custom["follow_up_s"], 60);
        let microturn = sanitize(&json!({
            "microturn_enabled": true,
            "microturn_model": "qwen-test",
            "microturn_tick_s": 0.01,
            "microturn_listen_threshold": 1.4,
            "microturn_max_words": 99
        }));
        assert_eq!(microturn["microturn_enabled"], true);
        assert!(microturn.get("microturn_model").is_none());
        assert_eq!(microturn["microturn_tick_s"], 0.2);
        assert_eq!(microturn["microturn_listen_threshold"], 1.0);
        assert_eq!(microturn["microturn_max_words"], 12);
        assert_eq!(clean["target"]["kind"], "chat");
        assert_eq!(clean["target"]["code"], "harness");
        let empty = sanitize(&Value::Null);
        assert_eq!(empty["enabled"], true);
        assert_eq!(empty["speak"], true);
        assert_eq!(empty["target"]["agent"], "pi");
    }

    #[test]
    fn settings_round_trip_on_disk() {
        let dir = temp_dir("round-trip");
        save(
            &dir,
            &json!({"wake_words": ["Jarvis"], "microturn_model": "old-basalt-model", "target": {"kind": "harness", "agent": "claude"}}),
        )
        .unwrap();
        let loaded = load(&dir);
        assert_eq!(loaded["wake_words"], json!(["Jarvis"]));
        assert_eq!(loaded["target"]["kind"], "harness");
        assert_eq!(loaded["target"]["agent"], "claude");
        assert!(loaded.get("microturn_model").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_first_start_takes_the_whisper_plugins_voice_settings() {
        let root = temp_dir("migrate");
        let whisper = root.join("whisper");
        let own = root.join("jarvis");
        std::fs::create_dir_all(&whisper).unwrap();
        std::fs::write(
            whisper.join("voice.json"),
            json!({"wake_words": ["Jarvis"], "variants": ["jarbas"], "model": "whisper-small",
                "target": {"kind": "chat", "prefix": "@harness"}})
            .to_string(),
        )
        .unwrap();
        let loaded = load(&own);
        assert_eq!(loaded["variants"], json!(["jarbas"]));
        assert_eq!(loaded["model"], "whisper-small");
        assert_eq!(loaded["target"]["kind"], "harness");
        // once saved, its own file wins
        save(&own, &json!({"wake_words": ["Sexta"]})).unwrap();
        assert_eq!(load(&own)["wake_words"], json!(["Sexta"]));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_command_becomes_an_agent_an_event_or_a_tool_call() {
        let command = json!({"text": "fix the build", "wake_word": "Jarvis", "language": "en"});
        let harness = sanitize(&json!({"target": {"kind": "harness", "agent": "claude"}}));
        let (path, body) = delivery(&harness, &command).unwrap();
        assert_eq!(path, "/tools/call");
        assert_eq!(body["name"], "harness.start_agent");
        assert_eq!(
            body["arguments"],
            json!({"kind": "claude", "task": "fix the build"})
        );
        let event = sanitize(&json!({"target": {"kind": "plugin", "code": "openmausbot"}}));
        let (path, body) = delivery(&event, &command).unwrap();
        assert_eq!(path, "/message");
        assert_eq!(body["type"], COMMAND_EVENT);
        assert_eq!(body["payload"]["text"], "fix the build");
        let tool = sanitize(
            &json!({"target": {"kind": "tool", "code": "openmausbot", "tool": "send_message", "argument": "message"}}),
        );
        let (_, body) = delivery(&tool, &command).unwrap();
        assert_eq!(body["name"], "openmausbot.send_message");
        assert_eq!(body["arguments"]["message"], "fix the build");
        assert!(delivery(&event, &json!({"text": "  "})).is_err());
        assert!(delivery(&sanitize(&Value::Null), &command).is_err());
    }

    #[test]
    fn a_routine_step_goes_to_its_own_target() {
        let config = sanitize(&json!({
            "target": {"kind": "chat"},
            "routines": [
                {"id": "morning", "name": "Bom dia", "phrases": ["bom dia"], "steps": [
                    {"target": {"kind": "tool", "code": "openmausbot", "tool": "send_message", "argument": "message"}, "text": "Resumo do dia"},
                    {"target": {"kind": "harness", "agent": "pi"}, "text": "Verifique os builds"}
                ]},
                {"name": "no phrase", "steps": []}
            ]
        }));
        let routines = config["routines"].as_array().unwrap();
        assert_eq!(routines.len(), 1);
        let step = &routines[0]["steps"][0];
        let command = json!({"text": step["text"], "target": step["target"]});
        let (path, body) = delivery(&config, &command).unwrap();
        assert_eq!(path, "/tools/call");
        assert_eq!(body["name"], "openmausbot.send_message");
        assert_eq!(body["arguments"]["message"], "Resumo do dia");
        let step = &routines[0]["steps"][1];
        let (_, body) = delivery(
            &config,
            &json!({"text": step["text"], "target": step["target"]}),
        )
        .unwrap();
        assert_eq!(
            body["arguments"],
            json!({"kind": "pi", "task": "Verifique os builds"})
        );
    }

    #[test]
    fn the_counters_never_open_a_stopped_plugin() {
        let plugins = json!({"plugins": [
            {"code": "harness", "running": true},
            {"code": "deepseek_harness", "running": false},
            {"code": "openmausbot", "running": true}
        ]});
        let tools = json!({"groups": [
            {"code": "harness", "tools": [{"name": "start_agent"}, {"name": "list_agents"}]},
            {"code": "deepseek_harness", "tools": [{"name": "list_agents"}]},
            {"code": "openmausbot", "tools": [{"name": "list_sessions"}, {"name": "list_bots"}]},
            {"code": "jarvis", "tools": [{"name": "list_agents"}]}
        ]});
        assert_eq!(
            counted_tools(&plugins, &tools),
            vec![
                ("harness".to_owned(), "list_agents"),
                ("openmausbot".to_owned(), "list_bots")
            ]
        );
        assert!(counted_tools(&Value::Null, &tools).is_empty());
    }

    #[test]
    fn a_list_result_is_counted() {
        assert_eq!(
            count_items(r#"{"agents":[{"id":"pi-1"},{"id":"pi-2"}]}"#),
            Some(2)
        );
        assert_eq!(count_items("[1,2,3]"), Some(3));
        assert_eq!(count_items("bot-a\nbot-b\n\n"), Some(2));
        assert_eq!(count_items(""), Some(0));
        assert_eq!(count_items(r#"{"a":[],"b":[]}"#), None);
    }

    #[test]
    fn a_tool_result_is_read_as_text() {
        let reply = json!({"content": [{"type": "text", "text": "{\"id\":\"pi-1\"}"}]});
        assert_eq!(result_text(&reply), "{\"id\":\"pi-1\"}");
    }

    #[test]
    fn the_text_arguments_of_a_schema_put_required_first() {
        let schema = json!({"type": "object", "required": ["message"],
            "properties": {"agent": {"type": "string"}, "message": {"type": "string"}, "n": {"type": "integer"}}});
        assert_eq!(text_arguments(&schema), vec!["message", "agent"]);
    }

    #[test]
    fn an_unknown_delivery_says_so() {
        assert_eq!(Deliveries::default().get(7)["state"], "unknown");
    }
}
