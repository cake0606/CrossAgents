//! The terminal routes (`crate::terminal`), seamlessly serving both hub-local PTYs and remote
//! node PTYs (`CreateTerminalRequest.node`). All admin (`crate::access`): whoever reaches them
//! runs commands as the target machine's user. Output is one long SSE stream and input ordinary
//! requests, so they pass the same token check and the same relay as everything else.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use crossagents_api_types::{
    CreateTerminalRequest, ListTerminalsResponse, NodeRpcOp, NodeTerminalAttachResponse,
    TerminalFrame, TerminalInfo, TerminalInputRequest, TerminalInputResponse,
    TerminalResizeRequest, TerminalTakeoverRequest, TerminalTier,
};
use crossagents_core::CoreError;
use futures::Stream;
use serde::Deserialize;
use tokio::sync::{broadcast, mpsc};
use tokio_stream::wrappers::ReceiverStream;

use crate::api::{ApiResult, AppState};
use crate::terminal::{Attached, Terminals};

const TERMINAL_RPC_TIMEOUT: Duration = Duration::from_secs(20);

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/v1/terminals", get(list_terminals).post(create_terminal))
        .route("/v1/terminals/{id}", delete(close_terminal))
        .route("/v1/terminals/{id}/output", get(terminal_output))
        .route("/v1/terminals/{id}/input", post(terminal_input))
        .route("/v1/terminals/{id}/resize", post(terminal_resize))
        .route("/v1/terminals/{id}/takeover", post(terminal_takeover))
}

/// Runs what may block on a process or a PTY away from the server's threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, CoreError> + Send + 'static,
) -> Result<T, CoreError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|err| CoreError::Agent(format!("terminal task failed: {err}")))?
}

fn remote_node_target(node: Option<&str>) -> Option<&str> {
    node.map(str::trim)
        .filter(|n| !n.is_empty() && !n.eq_ignore_ascii_case(crate::builtin_node::LOCAL))
}

#[derive(Deserialize, Default)]
struct ListTerminalsQuery {
    tier: Option<TerminalTier>,
    #[serde(default)]
    include_system: bool,
}

async fn list_terminals(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ListTerminalsQuery>,
) -> Json<ListTerminalsResponse> {
    let mut terminals = state.terminals.list_filtered(query.tier, query.include_system);
    let remote_ids = state
        .remote_nodes
        .online_ids(Some(crossagents_node::CAPABILITY_TERMINAL))
        .await;
    if !remote_ids.is_empty() {
        let fetched = futures::future::join_all(remote_ids.into_iter().map(|device_id| {
            let remote = state.remote_nodes.clone();
            let tier = query.tier;
            let include_system = query.include_system;
            async move {
                let resp = remote
                    .call::<ListTerminalsResponse>(
                        &device_id,
                        NodeRpcOp::TerminalList {
                            tier,
                            include_system,
                        },
                        Duration::from_secs(5),
                    )
                    .await
                    .ok()?;
                Some((device_id, resp.terminals))
            }
        }))
        .await;
        for (device_id, list) in fetched.into_iter().flatten() {
            for mut info in list {
                info.node = Some(device_id.clone());
                let _ = state
                    .remote_nodes
                    .register_remote_terminal(&info.id, &device_id)
                    .await;
                terminals.push(info);
            }
        }
    }
    Json(ListTerminalsResponse { terminals })
}

async fn create_terminal(
    State(state): State<Arc<AppState>>,
    axum::Extension(grant): axum::Extension<crate::access::Grant>,
    Json(req): Json<CreateTerminalRequest>,
) -> ApiResult<(StatusCode, Json<TerminalInfo>)> {
    if let Some(node) = remote_node_target(req.node.as_deref()) {
        let info = state
            .remote_nodes
            .resolve_online(node)
            .await
            .ok_or_else(|| CoreError::Agent(format!("节点 {node:?} 当前离线，无法打开终端")))?;
        if !state
            .remote_nodes
            .has_capability(&info.id, crossagents_node::CAPABILITY_TERMINAL)
            .await
        {
            return Err(CoreError::Unsupported(format!(
                "节点 {} 版本较旧，暂不支持远程终端",
                info.name
            ))
            .into());
        }
        let mut forwarded = req.clone();
        forwarded.node = None;
        let mut created: TerminalInfo = state
            .remote_nodes
            .call(
                &info.id,
                NodeRpcOp::TerminalCreate(forwarded),
                TERMINAL_RPC_TIMEOUT,
            )
            .await?;
        created.node = Some(info.id.clone());
        let _ = state
            .remote_nodes
            .register_remote_terminal(&created.id, &info.id)
            .await;
        return Ok((StatusCode::CREATED, Json(created)));
    }

    let owner = if let crate::access::Grant::Device { id, .. } = grant {
        let cancel = state
            .devices
            .cancellation(&id)
            .await
            .ok_or_else(|| CoreError::Conflict("device revoked".into()))?;
        Some((id, cancel))
    } else {
        None
    };
    let terminals = state.terminals.clone();
    let info = blocking(move || terminals.create(&req, owner)).await?;
    Ok((StatusCode::CREATED, Json(info)))
}

