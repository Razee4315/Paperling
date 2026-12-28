//! The commit step shared by saves, exports and Explorer moves. An existence
//! check followed by a normal rename is never an exclusive create. FILES-14.

use crate::commands::CommandError;
use sha2::{Digest, Sha256};
use std::path::Path;
use tokio::io::AsyncReadExt;

pub fn revision(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn read_error(path: &str, err: std::io::Error) -> CommandError {
    if err.kind() == std::io::ErrorKind::NotFound {
        CommandError::FileNotFound(path.to_string())
    } else {
        CommandError::ReadError(err.to_string())
    }
}

async fn open_bounded(
    path: &str,
    limit: u64,
) -> Result<(tokio::fs::File, std::fs::Metadata), CommandError> {
    let check = |meta: &std::fs::Metadata| {
        if !meta.is_file() {
            return Err(CommandError::ReadError("not a regular file".into()));
        }
        if meta.len() > limit {
            return Err(CommandError::TooLarge(format!(
                "File is {} MB; maximum is {} MB",
                meta.len() / (1024 * 1024),
                limit / (1024 * 1024)
            )));
        }
        Ok(())
    };
    // Check before opening (pipes can block on open), then use the handle for
    // both the metadata and the bytes. The file can grow during the read.
    check(
        &tokio::fs::metadata(path)
            .await
            .map_err(|e| read_error(path, e))?,
    )?;
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|e| read_error(path, e))?;
    let metadata = file.metadata().await.map_err(|e| read_error(path, e))?;
    check(&metadata)?;
    Ok((file, metadata))
}

/// Export destinations may be hundreds of MB. Hash the old bytes in
/// bounded chunks so a revision check does not double peak memory.
pub async fn file_revision(
    path: &str,
    limit: u64,
) -> Result<(String, std::fs::Metadata), CommandError> {
    let (hash, meta, _) = hash_open_file(path, limit).await?;
    Ok((hash, meta))
}

async fn hash_open_file(
    path: &str,
    limit: u64,
) -> Result<(String, std::fs::Metadata, tokio::fs::File), CommandError> {
    let (mut file, meta) = open_bounded(path, limit).await?;
    let mut sha = Sha256::new();
    let mut total = 0u64;
    let mut chunk = vec![0; 128 * 1024];
    loop {
        let n = file
            .read(&mut chunk)
            .await
            .map_err(|e| read_error(path, e))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > meta.len() {
            return Err(CommandError::Changed(path.to_owned()));
        }
        sha.update(&chunk[..n]);
    }
    if total != meta.len() {
        return Err(CommandError::Changed(path.to_owned()));
    }
    Ok((format!("{:x}", sha.finalize()), meta, file))
}

pub async fn read_bounded(
    path: &str,
    limit: u64,
) -> Result<(Vec<u8>, std::fs::Metadata), CommandError> {
    let (file, metadata) = open_bounded(path, limit).await?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| read_error(path, e))?;
    if bytes.len() as u64 > limit {
        return Err(CommandError::TooLarge(format!(
            "File exceeds {} MB",
            limit / (1024 * 1024)
        )));
    }
    if bytes.len() as u64 != metadata.len() {
        return Err(CommandError::Changed(path.to_string()));
    }
    Ok((bytes, metadata))
}

pub async fn writable_target(path: &str) -> Result<Option<std::fs::Metadata>, CommandError> {
    match tokio::fs::metadata(path).await {
        Ok(meta) if !meta.is_file() => Err(CommandError::WriteError("not a regular file".into())),
        Ok(meta) if meta.permissions().readonly() => {
            Err(CommandError::WriteError("the file is read-only".into()))
        }
        Ok(meta) => Ok(Some(meta)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(CommandError::WriteError(err.to_string())),
    }
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn move_new(from: &Path, to: &Path) -> std::io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};
    renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE).map_err(Into::into)
}

