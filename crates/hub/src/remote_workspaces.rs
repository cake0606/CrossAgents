//! `WorkspaceProvider` implementation backed by a connected remote execution node
//! (`NodeRpcOp::Workspace`), enabling full Work / Run git worktree & check orchestration
//! pinned to a single remote node.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use crossagents_api_types::{
    NodeExecResponse, NodeRpcOp, NodeRunChecksConfig, NodeWorkspaceOp, NodeWorkspaceSynced,
};
use crossagents_core::{CheckResult, CoreError, LandMode};
use crossagents_orchestrator::project::{RunCheck, RunChecks};
use crossagents_orchestrator::workspace::{NodeWorkspaceResolver, Synced, WorkspaceProvider};

use crate::remote_nodes::RemoteNodes;

const GIT_RPC_TIMEOUT: Duration = Duration::from_secs(120);

/// Resolves remote [`WorkspaceProvider`] instances and worktrees directories via [`RemoteNodes`].
pub struct HubNodeWorkspaceResolver {
    remote_nodes: Arc<RemoteNodes>,
}

impl HubNodeWorkspaceResolver {
    pub fn new(remote_nodes: Arc<RemoteNodes>) -> Self {
        Self { remote_nodes }
    }
}

#[async_trait]
impl NodeWorkspaceResolver for HubNodeWorkspaceResolver {
    fn workspace_for(&self, node_id: &str) -> Arc<dyn WorkspaceProvider> {
        Arc::new(RemoteNodeWorkspaces {
            remote_nodes: self.remote_nodes.clone(),
            node_id: node_id.to_owned(),
        })
    }

    async fn worktrees_root(&self, node_id: &str) -> Result<PathBuf, CoreError> {
        let info = self.remote_nodes.resolve_online(node_id).await.ok_or_else(|| {
            CoreError::Agent(format!(
                "节点 {node_id:?} 当前离线，无法在该节点上启动 Work/Run"
            ))
        })?;
        if !self
            .remote_nodes
            .has_capability(&info.id, crossagents_node::CAPABILITY_WORKSPACES)
            .await
        {
            return Err(CoreError::Unsupported(format!(
                "节点 {} 版本较旧，暂不支持远程 Work/worktree 编排（请升级该节点后重试）",
                info.name
            )));
        }
        if let Some(dir) = info.worktrees_dir.filter(|s| !s.trim().is_empty()) {
            return Ok(PathBuf::from(dir));
        }
        // Derive `<chats_dir>/../worktrees` as a safe fallback if `worktrees_dir` was omitted.
        if let Some(chats) = info.chats_dir.filter(|s| !s.trim().is_empty()) {
            let trimmed = chats.trim_end_matches(['/', '\\']);
            let sep = if info.os.eq_ignore_ascii_case("windows") {
                '\\'
            } else {
                '/'
            };
            if let Some(parent) = trimmed.rsplit_once(['/', '\\']).map(|(p, _)| p) {
                return Ok(PathBuf::from(format!("{parent}{sep}worktrees")));
            }
        }
        Err(CoreError::Agent(format!(
            "节点 {} 未上报 worktrees 目录，无法创建远程工作树",
            info.name
        )))
    }
}

/// Executes [`WorkspaceProvider`] git and check operations on a single remote node.
pub struct RemoteNodeWorkspaces {
    remote_nodes: Arc<RemoteNodes>,
    node_id: String,
}

impl RemoteNodeWorkspaces {
    async fn rpc<T: serde::de::DeserializeOwned>(
        &self,
        op: NodeWorkspaceOp,
        timeout: Duration,
    ) -> Result<T, CoreError> {
        self.remote_nodes
            .call(&self.node_id, NodeRpcOp::Workspace(op), timeout)
            .await
    }
}