async fn close_terminal(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    if let Some(device_id) = state.remote_nodes.remote_terminal_owner(&id).await {
        let _: serde_json::Value = state
            .remote_nodes
            .call(
                &device_id,
                NodeRpcOp::TerminalClose { id: id.clone() },
                TERMINAL_RPC_TIMEOUT,
            )
            .await?;
        state.remote_nodes.remove_remote_terminal(&id).await;
        return Ok(StatusCode::NO_CONTENT);
    }
    let terminals = state.terminals.clone();
    blocking(move || terminals.close(&id)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct OutputQuery {
    /// Who is reading: one window's terminal, across its reconnects.
    connection: String,
}

async fn terminal_output(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(query): Query<OutputQuery>,
) -> ApiResult<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>> {
    if let Some(device_id) = state.remote_nodes.remote_terminal_owner(&id).await {
        // Subscribe BEFORE issuing attach so no live frame between snapshot and stream is missed.
        let live = state
            .remote_nodes
            .register_remote_terminal(&id, &device_id)
            .await;
        let attached: NodeTerminalAttachResponse = state
            .remote_nodes
            .call(
                &device_id,
                NodeRpcOp::TerminalAttach {
                    id: id.clone(),
                    connection: query.connection.clone(),
                },
                TERMINAL_RPC_TIMEOUT,
            )
            .await?;
        let (tx, rx) = mpsc::channel(64);
        tokio::spawn(forward_remote(
            state.remote_nodes.clone(),
            device_id,
            id,
            query.connection,
            attached,
            live,
            tx,
            state.shutdown.clone(),
        ));
        let stream = ReceiverStream::new(rx);
        return Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))));
    }

    let terminals = state.terminals.clone();
    let attached = blocking(move || terminals.attach(&id, &query.connection)).await?;
    let (tx, rx) = mpsc::channel(64);
    tokio::spawn(forward(attached, tx, state.shutdown.clone()));
    let stream = ReceiverStream::new(rx);
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

/// Streams a remote node's PTY output: initial `vt100` snapshot followed by live frames pushed
/// via `POST /v1/node/terminal-frames/{id}`, detaching cleanly when the SSE client leaves.
#[allow(clippy::too_many_arguments)]
async fn forward_remote(
    remote_nodes: Arc<crate::remote_nodes::RemoteNodes>,
    device_id: String,
    terminal_id: String,
    connection: String,
    attached: NodeTerminalAttachResponse,
    mut live: broadcast::Receiver<TerminalFrame>,
    tx: mpsc::Sender<Result<SseEvent, Infallible>>,
    shutdown: tokio_util::sync::CancellationToken,
) {
    if !send(&tx, &attached.snapshot).await {
        detach_remote(&remote_nodes, &device_id, &terminal_id, &connection).await;
        return;
    }
    if let Some(exit) = attached.exit {
        send(&tx, &exit).await;
        detach_remote(&remote_nodes, &device_id, &terminal_id, &connection).await;
        return;
    }
    loop {
        let frame = tokio::select! {
            () = shutdown.cancelled() => break,
            () = tx.closed() => break,
            frame = live.recv() => frame,
        };
        let frame = match frame {
            Ok(frame) => frame,
            Err(broadcast::error::RecvError::Lagged(_)) => {
                // Re-request a fresh vt100 screen snapshot from the remote node.
                match remote_nodes
                    .call::<NodeTerminalAttachResponse>(
                        &device_id,
                        NodeRpcOp::TerminalAttach {
                            id: terminal_id.clone(),
                            connection: connection.clone(),
                        },
                        Duration::from_secs(10),
                    )
                    .await
                {
                    Ok(fresh) => fresh.snapshot,
                    Err(_) => break,
                }
            }
            Err(broadcast::error::RecvError::Closed) => break,
        };
        if !send(&tx, &frame).await || matches!(frame, TerminalFrame::Exit { .. }) {
            break;
        }
    }
    detach_remote(&remote_nodes, &device_id, &terminal_id, &connection).await;
}