/// Match std's support for long Windows paths when calling MoveFileW
/// directly. Normalize relative paths and dots before adding a verbatim
/// prefix. Neither endpoint should be resolved through a directory link.
#[cfg(windows)]
fn move_path(path: &Path) -> std::io::Result<std::path::PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Component, Prefix};

    if path.as_os_str().encode_wide().any(|unit| unit == 0) {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let absolute = std::path::absolute(path)?;
    let units: Vec<_> = absolute.as_os_str().encode_wide().collect();
    // MAX_PATH includes the trailing NUL. Leave short and already
    // namespaced paths under their existing parsing rules.
    if units.len() < 260 {
        return Ok(absolute);
    }
    let Some(Component::Prefix(prefix)) = absolute.components().next() else {
        return Err(std::io::ErrorKind::InvalidInput.into());
    };
    let mut extended = match prefix.kind() {
        Prefix::Disk(_) => OsString::from(r"\\?\"),
        Prefix::UNC(_, _) => OsString::from(r"\\?\UNC\"),
        _ => return Ok(absolute),
    };
    if matches!(prefix.kind(), Prefix::UNC(_, _)) {
        extended.push(OsString::from_wide(&units[2..]));
    } else {
        extended.push(absolute.as_os_str());
    }
    Ok(extended.into())
}

#[cfg(windows)]
fn move_new(from: &Path, to: &Path) -> std::io::Result<()> {
    use windows::{core::HSTRING, Win32::Storage::FileSystem::MoveFileW};
    let from = HSTRING::from(move_path(from)?.as_os_str());
    let to = HSTRING::from(move_path(to)?.as_os_str());
    // SAFETY: HSTRING owns the NUL-terminated buffers throughout this synchronous call.
    // MoveFileW, unlike std::fs::rename, fails when the destination exists.
    unsafe { MoveFileW(&from, &to) }
        .map_err(|e| std::io::Error::from_raw_os_error(e.code().0 & 0xffff))
}

#[cfg(not(any(
    windows,
    target_os = "linux",
    target_os = "android",
    target_vendor = "apple"
)))]
fn move_new(from: &Path, to: &Path) -> std::io::Result<()> {
    // No portable no-replace rename for directories. Fail closed on such systems.
    if !std::fs::symlink_metadata(from)?.is_file() {
        return Err(std::io::ErrorKind::Unsupported.into());
    }
    std::fs::hard_link(from, to)?;
    std::fs::remove_file(from)
}

pub async fn move_exclusive(from: &Path, to: &Path) -> Result<(), CommandError> {
    let source = from.to_owned();
    let target = to.to_owned();
    tokio::task::spawn_blocking(move || {
        let _lock = COMMIT.blocking_lock();
        move_new(&source, &target)
    })
    .await
    .map_err(|e| CommandError::WriteError(e.to_string()))?
    .map_err(|err| move_error(&to.to_string_lossy(), err))
}

fn move_error(to: &str, err: std::io::Error) -> CommandError {
    if err.kind() == std::io::ErrorKind::AlreadyExists {
        CommandError::AlreadyExists(to.to_owned())
    } else {
        write_error(err)
    }
}

// Serialize only the final validation and rename. A slow read or hash on a
// network share must not hold this lock against unrelated local documents.
static COMMIT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn write_error(err: std::io::Error) -> CommandError {
    CommandError::WriteError(err.to_string())
}

/// The handle that produced or validated the staged bytes stays alive until
/// the rename. In particular, never copy permissions to a path that could
/// have been exchanged for a different file. SAVE-18 / EXPORT-17.
pub struct StagedFile {
    path: String,
    owner: Option<same_file::Handle>,
    observed: std::fs::Metadata,
    cleanup: bool,
}

impl StagedFile {
    /// Called inside a blocking worker. Own the file before the first write
    /// so cancellation of the waiting async command cannot orphan its bytes.
    pub fn write(path: String, file: std::fs::File, bytes: &[u8]) -> Result<Self, CommandError> {
        use std::io::Write;
        let mut staged = Self::capture(path, file, true)?;
        let mut file = staged.handle().as_file();
        file.write_all(bytes).map_err(write_error)?;
        file.sync_all().map_err(write_error)?;
        // Release the writer before WebView2 or an external reader opens
        // the file. Windows can defer the final mtime until that close.
        let reader = same_file::Handle::from_path(&staged.path).map_err(write_error)?;
        if &reader != staged.handle() {
            return Err(CommandError::WriteError(
                "Temporary file changed during write".into(),
            ));
        }
        staged.owner = Some(reader);
        let meta = std::fs::symlink_metadata(&staged.path).map_err(write_error)?;
        if !meta.is_file() || meta.len() != bytes.len() as u64 {
            return Err(CommandError::WriteError("Incomplete temporary file".into()));
        }
        staged.observed = meta;
        Ok(staged)
    }

