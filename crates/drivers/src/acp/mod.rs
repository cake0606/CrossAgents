//! `acp-generic`: runs any ACP agent as a child process and drives it as the client.
//!
//! One process per session. The fallback driver for every agent without a native one.

pub mod wire;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use crossagents_core::{
    AgentCommand, AgentCommandKind, AttachmentKind, AttachmentSupport, Capabilities, CliStatus,
    CoreError, Driver, DriverKind, DriverSession, FileChange, McpServerSpec, OutputStream,
    PermissionPolicy, Prompt, SessionEvent, SessionEventKind, SessionSpec, StopReason, TokenUsage,
    ToolDetail, ToolStatus, TurnOutcome,
};
use serde_json::Value;
use tokio::sync::{Mutex, mpsc};

use self::wire::{method, *};
use crate::jsonrpc::{RpcError, RpcHandler, RpcPeer};
use crate::locate::Cli;
use crate::process::resolve_program;

const INIT_TIMEOUT: Duration = Duration::from_secs(180);

/// Optional validator invoked on the effective command before an ACP subprocess launches.
pub type CommandValidator = Arc<dyn Fn(&[String]) -> Result<(), CoreError> + Send + Sync>;

/// A Profile whose agent speaks ACP.
pub struct AcpDriver {
    name: String,
    command: Vec<String>,
    models: Vec<String>,
    /// Environment variable that receives the session's model, e.g. `ANTHROPIC_MODEL`.
    model_env: Option<String>,
    command_validator: Option<CommandValidator>,
    /// Optional CLI locator when the ACP command launches a vendor CLI described in `[locate]`.
    cli: Option<Cli>,
}

impl AcpDriver {
    pub fn new(
        name: impl Into<String>,
        command: Vec<String>,
        models: Vec<String>,
        model_env: Option<String>,
    ) -> Self {
        Self {
            name: name.into(),
            command,
            models,
            model_env,
            command_validator: None,
            cli: None,
        }
    }

    /// Attaches a vendor-specific command validator checked before launching an ACP session.
    pub fn with_command_validator(mut self, validator: CommandValidator) -> Self {
        self.command_validator = Some(validator);
        self
    }

    /// Attaches a CLI locator so `installed`, `cli_status`, and binary lookup find vendor CLIs
    /// installed outside `PATH` (e.g. `~/.qoder-cn/bin/qoderclicn/qoderclicn.exe`).
    pub fn with_cli(mut self, cli: Cli) -> Self {
        self.cli = Some(cli);
        self
    }

    pub fn command(&self) -> &[String] {
        &self.command
    }

    fn effective_command(&self, override_command: Option<&[String]>) -> Vec<String> {
        if let Some(command) = override_command {
            return command.to_vec();
        }
        if let Some(cli) = &self.cli
            && let Some(mut resolved) = cli.command()
            && !self.command.is_empty()
        {
            resolved.extend(self.command[1..].iter().cloned());
            return resolved;
        }
        self.command.clone()
    }

    async fn open_with_resume(
        &self,
        spec: SessionSpec,
        resume: Option<String>,
    ) -> Result<Box<dyn DriverSession>, CoreError> {
        let command = self.effective_command(spec.command.as_deref());
        if let Some(validate) = &self.command_validator {
            validate(&command)?;
        }
        let mut launch = AcpLaunch::from_command(&command, spec.agent.cwd.clone())?;
        if let (Some(var), Some(model)) = (&self.model_env, &spec.agent.model) {
            launch.env.push((var.clone(), model.clone()));
        }
        launch.env.extend(spec.env);
        let effort = spec
            .agent
            .config
            .get("effort")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let session = AcpSession::start(AcpOptions {
            launch,
            mcp_servers: spec.mcp_servers,
            permission: spec.permission,
            model: spec.agent.model,
            effort,
            resume,
            instructions: spec.instructions,
            events: spec.events,
        })
        .await?;
        Ok(Box::new(session))
    }
}

#[async_trait]
impl Driver for AcpDriver {
    fn name(&self) -> &str {
        &self.name
    }

    fn kind(&self) -> DriverKind {
        DriverKind::ACP_GENERIC
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            streaming: true,
            interrupt: true,
            mcp: true,
            usage: true,
            compaction: true,
            // Unknown until a session says: the agent declares `promptCapabilities` at
            // `initialize` (docs/TODO.md §7).
            attachments: None,
            ..Capabilities::default()
        }
    }

    fn models(&self) -> Vec<String> {
        self.models.clone()
    }

    fn installed(&self) -> bool {
        self.cli.as_ref().is_none_or(Cli::installed)
    }

    async fn cli_status(&self) -> Option<CliStatus> {
        match &self.cli {
            Some(cli) => Some(cli.status().await),
            None => None,
        }
    }

    async fn probe_cli(&self) {
        if let Some(cli) = &self.cli {
            let _ = cli.version().await;
        }
    }

    fn refresh_cli(&self) {
        if let Some(cli) = &self.cli {
            cli.forget();
        }
    }

    fn cli_places(&self) -> Vec<String> {
        self.cli.as_ref().map(Cli::searched).unwrap_or_default()
    }

    async fn open(&self, spec: SessionSpec) -> Result<Box<dyn DriverSession>, CoreError> {
        self.open_with_resume(spec, None).await
    }

    async fn resume(
        &self,
        session_id: &str,
        spec: SessionSpec,
    ) -> Result<Box<dyn DriverSession>, CoreError> {
        self.open_with_resume(spec, Some(session_id.to_owned()))
            .await
    }
}

/// How to launch the agent process.
#[derive(Debug, Clone)]
pub struct AcpLaunch {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    pub cwd: PathBuf,
}

impl AcpLaunch {
    /// Builds a launch from a command line (`["npx", "-y", "pkg"]`).
    pub fn from_command(command: &[String], cwd: PathBuf) -> Result<Self, CoreError> {
        let (program, args) = command
            .split_first()
            .ok_or_else(|| CoreError::Agent("empty launch command".into()))?;
        Ok(Self {
            program: program.clone(),
            args: args.to_vec(),
            env: Vec::new(),
            env_remove: Vec::new(),
            cwd,
        })
    }
}

pub struct AcpOptions {
    pub launch: AcpLaunch,
    pub mcp_servers: Vec<McpServerSpec>,
    pub permission: PermissionPolicy,
    /// Model to select through the session's `model` config option.
    pub model: Option<String>,
    /// Reasoning effort to select through the session's `thought_level` / `reasoning_effort` option.
    pub effort: Option<String>,
    /// Existing ACP session id to resume via `session/resume` instead of `session/new`.
    pub resume: Option<String>,
    /// Sent ahead of the first prompt.
    pub instructions: Option<String>,
    pub events: mpsc::UnboundedSender<SessionEvent>,
}

#[allow(dead_code)]
pub(crate) struct ImageTurnOptions {
    pub resume: Option<String>,
    pub effort: Option<String>,
    pub mode: Option<&'static str>,
}

pub struct AcpSession {
    peer: RpcPeer,
    session_id: String,
    process: crate::launch::ProcessHandle,
    pending_instructions: Mutex<Option<String>>,
    config_options: Mutex<Vec<Value>>,
    /// Shared context-window and cumulative token state across notifications and turns.
    context: Arc<std::sync::Mutex<ContextState>>,
    /// Slash commands announced by the agent via `available_commands_update`.
    commands: Arc<std::sync::Mutex<Option<Vec<AgentCommand>>>>,
    /// When `Some`, a hub-initiated `/compact` is running; output text is captured here instead
    /// of being forwarded into the conversation transcript.
    compacting: Arc<std::sync::Mutex<Option<String>>>,
    /// Serializes `session/prompt` turns and `/compact` requests.
    turn: Mutex<()>,
    events: mpsc::UnboundedSender<SessionEvent>,
    /// Set before we kill the process, so its exit is not reported as a failure.
    shutting_down: Arc<AtomicBool>,
    /// What the agent said it takes at `initialize` (docs/TODO.md §7).
    attachments: AttachmentSupport,
    can_close: bool,
    pub agent_info: Option<Implementation>,
}

fn emit(events: &mpsc::UnboundedSender<SessionEvent>, kind: SessionEventKind) {
    let _ = events.send(kind.into());
}

impl AcpSession {
    /// Spawns the agent, performs the ACP handshake and opens a session.
    pub async fn start(opts: AcpOptions) -> Result<Self, CoreError> {
        Self::start_inner(opts, None, false).await
    }

    /// For Grok Build, launch flags already configure permissions. Select the requested
    /// model strictly rather than starting a turn on the vendor default.
    pub(crate) async fn start_grok(opts: AcpOptions) -> Result<Self, CoreError> {
        Self::start_inner(opts, None, true).await
    }

    /// Opens the ACP side of an Antigravity conversation for an image turn.
    #[allow(dead_code)]
    pub(crate) async fn start_for_image(
        opts: AcpOptions,
        image: ImageTurnOptions,
    ) -> Result<Self, CoreError> {
        Self::start_inner(opts, Some(image), false).await
    }

