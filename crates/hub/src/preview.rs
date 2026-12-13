//! Live document previews. Polls only stat the source. A page request must name
//! the observed revision, so obsolete work can be dropped before conversion.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use crossagents_api_types::MediaKind;
use crossagents_orchestrator::FileError;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, UNIX_EPOCH},
};
use tempfile::TempDir;
use tokio::{fs, process::Command, sync::Mutex, time::timeout};

pub const CAPABILITY: &str = "document_preview";
const CACHE_LIMIT: u64 = 500 * 1024 * 1024;

#[derive(Debug, Serialize, Deserialize)]
pub struct Preview {
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jpeg: Option<String>,
}

struct Document {
    source: PathBuf,
    version: String,
    dir: TempDir,
    pages: u32,
    bytes: u64,
}

// One queue per execution process. Dropping the runtime removes its temporary files.
#[derive(Default)]
pub struct Previews(Mutex<VecDeque<Document>>);

fn failed(e: impl std::fmt::Display) -> FileError {
    FileError::Failed(e.to_string())
}
fn invalid(e: &str) -> FileError {
    FileError::BadRequest(e.into())
}

async fn revision(path: &Path) -> Result<String, FileError> {
    let m = fs::metadata(path).await.map_err(failed)?;
    if !m.is_file() || m.len() > crate::media::MAX_MEDIA_BYTES {
        return Err(invalid("只支持不超过 256 MiB 的普通文件"));
    }
    let time = m
        .modified()
        .map_err(failed)?
        .duration_since(UNIX_EPOCH)
        .map_err(failed)?;
    Ok(format!("{}-{}", time.as_nanos(), m.len()))
}

impl Previews {
    pub async fn read(
        &self,
        root: &Path,
        input: &str,
        version: Option<String>,
        page: Option<u32>,
        thumbnail: bool,
    ) -> Result<Preview, FileError> {
        let path =
            crate::paths::confine_any(&[root], &crate::media::normalize_input_path(input))?.abs;
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let paged = matches!(
            ext.as_str(),
            "pdf" | "ppt" | "pptx" | "doc" | "docx" | "xls" | "xlsx"
        );
        if !paged
            && !matches!(ext.as_str(), "md" | "markdown" | "html" | "htm")
            && !crate::media::spec_of_path(&path).is_some_and(|s| {
                matches!(
                    s.kind,
                    MediaKind::Image | MediaKind::Audio | MediaKind::Video
                )
            })
        {
            return Err(invalid("不支持此文件类型的实时预览"));
        }
        let mut result = Preview {
            version: revision(&path).await?,
            pages: None,
            jpeg: None,
        };
        let Some(page) = page else { return Ok(result) };
        if page == 0 || !paged {
            return Err(invalid("页码或文档类型不正确"));
        }
        if version.as_ref() != Some(&result.version) {
            return Ok(result);
        }
        timeout(Duration::from_secs(25), async {
            let mut queue = self.0.lock().await;
            result.version = revision(&path).await?;
            if version.as_ref() != Some(&result.version) {
                return Ok(result);
            }
            let hit = queue
                .iter()
                .position(|d| d.source == path && d.version == result.version);
            let mut doc = if let Some(i) = hit {
                queue.remove(i).unwrap()
            } else {
                let doc = Document::convert(&path, &ext, result.version.clone()).await?;
                queue.retain(|d| d.source != path);
                doc
            };
            result.pages = Some(doc.pages);
            let bytes = doc.render(page.min(doc.pages), thumbnail).await?;
            let now = revision(&path).await?;
            if now != result.version {
                return Ok(Preview {
                    version: now,
                    pages: None,
                    jpeg: None,
                });
            }
            result.jpeg = Some(STANDARD.encode(bytes));
            if doc.bytes <= CACHE_LIMIT {
                queue.push_back(doc);
                while queue.len() > 64 || queue.iter().map(|d| d.bytes).sum::<u64>() > CACHE_LIMIT {
                    queue.pop_front();
                }
            }
            Ok(result)
        })
        .await
        .map_err(|_| failed("预览转换超时，请重试或下载源文件"))?
    }
}