    pub fn capture(path: String, file: std::fs::File, cleanup: bool) -> Result<Self, CommandError> {
        let observed = file.metadata().map_err(write_error)?;
        let owner = same_file::Handle::from_file(file).map_err(write_error)?;
        Ok(Self {
            path,
            owner: Some(owner),
            observed,
            cleanup,
        })
    }

    fn handle(&self) -> &same_file::Handle {
        self.owner.as_ref().expect("a live stage owns its handle")
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    pub fn path(&self) -> &Path {
        Path::new(&self.path)
    }

    pub fn metadata(&self) -> &std::fs::Metadata {
        &self.observed
    }

    fn verify(&self) -> Result<(), CommandError> {
        verify_observed(&self.path, self.handle(), &self.observed).map_err(|_| {
            CommandError::WriteError("Temporary file changed before publication".into())
        })
    }
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        if !self.cleanup {
            return;
        }
        let Some(owner) = self.owner.take() else {
            return;
        };
        let path = std::mem::take(&mut self.path);
        let remove = move || -> std::io::Result<()> {
            let meta = std::fs::symlink_metadata(&path)?;
            if meta.is_file() && same_file::Handle::from_path(&path)? == owner {
                std::fs::remove_file(&path)?;
            }
            Ok(())
        };
        let retry = move || remove().is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound);
        if !retry() {
            return;
        }
        // Retry only while the name still identifies our original handle.
        let _ = std::thread::Builder::new().spawn(move || {
            for _ in 0..20 {
                std::thread::sleep(std::time::Duration::from_millis(100));
                if !retry() {
                    break;
                }
            }
        });
    }
}

/// Compare the still-open stage and the destination to the bytes we observed.
/// Read both before taking COMMIT. Final identity checks and the rename run
/// on one worker, which owns the stage and lock even if the waiter goes away.
pub async fn publish(
    staged: StagedFile,
    path: &str,
    expected: Option<&str>,
    max_bytes: u64,
) -> Result<(), CommandError> {
    let previous = if let Some(hash) = expected {
        let (observed, meta, file) = match hash_open_file(path, max_bytes).await {
            Err(CommandError::FileNotFound(_)) => return Err(CommandError::Changed(path.into())),
            other => other?,
        };
        if observed != hash {
            return Err(CommandError::Changed(path.into()));
        }
        if meta.permissions().readonly() {
            return Err(CommandError::WriteError("the file is read-only".into()));
        }
        Some((file.into_std().await, meta))
    } else {
        None
    };
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let _lock = COMMIT.blocking_lock();
        let mut stage = staged;
        stage.verify()?;
        if let Some((file, meta)) = previous {
            let original = same_file::Handle::from_file(file).map_err(write_error)?;
            verify_observed(&path, &original, &meta)?;
            #[cfg(unix)]
            stage
                .handle()
                .as_file()
                .set_permissions(meta.permissions())
                .map_err(write_error)?;
            // Some Windows filesystems reject replacement while even a
            // share-delete handle to the destination is open. Keep it up to
            // the identity check and close it immediately before rename.
            #[cfg(windows)]
            drop(original);
            std::fs::rename(&stage.path, &path).map_err(write_error)?;
        } else {
            move_new(Path::new(&stage.path), Path::new(&path))
                .map_err(|err| move_error(&path, err))?;
        }
        stage.cleanup = false;
        Ok(())
    })
    .await
    .map_err(|err| CommandError::WriteError(err.to_string()))?
}

