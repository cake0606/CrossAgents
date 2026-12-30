use std::sync::Mutex;

use reqwest::Url;
use serde_json::{Value, json};
use tauri::{
    AppHandle, Manager, State, Webview,
    ipc::{Channel, JavaScriptChannelId},
};
use tauri_plugin_updater::{Update, UpdaterExt};

fn normalize_proxy(raw: &str) -> Option<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chosen = if trimmed.contains('=') {
        let mut https = None;
        let mut http = None;
        let mut socks = None;
        for part in trimmed.split(';') {
            let Some((k, v)) = part.split_once('=') else {
                continue;
            };
            let v = v.trim();
            if v.is_empty() {
                continue;
            }
            match k.trim().to_ascii_lowercase().as_str() {
                "https" => https = Some(v),
                "http" => http = Some(v),
                "socks" => socks = Some(v),
                _ => {}
            }
        }
        https.or(http).or(socks)?
    } else {
        trimmed
    };
    let with_scheme = if chosen.contains("://") {
        chosen.to_owned()
    } else {
        format!("http://{chosen}")
    };
    Url::parse(&with_scheme).ok()
}

pub(crate) fn system_proxy_url() -> Option<Url> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ] {
        if let Ok(val) = std::env::var(key)
            && let Some(url) = normalize_proxy(&val)
        {
            return Some(url);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        let query = |name: &str| -> Option<String> {
            let out = Command::new("reg")
                .creation_flags(0x08000000)
                .args([
                    "query",
                    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
                    "/v",
                    name,
                ])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&out.stdout);
            text.lines().find_map(|line| {
                let mut parts = line.split_whitespace();
                if !parts.next()?.eq_ignore_ascii_case(name) {
                    return None;
                }
                let kind = parts.next()?;
                let at = line.find(kind)? + kind.len();
                Some(line[at..].trim().to_owned())
            })
        };
        let enabled = query("ProxyEnable").is_some_and(|v| v == "0x1" || v == "1");
        if enabled
            && let Some(server) = query("ProxyServer")
            && let Some(url) = normalize_proxy(&server)
        {
            return Some(url);
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::{Command, Stdio};
        if let Ok(out) = Command::new("scutil")
            .arg("--proxy")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            let get = |key: &str| -> Option<String> {
                text.lines().find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    (k.trim() == key).then(|| v.trim().to_owned())
                })
            };
            for (en, host, port) in [
                ("HTTPSEnable", "HTTPSProxy", "HTTPSPort"),
                ("HTTPEnable", "HTTPProxy", "HTTPPort"),
            ] {
                if get(en).as_deref() == Some("1")
                    && let (Some(h), Some(p)) = (get(host), get(port))
                    && !h.is_empty()
                    && !p.is_empty()
                    && let Some(url) = normalize_proxy(&format!("http://{h}:{p}"))
                {
                    return Some(url);
                }
            }
        }
    }
    None
}

#[derive(Default)]
pub struct Updates {
    current: Mutex<Value>,
    ready: Mutex<Option<(Update, Vec<u8>)>>,
    operation: tokio::sync::Mutex<()>,
    // Tray checks have no calling webview; send their progress to the open desktop too.
    listener: Mutex<Option<Channel<Value>>>,
}

// Stable NSIS packages replace the custom preview shell and its independent node support.
fn preview_shell(version: &semver::Version) -> bool {
    version.pre.as_str().split('.').next() == Some("preview")
}

fn configured(app: &AppHandle) -> bool {
    if preview_shell(&app.package_info().version) {
        return false;
    }
    app.config().plugins.0.get("updater").is_some_and(|config| {
        config["pubkey"].as_str().is_some_and(|key| !key.is_empty())
            && config["endpoints"]
                .as_array()
                .is_some_and(|endpoints| !endpoints.is_empty())
    })
}

fn now() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

fn state(app: &AppHandle, updates: &Updates) -> Value {
    let version = app.package_info().version.to_string();
    if !configured(app) {
        let reason = if preview_shell(&app.package_info().version)
            && option_env!("CROSSAGENTS_UI_PUBKEY").is_some()
        {
            "预览版会在空闲时应用签名界面更新。桌面程序需手动升级，不会自动安装正式版。"
        } else {
            "此版本使用手动更新"
        };
        return json!({ "state": "manual", "current": version, "reason": reason });
    }
    let saved = updates.current.lock().expect("update state");
    if saved.is_null() {
        json!({ "state": "idle", "current": version })
    } else {
        saved.clone()
    }
}

pub fn current_state(app: &AppHandle) -> Value {
    state(app, &app.state::<Updates>())
}

fn publish(
    app: &AppHandle,
    updates: &Updates,
    events: Option<&Channel<Value>>,
    value: Value,
) -> Value {
    *updates.current.lock().expect("update state") = value.clone();
    if let Some(channel) = events {
        let _ = channel.send(value.clone());
    } else if let Some(channel) = updates.listener.lock().expect("update listener").as_ref() {
        let _ = channel.send(value.clone());
    }
    crate::desktop::refresh_tray(app);
    value
}