    async fn start_inner(
        opts: AcpOptions,
        image: Option<ImageTurnOptions>,
        grok: bool,
    ) -> Result<Self, CoreError> {
        let AcpOptions {
            launch,
            mcp_servers,
            permission,
            model,
            effort,
            resume,
            instructions,
            events,
        } = opts;

        let launched = crate::launch::launch(crate::launch::LaunchSpec {
            program: resolve_program(&launch.program),
            args: launch.args.clone(),
            env: launch.env.clone(),
            env_remove: launch.env_remove.clone(),
            cwd: launch.cwd.clone(),
            owner: None,
            label: launch.program.clone(),
            ..crate::launch::LaunchSpec::default()
        })
        .await?;
        let crate::launch::Launched {
            stdin,
            stdout,
            stderr: tail,
            process,
        } = launched;

        let commands = Arc::new(std::sync::Mutex::new(None));
        let compacting = Arc::new(std::sync::Mutex::new(None));
        let context = Arc::new(std::sync::Mutex::new(ContextState::default()));
        let handler = Arc::new(ClientHandler {
            events: events.clone(),
            permission,
            commands: Arc::clone(&commands),
            compacting: Arc::clone(&compacting),
            context: Arc::clone(&context),
        });
        let (peer, reader) = RpcPeer::spawn(stdout, stdin, handler);

        let shutting_down = Arc::new(AtomicBool::new(false));
        let watch_exit = image.is_none();
        tokio::spawn({
            let events = events.clone();
            let tail = tail.clone();
            let shutting_down = shutting_down.clone();
            let exit = process.watch();
            async move {
                let _ = reader.await;
                if watch_exit && !shutting_down.load(Ordering::SeqCst) {
                    let info = exit.within(Duration::from_secs(2)).await;
                    let what = match info {
                        Some(info) => info.describe("agent process"),
                        None => "agent process exited".to_owned(),
                    };
                    let message = tail.describe(&what).await;
                    emit(
                        &events,
                        SessionEventKind::Exited {
                            message,
                            cause: info.map(|i| i.cause),
                            code: info.and_then(|i| i.code),
                        },
                    );
                }
            }
        });

        let resume_id = resume.or_else(|| image.as_ref().and_then(|image| image.resume.clone()));
        let handshake = async {
            let init: InitializeResponse = peer
                .request(
                    method::INITIALIZE,
                    InitializeRequest {
                        protocol_version: PROTOCOL_VERSION,
                        client_capabilities: ClientCapabilities::default(),
                        client_info: Implementation {
                            name: "crossagents".into(),
                            version: env!("CARGO_PKG_VERSION").into(),
                        },
                    },
                )
                .await?;
            if image.is_some() && !init.agent_capabilities.prompt_capabilities.image {
                return Err(RpcError::new(
                    crate::jsonrpc::INVALID_PARAMS,
                    "this Antigravity CLI does not support ACP image prompts",
                ));
            }
            let request = NewSessionRequest {
                cwd: launch.cwd.display().to_string(),
                mcp_servers: mcp_servers.iter().map(to_wire_mcp).collect(),
            };
            let session: NewSessionResponse = if let Some(id) = resume_id.as_ref() {
                if init
                    .agent_capabilities
                    .session_capabilities
                    .resume
                    .is_none()
                {
                    return Err(RpcError::method_not_found(method::SESSION_RESUME));
                }
                let response: ResumeSessionResponse = peer
                    .request(
                        method::SESSION_RESUME,
                        ResumeSessionRequest {
                            session_id: id.clone(),
                            session: request,
                        },
                    )
                    .await?;
                NewSessionResponse {
                    session_id: id.clone(),
                    modes: response.modes,
                    models: response.models,
                    config_options: response.config_options,
                }
            } else {
                peer.request(method::SESSION_NEW, request).await?
            };
            Ok::<_, RpcError>((init, session))
        };
        let (init, session) = match tokio::time::timeout(INIT_TIMEOUT, handshake).await {
            Ok(Ok(result)) => result,
            Ok(Err(err)) => {
                if resume_id.is_some() && err.code == crate::jsonrpc::METHOD_NOT_FOUND {
                    return Err(CoreError::Unsupported("ACP session/resume".into()));
                }
                return Err(CoreError::Agent(
                    tail.describe(&format!("ACP handshake failed: {err}")).await,
                ));
            }
            Err(_) => return Err(CoreError::Agent("ACP handshake timed out".into())),
        };
        if init.protocol_version != PROTOCOL_VERSION {
            tracing::warn!(
                version = init.protocol_version,
                "agent speaks a different ACP version"
            );
        }

        if image.is_none() && !grok {
            emit(
                &events,
                SessionEventKind::Started {
                    session_id: session.session_id.clone(),
                },
            );
        }
        let resumed = resume_id.is_some();
        let initial_options = session.config_options.clone().unwrap_or_default();
        {
            let mut ctx = context.lock().expect("context lock");
            if let Some(model_state) = init.model_state() {
                ctx.ingest_model_state(&model_state);
            }
            if let Some(models) = session.models.as_ref() {
                ctx.ingest_model_state(models);
            }
            ctx.ingest_config_options(&initial_options);
        }
        let this = Self {
            peer,
            session_id: session.session_id.clone(),
            process,
            // Opening instructions are sent ahead of the first prompt; a resumed
            // session already has them in its history.
            pending_instructions: Mutex::new(if resumed { None } else { instructions }),
            config_options: Mutex::new(initial_options),
            context,
            commands,
            compacting,
            turn: Mutex::new(()),
            events: events.clone(),
            shutting_down,
            // PDFs would need `embeddedContext` and a resource block, which is not wired;
            // only images are sent as such.
            attachments: AttachmentSupport {
                image: init.agent_capabilities.prompt_capabilities.image,
                pdf: false,
                text: true,
            },
            can_close: init.agent_capabilities.session_capabilities.close.is_some(),
            agent_info: init.agent_info,
        };
        if let Some(image) = image {
            tokio::time::timeout(INIT_TIMEOUT, async {
                // The native driver configures bypass at launch and other modes below.
                this.configure(&session, PermissionPolicy::Deny, model.as_deref(), None)
                    .await;
                this.configure_image_turn(&session, &image).await
            })
            .await
            .map_err(|_| CoreError::Agent("Antigravity ACP configuration timed out".into()))??;
        } else if grok {
            match tokio::time::timeout(
                INIT_TIMEOUT,
                this.apply_model_and_effort(model.as_deref(), effort.as_deref(), true),
            )
            .await
            {
                Ok(Ok(())) => emit(
                    &this.events,
                    SessionEventKind::Started {
                        session_id: this.session_id.clone(),
                    },
                ),
                Ok(Err(err)) => {
                    this.shutdown().await;
                    return Err(err);
                }
                Err(_) => {
                    this.shutdown().await;
                    return Err(CoreError::Agent(
                        "Grok Build ACP model selection timed out".into(),
                    ));
                }
            }
        } else {
            this.configure(&session, permission, model.as_deref(), effort.as_deref())
                .await;
        }
        Ok(this)
    }

    async fn configure_image_turn(
        &self,
        session: &NewSessionResponse,
        image: &ImageTurnOptions,
    ) -> Result<(), CoreError> {
        let configure = async {
            if let Some(mode_id) = image.mode
                && session
                    .modes
                    .as_ref()
                    .is_none_or(|modes| modes.current_mode_id != mode_id)
            {
                self.peer
                    .request::<_, Value>(
                        method::SESSION_SET_MODE,
                        SetSessionModeRequest {
                            session_id: self.session_id.clone(),
                            mode_id: mode_id.into(),
                        },
                    )
                    .await?;
            }
            if let Some(effort) = image.effort.as_deref()
                && let Some(option) = find_select_option(
                    session.config_options.as_deref().unwrap_or_default(),
                    |id, category| {
                        category == Some("thought_level")
                            || matches!(id, "effort" | "thinkingLevel")
                    },
                )
                && let Some(value) = option.resolve(effort)
                && value.value != option.current
            {
                self.peer
                    .request::<_, Value>(
                        method::SESSION_SET_CONFIG_OPTION,
                        SetSessionConfigOptionRequest {
                            session_id: self.session_id.clone(),
                            config_id: option.id.clone(),
                            value: value.value.clone(),
                        },
                    )
                    .await?;
            }
            Ok::<_, RpcError>(())
        };
        configure
            .await
            .map_err(|err| CoreError::Agent(err.to_string()))
    }