// A handle can keep pointing to the old bytes after a concurrent rename.
// Compare identities while it is still open (prevents inode reuse), and the
// length and modification time for in-place edits. This narrows the final
// race with other programs, it cannot make a cross-process CAS portable.
fn verify_observed(
    path: &str,
    original: &same_file::Handle,
    observed: &std::fs::Metadata,
) -> Result<(), CommandError> {
    let changed = || CommandError::Changed(path.to_owned());
    let read = |err: std::io::Error| {
        if err.kind() == std::io::ErrorKind::NotFound {
            changed()
        } else {
            read_error(path, err)
        }
    };
    let latest = std::fs::symlink_metadata(path).map_err(read)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // ctime also changes on in-place writes with a restored mtime.
        if latest.ctime() != observed.ctime() || latest.ctime_nsec() != observed.ctime_nsec() {
            return Err(changed());
        }
    }
    if !latest.is_file()
        || observed.permissions() != latest.permissions()
        || latest.permissions().readonly()
        || observed.len() != latest.len()
        || observed.modified().map_err(read)? != latest.modified().map_err(read)?
        || *original != same_file::Handle::from_path(path).map_err(read)?
    {
        return Err(changed());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn extended_moves_preserve_unicode_and_unc_prefixes() {
        let suffix = r"東京\notes\".repeat(32);
        let drive = format!(r"C:\{suffix}file.md");
        let unc = format!(r"\\server\share\{suffix}file.md");
        let drive_long = format!(r"\\?\{drive}");
        let unc_long = format!(r"\\?\UNC\server\share\{suffix}file.md");
        for (input, expected) in [(&drive, &drive_long), (&unc, &unc_long)] {
            let actual = move_path(Path::new(input)).unwrap();
            assert_eq!(actual, Path::new(expected));
            assert_eq!(move_path(&actual).unwrap(), actual);
        }
        let short = Path::new(r"C:\notes\file.md");
        assert_eq!(move_path(short).unwrap(), short);
        assert!(move_path(Path::new("bad\0path")).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn long_exclusive_moves_refuse_collisions_and_keep_both_versions() {
        use std::fs;
        let root = std::env::temp_dir().join(format!("paperling-long-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        use std::os::windows::ffi::OsStrExt;
        // Exercise a long staging name with a short destination on typical
        // runners, and both names above MAX_PATH in a deeper directory.
        let room = 236_usize.saturating_sub(root.as_os_str().encode_wide().count() + 1);
        let nested = root.join("a".repeat(room.max(1)));
        for dir in [&nested, &nested.join("c".repeat(110))] {
            fs::create_dir_all(dir).unwrap();
            let source = dir.join(format!("{}.tmp", "字".repeat(110)));
            let target = dir.join("note.md");
            fs::write(&source, b"saved").unwrap();
            move_new(&source, &target).unwrap();
            assert!(!source.exists());
            fs::write(&source, b"draft").unwrap();
            assert_eq!(
                move_new(&source, &target).unwrap_err().kind(),
                std::io::ErrorKind::AlreadyExists
            );
            assert_eq!(fs::read(&source).unwrap(), b"draft");
            assert_eq!(fs::read(&target).unwrap(), b"saved");
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn streamed_revisions_match_reads_across_chunk_boundaries() {
        let path = std::env::temp_dir().join(format!("paperling-hash-{}", std::process::id()));
        tauri::async_runtime::block_on(async {
            for size in [0, 1, 131071, 131072, 131073, 262145] {
                let bytes = vec![42; size];
                std::fs::write(&path, &bytes).unwrap();
                let (hash, meta) = file_revision(path.to_str().unwrap(), size as u64)
                    .await
                    .unwrap();
                assert_eq!(hash, revision(&bytes));
                assert_eq!(meta.len(), size as u64);
            }
        });
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_new_path_or_changed_handle_after_observation_is_not_overwritten() {
        let dir = std::env::temp_dir().join(format!("paperling-id-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let (path, temp) = (dir.join("original"), dir.join("staged"));
        let run = |file: std::fs::File, meta: std::fs::Metadata| {
            let observed = same_file::Handle::from_file(file).unwrap();
            let result = verify_observed(path.to_str().unwrap(), &observed, &meta);
            assert!(matches!(result, Err(CommandError::Changed(_))));
            assert_eq!(std::fs::read(&temp).unwrap(), b"draft");
        };
        std::fs::write(&temp, b"draft").unwrap();
        std::fs::write(&path, b"first").unwrap();
        let original = std::fs::File::open(&path).unwrap();
        let meta = original.metadata().unwrap();
        std::fs::rename(&path, dir.join("previous")).unwrap();
        std::fs::write(&path, b"other").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(meta.modified().unwrap())
            .unwrap();
        run(original, meta);
        assert_eq!(std::fs::read(&path).unwrap(), b"other");

        let latest = std::fs::File::open(&path).unwrap();
        let meta = latest.metadata().unwrap();
        std::fs::write(&path, b"longer text").unwrap();
        run(latest, meta);
        assert_eq!(std::fs::read(&path).unwrap(), b"longer text");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