#[tauri::command]
pub fn updates_get(
    app: AppHandle,
    webview: Webview,
    updates: State<'_, Updates>,
    events: Option<JavaScriptChannelId>,
) -> Value {
    if let Some(events) = events {
        *updates.listener.lock().expect("update listener") = Some(events.channel_on(webview));
    }
    // Signed UI packages can also run on shells without the restart action.
    let mut snapshot = state(&app, &updates);
    snapshot["can_restart"] = json!(true);
    snapshot
}

// For a manually replaced desktop bundle. Do not discard an in-memory download
// or interrupt an install if the tray started one while the prompt was open.
pub fn restart(app: &AppHandle) -> Result<(), String> {
    let updates = app.state::<Updates>();
    let _operation = updates
        .operation
        .try_lock()
        .map_err(|_| "正在处理更新，请稍后重试")?;
    if updates.ready.lock().expect("downloaded update").is_some() {
        return Err("新版本已下载，请选择重启并安装".into());
    }
    app.request_restart();
    Ok(())
}

async fn run_check(app: &AppHandle, updates: &Updates, events: Option<&Channel<Value>>) -> Value {
    if !configured(app) {
        return state(app, updates);
    }
    let Ok(_operation) = updates.operation.try_lock() else {
        return state(app, updates);
    };
    if updates.ready.lock().expect("downloaded update").is_some() {
        return state(app, updates);
    }
    let current = app.package_info().version.to_string();
    publish(
        app,
        updates,
        events,
        json!({ "state": "checking", "current": current }),
    );
    let result = async {
        let mut builder = app.updater_builder();
        if let Some(proxy) = system_proxy_url() {
            builder = builder.proxy(proxy);
        }
        let Some(update) = builder.build()?.check().await? else {
            return Ok(json!({ "state": "latest", "current": current, "checked_at": now() }));
        };
        let version = update.version.clone();
        publish(
            app,
            updates,
            events,
            json!({ "state": "downloading", "current": current, "version": version, "percent": 0 }),
        );
        let mut downloaded = 0_u64;
        let mut previous = 0;
        let bytes = update
            .download(
                |length, total| {
                    downloaded += length as u64;
                    if let Some(total) = total.filter(|total| *total > 0) {
                        let percent = (100 * downloaded / total).min(100);
                        if percent != previous {
                            previous = percent;
                            publish(
                                app,
                                updates,
                                events,
                                json!({ "state": "downloading", "current": current, "version": version, "percent": percent }),
                            );
                        }
                    }
                },
                || {},
            )
            .await?;
        *updates.ready.lock().expect("downloaded update") = Some((update, bytes));
        Ok::<_, tauri_plugin_updater::Error>(
            json!({ "state": "ready", "current": current, "version": version }),
        )
    }
    .await;
    let next = result.unwrap_or_else(|error| {
        json!({
            "state": "error", "current": current, "message": error.to_string(), "checked_at": now(),
        })
    });
    publish(app, updates, events, next)
}

async fn run_install(
    app: &AppHandle,
    updates: &Updates,
    events: Option<&Channel<Value>>,
) -> Result<(), String> {
    let _operation = updates
        .operation
        .try_lock()
        .map_err(|_| "正在处理另一个更新")?;
    if !configured(app) || updates.ready.lock().expect("downloaded update").is_none() {
        return Err("还没有下载可安装的更新".into());
    }
    #[cfg(windows)]
    let remote = app.state::<crate::remote::Remote>();
    #[cfg(windows)]
    let _guard = match remote.prepare_install().await {
        Ok(guard) => guard,
        Err(message) => {
            crate::remote::Remote::start(app);
            let mut ready = state(app, updates);
            ready["message"] = json!(&message);
            publish(app, updates, events, ready);
            return Err(message);
        }
    };
    let (update, bytes) = updates
        .ready
        .lock()
        .expect("downloaded update")
        .take()
        .ok_or("还没有下载可安装的更新")?;
    let result = tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|err| err.to_string())
        .and_then(|installed| installed.map_err(|err| err.to_string()));
    if let Err(error) = result {
        #[cfg(windows)]
        crate::remote::Remote::start(app);
        publish(
            app,
            updates,
            events,
            json!({
                "state": "error", "current": app.package_info().version.to_string(), "message": error.to_string(), "checked_at": now(),
            }),
        );
        return Err(error.to_string());
    }
    app.restart();
}

#[tauri::command]
pub async fn updates_check(
    app: AppHandle,
    updates: State<'_, Updates>,
    events: Channel<Value>,
) -> Result<Value, String> {
    Ok(run_check(&app, &updates, Some(&events)).await)
}

#[tauri::command]
pub async fn updates_install(
    app: AppHandle,
    updates: State<'_, Updates>,
    events: Channel<Value>,
) -> Result<(), String> {
    run_install(&app, &updates, Some(&events)).await
}

pub fn check_from_tray(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let updates = app.state::<Updates>();
        let _ = run_check(&app, &updates, None).await;
    });
}

pub fn install_from_tray(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let updates = app.state::<Updates>();
        let _ = run_install(&app, &updates, None).await;
    });
}

#[cfg(test)]
mod channel_tests {
    use super::*;
    #[test]
    fn stable_installer_does_not_replace_preview() {
        for (v, preview) in [
            ("0.3.41-preview.4", true),
            ("0.3.41-preview", true),
            ("0.3.41", false),
            ("0.3.42+local", false),
        ] {
            assert_eq!(preview_shell(&v.parse().unwrap()), preview);
        }
    }
}
