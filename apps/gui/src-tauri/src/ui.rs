// Signed UI bundles. The webview cannot choose a path, origin or verification key.
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use flate2::read::GzDecoder;
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::Deserialize;
use std::{
    borrow::Cow,
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    Assets, Manager, State, Wry,
    utils::assets::{AssetKey, AssetsIter, CspHash},
};

const LIMIT: usize = 24 * 1024 * 1024;
type Files = BTreeMap<String, Vec<u8>>;
#[derive(Deserialize)]
struct Package {
    schema: u8,
    channel: String,
    shell: String,
    revision: u64,
    files: BTreeMap<String, String>,
}
fn verify(bytes: &[u8], pin: &str, channel: &str, shell: &str, revision: u64) -> Option<Files> {
    if !(65..=LIMIT).contains(&bytes.len()) {
        return None;
    }
    let (sig, body) = bytes.split_at(64);
    let key = URL_SAFE_NO_PAD.decode(pin).ok()?;
    UnparsedPublicKey::new(&ED25519, key)
        .verify(body, sig)
        .ok()?;
    let pkg: Package = serde_json::from_reader(GzDecoder::new(body).take(64 * 1024 * 1024)).ok()?;
    if pkg.schema != 1
        || pkg.channel != channel
        || pkg.shell != shell
        || pkg.revision != revision
        || pkg.files.len() > 4096
        || !pkg.files.contains_key("/index.html")
    {
        return None;
    }
    pkg.files
        .into_iter()
        .map(|(path, data)| {
            if !path.starts_with('/') || path.contains("..") || path.contains('\\') {
                return None;
            }
            Some((path, STANDARD.decode(data).ok()?))
        })
        .collect()
}
#[derive(Default)]
struct Active {
    files: Option<Files>,
    trial: Option<u64>,
    rolling_back: bool,
}
#[derive(Clone, Default)]
pub struct Ui(Arc<Mutex<Active>>);
// A normal reload still resets browser state. A signed UI trial (including its
// possible rollback) keeps the actual child views, including form and scroll state.
pub fn preserve_tabs(app: &tauri::AppHandle) -> bool {
    let ui = app.state::<Ui>();
    let mut active = ui.0.lock().unwrap();
    active.trial.is_some() || std::mem::take(&mut active.rolling_back)
}
struct Overlay {
    bundled: Box<dyn Assets<Wry>>,
    ui: Ui,
}
impl Assets<Wry> for Overlay {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        if let Some(files) = &self.ui.0.lock().unwrap().files {
            return files.get(key.as_ref()).cloned().map(Cow::Owned);
        }
        self.bundled.get(key)
    }
    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.bundled.iter()
    }
    fn csp_hashes(&self, key: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.bundled.csp_hashes(key)
    }
}
pub fn context(mut ctx: tauri::Context<Wry>, ui: Ui) -> tauri::Context<Wry> {
    ctx.assets = Box::new(Overlay {
        bundled: ctx.assets,
        ui,
    });
    ctx
}