    #[allow(dead_code)]
    pub(crate) async fn close_image_turn(&self) {
        if self.can_close {
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                self.peer.request::<_, Value>(
                    method::SESSION_CLOSE,
                    serde_json::json!({ "sessionId": self.session_id }),
                ),
            )
            .await;
        }
        self.shutdown().await;
    }

    async fn configure(
        &self,
        session: &NewSessionResponse,
        permission: PermissionPolicy,
        model: Option<&str>,
        effort: Option<&str>,
    ) {
        let warn = |message: String| emit(&self.events, SessionEventKind::Warning { message });

        if permission == PermissionPolicy::Bypass
            && let Some(modes) = &session.modes
        {
            match bypass_mode(&modes.available_modes) {
                Some(mode) if mode.id == modes.current_mode_id => {}
                Some(mode) => {
                    let request = SetSessionModeRequest {
                        session_id: self.session_id.clone(),
                        mode_id: mode.id.clone(),
                    };
                    if let Err(err) = self
                        .peer
                        .request::<_, Value>(method::SESSION_SET_MODE, request)
                        .await
                    {
                        warn(format!("cannot switch to mode {}: {err}", mode.id));
                    }
                }
                None if !modes.available_modes.is_empty() => warn(format!(
                    "no unrestricted mode among {}; staying in {:?}, so the agent may be \
                     sandboxed or ask for approvals",
                    modes
                        .available_modes
                        .iter()
                        .map(|m| m.id.as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                    modes.current_mode_id
                )),
                None => {}
            }
        }

        if let Err(err) = self.apply_model_and_effort(model, effort, false).await {
            warn(err.to_string());
        }
    }

    async fn apply_model_and_effort(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
        strict: bool,
    ) -> Result<(), CoreError> {
        let warn = |message: String| emit(&self.events, SessionEventKind::Warning { message });
        let mut options = self.config_options.lock().await;
        let mut suffix_effort: Option<String> = None;

        if let Some(wanted) = model {
            let Some(option) =
                find_select_option(&options, |id, cat| cat == Some("model") || id == "model")
            else {
                let msg = format!(
                    "agent offers no model option; relying on its default instead of {wanted:?}"
                );
                if strict {
                    return Err(CoreError::Unsupported(msg));
                }
                warn(msg);
                return Ok(());
            };
            let Some(value) = option.resolve(wanted) else {
                let available: Vec<_> = option.values.iter().map(|v| v.value.as_str()).collect();
                let msg = format!(
                    "model {wanted:?} not offered (available: {})",
                    available.join(", ")
                );
                if strict {
                    return Err(CoreError::Agent(msg));
                }
                warn(msg);
                return Ok(());
            };
            // When a combined slug (`gemini-4-neon-medium`) resolved to a base ACP model
            // (`gemini-4-neon`), also forward the stripped effort suffix if ACP exposes an effort
            // / thought_level config option.
            if let Some((_, stripped)) = wire::split_effort_suffix(wanted)
                && !value.value.eq_ignore_ascii_case(wanted)
            {
                suffix_effort = Some(stripped.to_owned());
            }
            if value.value != option.current {
                let request = SetSessionConfigOptionRequest {
                    session_id: self.session_id.clone(),
                    config_id: option.id.clone(),
                    value: value.value.clone(),
                };
                match self
                    .peer
                    .request::<_, Value>(method::SESSION_SET_CONFIG_OPTION, request)
                    .await
                {
                    Ok(reply) => {
                        self.context
                            .lock()
                            .expect("context lock")
                            .set_model(&value.value);
                        if let Ok(parsed) =
                            serde_json::from_value::<SetSessionConfigOptionResponse>(reply)
                            && let Some(updated) = parsed.config_options
                        {
                            self.context
                                .lock()
                                .expect("context lock")
                                .ingest_config_options(&updated);
                            *options = updated;
                        }
                    }
                    Err(err) => {
                        let msg = format!("cannot select model {}: {err}", value.value);
                        if strict {
                            return Err(CoreError::Agent(msg));
                        }
                        warn(msg);
                    }
                }
            } else {
                self.context
                    .lock()
                    .expect("context lock")
                    .set_model(&value.value);
            }
        }

        let wanted_effort = effort.or(suffix_effort.as_deref());
        if let Some(wanted_effort) = wanted_effort
            && let Some(effort_opt) = find_select_option(&options, |id, cat| {
                matches!(
                    cat,
                    Some("thought_level" | "reasoning_effort" | "effort" | "thinking")
                ) || matches!(
                    id,
                    "thought_level" | "reasoning_effort" | "effort" | "thinking" | "thinking_level"
                )
            })
            && let Some(effort_val) = effort_opt.resolve(wanted_effort)
            && effort_val.value != effort_opt.current
        {
            let request = SetSessionConfigOptionRequest {
                session_id: self.session_id.clone(),
                config_id: effort_opt.id.clone(),
                value: effort_val.value.clone(),
            };
            match self
                .peer
                .request::<_, Value>(method::SESSION_SET_CONFIG_OPTION, request)
                .await
            {
                Ok(reply) => {
                    if let Ok(parsed) =
                        serde_json::from_value::<SetSessionConfigOptionResponse>(reply)
                        && let Some(updated) = parsed.config_options
                    {
                        *options = updated;
                    }
                }
                Err(err) => {
                    let msg = format!("cannot select effort {}: {err}", effort_val.value);
                    if strict {
                        return Err(CoreError::Agent(msg));
                    }
                    warn(msg);
                }
            }
        }
        Ok(())
    }
}

impl AcpSession {
    /// The prompt blocks for one turn: instructions once, the message, then each file as
    /// what the agent takes (docs/TODO.md §7).
    async fn prompt_blocks(
        &self,
        prompt: &Prompt,
        require_images: bool,
    ) -> Result<Vec<ContentBlock>, CoreError> {
        let mut blocks = Vec::new();
        if let Some(instructions) = self.pending_instructions.lock().await.take() {
            blocks.push(ContentBlock::Text { text: instructions });
        }
        blocks.push(ContentBlock::Text {
            text: prompt.text.clone(),
        });
        for attachment in &prompt.attachments {
            blocks.push(match attachment.kind() {
                Some(AttachmentKind::Image) if self.attachments.image => {
                    match std::fs::read(&attachment.path) {
                        Ok(bytes) => ContentBlock::Image {
                            data: STANDARD.encode(bytes),
                            mime_type: attachment.mime.clone(),
                        },
                        Err(err) if require_images => {
                            return Err(CoreError::Agent(format!(
                                "cannot read image attachment {}: {err}",
                                attachment.name
                            )));
                        }
                        // Unreadable now: named, so the agent still hears about it.
                        Err(_) => ContentBlock::Text {
                            text: attachment.reference(),
                        },
                    }
                }
                Some(AttachmentKind::Text) => match attachment.inline_text() {
                    Some(text) => ContentBlock::Text {
                        text: attachment.as_file_block(&text),
                    },
                    None => ContentBlock::Text {
                        text: attachment.reference(),
                    },
                },
                // A kind this agent did not say it takes (or one this client does not
                // send as such): named, never dropped.
                _ => ContentBlock::Text {
                    text: attachment.reference(),
                },
            });
        }
        Ok(blocks)
    }

    #[allow(dead_code)]
    pub(crate) async fn prompt_with_images(
        &self,
        prompt: &Prompt,
    ) -> Result<TurnOutcome, CoreError> {
        self.run_prompt(self.prompt_blocks(prompt, true).await?)
            .await
    }

    /// Sends one turn's blocks and waits for it to end.
    async fn run_prompt(&self, prompt: Vec<ContentBlock>) -> Result<TurnOutcome, CoreError> {
        self.run_prompt_in_mode(prompt, None).await
    }

    pub(crate) async fn prompt_grok(
        &self,
        prompt: &Prompt,
        mode: Option<&str>,
    ) -> Result<TurnOutcome, CoreError> {
        // Switch before every turn: a previous /plan or /ask must not change the default.
        self.run_prompt_in_mode(
            self.prompt_blocks(prompt, false).await?,
            Some(mode.unwrap_or("default")),
        )
        .await
    }

    pub(crate) async fn set_model_grok(
        &self,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<(), CoreError> {
        let _turn = self.turn.lock().await;
        self.apply_model_and_effort(model, effort, true).await
    }

    async fn run_prompt_in_mode(
        &self,
        prompt: Vec<ContentBlock>,
        mode: Option<&str>,
    ) -> Result<TurnOutcome, CoreError> {
        let _turn = self.turn.lock().await;
        if let Some(mode) = mode {
            self.peer
                .request::<_, Value>(
                    method::SESSION_SET_MODE,
                    SetSessionModeRequest {
                        session_id: self.session_id.clone(),
                        mode_id: mode.to_owned(),
                    },
                )
                .await
                .map_err(|err| CoreError::Agent(format!("cannot select mode {mode}: {err}")))?;
        }
        emit(
            &self.events,
            SessionEventKind::TurnStarted { turn_id: None },
        );
        let response: PromptResponse = self
            .peer
            .request(
                method::SESSION_PROMPT,
                PromptRequest {
                    session_id: self.session_id.clone(),
                    prompt,
                },
            )
            .await
            .map_err(|e| CoreError::Agent(e.to_string()))?;
        if let Some(event) = self
            .context
            .lock()
            .expect("context lock")
            .on_prompt_response(&response)
        {
            emit(&self.events, event);
        }
        let stop_reason = stop_reason(&response.stop_reason);
        let turn_id = response.meta.and_then(|meta| meta.request_id);
        emit(
            &self.events,
            SessionEventKind::TurnCompleted {
                turn_id: turn_id.clone(),
                stop_reason,
            },
        );
        Ok(TurnOutcome {
            stop_reason,
            turn_id,
        })
    }
}

/// Resets the compaction capture buffer when `/compact` ends, even if cancelled/dropped.
struct AcpCompactingGuard<'a>(&'a std::sync::Mutex<Option<String>>);