async fn detach_remote(
    remote_nodes: &crate::remote_nodes::RemoteNodes,
    device_id: &str,
    terminal_id: &str,
    connection: &str,
) {
    let _ = remote_nodes
        .call::<serde_json::Value>(
            device_id,
            NodeRpcOp::TerminalDetach {
                id: terminal_id.to_owned(),
                connection: connection.to_owned(),
            },
            Duration::from_secs(5),
        )
        .await;
}

/// Sends a connection the screen, then everything after it, until the shell or the connection ends.
async fn forward(
    attached: Attached,
    tx: mpsc::Sender<Result<SseEvent, Infallible>>,
    shutdown: tokio_util::sync::CancellationToken,
) {
    let Attached {
        terminal,
        snapshot,
        mut live,
        exit,
        guard: _guard,
    } = attached;
    if !send(&tx, &snapshot).await {
        return;
    }
    if let Some(exit) = exit {
        send(&tx, &exit).await;
        return;
    }
    loop {
        let frame = tokio::select! {
            () = shutdown.cancelled() => return,
            () = tx.closed() => return,
            frame = live.recv() => frame,
        };
        let frame = match frame {
            Ok(frame) => frame,
            // It fell behind: what it missed is in the screen as it is now.
            Err(broadcast::error::RecvError::Lagged(_)) => Terminals::resnapshot(&terminal),
            Err(broadcast::error::RecvError::Closed) => return,
        };
        if !send(&tx, &frame).await || matches!(frame, TerminalFrame::Exit { .. }) {
            return;
        }
    }
}

/// Whether the connection is still there.
async fn send(tx: &mpsc::Sender<Result<SseEvent, Infallible>>, frame: &TerminalFrame) -> bool {
    match SseEvent::default().json_data(frame) {
        Ok(event) => tx.send(Ok(event)).await.is_ok(),
        Err(err) => {
            tracing::warn!(error = %err, "cannot encode a terminal frame");
            true
        }
    }
}

async fn terminal_input(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<TerminalInputRequest>,
) -> ApiResult<Json<TerminalInputResponse>> {
    if let Some(device_id) = state.remote_nodes.remote_terminal_owner(&id).await {
        let resp: TerminalInputResponse = state
            .remote_nodes
            .call(
                &device_id,
                NodeRpcOp::TerminalInput { id, req },
                TERMINAL_RPC_TIMEOUT,
            )
            .await?;
        return Ok(Json(resp));
    }
    let terminals = state.terminals.clone();
    let acked = blocking(move || terminals.input(&id, &req.connection, req.seq, &req.data)).await?;
    Ok(Json(TerminalInputResponse { acked }))
}

async fn terminal_resize(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<TerminalResizeRequest>,
) -> ApiResult<StatusCode> {
    if let Some(device_id) = state.remote_nodes.remote_terminal_owner(&id).await {
        let _: serde_json::Value = state
            .remote_nodes
            .call(
                &device_id,
                NodeRpcOp::TerminalResize { id, req },
                TERMINAL_RPC_TIMEOUT,
            )
            .await?;
        return Ok(StatusCode::NO_CONTENT);
    }
    let terminals = state.terminals.clone();
    blocking(move || terminals.resize(&id, &req.connection, req.cols, req.rows)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn terminal_takeover(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<TerminalTakeoverRequest>,
) -> ApiResult<StatusCode> {
    if let Some(device_id) = state.remote_nodes.remote_terminal_owner(&id).await {
        let _: serde_json::Value = state
            .remote_nodes
            .call(
                &device_id,
                NodeRpcOp::TerminalTakeover { id, req },
                TERMINAL_RPC_TIMEOUT,
            )
            .await?;
        return Ok(StatusCode::NO_CONTENT);
    }
    let terminals = state.terminals.clone();
    blocking(move || terminals.takeover(&id, &req.connection)).await?;
    Ok(StatusCode::NO_CONTENT)
}