fn atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    let op = || -> std::io::Result<()> {
        let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
        tmp.write_all(data)?;
        tmp.as_file().sync_all()?;
        tmp.persist(path)?;
        Ok(())
    };
    op().map_err(|e| e.to_string())
}
fn number(path: &Path) -> u64 {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0)
}
struct Store {
    dir: PathBuf,
    prefix: String,
    pin: &'static str,
    channel: &'static str,
    shell: String,
    bundled: u64,
}
impl Store {
    fn new(app: &tauri::AppHandle) -> Option<Self> {
        let pin = option_env!("CROSSAGENTS_UI_PUBKEY")?;
        let channel = option_env!("CROSSAGENTS_UI_CHANNEL").unwrap_or("preview");
        if !matches!(channel, "preview" | "stable") {
            return None;
        }
        let shell = app.package_info().version.to_string();
        let prefix = format!("ui-v1-{shell}-{channel}");
        let dir = app.path().app_data_dir().ok()?.join("ui").join(&prefix);
        fs::create_dir_all(&dir).ok()?;
        Some(Self {
            dir,
            prefix,
            pin,
            channel,
            shell,
            bundled: option_env!("CROSSAGENTS_UI_REVISION")
                .and_then(|id| id.parse().ok())
                .unwrap_or(0),
        })
    }
    fn path(&self, key: &str) -> PathBuf {
        self.dir.join(key)
    }
    fn archive(&self, id: u64) -> PathBuf {
        self.path(&format!("{id}.bin"))
    }
    fn open(&self, id: u64) -> Option<Files> {
        // A same-version shell repair can ship a newer UI than the last
        // confirmed overlay. Don't mask it on startup or on a failed trial.
        if id <= self.bundled {
            return None;
        }
        let bytes = read_limited(&self.archive(id), LIMIT).ok()?;
        verify(&bytes, self.pin, self.channel, &self.shell, id)
    }
    fn record(&self, key: &str, id: u64) -> Result<(), String> {
        atomic(&self.path(key), id.to_string().as_bytes())
    }
    fn current(&self) -> u64 {
        number(&self.path("current"))
    }
    fn floor(&self) -> u64 {
        self.bundled
            .max(self.current())
            .max(number(&self.path("attempted")))
    }
    async fn fetch(&self, ext: &str, limit: usize) -> Result<Vec<u8>, String> {
        let name = format!("{}.{ext}", self.prefix);
        let path = self.dir.parent().unwrap().join(&name);
        if path.exists() {
            return read_limited(&path, limit);
        }
        let Some(base) = option_env!("CROSSAGENTS_UI_FEED") else {
            return Ok(vec![]);
        };
        if !base.starts_with("https://") {
            return Err("invalid update origin".into());
        }
        let mut client = reqwest::Client::builder()
            .https_only(true)
            .timeout(Duration::from_secs(60));
        if let Some(p) = crate::updates::system_proxy_url() {
            client = client.proxy(reqwest::Proxy::all(p).map_err(|e| e.to_string())?)
        }
        let mut r = client
            .build()
            .map_err(|e| e.to_string())?
            .get(format!("{base}/{name}"))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| e.to_string())?;
        let mut data = Vec::new();
        while let Some(chunk) = r.chunk().await.map_err(|e| e.to_string())? {
            if data.len() + chunk.len() > limit {
                return Err("UI package too large".into());
            }
            data.extend_from_slice(&chunk);
        }
        Ok(data)
    }
}
fn read_limited(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    let mut data = vec![];
    fs::File::open(path)
        .and_then(|f| f.take(limit as u64 + 1).read_to_end(&mut data))
        .map_err(|e| e.to_string())?;
    if data.len() > limit {
        return Err("oversized UI package".into());
    }
    Ok(data)
}
pub fn restore(app: &tauri::AppHandle) {
    if let Some(s) = Store::new(app) {
        let current = s.current();
        let mut files = s.open(current);
        if current != 0 && files.is_none() {
            files = s.open(number(&s.path("previous")))
        }
        app.state::<Ui>().0.lock().unwrap().files = files;
    }
}
#[tauri::command]
pub async fn ui_check(app: tauri::AppHandle) -> Result<u64, String> {
    let Some(s) = Store::new(&app) else {
        return Ok(0);
    };
    let rev = s.fetch("rev", 32).await?;
    let id = std::str::from_utf8(&rev)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(0);
    if id <= s.floor() {
        return Ok(0);
    }
    let bytes = s.fetch("bin", LIMIT).await?;
    tauri::async_runtime::spawn_blocking(move || {
        verify(&bytes, s.pin, s.channel, &s.shell, id)
            .ok_or("UI signature or compatibility check failed")?;
        atomic(&s.archive(id), &bytes)?;
        Ok(id)
    })
    .await
    .map_err(|e| e.to_string())?
}
// A hot stylesheet swap is safe only when no other resource or markup changed.
fn style_change(old: &Files, new: &Files) -> Option<String> {
    fn style(files: &Files) -> Option<(&str, String)> {
        let mut styles = files.keys().filter(|p| p.ends_with(".css"));
        let path = styles.next()?;
        let html = std::str::from_utf8(files.get("/index.html")?).ok()?;
        if styles.next().is_some() || !html.contains(path.as_str()) {
            return None;
        }
        let marker = regex::Regex::new(r#"<meta name="ui-revision" content="[0-9]+">"#).ok()?;
        Some((
            path,
            marker
                .replace(html, "")
                .replace(path.as_str(), "/style.css"),
        ))
    }
    let (before, a) = style(old)?;
    let (after, b) = style(new)?;
    if before == after || a != b || new.len() != old.len() {
        return None;
    }
    old.iter()
        .all(|(k, v)| k == before || k == "/index.html" || new.get(k) == Some(v))
        .then(|| after.to_owned())
}

#[tauri::command]
pub async fn ui_apply(app: tauri::AppHandle, id: u64) -> Result<Option<String>, String> {
    let s = Store::new(&app).ok_or("UI updates disabled")?;
    let ui = app.state::<Ui>().inner().clone();
    let files = tauri::async_runtime::spawn_blocking(move || s.open(id))
        .await
        .map_err(|e| e.to_string())?
        .ok_or("invalid package")?;
    let s = Store::new(&app).ok_or("UI updates disabled")?;
    let css;
    {
        let mut state = ui.0.lock().unwrap();
        if state.trial.is_some() || id <= s.floor() {
            return Ok(None);
        }
        s.record("attempted", id)?;
        state.trial = Some(id);
        css = state
            .files
            .as_ref()
            .and_then(|old| style_change(old, &files))
            .unwrap_or_default();
        state.files = Some(files);
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        {
            let mut state = ui.0.lock().unwrap();
            if state.trial != Some(id) {
                return;
            }
            state.files = s.open(s.current());
            state.trial = None;
            state.rolling_back = true;
        }
        if let Some(view) = app.get_webview("main") {
            let _ = view.reload();
        }
    });
    Ok(Some(css))
}
#[tauri::command]
pub fn ui_ready(app: tauri::AppHandle, ui: State<'_, Ui>, id: u64) -> Result<(), String> {
    let mut state = ui.0.lock().unwrap();
    if id == 0 || state.trial != Some(id) {
        return Ok(());
    }
    let s = Store::new(&app).ok_or("UI updates disabled")?;
    let previous = s.current();
    s.record("previous", previous)?;
    s.record("current", id)?;
    state.trial = None;
    if let Ok(entries) = fs::read_dir(&s.dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "bin")
                && let Some(n) = path
                    .file_stem()
                    .and_then(|p| p.to_str())
                    .and_then(|p| p.parse::<u64>().ok())
                && n < id
                && n != previous
            {
                let _ = fs::remove_file(path);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn ui_cancel(app: tauri::AppHandle, ui: State<'_, Ui>) -> Result<(), String> {
    let s = Store::new(&app).ok_or("UI updates disabled")?;
    let mut state = ui.0.lock().unwrap();
    if state.trial.take().is_some() {
        state.files = s.open(s.current());
        s.record("attempted", s.current())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    #[test]
    fn css_swap_requires_identical_code_and_markup() {
        let package = |css: &str| {
            Files::from([
                (
                    "/index.html".into(),
                    format!(r#"<link rel="stylesheet" href=".{css}">"#).into_bytes(),
                ),
                (css.to_string(), vec![1]),
                ("/app.js".into(), vec![2]),
            ])
        };
        let old = package("/old.css");
        let mut new = package("/new.css");
        assert_eq!(style_change(&old, &new).as_deref(), Some("/new.css"));
        new.insert("/app.js".into(), vec![3]);
        assert_eq!(style_change(&old, &new), None);
    }
    #[test]
    fn validates_signature_version_channel_and_revision() {
        let signer = Ed25519KeyPair::from_seed_unchecked(&[3; 32]).unwrap();
        let pin = URL_SAFE_NO_PAD.encode(signer.public_key().as_ref());
        let mut z = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        z.write_all(br#"{"schema":1,"channel":"preview","revision":5,"shell":"1","files":{"/index.html":"YWJj"}}"#).unwrap();
        let body = z.finish().unwrap();
        let mut bytes = [signer.sign(&body).as_ref(), &body].concat();
        assert_eq!(
            verify(&bytes, &pin, "preview", "1", 5).unwrap()["/index.html"],
            b"abc"
        );
        assert!(verify(&bytes, &pin, "preview", "2", 5).is_none());
        assert!(verify(&bytes, &pin, "stable", "1", 5).is_none());
        assert!(verify(&bytes, &pin, "preview", "1", 4).is_none());
        bytes[70] ^= 1;
        assert!(verify(&bytes, &pin, "preview", "1", 5).is_none());
    }
    #[test]
    fn attempted_but_unconfirmed_release_is_not_loaded_again() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store {
            dir: dir.path().to_owned(),
            prefix: "test".into(),
            pin: "",
            channel: "preview",
            shell: "1".into(),
            bundled: 0,
        };
        s.record("current", 3).unwrap();
        s.record("attempted", 4).unwrap();
        assert_eq!(s.current(), 3);
        assert_eq!(s.floor(), 4);
        assert!(s.open(4).is_none());
    }
    #[test]
    fn accepts_node_signed_package_when_supplied() {
        if let Ok(path) = std::env::var("UI_TEST_BUNDLE") {
            let bytes = read_limited(Path::new(&path), LIMIT).unwrap();
            let id = number(&Path::new(&path).with_extension("rev"));
            let dir = tempfile::tempdir().unwrap();
            let mut store = Store {
                dir: dir.path().to_owned(),
                prefix: "test".into(),
                pin: option_env!("CROSSAGENTS_UI_PUBKEY").unwrap(),
                channel: "preview",
                shell: std::env::var("UI_TEST_SHELL").unwrap(),
                bundled: 0,
            };
            fs::write(store.archive(id), bytes).unwrap();
            store.record("current", id).unwrap();
            assert!(store.open(id).unwrap()["/index.html"].len() > 100);
            store.bundled = id + 1;
            assert!(store.open(store.current()).is_none());
            assert_eq!(store.floor(), id + 1);
            assert_eq!(store.current(), id); // keep recovery files for the old shell
        }
    }
}
