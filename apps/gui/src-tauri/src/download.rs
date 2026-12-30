//! Save a WebView Blob without giving the frontend a filesystem write API.
use std::{collections::HashMap, io::Write, path::PathBuf, sync::Mutex};

use base64::{Engine, engine::general_purpose::STANDARD};
use tauri::{AppHandle, State, Window};
use tauri_plugin_dialog::DialogExt;
use tempfile::NamedTempFile;
use uuid::Uuid;

const MAX_SIZE: u64 = 256 * 1024 * 1024; // Same as the Hub media limit.

#[derive(Default)]
pub struct Downloads(Mutex<HashMap<Uuid, Pending>>);

impl Downloads {
    pub fn clear(&self) {
        self.0.lock().expect("downloads").clear();
    }
}

struct Pending {
    destination: PathBuf,
    file: NamedTempFile,
    size: u64,
    written: u64,
}

impl Pending {
    fn new(destination: PathBuf, size: u64) -> Result<Self, String> {
        let parent = destination.parent().ok_or("保存位置无效")?;
        let file = NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        Ok(Self {
            destination,
            file,
            size,
            written: 0,
        })
    }

    fn write(&mut self, offset: u64, data: &str) -> Result<(), String> {
        if offset != self.written || data.len() > 1024 * 1024 {
            return Err("文件分块无效".into());
        }
        let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
        if bytes.is_empty() || bytes.len() as u64 > self.size - self.written {
            return Err("文件大小不匹配".into());
        }
        self.file.write_all(&bytes).map_err(|e| e.to_string())?;
        self.written += bytes.len() as u64;
        Ok(())
    }

    fn commit(self) -> Result<(), String> {
        if self.size != self.written {
            return Err("下载不完整，未替换原文件".into());
        }
        self.file
            .persist(self.destination)
            .map_err(|e| e.error.to_string())?;
        Ok(())
    }
}

fn suggested_name(name: &str) -> String {
    let name = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .replace(|c: char| c.is_control() || "<>:\"|?*".contains(c), "_");
    let name = name.trim().trim_matches('.');
    if name.is_empty() {
        "download".into()
    } else {
        name.to_owned()
    }
}

#[tauri::command]
pub async fn download_begin(
    app: AppHandle,
    window: Window,
    downloads: State<'_, Downloads>,
    name: String,
    size: u64,
) -> Result<Option<Uuid>, String> {
    if size > MAX_SIZE {
        return Err("文件超过 256 MiB".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&window)
        .set_file_name(suggested_name(&name))
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let pending = Pending::new(path.into_path().map_err(|e| e.to_string())?, size)?;
    let id = Uuid::new_v4();
    downloads.0.lock().expect("downloads").insert(id, pending);
    Ok(Some(id))
}

#[tauri::command]
pub async fn download_write(
    downloads: State<'_, Downloads>,
    id: Uuid,
    offset: u64,
    data: String,
) -> Result<(), String> {
    downloads
        .0
        .lock()
        .expect("downloads")
        .get_mut(&id)
        .ok_or("下载已结束")?
        .write(offset, &data)
}

#[tauri::command]
pub async fn download_finish(
    downloads: State<'_, Downloads>,
    id: Uuid,
    commit: bool,
) -> Result<(), String> {
    let file = downloads
        .0
        .lock()
        .expect("downloads")
        .remove(&id)
        .ok_or("下载已结束")?;
    if commit {
        file.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_only_complete_ordered_downloads() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("报告.pdf");
        std::fs::write(&target, b"old").unwrap();
        let mut d = Pending::new(target.clone(), 3).unwrap();
        d.write(0, "AAE=").unwrap();
        assert!(d.write(0, "Ag==").is_err());
        assert!(d.write(2, "AgM=").is_err());
        assert!(d.commit().is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"old");
        let mut d = Pending::new(target.clone(), 3).unwrap();
        d.write(0, "AAE=").unwrap();
        d.write(2, "/w==").unwrap();
        d.commit().unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), [0, 1, 255]);
        Pending::new(target.clone(), 0).unwrap().commit().unwrap();
        assert_eq!(std::fs::metadata(&target).unwrap().len(), 0);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn dialog_suggests_only_a_basename() {
        assert_eq!(suggested_name(r"C:\folder\a:b.zip"), "a_b.zip");
        assert_eq!(suggested_name("../out/项目 1.pptx"), "项目 1.pptx");
        assert_eq!(suggested_name("../.."), "download");
    }
}
