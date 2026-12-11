//! The unified CLI exposes the Cursor login and models, but runs agent sessions over ACP.

use async_trait::async_trait;
use crossagents_core::{
    AgentCommand, AttachmentSupport, CoreError, DriverSession, PermissionPolicy, Prompt,
    SessionEventKind, SessionSpec, TurnOutcome,
};

use crate::acp::{AcpLaunch, AcpOptions, AcpSession};
use crate::process::without_internal_env;

pub(super) async fn open(
    mut command: Vec<String>,
    spec: SessionSpec,
    resume: Option<String>,
) -> Result<Box<dyn DriverSession>, CoreError> {
    let permission = if spec.permission == PermissionPolicy::Bypass {
        command.push("--always-approve".into());
        spec.permission
    } else {
        // Unlike native Cursor, Grok can request approval over ACP. Until this path
        // has a per-action handler, reject requests rather than approve them for Guard.
        if spec.permissions.is_some() {
            let _ = spec.events.send(
                SessionEventKind::Warning {
                    message:
                        "Grok Build rejects tool calls that request confirmation in this session."
                            .into(),
                }
                .into(),
            );
        }
        command.push("--permission-mode=dontAsk".into());
        command.push("--sandbox=enabled".into());
        PermissionPolicy::Deny
    };
    command.extend(["agent".into(), "--no-leader".into(), "stdio".into()]);
    let mut launch = AcpLaunch::from_command(&command, spec.agent.cwd)?;
    for (key, value) in without_internal_env(&spec.env) {
        if value.is_empty()
            && matches!(
                key.as_str(),
                "GROK_AUTH"
                    | "GROK_AUTH_PATH"
                    | "XAI_API_KEY"
                    | "CURSOR_API_KEY"
                    | "CURSOR_AUTH_TOKEN"
            )
        {
            launch.env_remove.push(key);
        } else {
            launch.env.push((key, value));
        }
    }
    let effort = spec
        .agent
        .config
        .get("effort")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let session = AcpSession::start_grok(AcpOptions {
        launch,
        mcp_servers: spec.mcp_servers,
        permission,
        model: spec.agent.model.filter(|m| !m.is_empty()),
        effort,
        resume,
        instructions: spec.instructions,
        events: spec.events,
    })
    .await?;
    Ok(Box::new(GrokSession(session)))
}

struct GrokSession(AcpSession);

#[async_trait]
impl DriverSession for GrokSession {
    fn session_id(&self) -> &str {
        self.0.session_id()
    }

    fn commands(&self) -> Option<Vec<AgentCommand>> {
        self.0.commands()
    }

    fn attachment_support(&self) -> Option<AttachmentSupport> {
        self.0.attachment_support()
    }

    async fn prompt(&self, text: &str) -> Result<TurnOutcome, CoreError> {
        self.prompt_with(&Prompt::text(text)).await
    }

    async fn prompt_with(&self, prompt: &Prompt) -> Result<TurnOutcome, CoreError> {
        let (mode, text) = super::parse_cursor_turn_mode(&prompt.text);
        let mut prompt = prompt.clone();
        // Cursor exposed both commands as read-only. Grok's Plan can write Markdown
        // or start subagents, so use its read-only Ask mode for planning as well.
        prompt.text = if mode == Some("plan") {
            format!("请先分析并制定详细方案，不要修改文件。\n\n{text}")
        } else {
            text.to_owned()
        };
        self.0.prompt_grok(&prompt, mode.map(|_| "ask")).await
    }

    async fn set_model(&self, model: Option<&str>, effort: Option<&str>) -> Result<(), CoreError> {
        self.0.set_model_grok(model, effort).await
    }

    async fn interrupt(&self) -> Result<(), CoreError> {
        self.0.interrupt().await
    }

    async fn compact(&self) -> Result<(), CoreError> {
        self.0.compact().await
    }

    async fn shutdown(&self) {
        self.0.shutdown().await
    }
}