fn path_str(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[async_trait]
impl WorkspaceProvider for RemoteNodeWorkspaces {
    async fn versioned(&self, dir: &Path) -> bool {
        self.rpc::<bool>(
            NodeWorkspaceOp::Versioned { dir: path_str(dir) },
            Duration::from_secs(30),
        )
        .await
        .unwrap_or(false)
    }

    async fn current_branch(&self, repo: &Path) -> Result<String, CoreError> {
        self.rpc(
            NodeWorkspaceOp::CurrentBranch {
                repo: path_str(repo),
            },
            Duration::from_secs(30),
        )
        .await
    }

    async fn create_branch(
        &self,
        path: &Path,
        branch: &str,
        base: &str,
    ) -> Result<(), CoreError> {
        let _: serde_json::Value = self
            .rpc(
                NodeWorkspaceOp::CreateBranch {
                    path: path_str(path),
                    branch: branch.to_owned(),
                    base: base.to_owned(),
                },
                GIT_RPC_TIMEOUT,
            )
            .await?;
        Ok(())
    }

    async fn create(
        &self,
        repo: &Path,
        branch: &str,
        base: &str,
        path: &Path,
    ) -> Result<(), CoreError> {
        let _: serde_json::Value = self
            .rpc(
                NodeWorkspaceOp::Create {
                    repo: path_str(repo),
                    branch: branch.to_owned(),
                    base: base.to_owned(),
                    path: path_str(path),
                },
                GIT_RPC_TIMEOUT,
            )
            .await?;
        Ok(())
    }

    async fn commit_all(&self, path: &Path, message: &str) -> Result<bool, CoreError> {
        self.rpc(
            NodeWorkspaceOp::CommitAll {
                path: path_str(path),
                message: message.to_owned(),
            },
            GIT_RPC_TIMEOUT,
        )
        .await
    }

    async fn diff_stat(&self, path: &Path, base: &str) -> Result<String, CoreError> {
        self.rpc(
            NodeWorkspaceOp::DiffStat {
                path: path_str(path),
                base: base.to_owned(),
            },
            GIT_RPC_TIMEOUT,
        )
        .await
    }

    async fn diff(
        &self,
        path: &Path,
        base: &str,
        paths: &[String],
    ) -> Result<String, CoreError> {
        self.rpc(
            NodeWorkspaceOp::Diff {
                path: path_str(path),
                base: base.to_owned(),
                paths: paths.to_vec(),
            },
            GIT_RPC_TIMEOUT,
        )
        .await
    }

    async fn branch_diff(
        &self,
        repo: &Path,
        base: &str,
        branch: &str,
    ) -> Result<String, CoreError> {
        self.rpc(
            NodeWorkspaceOp::BranchDiff {
                repo: path_str(repo),
                base: base.to_owned(),
                branch: branch.to_owned(),
            },
            GIT_RPC_TIMEOUT,
        )
        .await
    }

    async fn merge(&self, into: &Path, branch: &str, message: &str) -> Result<(), CoreError> {
        let _: serde_json::Value = self
            .rpc(
                NodeWorkspaceOp::Merge {
                    into: path_str(into),
                    branch: branch.to_owned(),
                    message: message.to_owned(),
                },
                GIT_RPC_TIMEOUT,
            )
            .await?;
        Ok(())
    }

    async fn land(
        &self,
        repo: &Path,
        base: &str,
        branch: &str,
        mode: LandMode,
        message: &str,
    ) -> Result<String, CoreError> {
        self.rpc(
            NodeWorkspaceOp::Land {
                repo: path_str(repo),
                base: base.to_owned(),
                branch: branch.to_owned(),
                mode,
                message: message.to_owned(),
            },
            GIT_RPC_TIMEOUT,
        )
        .await
    }

    async fn checkout(&self, repo: &Path, branch: &str, path: &Path) -> Result<(), CoreError> {
        let _: serde_json::Value = self
            .rpc(
                NodeWorkspaceOp::Checkout {
                    repo: path_str(repo),
                    branch: branch.to_owned(),
                    path: path_str(path),
                },
                GIT_RPC_TIMEOUT,
            )
            .await?;
        Ok(())
    }

    async fn sync_base(&self, into: &Path, base: &str) -> Result<Synced, CoreError> {
        let resp: NodeWorkspaceSynced = self
            .rpc(
                NodeWorkspaceOp::SyncBase {
                    into: path_str(into),
                    base: base.to_owned(),
                },
                GIT_RPC_TIMEOUT,
            )
            .await?;
        Ok(match resp {
            NodeWorkspaceSynced::UpToDate => Synced::UpToDate,
            NodeWorkspaceSynced::Merged => Synced::Merged,
            NodeWorkspaceSynced::Conflicts { files, detail } => Synced::Conflicts { files, detail },
        })
    }

    async fn remove(
        &self,
        repo: &Path,
        path: &Path,
        branch: Option<&str>,
    ) -> Result<(), CoreError> {
        let _: serde_json::Value = self
            .rpc(
                NodeWorkspaceOp::Remove {
                    repo: path_str(repo),
                    path: path_str(path),
                    branch: branch.map(str::to_owned),
                },
                GIT_RPC_TIMEOUT,
            )
            .await?;
        Ok(())
    }

    async fn delete_branch(&self, repo: &Path, branch: &str) -> Result<(), CoreError> {
        let _: serde_json::Value = self
            .rpc(
                NodeWorkspaceOp::DeleteBranch {
                    repo: path_str(repo),
                    branch: branch.to_owned(),
                },
                Duration::from_secs(30),
            )
            .await?;
        Ok(())
    }

    async fn has_branch(&self, repo: &Path, branch: &str) -> bool {
        self.rpc::<bool>(
            NodeWorkspaceOp::HasBranch {
                repo: path_str(repo),
                branch: branch.to_owned(),
            },
            Duration::from_secs(30),
        )
        .await
        .unwrap_or(false)
    }

    async fn uncommitted(&self, path: &Path) -> Result<Vec<String>, CoreError> {
        self.rpc(
            NodeWorkspaceOp::Uncommitted {
                path: path_str(path),
            },
            Duration::from_secs(30),
        )
        .await
    }

    async fn changed_files(&self, path: &Path, base: &str) -> Result<Vec<String>, CoreError> {
        self.rpc(
            NodeWorkspaceOp::ChangedFiles {
                path: path_str(path),
                base: base.to_owned(),
            },
            Duration::from_secs(30),
        )
        .await
    }

    async fn head(&self, path: &Path) -> Result<String, CoreError> {
        self.rpc(
            NodeWorkspaceOp::Head {
                path: path_str(path),
            },
            Duration::from_secs(30),
        )
        .await
    }

    async fn remote(&self, repo: &Path) -> Option<String> {
        self.rpc::<Option<String>>(
            NodeWorkspaceOp::Remote {
                repo: path_str(repo),
            },
            Duration::from_secs(30),
        )
        .await
        .ok()
        .flatten()
    }

    async fn prune(&self, repo: &Path) -> Result<(), CoreError> {
        let _: serde_json::Value = self
            .rpc(
                NodeWorkspaceOp::Prune {
                    repo: path_str(repo),
                },
                Duration::from_secs(30),
            )
            .await?;
        Ok(())
    }

    async fn dir_exists(&self, path: &Path) -> bool {
        self.remote_nodes
            .call::<crossagents_api_types::NodeListFilesResponse>(
                &self.node_id,
                NodeRpcOp::ListFiles(crossagents_api_types::NodeListFilesRequest {
                    path: path_str(path),
                    max_entries: Some(1),
                }),
                Duration::from_secs(15),
            )
            .await
            .is_ok()
    }

    async fn read_checks(&self, dir: &Path) -> Result<RunChecks, String> {
        let cfg: NodeRunChecksConfig = self
            .rpc(
                NodeWorkspaceOp::RunChecksConfig { dir: path_str(dir) },
                Duration::from_secs(30),
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(RunChecks {
            checks: cfg
                .checks
                .into_iter()
                .map(|c| RunCheck {
                    command: c.command,
                    paths: c.paths,
                })
                .collect(),
            timeout: Duration::from_secs(cfg.timeout_secs.max(1)),
        })
    }

    async fn exec_check(
        &self,
        dir: &Path,
        command: &str,
        timeout: Duration,
    ) -> Option<CheckResult> {
        let secs = timeout.as_secs().clamp(1, 3600);
        let resp = self
            .rpc::<NodeExecResponse>(
                NodeWorkspaceOp::ExecCheck {
                    dir: path_str(dir),
                    command: command.to_owned(),
                    timeout_secs: secs,
                },
                Duration::from_secs(secs + 15),
            )
            .await;
        match resp {
            Ok(out) => {
                let mut combined = out.stdout;
                if !out.stderr.is_empty() {
                    if !combined.is_empty() && !combined.ends_with('\n') {
                        combined.push('\n');
                    }
                    combined.push_str(&out.stderr);
                }
                Some(CheckResult {
                    command: command.to_owned(),
                    passed: !out.timed_out && out.exit_code == Some(0),
                    exit_code: out.exit_code,
                    output: combined,
                })
            }
            Err(err) => Some(CheckResult {
                command: command.to_owned(),
                passed: false,
                exit_code: None,
                output: format!("remote check dispatch failed: {err}"),
            }),
        }
    }
}
