// This helper owns its own authenticated tunnel and child node. The UI monitors it but
// never owns its lifetime. A change to the persisted pairing cancels both children.
use super::*;
use std::{fs::File, io::Read, path::Path};

#[path = "node_failure.rs"]
mod failure;

const ARG: &str = "--crossagents-node-service";
use super::node_shutdown::lock;
fn status_path(config: &Path) -> PathBuf {
    config.with_file_name("node-service.status")
}
fn allowed(config: &Path, pairing: &Pairing) -> bool {
    if super::node_shutdown::requested(config) {
        return false;
    }
    let Ok(data) = fs::read(config) else {
        return false;
    };
    let Ok(saved) = serde_json::from_slice::<Saved>(&data) else {
        return false;
    };
    saved.share_node
        && saved.remote
        && saved.pairing.as_ref().is_some_and(|p| {
            p.device_id == pairing.device_id
                && p.paired_at == pairing.paired_at
                && p.route == pairing.route
        })
}
fn report(config: &Path, status: &str) {
    let _ = fs::write(status_path(config), status);
}
pub(crate) fn run_if_requested() -> bool {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(ARG)) {
        return false;
    }
    let Some(path) = args.next() else { return true };
    let config = PathBuf::from(path);
    let Ok(guard) = lock(&config) else {
        return true;
    };
    if guard.try_lock().is_err() {
        return true;
    }
    // Neither process arguments nor the status file contain the device token.
    let input = std::io::stdin().take(64 * 1024);
    let Ok((pairing, token)) = serde_json::from_reader::<_, (Pairing, String)>(input) else {
        return true;
    };
    if !allowed(&config, &pairing) {
        return true;
    }
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    tauri::async_runtime::block_on(async {
        let serve = async {
            let mut delay = 1;
            loop {
                report(&config, "connecting");
                match connect(&pairing, &token, LiveStats::default()).await {
                    Ok((mut child, port, _)) => {
                        match probe(&client, &mut child, port, &token).await {
                            Ok(()) => {
                                delay = 1;
                                tokio::select! {
                                    _=child.wait()=>{},
                                    _=run_node(&config,port,&token)=>return,
                                }
                            }
                            Err(Failure::Revoked) => {
                                report(&config, "revoked");
                                return;
                            }
                            Err(_) => {}
                        }
                    }
                    Err(Failure::Revoked) => {
                        report(&config, "revoked");
                        return;
                    }
                    Err(_) => {}
                }
                tokio::time::sleep(Duration::from_secs(delay)).await;
                delay = (delay * 2).min(30);
            }
        };
        tokio::select! {
            _=serve=>{},
            _=async {
                while allowed(&config,&pairing){
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }=>report(&config,"disabled"),
        }
    });
    true
}

#[cfg(not(windows))]
fn program(_config: &Path) -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| e.to_string())
}