impl<'a> AcpCompactingGuard<'a> {
    fn arm(slot: &'a std::sync::Mutex<Option<String>>) -> Self {
        *slot.lock().expect("compacting lock") = Some(String::new());
        Self(slot)
    }

    fn take_reply(&self) -> String {
        self.0
            .lock()
            .expect("compacting lock")
            .take()
            .unwrap_or_default()
    }
}

impl Drop for AcpCompactingGuard<'_> {
    fn drop(&mut self) {
        *self.0.lock().expect("compacting lock") = None;
    }
}

#[async_trait]
impl DriverSession for AcpSession {
    fn session_id(&self) -> &str {
        &self.session_id
    }

    fn commands(&self) -> Option<Vec<AgentCommand>> {
        self.commands.lock().expect("commands lock").clone()
    }

    async fn prompt(&self, text: &str) -> Result<TurnOutcome, CoreError> {
        self.run_prompt(self.prompt_blocks(&Prompt::text(text), false).await?)
            .await
    }

    /// Images go as ACP image blocks when the agent declared them; text is inlined or
    /// named by path (docs/TODO.md §7).
    async fn prompt_with(&self, prompt: &Prompt) -> Result<TurnOutcome, CoreError> {
        self.run_prompt(self.prompt_blocks(prompt, false).await?)
            .await
    }

    fn attachment_support(&self) -> Option<AttachmentSupport> {
        Some(self.attachments)
    }

    async fn interrupt(&self) -> Result<(), CoreError> {
        self.peer
            .notify(
                method::SESSION_CANCEL,
                CancelNotification {
                    session_id: self.session_id.clone(),
                },
            )
            .map_err(|e| CoreError::Agent(e.to_string()))
    }

    async fn compact(&self) -> Result<(), CoreError> {
        let _turn = self
            .turn
            .try_lock()
            .map_err(|_| CoreError::Conflict("a turn is already running".into()))?;
        let guard = AcpCompactingGuard::arm(&self.compacting);
        let response: PromptResponse = self
            .peer
            .request(
                method::SESSION_PROMPT,
                PromptRequest {
                    session_id: self.session_id.clone(),
                    prompt: vec![ContentBlock::Text {
                        text: "/compact".into(),
                    }],
                },
            )
            .await
            .map_err(|e| CoreError::Agent(e.to_string()))?;
        let used_tokens = response
            .usage()
            .is_some_and(|u| u.input_tokens > 0 || u.output_tokens > 0 || u.total_tokens > 0);
        if let Some(event) = self
            .context
            .lock()
            .expect("context lock")
            .on_prompt_response(&response)
        {
            emit(&self.events, event);
        }
        let reply = guard.take_reply();
        classify_compact_result(stop_reason(&response.stop_reason), used_tokens, &reply)
    }

    async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.process.start_kill();
        let _ = self.process.exit_within(Duration::from_secs(5)).await;
    }
}

/// Evaluates an ACP `/compact` turn's outcome.
///
/// Verified on `qoderclicn 1.1.103 --acp`:
/// - Successful compaction returns `end_turn` with non-zero summarization tokens and no text.
/// - Unsupported commands or empty-history refusals return 0 tokens with an explanatory message
///   (e.g. `"Nothing to compress yet..."`, `"Unknown command: /compact"`).
fn classify_compact_result(
    stop: StopReason,
    used_tokens: bool,
    reply: &str,
) -> Result<(), CoreError> {
    let reply = reply.trim();
    match stop {
        StopReason::Cancelled => return Err(CoreError::Agent("compaction cancelled".into())),
        StopReason::Refusal => {
            return Err(CoreError::Agent(if reply.is_empty() {
                "compaction refused".into()
            } else {
                reply.to_owned()
            }));
        }
        _ => {}
    }
    if !used_tokens && !reply.is_empty() {
        let lower = reply.to_ascii_lowercase();
        if lower.contains("unknown command")
            || lower.contains("not supported")
            || lower.contains("not available")
            || lower.contains("requires interactive ui")
        {
            return Err(CoreError::Unsupported(reply.to_owned()));
        }
        if lower.contains("nothing to compress")
            || lower.contains("nothing to compact")
            || lower.contains("cannot compact")
            || lower.contains("failed")
            || lower.contains("error")
        {
            return Err(CoreError::Agent(reply.to_owned()));
        }
    }
    Ok(())
}

/// Tracks per-session context window size, occupancy, and cumulative token usage across
/// ACP notifications (`usage_update`, `config_option_update`, `_meta.totalTokens`) and
/// `session/prompt` responses.
#[derive(Debug, Default)]
struct ContextState {
    /// Model context window sizes (in tokens) keyed by lowercased model id.
    model_windows: HashMap<String, u64>,
    /// Active model id for this session.
    current_model: Option<String>,
    /// Latest known context window occupancy (tokens in active prompt/history).
    used: u64,
    /// Latest known context window size (tokens).
    size: u64,
    /// Latest cumulative dollar cost reported via `usage_update`.
    cost_usd: Option<f64>,
    /// Session-cumulative token counts aggregated across `session/prompt` responses.
    cumulative_tokens: TokenUsage,
    /// Whether any non-empty `PromptUsage` has been observed in this session.
    saw_tokens: bool,
    /// Last `(used, size)` pair emitted by a metadata-only notification, for deduplication.
    last_emitted_window: Option<(u64, u64)>,
}

impl ContextState {
    fn ingest_model_state(&mut self, state: &ModelState) {
        for model in &state.available_models {
            let id = model.model_id.trim();
            if !id.is_empty()
                && let Some(window) = model.context_window()
            {
                self.model_windows.insert(id.to_ascii_lowercase(), window);
            }
        }
        if let Some(current) = state
            .current_model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.set_model(current);
        }
    }

    fn ingest_config_options(&mut self, options: &[Value]) {
        if let Some(opt) =
            find_select_option(options, |id, cat| cat == Some("model") || id == "model")
            && !opt.current.trim().is_empty()
        {
            self.set_model(&opt.current);
        }
    }

    fn set_model(&mut self, model: &str) {
        let model = model.trim();
        if model.is_empty() {
            return;
        }
        self.current_model = Some(model.to_owned());
        if let Some(window) = self.lookup_window(model) {
            self.size = window;
        } else if !self.model_windows.is_empty() {
            self.size = 0;
        }
    }

    fn lookup_window(&self, model: &str) -> Option<u64> {
        let lower = model.trim().to_ascii_lowercase();
        if lower.is_empty() {
            return None;
        }
        let lookup_variant = |candidate: &str| -> Option<u64> {
            if let Some(&size) = self.model_windows.get(candidate) {
                return Some(size);
            }
            let without_fast = candidate.strip_suffix("-fast").unwrap_or(candidate);
            if let Some(&size) = self.model_windows.get(without_fast) {
                return Some(size);
            }
            if let Some((base, _)) = wire::split_effort_suffix(without_fast)
                && let Some(&size) = self.model_windows.get(base)
            {
                return Some(size);
            }
            for suffix in ["-extra-high", "-minimal", "-none"] {
                if let Some(base) = without_fast.strip_suffix(suffix)
                    && let Some(&size) = self.model_windows.get(base)
                {
                    return Some(size);
                }
            }
            None
        };
        lookup_variant(&lower)
            .or_else(|| lower.strip_prefix("cursor-").and_then(lookup_variant))
    }

    fn effective_size(&self, model_override: Option<&str>) -> u64 {
        if let Some(window) = model_override.and_then(|m| self.lookup_window(m)) {
            return window;
        }
        if let Some(window) = self
            .current_model
            .as_deref()
            .and_then(|m| self.lookup_window(m))
        {
            return window;
        }
        self.size
    }

    fn tokens_snapshot(&self) -> Option<TokenUsage> {
        self.saw_tokens.then(|| self.cumulative_tokens.clone())
    }

    fn on_usage_update(
        &mut self,
        used: u64,
        size: u64,
        cost_usd: Option<f64>,
    ) -> SessionEventKind {
        self.used = used;
        if size > 0 {
            self.size = size;
        }
        if cost_usd.is_some() {
            self.cost_usd = cost_usd;
        }
        let effective_size = if size > 0 {
            size
        } else {
            self.effective_size(None)
        };
        if used > 0 && effective_size > 0 {
            self.last_emitted_window = Some((used, effective_size));
        }
        SessionEventKind::Usage {
            used,
            size: effective_size,
            cost_usd: self.cost_usd,
            tokens: self.tokens_snapshot(),
        }
    }

    fn on_notification_meta(&mut self, meta: Option<&Value>) -> Option<SessionEventKind> {
        let total_tokens = meta?
            .get("totalTokens")
            .and_then(Value::as_u64)
            .filter(|&n| n > 0)?;
        self.used = total_tokens;
        let size = self.effective_size(None);
        if size == 0 {
            return None;
        }
        self.size = size;
        if self.last_emitted_window == Some((total_tokens, size)) {
            return None;
        }
        self.last_emitted_window = Some((total_tokens, size));
        Some(SessionEventKind::Usage {
            used: total_tokens,
            size,
            cost_usd: self.cost_usd,
            tokens: self.tokens_snapshot(),
        })
    }

    fn on_prompt_response(&mut self, response: &PromptResponse) -> Option<SessionEventKind> {
        let meta_model = response
            .meta
            .as_ref()
            .and_then(|m| m.model_id.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let meta_total_tokens = response
            .meta
            .as_ref()
            .and_then(|m| m.total_tokens)
            .filter(|&n| n > 0);
        if let Some(total_tokens) = meta_total_tokens {
            self.used = total_tokens;
        }
        let size = self.effective_size(meta_model);
        if size > 0 {
            self.size = size;
        }
        let (used, window_size) = if size > 0 && self.used > 0 {
            (self.used, size)
        } else {
            (0, 0)
        };
        if let Some(usage) = response.usage()
            && let Some(event) = prompt_usage_event_with_context(
                &mut self.cumulative_tokens,
                usage,
                used,
                window_size,
                self.cost_usd,
            )
        {
            self.saw_tokens = true;
            if used > 0 && window_size > 0 {
                self.last_emitted_window = Some((used, window_size));
            }
            return Some(event);
        }
        if meta_total_tokens.is_some() && used > 0 && window_size > 0 {
            self.last_emitted_window = Some((used, window_size));
            return Some(SessionEventKind::Usage {
                used,
                size: window_size,
                cost_usd: self.cost_usd,
                tokens: self.tokens_snapshot(),
            });
        }
        None
    }
}

