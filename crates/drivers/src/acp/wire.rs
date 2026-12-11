//! The subset of ACP v1 (https://agentclientprotocol.com) that CrossAgents speaks, as client.
//! Unknown fields are ignored so newer agents keep working.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL_VERSION: u16 = 1;

pub mod method {
    pub const INITIALIZE: &str = "initialize";
    pub const SESSION_NEW: &str = "session/new";
    pub const SESSION_RESUME: &str = "session/resume";
    pub const SESSION_CLOSE: &str = "session/close";
    pub const SESSION_SET_MODE: &str = "session/set_mode";
    pub const SESSION_SET_CONFIG_OPTION: &str = "session/set_config_option";
    pub const SESSION_PROMPT: &str = "session/prompt";
    pub const SESSION_CANCEL: &str = "session/cancel";
    pub const SESSION_UPDATE: &str = "session/update";
    pub const SESSION_REQUEST_PERMISSION: &str = "session/request_permission";
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Implementation {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSystemCapabilities {
    pub read_text_file: bool,
    pub write_text_file: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientCapabilities {
    pub fs: FileSystemCapabilities,
    pub terminal: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeRequest {
    pub protocol_version: u16,
    pub client_capabilities: ClientCapabilities,
    pub client_info: Implementation,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCapabilities {
    #[serde(default)]
    pub http: bool,
    #[serde(default)]
    pub sse: bool,
}

/// The prompt content kinds an agent says it takes (`agentCapabilities.promptCapabilities`
/// at `initialize`). All default to false, as in the protocol: an agent that says nothing
/// takes text only.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptCapabilities {
    #[serde(default)]
    pub image: bool,
    #[serde(default)]
    pub audio: bool,
    #[serde(default)]
    pub embedded_context: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    #[serde(default)]
    pub load_session: bool,
    #[serde(default)]
    pub mcp_capabilities: McpCapabilities,
    #[serde(default)]
    pub prompt_capabilities: PromptCapabilities,
    #[serde(default)]
    pub session_capabilities: SessionCapabilities,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SessionCapabilities {
    pub resume: Option<Value>,
    pub close: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResponse {
    pub protocol_version: u16,
    #[serde(default)]
    pub agent_capabilities: AgentCapabilities,
    #[serde(default)]
    pub agent_info: Option<Implementation>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<Value>,
}

impl InitializeResponse {
    /// Extracts `_meta.modelState` when the agent advertises model metadata at `initialize`.
    pub fn model_state(&self) -> Option<ModelState> {
        let raw = self.meta.as_ref()?.get("modelState")?;
        serde_json::from_value(raw.clone()).ok()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelState {
    #[serde(default)]
    pub current_model_id: Option<String>,
    #[serde(default)]
    pub available_models: Vec<AvailableModel>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableModel {
    #[serde(default, alias = "id")]
    pub model_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub total_context_tokens: Option<u64>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<Value>,
}

impl AvailableModel {
    /// Best-known context window size (in tokens) reported for this model, if any.
    pub fn context_window(&self) -> Option<u64> {
        if let Some(n) = self.total_context_tokens.filter(|&n| n > 0) {
            return Some(n);
        }
        if let Some(n) = self.context_window.filter(|&n| n > 0) {
            return Some(n);
        }
        let meta = self.meta.as_ref()?;
        for key in [
            "totalContextTokens",
            "contextWindow",
            "context_window",
            "maxContextTokens",
            "max_context_tokens",
        ] {
            if let Some(n) = meta.get(key).and_then(Value::as_u64).filter(|&n| n > 0) {
                return Some(n);
            }
        }
        meta.get("contextWindows")
            .and_then(Value::as_array)
            .and_then(|arr| arr.iter().filter_map(Value::as_u64).find(|&n| n > 0))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvVariable {
    pub name: String,
    pub value: String,
}

/// Stdio MCP server (the variant without a `type` tag).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerStdio {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<EnvVariable>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSessionRequest {
    pub cwd: String,
    pub mcp_servers: Vec<McpServerStdio>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeSessionRequest {
    pub session_id: String,
    #[serde(flatten)]
    pub session: NewSessionRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMode {
    pub id: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModeState {
    pub current_mode_id: String,
    #[serde(default)]
    pub available_modes: Vec<SessionMode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSessionResponse {
    pub session_id: String,
    #[serde(default)]
    pub modes: Option<SessionModeState>,
    #[serde(default)]
    pub models: Option<ModelState>,
    /// Kept loose: see [`find_select_option`].
    #[serde(default)]
    pub config_options: Option<Vec<Value>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeSessionResponse {
    #[serde(default)]
    pub modes: Option<SessionModeState>,
    #[serde(default)]
    pub models: Option<ModelState>,
    #[serde(default)]
    pub config_options: Option<Vec<Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionModeRequest {
    pub session_id: String,
    pub mode_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionConfigOptionRequest {
    pub session_id: String,
    pub config_id: String,
    pub value: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionConfigOptionResponse {
    #[serde(default)]
    pub config_options: Option<Vec<Value>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentBlock {
    Text {
        text: String,
    },
    Image {
        /// The bytes, base64 (standard alphabet, padded).
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptRequest {
    pub session_id: String,
    pub prompt: Vec<ContentBlock>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptUsage {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub cached_read_tokens: u64,
    #[serde(default, alias = "cacheCreationTokens")]
    pub cached_write_tokens: u64,
    #[serde(default)]
    pub reasoning_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptResponse {
    pub stop_reason: String,
    #[serde(default)]
    pub usage: Option<PromptUsage>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<PromptMeta>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptMeta {
    #[serde(default)]
    pub usage: Option<PromptUsage>,
    #[serde(default)]
    pub request_id: Option<String>,
    /// Current context window occupancy (tokens in active prompt/history) after the turn.
    #[serde(default)]
    pub total_tokens: Option<u64>,
    /// Concrete model id that served the turn (useful when `auto-smart` routes dynamically).
    #[serde(default)]
    pub model_id: Option<String>,
}

impl PromptResponse {
    pub fn usage(&self) -> Option<&PromptUsage> {
        self.usage
            .as_ref()
            .or_else(|| self.meta.as_ref()?.usage.as_ref())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelNotification {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionNotification {
    pub session_id: String,
    /// Parsed by `sessionUpdate` in the session handler; unknown kinds are skipped.
    pub update: Value,
    #[serde(default, rename = "_meta")]
    pub meta: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    #[serde(default)]
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestPermissionRequest {
    pub session_id: String,
    #[serde(default)]
    pub tool_call: Value,
    pub options: Vec<PermissionOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum PermissionOutcome {
    Cancelled,
    Selected {
        #[serde(rename = "optionId")]
        option_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestPermissionResponse {
    pub outcome: PermissionOutcome,
}

/// A selectable value of a session config option.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectValue {
    pub value: String,
    pub name: String,
}

/// A `select` config option (e.g. the model picker).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectOption {
    pub id: String,
    pub current: String,
    pub values: Vec<SelectValue>,
}

/// Finds the first `select` option matching `pred(id, category)`, flattening grouped values.
pub fn find_select_option(
    options: &[Value],
    pred: impl Fn(&str, Option<&str>) -> bool,
) -> Option<SelectOption> {
    options.iter().find_map(|opt| {
        let id = opt.get("id")?.as_str()?;
        let category = opt.get("category").and_then(Value::as_str);
        if opt.get("type").and_then(Value::as_str) != Some("select") || !pred(id, category) {
            return None;
        }
        let mut values = Vec::new();
        for item in opt.get("options")?.as_array()? {
            match item.get("options").and_then(Value::as_array) {
                Some(group) => values.extend(group.iter().filter_map(select_value)),
                None => values.extend(select_value(item)),
            }
        }
        Some(SelectOption {
            id: id.to_owned(),
            current: opt
                .get("currentValue")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            values,
        })
    })
}

fn select_value(item: &Value) -> Option<SelectValue> {
    let value = item.get("value")?.as_str()?.to_owned();
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(&value)
        .to_owned();
    Some(SelectValue { value, name })
}

/// Splits a trailing reasoning-effort suffix (`-low`, `-medium`, `-high`, `-xhigh`, `-max`)
/// from a combined model slug such as `gemini-4-neon-medium` → `("gemini-4-neon", "medium")`.
pub fn split_effort_suffix(wanted: &str) -> Option<(&str, &str)> {
    let lower = wanted.to_ascii_lowercase();
    for suffix in ["-xhigh", "-medium", "-high", "-low", "-max"] {
        if let Some(base_len) = lower.strip_suffix(suffix).map(str::len)
            && base_len > 0
        {
            return Some((&wanted[..base_len], &wanted[base_len + 1..]));
        }
    }
    None
}

impl SelectOption {
    /// Exact (case-insensitive) match on value or name first, then substring, then base model
    /// after stripping a trailing effort suffix (e.g. `gemini-4-neon-medium` → `gemini-4-neon`).
    pub fn resolve(&self, wanted: &str) -> Option<&SelectValue> {
        self.resolve_exact_or_sub(wanted).or_else(|| {
            let (base, _) = split_effort_suffix(wanted)?;
            self.resolve_exact_or_sub(base)
        })
    }

    fn resolve_exact_or_sub(&self, wanted: &str) -> Option<&SelectValue> {
        let wanted = wanted.to_lowercase();
        let exact = self
            .values
            .iter()
            .find(|v| v.value.to_lowercase() == wanted || v.name.to_lowercase() == wanted);
        exact.or_else(|| {
            self.values.iter().find(|v| {
                v.value.to_lowercase().contains(&wanted) || v.name.to_lowercase().contains(&wanted)
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn permission_outcome_wire_format() {
        let selected = serde_json::to_value(PermissionOutcome::Selected {
            option_id: "allow".into(),
        })
        .unwrap();
        assert_eq!(
            selected,
            json!({ "outcome": "selected", "optionId": "allow" })
        );
        let cancelled = serde_json::to_value(PermissionOutcome::Cancelled).unwrap();
        assert_eq!(cancelled, json!({ "outcome": "cancelled" }));
    }

    #[test]
    fn finds_and_resolves_grouped_model_option() {
        let options = vec![
            json!({ "id": "mode", "name": "Mode", "type": "select", "currentValue": "a", "options": [] }),
            json!({
                "id": "model", "name": "Model", "category": "model", "type": "select",
                "currentValue": "default",
                "options": [
                    { "value": "default", "name": "Default (Sonnet)" },
                    { "group": "older", "name": "Older", "options": [
                        { "value": "claude-haiku-5-5", "name": "Haiku 5.5" }
                    ]}
                ]
            }),
        ];
        let model =
            find_select_option(&options, |id, cat| cat == Some("model") || id == "model").unwrap();
        assert_eq!(model.id, "model");
        assert_eq!(model.values.len(), 2);
        assert_eq!(model.resolve("haiku").unwrap().value, "claude-haiku-5-5");
        assert_eq!(model.resolve("DEFAULT").unwrap().value, "default");
        assert_eq!(
            model.resolve("claude-haiku-5-5-medium").unwrap().value,
            "claude-haiku-5-5"
        );
        assert_eq!(
            split_effort_suffix("gemini-4-neon-medium"),
            Some(("gemini-4-neon", "medium"))
        );
        assert_eq!(
            split_effort_suffix("gemini-4-neon-xhigh"),
            Some(("gemini-4-neon", "xhigh"))
        );
        assert_eq!(split_effort_suffix("gemini-4-neon"), None);
        assert!(model.resolve("gpt").is_none());
    }

    #[test]
    fn content_block_is_tagged() {
        let block = serde_json::to_value(ContentBlock::Text { text: "hi".into() }).unwrap();
        assert_eq!(block, json!({ "type": "text", "text": "hi" }));
    }

    #[test]
    fn prompt_response_parses_optional_usage() {
        let bare: PromptResponse =
            serde_json::from_value(json!({ "stopReason": "end_turn" })).unwrap();
        assert_eq!(bare.stop_reason, "end_turn");
        assert!(bare.usage.is_none());

        let with_usage: PromptResponse = serde_json::from_value(json!({
            "stopReason": "end_turn",
            "usage": {
                "inputTokens": 23076,
                "outputTokens": 21,
                "totalTokens": 23097,
                "cachedReadTokens": 22528,
                "cachedWriteTokens": 0
            }
        }))
        .unwrap();
        let usage = with_usage.usage.unwrap();
        assert_eq!(usage.input_tokens, 23076);
        assert_eq!(usage.output_tokens, 21);
        assert_eq!(usage.total_tokens, 23097);
        assert_eq!(usage.cached_read_tokens, 22528);
        assert_eq!(usage.cached_write_tokens, 0);
    }

    #[test]
    fn parses_model_state_context_windows_and_prompt_meta() {
        let init: InitializeResponse = serde_json::from_value(json!({
            "protocolVersion": 1,
            "_meta": {
                "modelState": {
                    "currentModelId": "grok-4.7",
                    "availableModels": [
                        {
                            "modelId": "grok-4.7",
                            "name": "Grok 4.7",
                            "_meta": { "totalContextTokens": 256000, "contextWindows": [256000, 500000] }
                        },
                        {
                            "modelId": "gemini-4-neon",
                            "name": "Gemini 4 Neon",
                            "_meta": { "totalContextTokens": 300000, "contextWindows": [300000, 1000000] }
                        },
                        {
                            "modelId": "fallback-array",
                            "_meta": { "contextWindows": [128000, 256000] }
                        }
                    ]
                }
            }
        }))
        .unwrap();
        let state = init.model_state().expect("modelState");
        assert_eq!(state.current_model_id.as_deref(), Some("grok-4.7"));
        assert_eq!(state.available_models[0].context_window(), Some(256_000));
        assert_eq!(state.available_models[1].context_window(), Some(300_000));
        assert_eq!(state.available_models[2].context_window(), Some(128_000));

        let prompt: PromptResponse = serde_json::from_value(json!({
            "stopReason": "end_turn",
            "_meta": {
                "requestId": "req-1",
                "modelId": "gemini-4-neon",
                "totalTokens": 16714,
                "usage": {
                    "inputTokens": 33183,
                    "outputTokens": 163,
                    "totalTokens": 33346,
                    "cachedReadTokens": 14886,
                    "reasoningTokens": 117
                }
            }
        }))
        .unwrap();
        let meta = prompt.meta.as_ref().expect("_meta");
        assert_eq!(meta.model_id.as_deref(), Some("gemini-4-neon"));
        assert_eq!(meta.total_tokens, Some(16_714));
        assert_eq!(prompt.usage().unwrap().total_tokens, 33_346);

        let note: SessionNotification = serde_json::from_value(json!({
            "sessionId": "s1",
            "update": { "sessionUpdate": "available_commands_update", "availableCommands": [] },
            "_meta": { "totalTokens": 16632 }
        }))
        .unwrap();
        assert_eq!(
            note.meta.as_ref().and_then(|m| m.get("totalTokens")).and_then(Value::as_u64),
            Some(16_632)
        );
    }
}
