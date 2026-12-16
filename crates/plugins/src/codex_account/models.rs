//! Keep a login's picker stable when the desktop app and CLI share CODEX_HOME.
//! Never write the vendor's cache or merge obsolete model ids into a new list.

use std::time::{Duration, Instant, SystemTime};

use chrono::Utc;
use crossagents_core::{Account, DriverKind, ModelInfo};
use crossagents_drivers::{
    codex_native::{self, ModelCatalog},
    process,
};

use crate::{PluginRegistry, version};

const REFRESH: Duration = Duration::from_secs(300);
const RETRY: Duration = Duration::from_secs(60);
const MAX_STALE: Duration = Duration::from_secs(1800);

#[derive(Default)]
pub(super) struct Snapshot {
    login: Option<(String, SystemTime, u64)>,
    cli_version: Option<String>,
    next_probe: Option<Instant>,
    good: Option<(Instant, Vec<ModelInfo>)>,
}

fn current(disk: &ModelCatalog, cli: Option<&str>) -> bool {
    !disk.models.is_empty()
        && disk
            .fetched_at
            .is_some_and(|at| (Utc::now() - at).to_std().is_ok_and(|age| age < REFRESH))
        && disk.client_version.as_deref().is_some_and(|writer| {
            cli.is_none_or(|version| version::is_at_least(writer, version) == Some(true))
        })
}

impl Snapshot {
    pub(super) async fn resolve(
        &mut self,
        account: &Account,
        plugins: &PluginRegistry,
        disk: ModelCatalog,
    ) -> Vec<ModelInfo> {
        // A sign-in or token replacement in the same directory must not reuse a prior login.
        let login = account
            .home
            .join("auth.json")
            .metadata()
            .ok()
            .and_then(|m| Some((account.id.clone(), m.modified().ok()?, m.len())));
        if login != self.login {
            *self = Self {
                login,
                ..Self::default()
            };
        }
        if self.login.is_none()
            || plugins.models_pinned("codex")
            || !super::Auth::read(&account.home)
                .is_some_and(|a| a.api_key || a.access_token.is_some())
        {
            return disk.models;
        }
        let Ok(driver) = plugins.local_driver("codex", None) else {
            return disk.models;
        };
        if driver.kind() != DriverKind::CODEX_NATIVE || !driver.installed() {
            return disk.models;
        }
        // Use the actual profile's CLI, including its vendor shim and version cache.
        driver.probe_cli().await;
        let Some(located) = driver.cli_status().await.and_then(|s| s.located) else {
            return disk.models;
        };
        let Some(config) = plugins.config("codex") else {
            return disk.models;
        };
        if config.too_old(located.version.as_deref()) {
            return disk.models;
        }
        if self.cli_version != located.version {
            self.cli_version = located.version;
            self.next_probe = None;
        }
        if current(&disk, self.cli_version.as_deref()) {
            self.good = Some((Instant::now(), disk.models.clone()));
            self.next_probe = None;
            return disk.models;
        }

        if self.next_probe.is_none_or(|at| Instant::now() >= at) {
            let command = if config.native_command.is_empty() {
                let mut argv = located.argv;
                argv.push("app-server".into());
                argv
            } else {
                config.cli().launch(&config.native_command)
            };
            let mut env = process::proxy_env_for(account.proxy.as_deref());
            env.push(("CODEX_HOME".into(), account.home.display().to_string()));
            // Preserve the account/provider egress default (Codex allows system routing/TUN
            // unless explicitly restricted to proxy_only).
            let policy = account.egress_policy();
            self.next_probe = Some(Instant::now() + RETRY);
            if process::check_proxy(&env, None, policy).await.is_ok()
                && let Ok(mut models) = codex_native::list_models(command, &env).await
                && !models.is_empty()
            {
                // model/list typically omits context windows. A successful query may
                // have refreshed the file, so use its metadata for matching ids only.
                let latest = ModelCatalog::read(&account.home);
                for model in &mut models {
                    if let Some(metadata) = latest
                        .models
                        .iter()
                        .chain(&disk.models)
                        .find(|m| m.id == model.id)
                    {
                        model.context_window = model.context_window.or(metadata.context_window);
                        model.efforts = model.efforts.take().or_else(|| metadata.efforts.clone());
                    }
                }
                self.next_probe = Some(Instant::now() + REFRESH);
                self.good = Some((Instant::now(), models.clone()));
                return models;
            }
            tracing::debug!(account = %account.id, "Codex picker unavailable, using cached models");
        }
        self.fallback(disk)
    }

    fn fallback(&self, disk: ModelCatalog) -> Vec<ModelInfo> {
        if let Some((at, models)) = &self.good
            && at.elapsed() < MAX_STALE
        {
            return models.clone();
        }
        disk.models
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog(version: &str) -> ModelCatalog {
        let home = tempfile::tempdir().unwrap();
        let value = serde_json::json!({
            "client_version":version,"fetched_at":Utc::now(),
            "models":[{"slug":version,"visibility":"list"}]
        });
        std::fs::write(home.path().join("models_cache.json"), value.to_string()).unwrap();
        ModelCatalog::read(home.path())
    }

    #[test]
    fn refreshes_on_old_writers_stale_timestamps_and_empty_files() {
        let mut disk = catalog("0.177.3");
        assert!(current(&disk, Some("0.177.3")));
        assert!(current(&disk, Some("0.99.9")));
        assert!(!current(&disk, Some("0.177.4")));
        assert!(!current(&ModelCatalog::default(), None));
        disk.fetched_at = Some(Utc::now() - chrono::Duration::minutes(6));
        assert!(!current(&disk, Some("0.177.3")));
        disk.fetched_at = None;
        assert!(!current(&disk, None));
    }

    #[test]
    fn a_failed_probe_keeps_the_last_good_result_for_a_bounded_time() {
        let mut snapshot = Snapshot {
            good: Some((Instant::now(), catalog("0.177.3").models)),
            ..Snapshot::default()
        };
        assert_eq!(snapshot.fallback(catalog("0.174.0"))[0].id, "0.177.3");
        assert_eq!(snapshot.fallback(ModelCatalog::default())[0].id, "0.177.3");
        snapshot.good.as_mut().unwrap().0 -= MAX_STALE;
        assert_eq!(snapshot.fallback(catalog("0.174.0"))[0].id, "0.174.0");
    }
}