// On Windows, a running executable locks its installation path. Keep private, versioned
// copies outside the installer tree. Do not replace a running service during a GUI update.
#[cfg(windows)]
fn program(config: &Path) -> Result<PathBuf, String> {
    let dir = config
        .with_file_name("node-service")
        .join(env!("CARGO_PKG_VERSION"));
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let cli = crossagents_program()?;
    let link = link_program()?;
    // The Link sidecar reads the optional loopback proxy next to its own executable.
    let proxy = link.with_file_name("crossagents-link.proxy");
    let local = dir.join("crossagents-link.proxy");
    if proxy.try_exists().map_err(|e| e.to_string())? {
        fs::copy(&proxy, &local).map_err(|e| e.to_string())?;
    } else if let Err(err) = fs::remove_file(&local)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        return Err(err.to_string());
    }
    // GNU builds dynamically import the WebView2 loader even in headless mode.
    #[cfg(target_env = "gnu")]
    let loader = exe.with_file_name("WebView2Loader.dll");
    for src in [
        &exe,
        &cli,
        &link,
        #[cfg(target_env = "gnu")]
        &loader,
    ] {
        let dst = dir.join(src.file_name().ok_or("missing binary")?);
        let mut tmp = tempfile::NamedTempFile::new_in(&dir).map_err(|e| e.to_string())?;
        let mut file = File::open(src).map_err(|e| e.to_string())?;
        std::io::copy(&mut file, &mut tmp).map_err(|e| e.to_string())?;
        tmp.persist(&dst).map_err(|e| e.to_string())?;
    }
    Ok(dir.join(exe.file_name().unwrap()))
}
fn launch(config: &Path, pairing: &Pairing, token: &str) -> Result<(), String> {
    let mut cmd = std::process::Command::new(program(config)?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000 | 0x00000200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .arg(ARG)
        .arg(config)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let pipe = child.stdin.take().ok_or("missing service input")?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    serde_json::to_writer(pipe, &(pairing, token)).map_err(|e| e.to_string())
}
pub(super) async fn monitor(app: AppHandle, generation: u64, pairing: Pairing, token: String) {
    let config = app.state::<Remote>().file.clone();
    let mut started = false;
    while allowed(&config, &pairing) {
        let Ok(guard) = lock(&config) else {
            update_node_status(&app, generation, Some("error: node lock".into()));
            return;
        };
        let status = fs::read_to_string(status_path(&config)).unwrap_or_default();
        if guard.try_lock().is_ok() {
            drop(guard);
            if started && matches!(status.as_str(), "revoked" | "unsupported" | "missing") {
                update_node_status(&app, generation, Some(status));
                return;
            }
            report(&config, "connecting");
            if let Err(err) = launch(&config, &pairing, &token) {
                update_node_status(&app, generation, Some(format!("error: {err}")));
                return;
            }
            started = true;
        } else if !status.is_empty() && !update_node_status(&app, generation, Some(status)) {
            return;
        }
        tokio::time::sleep(Duration::from_secs(4)).await;
    }
}
async fn run_node(config: &Path, port: u16, token: &str) {
    let program = match crossagents_program() {
        Ok(path) => path,
        Err(_) => {
            report(config, "missing");
            return;
        }
    };
    let cwd = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    // The CLI defaults to ~/.crossagents, even in the Personal bundle. Its local
    // account store must follow the same home (and explicit override) as its Hub.
    #[cfg(feature = "personal-bundle")]
    let home = match crate::hub_home() {
        Ok(home) => home,
        Err(_) => {
            report(config, "error: node-home");
            return;
        }
    };
    let enriched_path = unix_enriched_path().await;
    let hub_url = format!("http://127.0.0.1:{port}");
    let mut delay = 3u64;
    loop {
        // Keep the last failure visible during backoff and until a retry connects.
        let mut command = hidden(&program);
        command
            .args(["node", "run", "--hub", &hub_url, "--cwd"])
            .arg(&cwd)
            .env("CROSSAGENTS_NODE_TOKEN", &token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(feature = "personal-bundle")]
        command.env("CROSSAGENTS_HOME", &home);
        if let Some(path) = &enriched_path {
            command.env("PATH", path);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) => {
                report(
                    config,
                    &failure::describe(Some("node-spawn"), err.raw_os_error()),
                );
                tokio::time::sleep(Duration::from_secs(delay)).await;
                delay = (delay * 2).min(30);
                continue;
            }
        };
        let mut rejected = None;
        let mut reason = None;
        if let Some(stderr) = child.stderr.take() {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.contains("node connected to ") {
                    delay = 3;
                    report(config, "connected");
                } else if line.contains("disconnected from hub") {
                    report(config, "connecting");
                } else if line.contains("hub rejected node token") {
                    rejected = Some(if line.contains("403") {
                        "unsupported"
                    } else {
                        "revoked"
                    });
                } else if let Some(kind) = failure::classify(&line) {
                    reason = Some(kind);
                }
            }
        }
        let code = child.wait().await.ok().and_then(|status| status.code());
        if let Some(status) = rejected {
            report(config, status);
            return;
        }
        report(config, &failure::describe(reason, code));
        tokio::time::sleep(Duration::from_secs(delay)).await;
        delay = (delay * 2).min(30);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_one_owner_and_only_while_pairing_permits_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remote-v1.json");
        let first = lock(&path).unwrap();
        first.try_lock().unwrap();
        assert!(lock(&path).unwrap().try_lock().is_err());
        drop(first);
        lock(&path).unwrap().try_lock().unwrap();
        let p = Pairing {
            target: Target {
                host: "localhost".into(),
                user: None,
                ssh_port: None,
                command: None,
            },
            route: Route::Ssh,
            ssh_origin: true,
            device_name: "Mac".into(),
            device_id: "id".into(),
            paired_at: "t".into(),
        };
        for (remote, share_node) in [(true, true), (false, true), (true, false)] {
            let saved = Saved {
                remote,
                share_node,
                pairing: Some(p.clone()),
            };
            fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
            assert_eq!(allowed(&path, &p), remote && share_node);
            let mut other = p.clone();
            other.paired_at = "new".into();
            assert!(!allowed(&path, &other));
        }
        fs::remove_file(path.clone()).unwrap();
        assert!(!allowed(&path, &p));
    }
}