// No shell, inherited hub secrets or workspace-controlled filenames. Give LibreOffice
// a disposable profile, independent of an interactive user's open documents.
async fn run(tool: &str, dir: &Path, args: &[&str]) -> Result<Vec<u8>, FileError> {
    let mut cmd = Command::new(tool);
    cmd.current_dir(dir)
        .args(args)
        .env_clear()
        .env("LC_ALL", "C")
        .env("HOME", dir)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    for k in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "TMP",
        "TEMP",
        "TMPDIR",
        "LANG",
        "FONTCONFIG_PATH",
        "FONTCONFIG_FILE",
    ] {
        if let Some(v) = std::env::var_os(k) {
            cmd.env(k, v);
        }
    }
    let res = cmd.output().await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            failed(if tool == "soffice" {
                "执行机器缺少 LibreOffice（soffice）"
            } else {
                "执行机器缺少 Poppler（pdfinfo、pdftoppm）"
            })
        } else {
            failed(e)
        }
    })?;
    if !res.status.success() {
        return Err(failed(format!(
            "{tool} 无法转换文档，请检查文件是否完整或加密"
        )));
    }
    Ok(res.stdout)
}

impl Document {
    async fn convert(source: &Path, ext: &str, version: String) -> Result<Self, FileError> {
        let dir = tempfile::Builder::new()
            .prefix("ca-preview-")
            .tempdir()
            .map_err(failed)?;
        let pdf = dir.path().join("document.pdf");
        if ext == "pdf" {
            fs::copy(source, &pdf).await.map_err(failed)?;
        } else {
            let session = tempfile::tempdir_in(dir.path()).map_err(failed)?;
            let work = session.path();
            let profile = work.join("profile");
            fs::create_dir_all(profile.join("user"))
                .await
                .map_err(failed)?;
            // Some headless macOS builds see only bundled Latin fonts. Let the
            // private profile discover a CJK fallback without copying its 55 MB.
            #[cfg(target_os = "macos")]
            {
                let font = Path::new("/System/Library/Fonts/STHeiti Medium.ttc");
                if font.is_file() {
                    let fonts = profile.join("user/fonts");
                    fs::create_dir_all(&fonts).await.map_err(failed)?;
                    tokio::fs::symlink(font, fonts.join("Heiti.ttc"))
                        .await
                        .map_err(failed)?;
                }
            }
            fs::write(profile.join("user/registrymodifications.xcu"),r#"<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop><prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>
</oor:items>"#).await.map_err(failed)?;
            let url = reqwest::Url::from_directory_path(profile)
                .map_err(|_| failed("无法建立临时配置"))?;
            let name = format!("document.{ext}");
            let input = work.join(&name);
            fs::copy(source, &input).await.map_err(failed)?;
            // Do not let format autodetection treat a renamed script or HTML
            // document as an Office document.
            use tokio::io::AsyncReadExt;
            let mut magic = [0; 8];
            fs::File::open(&input)
                .await
                .map_err(failed)?
                .read_exact(&mut magic)
                .await
                .map_err(|_| invalid("Office 文件未写完或格式不正确"))?;
            if !magic.starts_with(b"PK\x03\x04")
                && magic != [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
            {
                return Err(invalid("Office 文件格式不正确，请确认文件内容与扩展名一致"));
            }
            run(
                "soffice",
                work,
                &[
                    &format!("-env:UserInstallation={url}"),
                    "--headless",
                    "--norestore",
                    "--convert-to",
                    "pdf",
                    "--outdir",
                    ".",
                    &name,
                ],
            )
            .await?;
            fs::rename(work.join("document.pdf"), &pdf)
                .await
                .map_err(|_| failed("LibreOffice 未生成 PDF，请检查源文件或下载查看"))?;
        }
        let bytes = fs::metadata(&pdf).await.map_err(failed)?.len();
        if bytes > CACHE_LIMIT {
            return Err(invalid("转换结果超过缓存上限"));
        }
        let info = run("pdfinfo", dir.path(), &["document.pdf"]).await?;
        let pages = String::from_utf8_lossy(&info)
            .lines()
            .find_map(|s| s.strip_prefix("Pages:")?.trim().parse::<u32>().ok())
            .filter(|n| *n > 0)
            .ok_or_else(|| failed("无法读取文档页数"))?;
        Ok(Self {
            dir,
            source: source.into(),
            version,
            pages,
            bytes,
        })
    }

    async fn render(&mut self, page: u32, thumbnail: bool) -> Result<Vec<u8>, FileError> {
        let side = if thumbnail { "240" } else { "1800" };
        let stem = format!("page-{page}-{side}");
        let file = self.dir.path().join(format!("{stem}.jpg"));
        if !file.is_file() {
            let n = page.to_string();
            run(
                "pdftoppm",
                self.dir.path(),
                &[
                    "-jpeg",
                    "-singlefile",
                    "-scale-to",
                    side,
                    "-f",
                    &n,
                    "-l",
                    &n,
                    "document.pdf",
                    &stem,
                ],
            )
            .await?;
            self.bytes += fs::metadata(&file).await.map_err(failed)?.len();
        }
        fs::read(file).await.map_err(failed)
    }
}