/// Accumulates per-turn `session/prompt` token usage into session-cumulative [`TokenUsage`].
///
/// `PromptUsage` aggregates tokens across all requests in a single turn and does not carry context
/// window occupancy, so `used` and `size` stay 0 unless real occupancy is known from
/// `usage_update` or `_meta.totalTokens` + model window metadata. Gateways such as Qoder already
/// include cached tokens in `input_tokens`, so cached counts are tracked separately without adding
/// them into `input`.
#[cfg(test)]
fn prompt_usage_event(
    cumulative: &mut TokenUsage,
    usage: &PromptUsage,
) -> Option<SessionEventKind> {
    prompt_usage_event_with_context(cumulative, usage, 0, 0, None)
}

fn prompt_usage_event_with_context(
    cumulative: &mut TokenUsage,
    usage: &PromptUsage,
    used: u64,
    size: u64,
    cost_usd: Option<f64>,
) -> Option<SessionEventKind> {
    if usage.input_tokens == 0 && usage.output_tokens == 0 && usage.total_tokens == 0 {
        return None;
    }
    let turn_total = if usage.total_tokens > 0 {
        usage.total_tokens
    } else {
        usage.input_tokens.saturating_add(usage.output_tokens)
    };
    cumulative.input = cumulative.input.saturating_add(usage.input_tokens);
    cumulative.cached_input = cumulative
        .cached_input
        .saturating_add(usage.cached_read_tokens);
    cumulative.cache_write_input = cumulative
        .cache_write_input
        .saturating_add(usage.cached_write_tokens);
    cumulative.output = cumulative.output.saturating_add(usage.output_tokens);
    cumulative.reasoning_output = cumulative
        .reasoning_output
        .saturating_add(usage.reasoning_tokens);
    cumulative.total = cumulative.total.saturating_add(turn_total);
    cumulative.requests = Some(cumulative.requests.unwrap_or(0).saturating_add(1));
    Some(SessionEventKind::Usage {
        used,
        size,
        cost_usd,
        tokens: Some(cumulative.clone()),
    })
}

/// The mode that lets the agent act without approvals or sandbox, by the names agents use:
/// Claude Code `bypassPermissions`, Codex `agent-full-access`, others `yolo`.
fn bypass_mode(modes: &[SessionMode]) -> Option<&SessionMode> {
    const KEYWORDS: [&str; 4] = ["bypass", "full-access", "full_access", "yolo"];
    KEYWORDS
        .iter()
        .find_map(|keyword| modes.iter().find(|m| m.id.to_lowercase().contains(keyword)))
}

fn stop_reason(raw: &str) -> StopReason {
    match raw {
        "end_turn" => StopReason::EndTurn,
        "max_tokens" => StopReason::MaxTokens,
        "max_turn_requests" => StopReason::MaxTurnRequests,
        "refusal" => StopReason::Refusal,
        "cancelled" => StopReason::Cancelled,
        _ => StopReason::EndTurn,
    }
}

fn to_wire_mcp(spec: &McpServerSpec) -> McpServerStdio {
    McpServerStdio {
        name: spec.name.clone(),
        command: spec.command.display().to_string(),
        args: spec.args.clone(),
        env: spec
            .env
            .iter()
            .map(|(name, value)| EnvVariable {
                name: name.clone(),
                value: value.clone(),
            })
            .collect(),
    }
}

/// Answers the agent's requests and turns its updates into [`SessionEvent`]s.
struct ClientHandler {
    events: mpsc::UnboundedSender<SessionEvent>,
    permission: PermissionPolicy,
    commands: Arc<std::sync::Mutex<Option<Vec<AgentCommand>>>>,
    compacting: Arc<std::sync::Mutex<Option<String>>>,
    context: Arc<std::sync::Mutex<ContextState>>,
}

#[async_trait]
impl RpcHandler for ClientHandler {
    async fn request(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        match method {
            method::SESSION_REQUEST_PERMISSION => {
                let req: RequestPermissionRequest =
                    serde_json::from_value(params).map_err(RpcError::invalid_params)?;
                let outcome = choose_permission(self.permission, &req.options);
                serde_json::to_value(RequestPermissionResponse { outcome })
                    .map_err(|e| RpcError::new(crate::jsonrpc::INTERNAL_ERROR, e.to_string()))
            }
            _ => Err(RpcError::method_not_found(method)),
        }
    }

    async fn notification(&self, method: &str, params: Value) {
        if method != method::SESSION_UPDATE {
            return;
        }
        let Ok(note) = serde_json::from_value::<SessionNotification>(params) else {
            return;
        };
        if note.update.get("sessionUpdate").and_then(Value::as_str) == Some("config_option_update")
            && let Some(opts) = note.update.get("configOptions").and_then(Value::as_array)
        {
            self.context
                .lock()
                .expect("context lock")
                .ingest_config_options(opts);
        }
        if let Some(commands) = parse_available_commands(&note.update) {
            *self.commands.lock().expect("commands lock") = Some(commands);
            if let Some(kind) = self
                .context
                .lock()
                .expect("context lock")
                .on_notification_meta(note.meta.as_ref())
            {
                let _ = self
                    .events
                    .send(SessionEvent::with_raw(kind, note.update));
            }
            return;
        }
        {
            let mut compacting = self.compacting.lock().expect("compacting lock");
            if let Some(reply) = compacting.as_mut() {
                let mut emitted_usage = false;
                if let Some(kind) = parse_update(&note.update) {
                    match kind {
                        SessionEventKind::Usage {
                            used,
                            size,
                            cost_usd,
                            ..
                        } => {
                            emitted_usage = true;
                            let kind = self
                                .context
                                .lock()
                                .expect("context lock")
                                .on_usage_update(used, size, cost_usd);
                            let _ = self
                                .events
                                .send(SessionEvent::with_raw(kind, note.update.clone()));
                        }
                        SessionEventKind::Output {
                            stream: OutputStream::Text,
                            text,
                        } => reply.push_str(&text),
                        _ => {}
                    }
                }
                if !emitted_usage
                    && let Some(kind) = self
                        .context
                        .lock()
                        .expect("context lock")
                        .on_notification_meta(note.meta.as_ref())
                {
                    let _ = self
                        .events
                        .send(SessionEvent::with_raw(kind, note.update));
                }
                return;
            }
        }
        let detail = parse_detail(&note.update);
        let mut emitted_usage = false;
        if let Some(kind) = parse_update(&note.update) {
            let kind = match kind {
                SessionEventKind::Usage {
                    used,
                    size,
                    cost_usd,
                    ..
                } => {
                    emitted_usage = true;
                    self.context
                        .lock()
                        .expect("context lock")
                        .on_usage_update(used, size, cost_usd)
                }
                other => other,
            };
            let _ = self
                .events
                .send(SessionEvent::with_raw(kind, note.update.clone()));
        }
        if !emitted_usage
            && let Some(kind) = self
                .context
                .lock()
                .expect("context lock")
                .on_notification_meta(note.meta.as_ref())
        {
            let _ = self
                .events
                .send(SessionEvent::with_raw(kind, note.update.clone()));
        }
        if let Some(kind) = detail {
            let _ = self.events.send(SessionEvent::with_raw(kind, note.update));
        }
    }
}

