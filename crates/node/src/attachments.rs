//! Files cross a network link before the prompt, not as paths into the hub's filesystem.
//! The session owns both the incomplete upload and the files the driver may open later.
use std::io::{Read, Write};
use std::path::PathBuf;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use crossagents_core::attachment::{MAX_ATTACHMENT_BYTES, ext_for};
use crossagents_core::{Attachment, CoreError, Prompt};
use sha2::{Digest, Sha256};
use tempfile::{NamedTempFile, TempDir};

use crate::protocol::{WireAttachment, WirePrompt};

pub(crate) const CHUNK_BYTES: usize = 1024 * 1024;

fn error(reason: impl std::fmt::Display) -> CoreError {
    CoreError::Agent(format!("attachment transfer failed: {reason}"))
}

/// Verify the hub's stored object before sending any bytes to another machine.
pub(crate) async fn read(file: &Attachment) -> Result<Vec<u8>, CoreError> {
    let file = file.clone();
    tokio::task::spawn_blocking(move || {
        if file.size > MAX_ATTACHMENT_BYTES as u64 {
            return Err(error("file too large"));
        }
        let mut bytes = Vec::with_capacity(file.size as usize);
        std::fs::File::open(&file.path)
            .and_then(|f| f.take(file.size + 1).read_to_end(&mut bytes))
            .map_err(error)?;
        if bytes.len() as u64 != file.size || format!("{:x}", Sha256::digest(&bytes)) != file.id {
            return Err(error("hub file size or content changed"));
        }
        Ok(bytes)
    })
    .await
    .map_err(error)?
}

#[derive(Default)]
pub(crate) struct SessionFiles {
    pending: Option<Upload>,
    dir: Option<TempDir>,
}

struct Upload {
    attachment: WireAttachment,
    offset: u64,
    digest: Sha256,
    file: NamedTempFile,
}

impl SessionFiles {
    fn path(&self, a: &WireAttachment) -> Result<PathBuf, CoreError> {
        if a.id.len() != 64 || !a.id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(error("invalid attachment id"));
        }
        let dir = self
            .dir
            .as_ref()
            .ok_or_else(|| error("file not staged; update the hub"))?;
        let ext = ext_for(&a.mime, &a.name);
        Ok(dir.path().join(format!("{}.{ext}", a.id)))
    }

    /// Only the final, verified file is visible to a prompt. Offset zero also restarts
    /// an interrupted upload; a session never accumulates abandoned partial files.
    pub(crate) fn receive(
        &mut self,
        a: WireAttachment,
        offset: u64,
        data: &str,
    ) -> Result<(), CoreError> {
        if a.size > MAX_ATTACHMENT_BYTES as u64 || data.len() > CHUNK_BYTES.div_ceil(3) * 4 {
            return Err(error("file or chunk too large"));
        }
        let bytes = STANDARD.decode(data).map_err(error)?;
        if bytes.len() > CHUNK_BYTES
            || (bytes.is_empty() && a.size != 0)
            || offset > a.size
            || bytes.len() as u64 > a.size - offset
        {
            return Err(error("invalid chunk length"));
        }
        if self.dir.is_none() {
            let mut builder = tempfile::Builder::new();
            builder.prefix("crossagents-attachments-");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                builder.permissions(std::fs::Permissions::from_mode(0o700));
            }
            self.dir = Some(builder.tempdir().map_err(error)?);
        }
        let path = self.path(&a)?;
        let mut upload = if offset == 0 {
            Upload {
                attachment: a,
                offset: 0,
                digest: Sha256::new(),
                file: NamedTempFile::new_in(path.parent().unwrap()).map_err(error)?,
            }
        } else {
            self.pending
                .take()
                .filter(|u| u.attachment == a && u.offset == offset)
                .ok_or_else(|| error("unexpected chunk or offset"))?
        };
        upload.file.write_all(&bytes).map_err(error)?;
        upload.digest.update(&bytes);
        upload.offset += bytes.len() as u64;
        if upload.offset < upload.attachment.size {
            self.pending = Some(upload);
        } else {
            self.pending = None;
            if format!("{:x}", upload.digest.finalize()) != upload.attachment.id {
                return Err(error("content does not match attachment id"));
            }
            upload.file.persist(path).map_err(error)?;
        }
        Ok(())
    }

    pub(crate) fn resolve(&self, mut prompt: WirePrompt) -> Result<Prompt, CoreError> {
        for a in &mut prompt.attachments {
            // Never use the sender's path, even if it happens to exist on this machine.
            let path = self.path(a)?;
            let meta = path.symlink_metadata().map_err(error)?;
            if !meta.is_file() || meta.len() != a.size {
                return Err(error("missing or incomplete attachment"));
            }
            a.path = path;
        }
        Ok(prompt.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn photo(bytes: &[u8]) -> WireAttachment {
        WireAttachment {
            id: format!("{:x}", Sha256::digest(bytes)),
            name: "../../photo.exe".into(),
            mime: "image/jpeg".into(),
            size: bytes.len() as u64,
            path: "/hub/never-use-this".into(),
        }
    }

    #[test]
    fn only_complete_verified_files_are_visible_and_only_in_their_session() {
        let mut files = SessionFiles::default();
        let a = photo(b"abcdef");
        let prompt = WirePrompt {
            text: "look".into(),
            attachments: vec![a.clone()],
        };
        files.receive(a.clone(), 0, "YWJj").unwrap();
        assert!(files.resolve(prompt.clone()).is_err());
        assert!(files.receive(a.clone(), 2, "ZGVm").is_err());
        assert!(files.receive(a.clone(), 0, "YWJjYWJj").is_err());
        assert!(files.resolve(prompt.clone()).is_err());

        // Retrying from zero replaces a partial file instead of appending.
        files.receive(a.clone(), 0, "YWJj").unwrap();
        files.receive(a.clone(), 0, "YWJj").unwrap();
        files.receive(a.clone(), 3, "ZGVm").unwrap();
        let local = files.resolve(prompt.clone()).unwrap();
        let path = &local.attachments[0].path;
        assert_eq!(
            path.file_name().unwrap().to_str().unwrap(),
            format!("{}.jpg", a.id)
        );
        assert_eq!(std::fs::read(path).unwrap(), b"abcdef");
        assert!(SessionFiles::default().resolve(prompt).is_err());
        drop(files);
        assert!(!path.exists());
    }

    #[test]
    fn rejects_invalid_identifiers_sizes_and_data() {
        let mut files = SessionFiles::default();
        let mut a = photo(b"abc");
        assert!(files.receive(a.clone(), 0, "!!!!").is_err());
        assert!(files.receive(a.clone(), 0, "YWJjZA==").is_err());
        assert!(files.receive(a.clone(), u64::MAX, "YWJj").is_err());
        a.size = MAX_ATTACHMENT_BYTES as u64 + 1;
        assert!(files.receive(a.clone(), 0, "YWJj").is_err());
        a.size = 3;
        a.id.replace_range(..3, "../");
        assert!(files.receive(a, 0, "YWJj").is_err());
    }

    #[tokio::test]
    async fn changed_hub_files_are_never_sent() {
        let mut a: Attachment = photo(b"abc").into();
        let f = NamedTempFile::new().unwrap();
        a.path = f.path().to_owned();
        std::fs::write(&a.path, b"bad").unwrap();
        assert!(read(&a).await.is_err());
        drop(f);
        assert!(read(&a).await.is_err());
    }
}
