// A full quit is a one-shot request. Only this desktop profile is involved.
// The node holds the owner lock for its entire lifetime (including retries).
use std::{
    fs::File,
    path::Path,
    time::{Duration, Instant},
};

pub(super) fn lock(config: &Path) -> std::io::Result<File> {
    File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(config.with_file_name("node-service.lock"))
}

pub(super) fn requested(config: &Path) -> bool {
    // Only a live requester can hold this lock. A crash leaves no stale flag.
    let Ok(request) = File::open(config.with_file_name("node-service.quit")) else {
        return false;
    };
    matches!(
        request.try_lock_shared(),
        Err(std::fs::TryLockError::WouldBlock)
    )
}

fn wait_for_lock(file: &File, timeout: Duration) -> Result<bool, String> {
    let deadline = Instant::now() + timeout;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(true),
            Err(std::fs::TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    return Ok(false);
                }
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(err) => return Err(err.to_string()),
        }
    }
}

// Return the exclusive lock to the desktop. A late launch cannot start another
// helper between the shutdown acknowledgement and destruction of the desktop.
pub(super) fn stop(config: &Path) -> Result<File, String> {
    let owner = lock(config).map_err(|e| e.to_string())?;
    if wait_for_lock(&owner, Duration::ZERO)? {
        return Ok(owner);
    }
    let request = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(config.with_file_name("node-service.quit"))
        .map_err(|e| e.to_string())?;
    // The helper may be polling requested() with a shared lock just as we
    // create the file. Let that probe finish before signalling a full quit.
    if !wait_for_lock(&request, Duration::from_millis(400))? {
        return Err("后台节点的退出请求正忙，请稍后重试。".into());
    }
    if wait_for_lock(&owner, Duration::from_secs(4))? {
        return Ok(owner);
    }
    // Older previews only understand the sharing preference. Do not change it
    // behind the user's back. They can stop the old helper once via Settings.
    Err("后台节点还在运行。请在设置 → 连接中关闭“把这台电脑作为执行节点”，等待几秒后重试。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn stops_only_this_profile_without_changing_settings() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("remote-v1.json");
        fs::write(&config, br#"{"remote":true,"share_node":true}"#).unwrap();
        let before = fs::read(&config).unwrap();
        let other = tempfile::tempdir().unwrap();
        let unrelated = other.path().join("remote-v1.json");
        let held = lock(&config).unwrap();
        held.try_lock().unwrap();
        let file = config.clone();
        let child = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(3);
            while !requested(&file) {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(5));
            }
            assert!(!requested(&unrelated));
            drop(held);
        });
        let guard = stop(&config).unwrap();
        child.join().unwrap();
        assert_eq!(fs::read(&config).unwrap(), before);
        assert!(lock(&config).unwrap().try_lock().is_err());
        drop(guard);
        assert!(!requested(&config));
        lock(&config).unwrap().try_lock().unwrap();
    }

    #[test]
    fn quit_waits_for_a_concurrent_request_probe() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("remote-v1.json");
        let owner = lock(&config).unwrap();
        owner.try_lock().unwrap();
        let path = config.with_file_name("node-service.quit");
        fs::write(&path, b"").unwrap();
        let probe = File::open(path).unwrap();
        probe.try_lock_shared().unwrap();
        let file = config.clone();
        let child = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            drop(probe);
            let deadline = Instant::now() + Duration::from_secs(3);
            while !requested(&file) {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(5));
            }
            drop(owner);
        });
        let _guard = stop(&config).unwrap();
        child.join().unwrap();
        assert!(!requested(&config));
    }

    #[test]
    fn idle_quit_needs_no_config_and_does_not_create_one() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("remote-v1.json");
        let _guard = stop(&config).unwrap();
        assert!(!config.exists());
    }

    #[test]
    fn unresponsive_owner_is_not_reported_as_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("remote-v1.json");
        let owner = lock(&config).unwrap();
        owner.try_lock().unwrap();
        assert!(!wait_for_lock(&lock(&config).unwrap(), Duration::from_millis(25)).unwrap());
    }
}