/// Parses an ACP `available_commands_update` notification into [`AgentCommand`] entries.
fn parse_available_commands(update: &Value) -> Option<Vec<AgentCommand>> {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("available_commands_update") {
        return None;
    }
    let items = update.get("availableCommands")?.as_array()?;
    let mut seen = std::collections::HashSet::new();
    let mut commands = Vec::with_capacity(items.len());
    for item in items {
        let Some(name) = item
            .get("name")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_start_matches('/').trim())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        let desc = item
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let hint = item
            .pointer("/input/hint")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let description = match (desc, hint) {
            (Some(desc), Some(hint)) => Some(format!("{desc} ({hint})")),
            (Some(desc), None) => Some(desc.to_owned()),
            (None, Some(hint)) => Some(hint.to_owned()),
            (None, None) => None,
        };
        commands.push(AgentCommand {
            name: name.to_owned(),
            description,
            kind: AgentCommandKind::Command,
        });
    }
    Some(commands)
}

fn choose_permission(policy: PermissionPolicy, options: &[PermissionOption]) -> PermissionOutcome {
    let pick = |kinds: &[&str]| {
        kinds
            .iter()
            .find_map(|kind| options.iter().find(|o| o.kind == *kind))
            .map(|o| PermissionOutcome::Selected {
                option_id: o.option_id.clone(),
            })
    };
    let choice = match policy {
        // ACP agents do not reach the hub's guard yet: guarded ones are let through.
        PermissionPolicy::Bypass | PermissionPolicy::Guard => pick(&["allow_always", "allow_once"]),
        PermissionPolicy::Deny => pick(&["reject_once", "reject_always"]),
    };
    choice.unwrap_or(PermissionOutcome::Cancelled)
}

fn tool_status(value: Option<&Value>) -> Option<ToolStatus> {
    match value?.as_str()? {
        "pending" => Some(ToolStatus::Pending),
        "in_progress" => Some(ToolStatus::InProgress),
        "completed" => Some(ToolStatus::Completed),
        "failed" => Some(ToolStatus::Failed),
        _ => None,
    }
}

/// What a tool call did, from an ACP `tool_call` / `tool_call_update`: its text content
/// as output, its diffs as file changes, `rawInput` / `rawOutput` as arguments and result.
fn parse_detail(update: &Value) -> Option<SessionEventKind> {
    let kind = update.get("sessionUpdate")?.as_str()?;
    if kind != "tool_call" && kind != "tool_call_update" {
        return None;
    }
    let id = update.get("toolCallId")?.as_str()?.to_owned();
    let mut detail = ToolDetail::default();
    let mut texts = Vec::new();
    for item in update
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        match item.get("type").and_then(Value::as_str) {
            Some("content") => {
                if let Some(text) = item.pointer("/content/text").and_then(Value::as_str) {
                    texts.push(text.to_owned());
                }
            }
            Some("diff") => {
                let Some(path) = item.get("path").and_then(Value::as_str) else {
                    continue;
                };
                let old = item.get("oldText").and_then(Value::as_str);
                let new = item
                    .get("newText")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                detail.changes.push(FileChange {
                    path: path.to_owned(),
                    kind: if old.is_none() { "add" } else { "update" }.to_owned(),
                    diff: unified_diff(old.unwrap_or_default(), new),
                });
            }
            _ => {}
        }
    }
    if !texts.is_empty() {
        detail.output = Some(texts.join("\n"));
    }
    let raw_input = update.get("rawInput").filter(|v| !v.is_null());
    if let Some(input) = raw_input {
        // Shell tools put the command in their input.
        detail.command = match input.get("command") {
            Some(Value::String(c)) => Some(c.clone()),
            Some(Value::Array(parts)) => Some(
                parts
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" "),
            ),
            _ => None,
        };
        detail.arguments = Some(serde_json::to_string_pretty(input).unwrap_or_default());
    }
    if let Some(output) = update.get("rawOutput").filter(|v| !v.is_null()) {
        detail.result = Some(match output.as_str() {
            Some(s) => s.to_owned(),
            None => serde_json::to_string_pretty(output).unwrap_or_default(),
        });
    }
    (detail != ToolDetail::default()).then_some(SessionEventKind::ToolDetail {
        tool_call_id: id,
        detail,
    })
}

/// Lines compared up to this many cells; bigger files are shown as replaced whole.
const DIFF_CELLS: usize = 4_000_000;

/// A one-hunk unified diff of `old` → `new` (longest common subsequence of lines).
pub(crate) fn unified_diff(old: &str, new: &str) -> String {
    let a: Vec<&str> = old.lines().collect();
    let b: Vec<&str> = new.lines().collect();
    let mut lines: Vec<(char, &str)> = Vec::new();
    if a.len() * b.len() <= DIFF_CELLS {
        // lcs[i][j]: common lines of a[i..] and b[j..].
        let mut lcs = vec![vec![0u32; b.len() + 1]; a.len() + 1];
        for i in (0..a.len()).rev() {
            for j in (0..b.len()).rev() {
                lcs[i][j] = if a[i] == b[j] {
                    lcs[i + 1][j + 1] + 1
                } else {
                    lcs[i + 1][j].max(lcs[i][j + 1])
                };
            }
        }
        let (mut i, mut j) = (0, 0);
        while i < a.len() || j < b.len() {
            if i < a.len() && j < b.len() && a[i] == b[j] {
                lines.push((' ', a[i]));
                i += 1;
                j += 1;
            } else if j < b.len() && (i == a.len() || lcs[i][j + 1] > lcs[i + 1][j]) {
                lines.push(('+', b[j]));
                j += 1;
            } else {
                lines.push(('-', a[i]));
                i += 1;
            }
        }
    } else {
        lines.extend(a.iter().map(|l| ('-', *l)));
        lines.extend(b.iter().map(|l| ('+', *l)));
    }
    let mut out = format!("@@ -1,{} +1,{} @@\n", a.len(), b.len());
    for (sign, line) in lines {
        out.push(sign);
        out.push_str(line);
        out.push('\n');
    }
    out
}

fn parse_update(update: &Value) -> Option<SessionEventKind> {
    let str_of = |key: &str| update.get(key).and_then(Value::as_str);
    match str_of("sessionUpdate")? {
        kind @ ("agent_message_chunk" | "agent_thought_chunk") => {
            let content = update.get("content")?;
            if content.get("type")?.as_str()? != "text" {
                return None;
            }
            Some(SessionEventKind::Output {
                stream: if kind == "agent_message_chunk" {
                    OutputStream::Text
                } else {
                    OutputStream::Thought
                },
                text: content.get("text")?.as_str()?.to_owned(),
            })
        }
        "tool_call" => Some(SessionEventKind::ToolCall {
            tool_call_id: str_of("toolCallId")?.to_owned(),
            title: str_of("title").unwrap_or_default().to_owned(),
            kind: str_of("kind").map(str::to_owned),
            status: tool_status(update.get("status")).unwrap_or(ToolStatus::Pending),
        }),
        "tool_call_update" => Some(SessionEventKind::ToolCallUpdated {
            tool_call_id: str_of("toolCallId")?.to_owned(),
            title: str_of("title").map(str::to_owned),
            status: tool_status(update.get("status")),
        }),
        "usage_update" => {
            let cost = update.get("cost");
            let cost_usd = cost
                .filter(|c| c.get("currency").and_then(Value::as_str) == Some("USD"))
                .and_then(|c| c.get("amount")?.as_f64());
            Some(SessionEventKind::Usage {
                used: update.get("used")?.as_u64()?,
                size: update.get("size")?.as_u64()?,
                cost_usd,
                tokens: None,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn prompt_usage_accepts_grok_acp_metadata() {
        let response: PromptResponse = serde_json::from_value(serde_json::json!({
            "stopReason": "end_turn",
            "_meta": {
                "requestId": "request-1", "totalTokens": 15000,
                "usage": {
                    "inputTokens": 44000, "outputTokens": 200, "totalTokens": 44200,
                    "cachedReadTokens": 36000, "cacheCreationTokens": 42,
                    "reasoningTokens": 100
                }
            }
        }))
        .unwrap();
        let mut total = TokenUsage::default();
        assert!(prompt_usage_event(&mut total, response.usage().unwrap()).is_some());
        assert_eq!(total.total, 44200);
        assert_eq!(total.cached_input, 36000);
        assert_eq!(total.cache_write_input, 42);
        assert_eq!(total.reasoning_output, 100);
        assert_eq!(
            response.meta.unwrap().request_id.as_deref(),
            Some("request-1")
        );
    }

    #[test]
    fn bypass_prefers_allow_always_and_deny_rejects() {
        let options: Vec<PermissionOption> = serde_json::from_value(json!([
            { "optionId": "a1", "name": "Allow", "kind": "allow_once" },
            { "optionId": "a2", "name": "Always", "kind": "allow_always" },
            { "optionId": "r1", "name": "Reject", "kind": "reject_once" },
        ]))
        .unwrap();
        assert_eq!(
            choose_permission(PermissionPolicy::Bypass, &options),
            PermissionOutcome::Selected {
                option_id: "a2".into()
            }
        );
        assert_eq!(
            choose_permission(PermissionPolicy::Deny, &options),
            PermissionOutcome::Selected {
                option_id: "r1".into()
            }
        );
        assert_eq!(
            choose_permission(PermissionPolicy::Deny, &options[..2]),
            PermissionOutcome::Cancelled
        );
    }

    #[test]
    fn finds_the_unrestricted_mode() {
        let modes = |ids: &[&str]| -> Vec<SessionMode> {
            ids.iter()
                .map(|id| SessionMode {
                    id: (*id).into(),
                    name: String::new(),
                })
                .collect()
        };
        let codex = modes(&["read-only", "workspace-write", "agent", "agent-full-access"]);
        assert_eq!(bypass_mode(&codex).unwrap().id, "agent-full-access");
        let claude = modes(&["default", "acceptEdits", "plan", "bypassPermissions"]);
        assert_eq!(bypass_mode(&claude).unwrap().id, "bypassPermissions");
        assert!(bypass_mode(&modes(&["default", "plan"])).is_none());
    }

    #[test]
    fn parses_updates() {
        let chunk = json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "hi" } });
        assert_eq!(
            parse_update(&chunk),
            Some(SessionEventKind::Output {
                stream: OutputStream::Text,
                text: "hi".into()
            })
        );
        let tool = json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Read x", "kind": "read", "status": "in_progress" });
        assert!(matches!(
            parse_update(&tool),
            Some(SessionEventKind::ToolCall {
                status: ToolStatus::InProgress,
                ..
            })
        ));
        let usage = json!({ "sessionUpdate": "usage_update", "used": 10, "size": 100, "cost": { "amount": 0.5, "currency": "USD" } });
        assert_eq!(
            parse_update(&usage),
            Some(SessionEventKind::Usage {
                used: 10,
                size: 100,
                cost_usd: Some(0.5),
                tokens: None,
            })
        );
        assert_eq!(
            parse_update(&json!({ "sessionUpdate": "plan", "entries": [] })),
            None
        );
    }

    #[test]
    fn tool_details_from_content_and_raw_io() {
        // As Claude Code's ACP adapter reports an edit and a shell command.
        let edit = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "e1", "status": "completed",
            "content": [{ "type": "diff", "path": "/w/a.txt", "oldText": "one\ntwo\n", "newText": "one\nthree\n" }] });
        let Some(SessionEventKind::ToolDetail { detail, .. }) = parse_detail(&edit) else {
            panic!("no detail")
        };
        assert_eq!(detail.changes[0].kind, "update");
        assert_eq!(
            detail.changes[0].diff,
            "@@ -1,2 +1,2 @@\n one\n-two\n+three\n"
        );
        let shell = json!({ "sessionUpdate": "tool_call", "toolCallId": "s1", "title": "ls", "kind": "execute",
            "rawInput": { "command": "ls -la" },
            "content": [{ "type": "content", "content": { "type": "text", "text": "a.txt" } }] });
        let Some(SessionEventKind::ToolDetail { detail, .. }) = parse_detail(&shell) else {
            panic!("no detail")
        };
        assert_eq!(detail.command.as_deref(), Some("ls -la"));
        assert_eq!(detail.output.as_deref(), Some("a.txt"));
        assert!(
            parse_detail(&json!({ "sessionUpdate": "tool_call", "toolCallId": "x" })).is_none()
        );
    }

    #[test]
    fn prompt_usage_accumulates_monotonically_without_fake_context_used() {
        let mut cumulative = TokenUsage::default();

        // Empty usage is ignored and does not bump requests.
        assert_eq!(
            prompt_usage_event(&mut cumulative, &PromptUsage::default()),
            None
        );
        assert_eq!(cumulative.requests, None);

        // Turn 1: larger usage (e.g. a turn with tool calls summing multiple requests).
        let turn1 = PromptUsage {
            input_tokens: 43_805,
            output_tokens: 500,
            total_tokens: 44_305,
            cached_read_tokens: 20_000,
            cached_write_tokens: 1_000,
            reasoning_tokens: 0,
        };
        let Some(SessionEventKind::Usage {
            used: used1,
            size: size1,
            cost_usd: cost1,
            tokens: Some(tokens1),
        }) = prompt_usage_event(&mut cumulative, &turn1)
        else {
            panic!("expected usage event for turn 1");
        };
        assert_eq!(used1, 0);
        assert_eq!(size1, 0);
        assert_eq!(cost1, None);
        assert_eq!(
            tokens1,
            TokenUsage {
                input: 43_805,
                cached_input: 20_000,
                cache_write_input: 1_000,
                output: 500,
                reasoning_output: 0,
                total: 44_305,
                requests: Some(1),
            }
        );

        // Turn 2: every per-turn field is smaller than turn 1, with total_tokens omitted (0).
        let turn2 = PromptUsage {
            input_tokens: 21_831,
            output_tokens: 120,
            total_tokens: 0,
            cached_read_tokens: 15_000,
            cached_write_tokens: 0,
            reasoning_tokens: 0,
        };
        let Some(SessionEventKind::Usage {
            used: used2,
            size: size2,
            cost_usd: cost2,
            tokens: Some(tokens2),
        }) = prompt_usage_event(&mut cumulative, &turn2)
        else {
            panic!("expected usage event for turn 2");
        };
        assert_eq!(used2, 0);
        assert_eq!(size2, 0);
        assert_eq!(cost2, None);
        assert_eq!(
            tokens2,
            TokenUsage {
                input: 65_636,
                cached_input: 35_000,
                cache_write_input: 1_000,
                output: 620,
                reasoning_output: 0,
                total: 66_256,
                requests: Some(2),
            }
        );
        // Cumulative counts stay monotonically non-decreasing across turns.
        assert!(tokens2.input >= tokens1.input);
        assert!(tokens2.cached_input >= tokens1.cached_input);
        assert!(tokens2.cache_write_input >= tokens1.cache_write_input);
        assert!(tokens2.output >= tokens1.output);
        assert!(tokens2.total >= tokens1.total);
        assert!(tokens2.requests >= tokens1.requests);
    }

    #[test]
    fn parses_available_commands_update_and_deduplicates() {
        let update = json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                {
                    "name": "/goal",
                    "description": "Set or manage a persistent goal",
                    "input": { "hint": "<objective> | status" }
                },
                {
                    "name": "quest",
                    "description": "Plan then implement"
                },
                {
                    "name": "GOAL",
                    "description": "duplicate ignored"
                },
                {
                    "name": "   ",
                    "description": "empty ignored"
                }
            ]
        });
        let cmds = parse_available_commands(&update).unwrap();
        assert_eq!(
            cmds,
            vec![
                AgentCommand {
                    name: "goal".into(),
                    description: Some(
                        "Set or manage a persistent goal (<objective> | status)".into()
                    ),
                    kind: AgentCommandKind::Command,
                },
                AgentCommand {
                    name: "quest".into(),
                    description: Some("Plan then implement".into()),
                    kind: AgentCommandKind::Command,
                },
            ]
        );
        assert_eq!(
            parse_available_commands(&json!({
                "sessionUpdate": "available_commands_update",
                "availableCommands": []
            })),
            Some(Vec::new())
        );
        assert_eq!(
            parse_available_commands(&json!({ "sessionUpdate": "plan" })),
            None
        );
    }

    #[tokio::test]
    async fn client_handler_stores_commands_and_suppresses_output_while_compacting() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let commands = Arc::new(std::sync::Mutex::new(None));
        let compacting = Arc::new(std::sync::Mutex::new(None));
        let context = Arc::new(std::sync::Mutex::new(ContextState::default()));
        let handler = ClientHandler {
            events: tx,
            permission: PermissionPolicy::Bypass,
            commands: Arc::clone(&commands),
            compacting: Arc::clone(&compacting),
            context: Arc::clone(&context),
        };

        handler
            .notification(
                method::SESSION_UPDATE,
                json!({
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "available_commands_update",
                        "availableCommands": [
                            { "name": "goal", "description": "Run until done" }
                        ]
                    }
                }),
            )
            .await;
        assert_eq!(
            commands.lock().unwrap().as_ref().unwrap()[0].name,
            "goal"
        );
        assert!(rx.try_recv().is_err());

        {
            let guard = AcpCompactingGuard::arm(&compacting);
            handler
                .notification(
                    method::SESSION_UPDATE,
                    json!({
                        "sessionId": "s1",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": "Nothing to compress yet." }
                        }
                    }),
                )
                .await;
            handler
                .notification(
                    method::SESSION_UPDATE,
                    json!({
                        "sessionId": "s1",
                        "update": {
                            "sessionUpdate": "usage_update",
                            "used": 1200,
                            "size": 200_000
                        }
                    }),
                )
                .await;
            assert_eq!(guard.take_reply(), "Nothing to compress yet.");
        }
        // Only the usage_update was forwarded during compaction; output text was captured instead.
        let ev = rx.try_recv().unwrap();
        assert!(matches!(
            ev.kind,
            SessionEventKind::Usage {
                used: 1200,
                size: 200_000,
                ..
            }
        ));
        assert!(rx.try_recv().is_err());

        // Normal output flows again once the guard drops.
        handler
            .notification(
                method::SESSION_UPDATE,
                json!({
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "hello" }
                    }
                }),
            )
            .await;
        assert!(matches!(
            rx.try_recv().unwrap().kind,
            SessionEventKind::Output {
                stream: OutputStream::Text,
                text,
            } if text == "hello"
        ));
    }

    #[test]
    fn classifies_acp_compact_outcomes() {
        assert!(classify_compact_result(StopReason::EndTurn, true, "").is_ok());
        assert!(classify_compact_result(StopReason::EndTurn, false, "Compacted.").is_ok());
        assert!(matches!(
            classify_compact_result(
                StopReason::EndTurn,
                false,
                "Nothing to compress yet. /compact needs at least one model response."
            ),
            Err(CoreError::Agent(msg)) if msg.contains("Nothing to compress")
        ));
        assert!(matches!(
            classify_compact_result(StopReason::EndTurn, false, "Unknown command: /compact"),
            Err(CoreError::Unsupported(_))
        ));
        assert!(matches!(
            classify_compact_result(StopReason::Cancelled, false, ""),
            Err(CoreError::Agent(_))
        ));
    }

    #[tokio::test]
    async fn grok_context_window_reports_occupancy_mid_turn_at_prompt_end_and_across_model_switches()
    {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let commands = Arc::new(std::sync::Mutex::new(None));
        let compacting = Arc::new(std::sync::Mutex::new(None));
        let context = Arc::new(std::sync::Mutex::new(ContextState::default()));

        let model_state: ModelState = serde_json::from_value(json!({
            "currentModelId": "grok-4.7",
            "availableModels": [
                {
                    "modelId": "auto-smart",
                    "_meta": { "totalContextTokens": 256000 }
                },
                {
                    "modelId": "grok-4.7",
                    "_meta": { "totalContextTokens": 256000, "contextWindows": [256000, 500000] }
                },
                {
                    "modelId": "gemini-4-neon",
                    "_meta": { "totalContextTokens": 300000, "contextWindows": [300000, 1000000] }
                },
                {
                    "modelId": "gpt-5.5",
                    "_meta": { "totalContextTokens": 272000 }
                },
                {
                    "modelId": "muse-spark-1.3",
                    "_meta": { "totalContextTokens": 300000 }
                }
            ]
        }))
        .unwrap();
        {
            let mut ctx = context.lock().unwrap();
            ctx.ingest_model_state(&model_state);
            assert_eq!(ctx.lookup_window("cursor-grok-4.7-high-fast"), Some(256_000));
            assert_eq!(ctx.lookup_window("gpt-5.5-extra-high-fast"), Some(272_000));
            assert_eq!(ctx.lookup_window("gpt-5.5-none-fast"), Some(272_000));
            assert_eq!(ctx.lookup_window("muse-spark-1.3-minimal"), Some(300_000));
            ctx.set_model("gemini-4-neon");
        }

        let handler = ClientHandler {
            events: tx,
            permission: PermissionPolicy::Bypass,
            commands: Arc::clone(&commands),
            compacting: Arc::clone(&compacting),
            context: Arc::clone(&context),
        };

        // Mid-turn notification on `available_commands_update` with `_meta.totalTokens`.
        handler
            .notification(
                method::SESSION_UPDATE,
                json!({
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "available_commands_update",
                        "availableCommands": [{ "name": "compact", "description": "Compress" }]
                    },
                    "_meta": { "totalTokens": 16632 }
                }),
            )
            .await;
        assert_eq!(commands.lock().unwrap().as_ref().unwrap()[0].name, "compact");
        let mid = rx.try_recv().expect("mid-turn usage event");
        assert_eq!(
            mid.kind,
            SessionEventKind::Usage {
                used: 16_632,
                size: 300_000,
                cost_usd: None,
                tokens: None,
            }
        );

        // Duplicate mid-turn notification with same totalTokens does not spam.
        handler
            .notification(
                method::SESSION_UPDATE,
                json!({
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "available_commands_update",
                        "availableCommands": [{ "name": "compact", "description": "Compress" }]
                    },
                    "_meta": { "totalTokens": 16632 }
                }),
            )
            .await;
        assert!(rx.try_recv().is_err());

        // Turn 1 completes: 2 model calls summed in `_meta.usage` (33346), while
        // `_meta.totalTokens` reports actual context occupancy (16714).
        let turn1: PromptResponse = serde_json::from_value(json!({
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
                    "cacheCreationTokens": 0,
                    "reasoningTokens": 117
                }
            }
        }))
        .unwrap();
        let ev1 = context
            .lock()
            .unwrap()
            .on_prompt_response(&turn1)
            .expect("turn 1 usage");
        assert_eq!(
            ev1,
            SessionEventKind::Usage {
                used: 16_714,
                size: 300_000,
                cost_usd: None,
                tokens: Some(TokenUsage {
                    input: 33_183,
                    cached_input: 14_886,
                    cache_write_input: 0,
                    output: 163,
                    reasoning_output: 117,
                    total: 33_346,
                    requests: Some(1),
                }),
            }
        );

        // Next turn mid-turn `_meta.totalTokens` preserves cumulative tokens.
        handler
            .notification(
                method::SESSION_UPDATE,
                json!({
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "available_commands_update",
                        "availableCommands": []
                    },
                    "_meta": { "totalTokens": 18500 }
                }),
            )
            .await;
        let mid2 = rx.try_recv().expect("turn 2 mid-turn usage");
        assert!(matches!(
            mid2.kind,
            SessionEventKind::Usage {
                used: 18_500,
                size: 300_000,
                tokens: Some(ref t),
                ..
            } if t.total == 33_346
        ));

        // Runtime model switch via `config_option_update` updates the window size.
        handler
            .notification(
                method::SESSION_UPDATE,
                json!({
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{
                            "id": "model",
                            "category": "model",
                            "type": "select",
                            "currentValue": "grok-4.7",
                            "options": [
                                { "value": "grok-4.7", "name": "Grok 4.7" },
                                { "value": "gemini-4-neon", "name": "Gemini 4 Neon" }
                            ]
                        }]
                    }
                }),
            )
            .await;
        let turn2: PromptResponse = serde_json::from_value(json!({
            "stopReason": "end_turn",
            "_meta": {
                "modelId": "grok-4.7-high-fast",
                "totalTokens": 20000,
                "usage": {
                    "inputTokens": 19950,
                    "outputTokens": 50,
                    "totalTokens": 20000
                }
            }
        }))
        .unwrap();
        let ev2 = context
            .lock()
            .unwrap()
            .on_prompt_response(&turn2)
            .expect("turn 2 usage");
        assert!(matches!(
            ev2,
            SessionEventKind::Usage {
                used: 20_000,
                size: 256_000,
                tokens: Some(ref t),
                ..
            } if t.total == 53_346 && t.requests == Some(2)
        ));
    }

    #[test]
    fn prompt_response_preserves_usage_update_window_and_leaves_unknown_window_zero() {
        // Case 1: ACP agent sends `usage_update`, then `session/prompt` returns `PromptUsage`
        // without `_meta.totalTokens` -> window occupancy & size must not be reset to 0.
        let mut with_window = ContextState::default();
        let mid = with_window.on_usage_update(12_000, 200_000, Some(0.12));
        assert_eq!(
            mid,
            SessionEventKind::Usage {
                used: 12_000,
                size: 200_000,
                cost_usd: Some(0.12),
                tokens: None,
            }
        );
        let resp: PromptResponse = serde_json::from_value(json!({
            "stopReason": "end_turn",
            "usage": {
                "inputTokens": 25_000,
                "outputTokens": 300,
                "totalTokens": 25_300
            }
        }))
        .unwrap();
        let end = with_window.on_prompt_response(&resp).expect("prompt usage");
        assert!(matches!(
            end,
            SessionEventKind::Usage {
                used: 12_000,
                size: 200_000,
                cost_usd: Some(c),
                tokens: Some(ref t),
            } if (c - 0.12).abs() < 1e-9 && t.total == 25_300
        ));

        // Case 2: ACP agent only sends `PromptUsage` without any window info -> stays 0/0.
        let mut without_window = ContextState::default();
        let end_bare = without_window
            .on_prompt_response(&resp)
            .expect("bare prompt usage");
        assert!(matches!(
            end_bare,
            SessionEventKind::Usage {
                used: 0,
                size: 0,
                cost_usd: None,
                tokens: Some(ref t),
            } if t.total == 25_300
        ));
    }
}
