use crate::file_commit::{StagedFile, file_revision, move_exclusive, publish, read_bounded, read_error, revision, writable_target};
use crate::text_encoding::{decode_text, encode_text, first_newline_is_crlf, TextEncoding};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::ipc::Response;
use thiserror::Error;

/// Hard ceiling on text-file content. 50 MB easily covers any sane markdown
/// document while keeping a single careless `read_file` from holding hundreds
/// of MB of UTF-8 in webview memory. Above this we fail fast with a clear
/// error so the user sees a toast instead of a frozen editor.
const MAX_TEXT_FILE_BYTES: u64 = 50 * 1024 * 1024;

/// Hard ceiling on a pasted image. Markdown editors get pasted screenshots
/// regularly; 25 MB is generous (a 4K PNG screenshot is ~5–10 MB) but blocks a
/// runaway clipboard payload from filling the user's disk.
const MAX_IMAGE_BYTES: usize = 25 * 1024 * 1024;

/// Whitelist of allowed image extensions for `save_image`. Anything else is
/// refused — prevents a malicious caller from writing an arbitrary `.exe` /
/// `.dll` / `.lnk` into the user's documents folder under the cover of an
/// image-paste flow.
const ALLOWED_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico"];

/// Error type for file operation commands
#[derive(Debug, Error)]
pub enum CommandError {
    #[error("File not found: {0}")]
    FileNotFound(String),
    #[error("File already exists: {0}")]
    AlreadyExists(String),
    #[error("File changed: {0}")]
    Changed(String),
    #[error("Failed to read file: {0}")]
    ReadError(String),
    #[error("Failed to write file: {0}")]
    WriteError(String),
    #[error("File too large: {0}")]
    TooLarge(String),
    /// The document holds a character its file's encoding cannot store, so
    /// nothing was written. fileIO.ts matches this exact wording to ask before
    /// converting. ENC-04.
    #[error("Unrepresentable text: {0} cannot store U+{1:04X}")]
    Unrepresentable(&'static str, u32),
    #[error("Ambiguous encoding: {0}")]
    AmbiguousEncoding(&'static str),
}

impl Serialize for CommandError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

/// File metadata returned when opening a file
#[derive(Debug, Serialize, Deserialize)]
pub struct FileData {
    pub path: String,
    pub name: String,
    pub content: String,
    pub size: u64,
    pub line_count: usize,
    /// Last-modified time, ms since the Unix epoch. Lets the frontend detect
    /// external edits (file changed on disk while open) on window focus.
    pub modified: u64,
    /// How the file is stored; a save hands this back to keep it. ENC-03.
    pub encoding: TextEncoding,
    /// Digest of the bytes we actually decoded (including the BOM and EOL).
    pub revision: String,
}

/// Line-ending convention of a file.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Eol {
    Lf,
    Crlf,
    Cr,
}

// A first line longer than 64 KiB (e.g. an embedded screenshot) used
// to turn the rest of a Windows file into LF. EOL-02.
fn detect_eol(bytes: &[u8]) -> Eol {
    if first_newline_is_crlf(bytes) {
        Eol::Crlf
    } else if crate::text_encoding::only_cr_breaks(bytes) {
        Eol::Cr
    } else {
        Eol::Lf
    }
}

/// Re-apply a file's line ending to editor content (which CodeMirror always
/// normalises to `\n`). We first collapse any stray `\r\n`/`\r` to `\n` so a
/// CRLF target can't produce `\r\r\n`. EOL-01.
fn apply_eol(content: &str, eol: Eol) -> String {
    if eol == Eol::Lf && !content.contains('\r') {
        return content.to_string();
    }
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    match eol {
        Eol::Lf => normalized,
        Eol::Crlf => normalized.replace('\n', "\r\n"),
        Eol::Cr => normalized.replace('\n', "\r"),
    }
}

/// A temp-file path beside `path` that is unique per CALL, not just per
/// process. Two saves of the same file used to share `path.PID.paperling-tmp`
/// (Ctrl+S during an in-flight autosave, replace-in-files racing autosave):
/// both `File::create`d — truncated — the same temp file, so a rename could
/// publish interleaved bytes and the other rename failed. SAVE-03.
///
/// The document's own name is cut short when the suffix would push the temp
/// name past what a file system allows. That limit is 255 BYTES on Linux and
/// Android, so a note with some 80 Chinese characters in its name opened fine
/// and then failed every save with "File name too long". SAVE-08.
fn unique_temp_path(path: &str, tag: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    const MAX_NAME_BYTES: usize = 255;
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let suffix = format!(".{}.{}.{}", std::process::id(), n, tag);
    let name_start = path.rfind(std::path::is_separator).map_or(0, |i| i + 1);
    let (dir, name) = path.split_at(name_start);
    let mut keep = name.len().min(MAX_NAME_BYTES.saturating_sub(suffix.len()));
    while !name.is_char_boundary(keep) {
        keep -= 1;
    }
    format!("{}{}{}", dir, &name[..keep], suffix)
}

/// Create the temp file for an atomic write. It must not exist yet: opening one
/// that does would empty it, and through a link planted under that name in a
/// shared folder even a document somewhere else. SAVE-12.
fn create_temp(path: &str, tag: &str) -> Result<(String, std::fs::File), CommandError> {
    let mut tries = 0;
    loop {
        let tmp = unique_temp_path(path, tag);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        // A private note must also be private during the write.
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&tmp) {
            Ok(file) => return Ok((tmp, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && tries < 100 => tries += 1,
            Err(e) => return Err(CommandError::WriteError(e.to_string())),
        }
    }
}

/// The file a save should actually replace. If `path` is a symlink, the
/// atomic temp+rename would replace the LINK with a regular file (breaking
/// dotfile/stow setups and notes linked into several folders), so the write
/// goes to the link's target instead. Never replace a dangling link. SAVE-04.
pub(crate) async fn resolve_save_target(path: &str) -> Result<String, CommandError> {
    match tokio::fs::symlink_metadata(path).await {
        Ok(meta) if meta.file_type().is_symlink() => tokio::fs::canonicalize(path)
            .await
            .map_err(|e| CommandError::WriteError(e.to_string()))?
            .into_os_string()
            .into_string()
            .map_err(|_| CommandError::WriteError("Invalid symlink target".into())),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(CommandError::WriteError(e.to_string())),
        _ => Ok(path.to_string()),
    }
}

/// Last-modified time in ms since the Unix epoch (0 when unavailable).
fn mtime_ms(metadata: &std::fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ===== Mobile path containment (SECURITY-02) =====
//
// On the phone every path the frontend legitimately holds comes from one of
// two app-private roots: the notes folder under the app data dir, or the
// "open with" / document-picker copies under the cache dir. Enforcing that
// boundary HERE (Rust — the webview is not a trust boundary) keeps a
// compromised webview from aiming read_file / save_file at arbitrary
// locations. Desktop is a full-capability editor and deliberately has no such
// restriction; there the boundary is the OS user account (documented accepted
// risk).
//
// Canonicalization resolves symlinks before the containment check, so a
// symlink planted inside the notes folder can't smuggle a path out either.

/// OS storage parents may be aliases. The immediate app-owned child must
/// itself be a real directory, so redirecting it cannot redefine our root.
fn private_child(base: &std::path::Path, name: &str) -> Result<PathBuf, String> {
    let child = base.canonicalize().map_err(|e| e.to_string())?.join(name);
    let meta = std::fs::symlink_metadata(&child).map_err(|e| e.to_string())?;
    if !meta.is_dir() || child.canonicalize().map_err(|e| e.to_string())? != child {
        return Err("Invalid app-private directory".into());
    }
    Ok(child)
}

/// The canonical form of `path`, when it resolves inside one of the app's
/// private roots; an error string describing the violation otherwise.
#[cfg(any(target_os = "android", target_os = "ios"))]
fn ensure_mobile_path_allowed(
    app: &tauri::AppHandle,
    path: &std::path::Path,
) -> Result<PathBuf, String> {
    use tauri::Manager;

    // Resolve the deepest ancestor that exists: the file itself when present,
    // otherwise its parent directory (save targets are commonly new files).
    let resolved = if path.try_exists().map_err(|e| e.to_string())? {
        std::fs::canonicalize(path)
    } else {
        let parent = path.parent().ok_or("Invalid path")?;
        let name = path.file_name().ok_or("Invalid path")?;
        std::fs::canonicalize(parent).map(|p| p.join(name))
    }
    .map_err(|e| e.to_string())?;

    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    for (base, name) in [(data, "notes"), (cache, "open")] {
        if let Ok(root) = private_child(&base, name) {
            if resolved.starts_with(&root) {
                return Ok(resolved);
            }
        }
    }
    Err("Path is outside the app's private storage".to_string())
}

// Files manages Notes only. A rename inside the picker cache would move
// bytes without moving the provider's URI, and reusing the old name could
// then overwrite the wrong original. ANDR-03.
#[cfg(any(target_os = "android", target_os = "ios"))]
fn ensure_note_path(app: &tauri::AppHandle, path: &str, allow_root: bool) -> Result<(), CommandError> {
    use tauri::Manager;
    let resolved = ensure_mobile_path_allowed(app, std::path::Path::new(path))
        .map_err(CommandError::WriteError)?;
    let data = app.path().app_data_dir().map_err(|e| CommandError::WriteError(e.to_string()))?;
    let notes = private_child(&data, "notes").map_err(CommandError::WriteError)?;
    if !resolved.starts_with(&notes) || (!allow_root && resolved == notes) {
        return Err(CommandError::WriteError("Use Save As to create a copy in Notes".into()));
    }
    Ok(())
}

/// Upper bound on a single export write. An HTML export with embedded images
/// or an image-heavy DOCX can legitimately reach tens of MB, so this is set
/// well above the document limit — it only exists so a future bug can't turn
/// the export path into an unbounded disk fill.
pub(crate) const MAX_EXPORT_BYTES: u64 = 512 * 1024 * 1024;

/// Keep creation, writing and sync on one worker. If the command is cancelled,
/// the worker finishes owning the file and its unclaimed result cleans up.
pub(crate) async fn stage_bytes(
    destination: &str,
    tag: &'static str,
    bytes: impl AsRef<[u8]> + Send + 'static,
) -> Result<StagedFile, CommandError> {
    let destination = destination.to_owned();
    tokio::task::spawn_blocking(move || {
        let (tmp, file) = create_temp(&destination, tag)?;
        StagedFile::write(tmp, file, bytes.as_ref())
    }).await.map_err(|err| CommandError::WriteError(err.to_string()))?
}

/// Export the rendered document. The frontend obtains a destination through
/// the native dialog and captures its revision before converting the document.
/// No expected revision means the destination must be new. EXPORT-14.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn write_export_file(
    app: tauri::AppHandle,
    path: String,
    data: Vec<u8>,
    expected_revision: Option<String>,
) -> Result<(), CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &path, false)?;
    write_export_file_inner(path, data, expected_revision.as_deref()).await
}

fn validate_export_length(length: u64) -> Result<(), CommandError> {
    if length > MAX_EXPORT_BYTES {
        return Err(CommandError::TooLarge(format!(
            "Export is {} MB; maximum is {} MB",
            length / (1024 * 1024),
            MAX_EXPORT_BYTES / (1024 * 1024),
        )));
    }
    Ok(())
}

/// The write_export_file body, app-handle-free so the unit tests can drive it
/// without a Tauri harness.
async fn write_export_file_inner(
    path: String, data: Vec<u8>, expected_revision: Option<&str>,
) -> Result<(), CommandError> {
    // A dialog-produced path is never empty and never contains NUL; refuse
    // anything else instead of reinterpreting it.
    if path.is_empty() {
        return Err(CommandError::WriteError("Export path is empty".into()));
    }
    if path.as_bytes().contains(&0) {
        return Err(CommandError::WriteError(
            "Export path contains NUL bytes".into(),
        ));
    }
    validate_export_length(data.len() as u64)?;

    let path = if expected_revision.is_some() { resolve_save_target(&path).await? } else { path };

    // Atomic write, same scheme as `save_file`: temp file in the target's
    // directory (so the rename never crosses a filesystem boundary), fsync
    // before the rename, no temp left behind on failure. A crash mid-export
    // can leave a `.paperling-export-tmp` file, never a truncated export.
    let staged = stage_bytes(&path, "paperling-export-tmp", data).await?;
    publish(staged, &path, expected_revision, MAX_EXPORT_BYTES).await
}

/// Read a markdown file from disk. Mobile builds first confine `path` to the
/// app's private storage (SECURITY-02); desktop accepts any path (by design).
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn read_file(
    app: tauri::AppHandle,
    path: String,
    stylesheet_root: Option<String>,
) -> Result<FileData, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path)).map_err(CommandError::ReadError)?;
    if let Some(root) = stylesheet_root {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        ensure_mobile_path_allowed(&app, std::path::Path::new(&root)).map_err(CommandError::ReadError)?;
        return read_stylesheet(&root, &path).await;
    }
    read_file_inner(path).await
}

/// The read_file body, app-handle-free so the unit tests can drive it without
/// a Tauri harness.
async fn read_file_inner(path: String) -> Result<FileData, CommandError> {
    read_file_limited(path, MAX_TEXT_FILE_BYTES).await
}

// HTML notes can ask the preview to load stylesheets. Resolve links in
// both paths, just as for images, and bound each asset before allocation.
async fn read_stylesheet(root: &str, path: &str) -> Result<FileData, CommandError> {
    let folder = tokio::fs::canonicalize(root).await.map_err(|e| read_error(root, e))?;
    let css = tokio::fs::canonicalize(path).await.map_err(|e| read_error(path, e))?;
    if !css.starts_with(&folder) || !css.extension().is_some_and(|e| e.eq_ignore_ascii_case("css")) {
        return Err(CommandError::ReadError("Stylesheet outside the document folder or not CSS".into()));
    }
    let css = css.into_os_string().into_string().map_err(|_| CommandError::ReadError("Invalid CSS path".into()))?;
    read_file_limited(css, 1024 * 1024).await
}

async fn read_file_limited(path: String, limit: u64) -> Result<FileData, CommandError> {
    let file_path = PathBuf::from(&path);

    let (bytes, metadata) = read_bounded(&path, limit).await?;
    let revision = revision(&bytes);
    let (raw, encoding) = decode_text(bytes).map_err(CommandError::ReadError)?;

    // Hand the frontend LF-only content. CodeMirror normalises every line
    // break to `\n` anyway, so serving CRLF verbatim made the editor's first
    // doc-sync "change" the text and mark a freshly opened file dirty. The
    // on-disk convention is not lost: `save_file` re-detects it from the file
    // itself and writes CRLF back. EOL-01.
    let content = apply_eol(&raw, Eol::Lf);

    let name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "Untitled".to_string());

    let line_count = content.lines().count();

    Ok(FileData {
        path,
        name,
        content,
        size: metadata.len(),
        line_count,
        modified: mtime_ms(&metadata),
        encoding,
        revision,
    })
}

#[derive(Debug, Serialize)]
pub struct SaveReceipt {
    pub modified: u64,
    pub revision: String,
    pub encoding: TextEncoding,
}

/// Return the version of the bytes we wrote, never a digest of whatever a
/// different writer might have put there just after us.
///
/// The write is ATOMIC: content goes to a temp file in the same directory,
/// which is then renamed over the target. A crash or power loss mid-write can
/// no longer truncate the user's document — the worst case is a leftover
/// `.paperling-tmp` file. (std/tokio rename replaces the target on Windows
/// via MoveFileEx + MOVEFILE_REPLACE_EXISTING, and is atomic on POSIX.)
///
/// `encoding` is what the frontend remembered from reading the file; without
/// it the file's own encoding is kept, the way its line ending is. ENC-03.
///
/// Mobile builds first confine `path` to the app's private storage
/// (SECURITY-02); desktop accepts any path (by design).
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn save_file(
    app: tauri::AppHandle,
    path: String,
    content: String,
    encoding: Option<TextEncoding>,
    create_only: Option<bool>,
    expected_revision: Option<String>,
) -> Result<SaveReceipt, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        if create_only.unwrap_or(false) {
            ensure_note_path(&app, &path, false)?;
        } else {
            ensure_mobile_path_allowed(&app, std::path::Path::new(&path)).map_err(CommandError::WriteError)?;
        }
    }
    // IPC must supply a baseline for every replacement. A missing version
    // (old shell, unadopted read) cannot authorize a blind overwrite.
    let create = create_only.unwrap_or(false);
    if !create && expected_revision.is_none() {
        return Err(CommandError::Changed(path));
    }
    save_checked(path, content, encoding, create, expected_revision.as_deref()).await
}

/// The exact bytes a save writes for `path`: its line endings and encoding kept,
/// refused when a character doesn't fit or the document is too large.
async fn document_bytes(
    path: &str,
    content: String,
    encoding: Option<TextEncoding>,
    expected_revision: Option<&str>,
) -> Result<(Vec<u8>, TextEncoding), CommandError> {
    let (content, encoding) = if let Some(expected) = expected_revision {
        let (existing, _) = match read_bounded(path, MAX_TEXT_FILE_BYTES).await {
            Err(CommandError::FileNotFound(_)) => return Err(CommandError::Changed(path.into())),
            other => other?,
        };
        // Compare the exact bytes used for formatting. A separate stat or
        // preflight read could observe a different revision from this one.
        if revision(&existing) != expected {
            return Err(CommandError::Changed(path.into()));
        }
        let eol = detect_eol(&existing);
        let stored = match encoding {
            Some(encoding) => encoding,
            None => decode_text(existing).map_err(CommandError::ReadError)?.1,
        };
        (apply_eol(&content, eol), stored)
    } else {
        (content, encoding.unwrap_or(TextEncoding::Utf8))
    };
    // Encode before touching the disk: a character the encoding can't store
    // stops the save here with the file exactly as it was. ENC-04.
    let bytes = encode_text(content, encoding)
        .map_err(|c| CommandError::Unrepresentable(encoding.name(), c as u32))?;
    if crate::text_encoding::ambiguous_encoding(encoding, &bytes) {
        return Err(CommandError::AmbiguousEncoding(encoding.name()));
    }

    // Mirror the read-side limit. Refusing to write a >50 MB markdown file
    // protects the user from accidentally truncating something pasted from
    // another tool, and matches what `read_file` would refuse to load back.
    // Measured on the encoded bytes, the same thing `read_file` measures:
    // UTF-16 doubles ASCII, so a 30 MB document would save and never reopen.
    if bytes.len() as u64 > MAX_TEXT_FILE_BYTES {
        return Err(CommandError::TooLarge(format!(
            "Document is {} MB; maximum is {} MB",
            bytes.len() / (1024 * 1024),
            MAX_TEXT_FILE_BYTES / (1024 * 1024),
        )));
    }
    Ok((bytes, encoding))
}

/// Android writes the original document before the working copy. Without this it
/// was emptied and rewritten as plain UTF-8 before anybody had checked that the
/// text fits its encoding. Refuses like `save_file`; the bytes come back only
/// when they differ from the text as it is. ENC-05.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn encode_document(
    app: tauri::AppHandle,
    path: String,
    content: String,
    encoding: Option<TextEncoding>,
    expected_revision: Option<String>,
) -> Result<Option<Vec<u8>>, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path))
        .map_err(CommandError::WriteError)?;
    let expected = expected_revision.as_deref().ok_or_else(|| CommandError::Changed(path.clone()))?;
    if writable_target(&path).await?.is_none() {
        return Err(CommandError::Changed(path));
    }
    let (bytes, _) = document_bytes(&path, content.clone(), encoding, Some(expected)).await?;
    Ok((bytes != content.as_bytes()).then_some(bytes))
}

#[cfg(test)]
async fn save_file_inner(
    path: String,
    content: String,
    encoding: Option<TextEncoding>,
) -> Result<u64, CommandError> {
    let expected = file_revision(&path, MAX_TEXT_FILE_BYTES).await.ok().map(|(hash, _)| hash);
    save_checked(path, content, encoding, false, expected.as_deref()).await.map(|receipt| receipt.modified)
}

async fn save_checked(
    path: String,
    content: String,
    encoding: Option<TextEncoding>,
    create_only: bool,
    expected_revision: Option<&str>,
) -> Result<SaveReceipt, CommandError> {
    // Never follow a link when the user asked for a new file. The exclusive
    // move below also catches names created while we were writing the temp.
    let path = if create_only { path } else { resolve_save_target(&path).await? };
    if create_only && tokio::fs::symlink_metadata(&path).await.is_ok() {
        return Err(CommandError::AlreadyExists(path));
    }
    let file_exists = !create_only && writable_target(&path).await?.is_some();
    if file_exists != expected_revision.is_some() {
        return Err(CommandError::Changed(path));
    }
    let (bytes, encoding) = document_bytes(&path, content, encoding, expected_revision).await?;
    let revision = revision(&bytes);

    // Same-directory staging and sync precede every rename. SAVE-02.
    let staged = stage_bytes(&path, "paperling-tmp", bytes).await?;
    let stamp = mtime_ms(staged.metadata());
    publish(staged, &path, expected_revision, MAX_TEXT_FILE_BYTES).await?;
    Ok(SaveReceipt { modified: stamp, revision, encoding })
}

/// Get just the file info without content (for status bar). Mobile builds
/// confine `path` to the app's private storage (SECURITY-02).
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn get_file_info(
    app: tauri::AppHandle,
    path: String,
    with_revision: Option<bool>,
    for_export: Option<bool>,
) -> Result<FileInfo, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path))
        .map_err(CommandError::ReadError)?;

    let file_path = PathBuf::from(&path);

    let (metadata, revision) = if with_revision.unwrap_or(false) {
        let limit = if for_export == Some(true) { MAX_EXPORT_BYTES } else { MAX_TEXT_FILE_BYTES };
        let (hash, metadata) = file_revision(&path, limit).await?;
        (metadata, Some(hash))
    } else {
        (tokio::fs::metadata(&file_path).await.map_err(|e| read_error(&path, e))?, None)
    };


    let name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "Untitled".to_string());

    Ok(FileInfo {
        path,
        name,
        size: metadata.len(),
        modified: mtime_ms(&metadata),
        is_dir: metadata.is_dir(),
        revision,
    })
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FileInfo {
    pub path: String,
    pub name: String,
    pub size: u64,
    /// Last-modified time, ms since the Unix epoch.
    pub modified: u64,
    pub is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

/// File entry for directory listing
#[derive(Debug, Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

/// List all markdown files in a directory. Mobile builds confine `directory`
/// to the app's private storage (SECURITY-02).
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn list_directory_files(
    app: tauri::AppHandle,
    directory: String,
) -> Result<Vec<FileEntry>, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &directory, true)?;

    let dir_path = PathBuf::from(&directory);

    if !dir_path.exists() {
        return Err(CommandError::FileNotFound(directory));
    }

    if !dir_path.is_dir() {
        return Err(CommandError::ReadError(
            "Path is not a directory".to_string(),
        ));
    }

    let mut entries = Vec::new();

    let mut read_dir = tokio::fs::read_dir(&dir_path)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;

    while let Some(entry) = read_dir
        .next_entry()
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?
    {
        let path = entry.path();

        // A lossy replacement character can turn an unrepresentable name
        // into a different user's perfectly valid file. Never hand one out.
        let (Some(full), Some(name)) = (path.to_str(), path.file_name().and_then(|n| n.to_str())) else {
            continue;
        };
        if name.starts_with('.') { continue; }
        let kind = entry.file_type().await.map_err(|e| CommandError::ReadError(e.to_string()))?;
        if kind.is_dir() || (kind.is_file() && is_note_file(&path)) {
            entries.push(FileEntry {
                name: name.to_owned(),
                path: full.to_owned(),
                is_dir: kind.is_dir(),
            });
        }
    }

    // Sort: Directories first, then alphabetically case-insensitive
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(entries)
}

/// Only a complete scan can establish that a note is missing. Older
/// frontends expect a bare list. Updated callers request the coverage bit.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum ScanResult<T> {
    Covered { files: Vec<T>, partial: bool },
    Legacy(Vec<T>),
}

impl<T> ScanResult<T> {
    fn output(files: Vec<T>, partial: bool, include: Option<bool>) -> Self {
        if include.unwrap_or(false) {
            Self::Covered { files, partial }
        } else {
            Self::Legacy(files)
        }
    }
}

fn list_workspace_notes_inner(root: &std::path::Path) -> Result<Vec<FileEntry>, CommandError> {
    workspace_scan(root).map(|(files, _)| files)
}

/// Walk a workspace folder recursively for openable notes so Quick Switcher and
/// workspace wikilinks work across subfolders (NAV-05 / WIKI-02). Hidden dirs,
/// dependency caches, and symlinks are skipped, and depth/count are bounded.
fn workspace_scan(root: &std::path::Path) -> Result<(Vec<FileEntry>, bool), CommandError> {
    let mut partial = false;
    const MAX_DEPTH: usize = 8;
    const MAX_NOTES: usize = 2000;

    if !root.exists() {
        return Err(CommandError::FileNotFound(
            root.to_string_lossy().into_owned(),
        ));
    }
    if !root.is_dir() {
        return Err(CommandError::ReadError(
            "Path is not a directory".to_string(),
        ));
    }

    let mut entries: Vec<FileEntry> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

    while let Some((dir, depth)) = stack.pop() {
        if entries.len() >= MAX_NOTES {
            partial = true;
            break;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            partial = true;
            continue;
        };
        for result in read_dir {
            let Ok(entry) = result else { partial = true; continue };
            if entries.len() >= MAX_NOTES {
                partial = true;
                break;
            }
            let Ok(ft) = entry.file_type() else {
                partial = true;
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                partial = true;
                continue;
            };
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            if ft.is_dir() {
                if depth < MAX_DEPTH {
                    stack.push((path, depth + 1));
                } else {
                    partial = true;
                }
                continue;
            }
            if ft.is_file() && is_note_file(&path) {
                let Ok(rel) = path.strip_prefix(root) else {
                    partial = true;
                    continue;
                };
                entries.push(FileEntry {
                    name: rel.to_string_lossy().replace('\\', "/"),
                    path: path.to_string_lossy().into_owned(),
                    is_dir: false,
                });
            }
        }
    }

    entries.sort_by_key(|a| a.name.to_lowercase());
    Ok((entries, partial))
}

/// Recursive note listing for Quick Switcher and workspace wikilink lookup.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn list_workspace_notes(
    app: tauri::AppHandle,
    root: String,
    include_coverage: Option<bool>,
) -> Result<ScanResult<FileEntry>, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &root, true)?;

    tokio::task::spawn_blocking(move || {
        let (files, partial) = workspace_scan(std::path::Path::new(&root))?;
        Ok(ScanResult::output(files, partial, include_coverage))
    })
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?
}

// ===== Explorer file management (FILES-01) =====
//
// Create folder / rename / delete for the file explorer. Names are validated
// to a single path component (no separators, traversal, reserved characters)
// so these commands can only act INSIDE the folder the frontend names. Delete
// never destroys anything: it moves the item into a `.trash` folder beside it
// (hidden from the explorer and search, recoverable from the OS file manager),
// the same safety net Obsidian offers.

/// A new entry name: one path component, portable across Windows/macOS/Linux.
fn validate_entry_name(name: &str) -> Result<String, CommandError> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(CommandError::WriteError("Name is empty".into()));
    }
    if trimmed.len() > 255 {
        return Err(CommandError::WriteError("Name is too long".into()));
    }
    const FORBIDDEN: &[char] = &['/', '\\', ':', '*', '?', '"', '<', '>', '|', '\0'];
    if trimmed.chars().any(|c| FORBIDDEN.contains(&c) || c.is_control()) {
        return Err(CommandError::WriteError(
            "Names can't contain / \\ : * ? \" < > |".into(),
        ));
    }
    if trimmed.ends_with('.') {
        return Err(CommandError::WriteError("Names can't end with a dot".into()));
    }
    if trimmed.starts_with('.') {
        return Err(CommandError::WriteError("Names starting with a dot would be hidden".into()));
    }
    let stem = trimmed.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["LPT", "COM"].into_iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|n| n.len() == 1 && matches!(n.as_bytes()[0], b'1'..=b'9'))
        })
    {
        return Err(CommandError::WriteError("Reserved file name".into()));
    }
    Ok(trimmed.to_string())
}

/// Create a folder named `name` inside `parent`; returns its path.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn create_folder(
    app: tauri::AppHandle,
    parent: String,
    name: String,
) -> Result<String, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &parent, true)?;
    create_folder_inner(parent, name).await
}

async fn create_folder_inner(parent: String, name: String) -> Result<String, CommandError> {
    let name = validate_entry_name(&name)?;
    let parent = PathBuf::from(parent);
    if !parent.is_dir() {
        return Err(CommandError::FileNotFound(parent.to_string_lossy().into_owned()));
    }
    let target = parent.join(&name);
    if tokio::fs::symlink_metadata(&target).await.is_ok() {
        return Err(CommandError::WriteError(format!("\"{}\" already exists", name)));
    }
    tokio::fs::create_dir(&target)
        .await
        .map_err(|e| CommandError::WriteError(e.to_string()))?;
    Ok(target.to_string_lossy().into_owned())
}

/// Rename a file or folder in place (same parent); returns the new path.
/// Refuses to overwrite an existing entry.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn rename_path(
    app: tauri::AppHandle,
    path: String,
    new_name: String,
) -> Result<String, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &path, false)?;
    rename_path_inner(path, new_name).await
}

async fn rename_path_inner(path: String, new_name: String) -> Result<String, CommandError> {
    let new_name = validate_entry_name(&new_name)?;
    let source = PathBuf::from(&path);
    if tokio::fs::symlink_metadata(&source).await.is_err() {
        return Err(CommandError::FileNotFound(path));
    }
    let parent = source
        .parent()
        .ok_or_else(|| CommandError::WriteError("Can't rename a root folder".into()))?;
    let target = parent.join(&new_name);
    // A case-only rename ("note.md" -> "Note.md") is the same entry on
    // case-insensitive file systems; allow it, refuse any other existing name.
    let same_entry = source
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase() == new_name.to_lowercase())
        .unwrap_or(false);
    if !same_entry && tokio::fs::symlink_metadata(&target).await.is_ok() {
        return Err(CommandError::WriteError(format!("\"{}\" already exists", new_name)));
    }
    if source == target {
        return Ok(path);
    }
    // A case-only rename needs a staging name on case-insensitive volumes.
    // Every move, including restoration on failure, must be no-replace.
    if same_entry && tokio::fs::symlink_metadata(&target).await.is_ok() {
        let stage = PathBuf::from(unique_temp_path(&path, "paperling-rename-tmp"));
        move_exclusive(&source, &stage).await?;
        if let Err(error) = move_exclusive(&stage, &target).await {
            if move_exclusive(&stage, &source).await.is_err() {
                return Err(CommandError::WriteError(format!(
                    "Rename failed. Your original is at {}", stage.display()
                )));
            }
            return Err(error);
        }
    } else {
        move_exclusive(&source, &target).await?;
    }
    Ok(target.to_string_lossy().into_owned())
}

/// "Delete": move a file or folder into `.trash` beside it (created on
/// demand). A name collision in the trash gets a numeric suffix, so nothing
/// already there is overwritten. Returns the path inside the trash.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn trash_path(app: tauri::AppHandle, path: String) -> Result<String, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &path, false)?;
    trash_path_inner(path).await
}

async fn trash_path_inner(path: String) -> Result<String, CommandError> {
    let source = PathBuf::from(&path);
    if tokio::fs::symlink_metadata(&source).await.is_err() {
        return Err(CommandError::FileNotFound(path));
    }
    let parent = source
        .parent()
        .ok_or_else(|| CommandError::WriteError("Can't delete a root folder".into()))?;
    let name = source
        .file_name()
        .ok_or_else(|| CommandError::WriteError("Invalid path".into()))?
        .to_string_lossy()
        .into_owned();
    if name == ".trash" {
        return Err(CommandError::WriteError("The trash folder can't be moved to itself".into()));
    }
    let trash = parent.join(".trash");
    tokio::fs::create_dir_all(&trash)
        .await
        .map_err(|e| CommandError::WriteError(e.to_string()))?;
    if !tokio::fs::symlink_metadata(&trash).await.is_ok_and(|m| m.is_dir()) {
        return Err(CommandError::WriteError("The trash folder is not a local directory".into()));
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (name[..i].to_string(), name[i..].to_string()),
        _ => (name.clone(), String::new()),
    };
    let mut target = trash.join(&name);
    let mut n = 1;
    while tokio::fs::symlink_metadata(&target).await.is_ok() {
        target = trash.join(format!("{} ({}){}", stem, n, ext));
        n += 1;
    }
    move_exclusive(&source, &target).await?;
    Ok(target.to_string_lossy().into_owned())
}

/// Undo of `trash_path`: move an entry back out of the `.trash` folder it went
/// into, to where it was. Refuses when something has taken its place since, and
/// refuses any other move, so this can't be used to shift files around. FILES-13.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn restore_path(
    app: tauri::AppHandle,
    trashed: String,
    original: String,
) -> Result<(), CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        ensure_note_path(&app, &trashed, false)?;
        ensure_note_path(&app, &original, false)?;
    }
    restore_path_inner(trashed, original).await
}

async fn restore_path_inner(trashed: String, original: String) -> Result<(), CommandError> {
    let source = PathBuf::from(&trashed);
    let target = PathBuf::from(&original);
    let trash = source.parent().filter(|dir| dir.file_name() == Some(std::ffi::OsStr::new(".trash")));
    let from_here = trash.is_some_and(|dir| dir.parent().is_some() && dir.parent() == target.parent());
    let (true, Some(name)) = (from_here, target.file_name()) else {
        return Err(CommandError::WriteError("Only a deleted item can be restored".into()));
    };
    if tokio::fs::symlink_metadata(&source).await.is_err() {
        return Err(CommandError::FileNotFound(trashed));
    }
    if tokio::fs::symlink_metadata(&target).await.is_ok() {
        return Err(CommandError::WriteError(format!("\"{}\" already exists", name.to_string_lossy())));
    }
    if !trash.is_some_and(|dir| std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())) {
        return Err(CommandError::WriteError("Invalid trash folder".into()));
    }
    move_exclusive(&source, &target).await
}

/// A single matching line within a file.
#[derive(Debug, Serialize)]
pub struct SearchMatch {
    /// 1-based line number.
    pub line: u32,
    /// The trimmed (and possibly truncated) line text.
    pub text: String,
}

/// All matches for one file.
#[derive(Debug, Serialize)]
pub struct FileSearchResult {
    pub path: String,
    pub name: String,
    pub matches: Vec<SearchMatch>,
    pub revision: String,
    pub match_count: usize,
    pub truncated: bool,
}

// Bounds so a search over a huge or pathological folder stays responsive and
// can't balloon webview memory. Hit caps degrade gracefully (partial results).
const SEARCH_MAX_FILES: usize = 5000; // markdown files scanned
const SEARCH_MAX_RESULTS: usize = 300; // files returned with at least one match
const SEARCH_MAX_MATCHES_PER_FILE: usize = 50;
const SEARCH_MAX_FILE_BYTES: u64 = 5 * 1024 * 1024; // skip very large files
const SEARCH_SNIPPET_CHARS: usize = 240; // truncate long matching lines

/// Typing starts a new search while the last one may still read thousands of
/// files. Its answer is thrown away, so it stops at the next file. GS-11.
struct Latest {
    counter: &'static std::sync::atomic::AtomicU64,
    mine: u64,
}
static SEARCHES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static BACKLINK_SCANS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
impl Latest {
    fn begin(counter: &'static std::sync::atomic::AtomicU64) -> Self {
        let mine = counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        Self { counter, mine }
    }
    fn is_current(&self) -> bool {
        self.counter.load(std::sync::atomic::Ordering::Relaxed) == self.mine
    }
}

/// Search the text of every markdown file under `directory` (recursively) for
/// `query`. Case-insensitive unless `case_sensitive`. Returns per-file matches
/// with 1-based line numbers so the UI can jump straight to a hit. Skips hidden
/// directories plus `node_modules` / `target`, and is bounded by the caps above.
/// Mobile builds confine `directory` to the app's private storage (SECURITY-02).
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn search_files(
    app: tauri::AppHandle,
    directory: String,
    query: String,
    case_sensitive: bool,
    // Optional so an older frontend (no toggle) keeps working. GS-05.
    whole_word: Option<bool>,
    include_coverage: Option<bool>,
) -> Result<ScanResult<FileSearchResult>, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &directory, true)?;
    // Counted before anything waits, so a slow older request can't end this one.
    let latest = Latest::begin(&SEARCHES);

    // Only a blank query is refused. Spaces around a word are part of what was
    // asked for, and "Replace all" works from these results. GS-07.
    if query.trim().is_empty() {
        return Ok(ScanResult::output(Vec::new(), false, include_coverage));
    }
    let q = query;
    let root = PathBuf::from(&directory);
    if !root.is_dir() {
        return Err(CommandError::FileNotFound(directory));
    }

    // The walk is blocking I/O; keep it off the async runtime's worker threads.
    let whole_word = whole_word.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let (files, partial) = search_scan(root, &q, case_sensitive, whole_word, &|| latest.is_current());
        Ok(ScanResult::output(files, partial, include_coverage))
    })
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?
}

/// A dirty tab can introduce a match that does not yet occur on disk.
/// Apply the same traversal rules as search before offering it to Replace
/// All. A lexical prefix alone would admit a linked directory. GS-16.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn validate_search_paths(
    app: tauri::AppHandle,
    directory: String,
    paths: Vec<String>,
    for_undo: Option<bool>,
) -> Result<Vec<String>, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &directory, true)?;
    let root = PathBuf::from(&directory);
    let limit = if for_undo == Some(true) { MAX_TEXT_FILE_BYTES } else { SEARCH_MAX_FILE_BYTES };
    tokio::task::spawn_blocking(move || {
        let canonical = root.canonicalize().map_err(|e| read_error(&directory, e))?;
        Ok(paths.into_iter().take(SEARCH_MAX_FILES)
            .filter(|path| eligible_search_path(&root, &canonical, std::path::Path::new(path), limit))
            .collect())
    }).await.map_err(|e| CommandError::ReadError(e.to_string()))?
}

fn eligible_search_path(
    root: &std::path::Path,
    canonical_root: &std::path::Path,
    path: &std::path::Path,
    limit: u64,
) -> bool {
    use std::path::Component;
    if !is_note_file(path) { return false; }
    let mut parts = path.components();
    // Windows folders can be opened with the drive or parent cased
    // differently. The final canonical containment check still applies.
    for expected in root.components() {
        let Some(part) = parts.next() else { return false; };
        if part != expected && !(cfg!(windows)
            && part.as_os_str().as_encoded_bytes().eq_ignore_ascii_case(expected.as_os_str().as_encoded_bytes())) {
            return false;
        }
    }
    let mut here = root.to_owned();
    let mut rest = parts.peekable();
    while let Some(component) = rest.next() {
        let Component::Normal(name) = component else { return false; };
        let Some(name) = name.to_str() else { return false; };
        if name.starts_with('.') || matches!(name, "node_modules" | "target") { return false; }
        here.push(name);
        let Ok(meta) = std::fs::symlink_metadata(&here) else { return false; };
        if meta.file_type().is_symlink() { return false; }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // This includes directory junctions.
            if meta.file_attributes() & 0x400 != 0 { return false; }
        }
        if rest.peek().is_some() {
            if !meta.is_dir() { return false; }
        } else if !meta.is_file() || meta.len() > limit {
            return false;
        }
    }
    here != root && path.canonicalize().is_ok_and(|resolved| resolved.starts_with(canonical_root))
}

/// Find markdown files under `directory` that link to `target_file` using
/// either Paperling wikilinks (`[[Note]]`) or relative markdown links
/// (`[label](Note.md)`). Both paths are canonicalized before the scan so the
/// command cannot be used to inspect files outside the open document folder.
/// Mobile builds additionally confine `directory` to the app's private
/// storage (SECURITY-02).
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn find_backlinks(
    app: tauri::AppHandle,
    directory: String,
    target_file: String,
) -> Result<Vec<FileSearchResult>, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &directory, true)?;
    let latest = Latest::begin(&BACKLINK_SCANS);

    let root = tokio::fs::canonicalize(&directory)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;
    if !root.is_dir() {
        return Err(CommandError::ReadError(
            "Backlink search root is not a directory".to_string(),
        ));
    }

    let target = tokio::fs::canonicalize(&target_file)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;
    if !target.is_file() || !target.starts_with(&root) {
        return Err(CommandError::ReadError(
            "Backlink target must be inside the search folder".to_string(),
        ));
    }

    tokio::task::spawn_blocking(move || Ok(find_backlinks_in_tree(root, target, &|| latest.is_current())))
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?
}

// Same Unicode simple case folding as the editor's /iu replacement.
// Escaping is unconditional: this is a literal search, including punctuation.
fn literal_search(query: &str, case_sensitive: bool) -> Option<regex::Regex> {
    if query.is_empty() {
        return None;
    }
    regex::RegexBuilder::new(&regex::escape(query)).case_insensitive(!case_sensitive).build().ok()
}

#[cfg(test)]
fn matching_line(line: &str, needle: &regex::Regex, whole_word: bool) -> (usize, usize) {
    scan_line(line, needle, whole_word, &|| true).unwrap()
}

fn scan_line(
    line: &str,
    needle: &regex::Regex,
    whole_word: bool,
    is_current: &dyn Fn() -> bool,
) -> Option<(usize, usize)> {
    static WORD: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"[\p{L}\p{N}_]").unwrap());
    let is_word = |c: char| c == '_' || if c.is_ascii() {
        c.is_ascii_alphanumeric()
    } else {
        WORD.is_match(c.encode_utf8(&mut [0; 4]))
    };
    let mut count = 0;
    let mut first = 0;
    let mut cursor = 0;
    let mut attempts = 0usize;
    while let Some(hit) = needle.find_at(line, cursor) {
        if attempts.is_multiple_of(4096) && !is_current() { return None; }
        attempts += 1;
        if whole_word && (line[..hit.start()].chars().next_back().is_some_and(is_word)
            || line[hit.end()..].chars().next().is_some_and(is_word))
        {
            // A later, overlapping occurrence may have valid boundaries.
            cursor = hit.start() + hit.as_str().chars().next().unwrap().len_utf8();
            continue;
        }
        if count == 0 { first = hit.start(); }
        count += 1;
        cursor = hit.end();
    }
    Some((count, first))
}

fn snippet(line: &str, first: usize) -> String {
    let start = line[..first].char_indices().rev().nth(SEARCH_SNIPPET_CHARS / 3)
        .map_or(0, |(i, _)| i);
    let mut chars = line[start..].chars();
    let mut text = if start > 0 { "…".to_string() } else { String::new() };
    text.extend(chars.by_ref().take(SEARCH_SNIPPET_CHARS));
    if chars.next().is_some() { text.push('…'); }
    text.trim().to_string()
}

/// Decode and normalize exactly as read_file does, including CR-only notes.
fn read_note_text(path: &std::path::Path) -> Option<(String, String)> {
    use std::io::Read;
    let file = std::fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > SEARCH_MAX_FILE_BYTES { return None; }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(SEARCH_MAX_FILE_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != meta.len() { return None; }
    let hash = revision(&bytes);
    let (text, _) = decode_text(bytes).ok()?;
    let content = text.strip_prefix('\u{feff}').unwrap_or(&text);
    Some((apply_eol(content, Eol::Lf), hash))
}

fn result_name(root: &std::path::Path, path: &std::path::Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

/// Text files the app opens (the Open dialog and drag-drop accept these), so
/// search, replace and the explorer cover them too. GS-05.
fn is_note_file(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| {
            let e = e.to_ascii_lowercase();
            // Keep in step with DOCUMENT_EXTENSIONS in src/utils/documentPaths.ts.
            matches!(e.as_str(), "md" | "markdown" | "mdown" | "mkd" | "mdx" | "txt" | "text" | "html" | "htm")
        })
        .unwrap_or(false)
}

#[cfg(test)]
fn search_markdown_tree(
    root: PathBuf,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    is_current: &dyn Fn() -> bool,
) -> Vec<FileSearchResult> {
    search_scan(root, query, case_sensitive, whole_word, is_current).0
}

fn search_scan(
    root: PathBuf,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    is_current: &dyn Fn() -> bool,
) -> (Vec<FileSearchResult>, bool) {
    let mut partial = false;
    let Some(needle) = literal_search(query, case_sensitive) else { return (Vec::new(), true) };
    let mut results: Vec<FileSearchResult> = Vec::new();
    let mut files_scanned = 0usize;
    let mut stack = vec![root.clone()];

    while let Some(dir) = stack.pop() {
        if results.len() >= SEARCH_MAX_RESULTS || files_scanned >= SEARCH_MAX_FILES || !is_current() {
            partial = true;
            break;
        }
        let read_dir = match std::fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => { partial = true; continue }, // unreadable dir — skip, don't fail the whole search
        };
        for result in read_dir {
            if !is_current() { return (Vec::new(), true); }
            let Ok(entry) = result else { partial = true; continue };
            let path = entry.path();
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => { partial = true; continue },
            };
            // The UI sends this string back for open/replace. A lossy
            // conversion could target a distinct, valid Unicode sibling.
            if path.to_str().is_none() { partial = true; continue; }
            if file_type.is_symlink() || entry.file_name().to_string_lossy().starts_with('.')
                || (!file_type.is_dir() && !file_type.is_file()) {
                continue;
            }
            if file_type.is_dir() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with('.') || name == "node_modules" || name == "target" {
                        continue;
                    }
                }
                stack.push(path);
                continue;
            }
            if !is_note_file(&path) {
                continue;
            }
            files_scanned += 1;
            if files_scanned > SEARCH_MAX_FILES || !is_current() {
                partial = true;
                break;
            }
            if !entry.metadata().is_ok_and(|meta| meta.len() <= SEARCH_MAX_FILE_BYTES) {
                partial = true;
                continue;
            }
            let Some((content, revision)) = read_note_text(&path) else { partial = true; continue };
            let mut matches = Vec::new();
            let mut match_count = 0;
            let mut truncated = false;
            for (i, line) in content.lines().enumerate() {
                if i.is_multiple_of(256) && !is_current() { return (Vec::new(), true); }
                let Some((count, first)) = scan_line(line, &needle, whole_word, is_current) else {
                    return (Vec::new(), true);
                };
                if count == 0 { continue; }
                match_count += count;
                if matches.len() < SEARCH_MAX_MATCHES_PER_FILE {
                    matches.push(SearchMatch { line: (i + 1) as u32, text: snippet(line, first) });
                } else {
                    truncated = true;
                }
            }
            if !matches.is_empty() {
                let name = result_name(&root, &path);
                results.push(FileSearchResult {
                    path: path.to_string_lossy().to_string(),
                    name,
                    match_count,
                    truncated,
                    revision,
                    matches,
                });
                if results.len() >= SEARCH_MAX_RESULTS {
                    partial = true;
                    break;
                }
            }
        }
    }

    results.sort_by_key(|r| r.name.to_lowercase());
    (results, partial)
}

/// Bounded recursive backlink scan. This deliberately shares the same caps and
/// ignored-directory rules as global search so opening the panel cannot turn a
/// large workspace into an unbounded read.
fn find_backlinks_in_tree(root: PathBuf, target: PathBuf, is_current: &dyn Fn() -> bool) -> Vec<FileSearchResult> {
    // A bounded workspace index mirrors the Quick Switcher. A nearby file
    // with the same name takes priority over any workspace match.
    if !is_current() { return Vec::new(); }
    let index = LinkIndex::new(&root);
    let mut results = Vec::new();
    let mut files_scanned = 0usize;
    let mut stack = vec![root.clone()];

    while let Some(dir) = stack.pop() {
        if results.len() >= SEARCH_MAX_RESULTS || files_scanned >= SEARCH_MAX_FILES || !is_current() {
            break;
        }
        let read_dir = match std::fs::read_dir(&dir) {
            Ok(read_dir) => read_dir,
            Err(_) => continue,
        };
        for entry in read_dir.flatten() {
            let path = entry.path();
            let file_type = match entry.file_type() {
                Ok(file_type) => file_type,
                Err(_) => continue,
            };
            if path.to_str().is_none() || file_type.is_symlink() || entry.file_name().to_string_lossy().starts_with('.')
                || (!file_type.is_dir() && !file_type.is_file()) {
                continue;
            }
            if file_type.is_dir() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with('.') || name == "node_modules" || name == "target" {
                        continue;
                    }
                }
                stack.push(path);
                continue;
            }
            if !is_note_file(&path) || path == target {
                continue;
            }

            files_scanned += 1;
            if files_scanned > SEARCH_MAX_FILES || !is_current() {
                break;
            }
            if entry
                .metadata()
                .map(|metadata| metadata.len() > SEARCH_MAX_FILE_BYTES)
                .unwrap_or(true)
            {
                continue;
            }
            let Some((content, revision)) = read_note_text(&path) else {
                continue;
            };

            let mut matches = Vec::new();
            let mut fence: Option<(char, usize)> = None;
            for (index_line, line) in content.lines().enumerate() {
                let trim = line.trim_start();
                let marker = trim.chars().next().unwrap_or_default();
                if matches!(marker, '~' | '`') {
                    let count = trim.chars().take_while(|&c| c == marker).count();
                    if let Some((ch, n)) = fence {
                        if ch == marker && count >= n && trim[count..].trim().is_empty() { fence = None; }
                        continue;
                    } else if count >= 3 {
                        fence = Some((marker, count));
                        continue;
                    }
                }
                if fence.is_none() && line_links_to_target(line, &path, &target, &index) {
                    let trimmed = line.trim();
                    let text = if trimmed.chars().count() > SEARCH_SNIPPET_CHARS {
                        let mut snippet: String =
                            trimmed.chars().take(SEARCH_SNIPPET_CHARS).collect();
                        snippet.push('…');
                        snippet
                    } else {
                        trimmed.to_string()
                    };
                    matches.push(SearchMatch {
                        line: (index_line + 1) as u32,
                        text,
                    });
                    if matches.len() >= SEARCH_MAX_MATCHES_PER_FILE {
                        break;
                    }
                }
            }
            if !matches.is_empty() {
                results.push(FileSearchResult {
                    name: result_name(&root, &path),
                    revision,
                    match_count: matches.len(),
                    truncated: matches.len() >= SEARCH_MAX_MATCHES_PER_FILE,
                    path: path.to_string_lossy().to_string(),
                    matches,
                });
                if results.len() >= SEARCH_MAX_RESULTS {
                    break;
                }
            }
        }
    }

    results.sort_by_key(|result| result.name.to_ascii_lowercase());
    results
}

struct LinkIndex {
    paths: std::collections::HashSet<PathBuf>,
    exact: std::collections::HashMap<String, PathBuf>,
    folded: std::collections::HashMap<String, PathBuf>,
}

impl LinkIndex {
    fn new(root: &std::path::Path) -> Self {
        let mut index = Self {
            paths: Default::default(),
            exact: Default::default(),
            folded: Default::default(),
        };
        let mut entries = list_workspace_notes_inner(root).unwrap_or_default();
        entries.sort_by(|a, b| a.name.encode_utf16().count().cmp(&b.name.encode_utf16().count())
            .then_with(|| a.path.encode_utf16().cmp(b.path.encode_utf16())));
        for entry in entries {
            index.paths.insert(PathBuf::from(&entry.path));
            // Match the editor's explicit suffix, case, length and path
            // order. An explicit Foo.md never means the stem of Foo.md.md.
            let full = entry.name.as_str();
            let base = full.rsplit('/').next().unwrap_or(full);
            for name in [full, base] {
                let stem = name.rsplit_once('.').map(|(s, _)| s)
                    .filter(|s| !is_note_file(std::path::Path::new(s)));
                for text in std::iter::once(name).chain(stem) {
                    index.exact.entry(text.to_owned()).or_insert_with(|| PathBuf::from(&entry.path));
                    index.folded.entry(text.to_lowercase()).or_insert_with(|| PathBuf::from(&entry.path));
                }
            }
        }
        index
    }

    fn wiki(&self, source: &std::path::Path, raw: &str) -> Option<PathBuf> {
        let name = raw.replace("%23", "#").replace("%25", "%").replace('\\', "/");
        if name.is_empty() || name.contains([':', '\0']) || name.split('/').any(|s| matches!(s, "" | "." | "..")) {
            return None;
        }
        // Check only indexed paths. In particular never probe a network path
        // mentioned in text merely because the Backlinks panel is visible.
        let base = source.parent()?;
        let explicit = is_note_file(std::path::Path::new(&name));
        let suffixes: &[&str] = if explicit { &[""] } else { &[".md", ".markdown"] };
        for suffix in suffixes {
            let candidate = base.join(format!("{name}{suffix}"));
            if self.paths.contains(&candidate) {
                return Some(candidate);
            }
        }
        self.exact.get(&name).or_else(|| self.folded.get(&name.to_lowercase())).cloned()
    }
}

fn line_links_to_target(
    line: &str,
    source: &std::path::Path,
    target: &std::path::Path,
    index: &LinkIndex,
) -> bool {
    let mut wikilink_rest = line;
    while let Some(start) = wikilink_rest.find("[[") {
        wikilink_rest = &wikilink_rest[start + 2..];
        let Some(end) = wikilink_rest.find("]]") else {
            break;
        };
        let raw_target = wikilink_rest[..end]
            .split('|')
            .next()
            .unwrap_or_default()
            .split('#')
            .next()
            .unwrap_or_default()
            .trim();
        if index.wiki(source, raw_target).as_deref() == Some(target) {
            return true;
        }
        wikilink_rest = &wikilink_rest[end + 2..];
    }

    // Markdown links may point through subdirectories or `..`, so resolve each
    // candidate from the source file and compare canonical paths. Images are
    // excluded (`![alt](...)`) because they are embeds, not note backlinks.
    let mut markdown_rest = line;
    while let Some(start) = markdown_rest.find("](") {
        let prefix = &markdown_rest[..start];
        let is_image = prefix
            .rfind('[')
            .is_some_and(|open| open > 0 && prefix.as_bytes()[open - 1] == b'!');
        markdown_rest = &markdown_rest[start + 2..];
        let Some(end) = markdown_rest.find(')') else {
            break;
        };
        if !is_image {
            let raw_destination = markdown_rest[..end].trim();
            let wrapped_destination = raw_destination
                .strip_prefix('<')
                .and_then(|value| value.strip_suffix('>'));
            let destination = wrapped_destination.unwrap_or_else(|| {
                raw_destination
                    .split_whitespace()
                    .next()
                    .unwrap_or_default()
            });
            let destination = destination.split(['#', '?']).next().unwrap_or_default();
            if let Ok(name) = percent_encoding::percent_decode_str(destination).decode_utf8() {
                let relative = name.replace('\\', "/");
                if !relative.starts_with('/') && !relative.contains([':', '\0'])
                    && is_note_file(std::path::Path::new(&relative))
                {
                    if let Some(parent) = source.parent() {
                        let mut resolved = parent.to_owned();
                        for component in relative.split('/') {
                            match component {
                                "" | "." => {}
                                ".." => { resolved.pop(); }
                                part => resolved.push(part),
                            }
                        }
                        if resolved == target { return true; }
                    }
                }
            }
        }
        markdown_rest = &markdown_rest[end + 1..];
    }

    false
}

/// Strip any path components from a filename so it can't traverse outside the
/// images directory. Rejects empty / dot-only names and names with separators,
/// drive letters, or NUL bytes. Also enforces an extension whitelist so the
/// "image paste" command can't be used to drop a `.exe` / `.dll` / `.lnk`
/// into the user's documents folder under cover of a markdown image flow.
/// Returns just the basename when valid.
fn sanitize_image_name(name: &str) -> Result<String, CommandError> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(CommandError::WriteError(
            "Invalid image filename".to_string(),
        ));
    }
    if trimmed.contains('\0') {
        return Err(CommandError::WriteError(
            "Invalid image filename".to_string(),
        ));
    }
    // Reject both path separators explicitly, on every platform. On Unix a
    // backslash is a legal filename character, so the Path::file_name() check
    // below would let a Windows-style "..\foo.png" traversal payload through;
    // rejecting separators up front keeps the behavior identical cross-platform.
    // A colon also addresses a Windows drive or alternate data stream.
    if trimmed.contains(['/', '\\', ':']) {
        return Err(CommandError::WriteError(
            "Invalid image filename".to_string(),
        ));
    }
    // Reject any path-like input — only a bare basename is allowed.
    let basename = std::path::Path::new(trimmed)
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| CommandError::WriteError("Invalid image filename".to_string()))?;
    if basename != trimmed {
        return Err(CommandError::WriteError(
            "Invalid image filename".to_string(),
        ));
    }
    // Enforce extension whitelist (case-insensitive). A name with no extension,
    // or one whose extension isn't a known image type, is rejected — this is
    // a defense-in-depth check on top of the basename validation above.
    let ext = std::path::Path::new(basename)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext {
        Some(e) if ALLOWED_IMAGE_EXTS.contains(&e.as_str()) => Ok(basename.to_string()),
        _ => Err(CommandError::WriteError(
            "Unsupported image filename extension".to_string(),
        )),
    }
}

/// IMG-07. A pasted image may create the immediate images folder, never
/// missing ancestors or a directory reached through a link inside the note.
async fn image_directory(parent: &std::path::Path) -> Result<PathBuf, CommandError> {
    let parent = if parent.as_os_str().is_empty() { std::path::Path::new(".") } else { parent };
    let root = tokio::fs::canonicalize(parent).await.map_err(|e| CommandError::WriteError(e.to_string()))?;
    let dir = root.join("images");
    match tokio::fs::create_dir(&dir).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(CommandError::WriteError(e.to_string())),
    }
    let meta = tokio::fs::symlink_metadata(&dir).await.map_err(|e| CommandError::WriteError(e.to_string()))?;
    if !meta.is_dir() {
        return Err(CommandError::WriteError("Invalid images directory".into()));
    }
    let resolved = tokio::fs::canonicalize(&dir).await.map_err(|e| CommandError::WriteError(e.to_string()))?;
    if resolved.parent() != Some(root.as_path()) {
        return Err(CommandError::WriteError("Invalid images directory".into()));
    }
    Ok(resolved)
}

/// Save image data to a file in the images subdirectory
/// Returns the relative path to use in markdown. Mobile builds confine the
/// document's directory to the app's private storage BEFORE creating the
/// images subfolder, so no directories are ever created outside it
/// (SECURITY-02).
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn save_image(
    app: tauri::AppHandle,
    md_file_path: String,
    image_data: Vec<u8>,
    image_name: String,
) -> Result<String, CommandError> {
    if image_data.len() > MAX_IMAGE_BYTES {
        return Err(CommandError::TooLarge(format!(
            "Image is {} MB; maximum is {} MB",
            image_data.len() / (1024 * 1024),
            MAX_IMAGE_BYTES / (1024 * 1024),
        )));
    }
    let safe_name = sanitize_image_name(&image_name)?;
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_note_path(&app, &md_file_path, false)?;
    let md_path = PathBuf::from(&md_file_path);

    // Get the directory containing the markdown file
    let parent_dir = md_path
        .parent()
        .ok_or_else(|| CommandError::WriteError("Cannot determine parent directory".to_string()))?;

    let images_dir = image_directory(parent_dir).await?;

    // Full path for the image (basename only, no traversal possible).
    let image_path = images_dir.join(&safe_name);

    // Atomic write via sibling temp file + sync + rename. RUST-04.
    write_image_atomically(&image_path, image_data).await?;

    // Return relative path for markdown (./images/filename.png)
    Ok(format!("./images/{}", safe_name))
}

async fn write_image_atomically(
    image_path: &std::path::Path,
    image_data: impl AsRef<[u8]> + Send + 'static,
) -> Result<(), CommandError> {
    let target = image_path.to_str().ok_or_else(|| CommandError::WriteError("Invalid image path".into()))?;
    let stage = stage_bytes(target, "paperling-img-tmp", image_data).await?;
    publish(stage, target, None, MAX_IMAGE_BYTES as u64).await
}

async fn import_dropped_image_inner(
    md_file_path: &str,
    source_path: &str,
) -> Result<String, CommandError> {
    let src_path = std::path::Path::new(source_path);
    validate_image_extension(src_path)?;

    let meta = tokio::fs::metadata(src_path)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;
    if !meta.is_file() {
        return Err(CommandError::WriteError(
            "Dropped item is not a file".to_string(),
        ));
    }
    if meta.len() > MAX_IMAGE_BYTES as u64 {
        return Err(CommandError::TooLarge(format!(
            "Image is {} MB; maximum is {} MB",
            meta.len() / (1024 * 1024),
            MAX_IMAGE_BYTES / (1024 * 1024),
        )));
    }

    let (bytes, _) = read_bounded(source_path, MAX_IMAGE_BYTES as u64).await?;
    let image_data: std::sync::Arc<[u8]> = bytes.into();

    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_else(|| "png".to_string());
    let raw_stem = src_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let mut stem = String::with_capacity(raw_stem.len());
    let mut prev_dash = false;
    for ch in raw_stem.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' {
            stem.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            stem.push('-');
            prev_dash = true;
        }
    }
    let truncated: String = stem.trim_matches(['-', '.']).chars().take(80).collect();
    let trimmed = truncated.trim_matches(['-', '.']);
    let clean_stem = if trimmed.is_empty() { "image" } else { trimmed };

    let md_path = PathBuf::from(md_file_path);
    let parent_dir = md_path
        .parent()
        .ok_or_else(|| CommandError::WriteError("Cannot determine parent directory".to_string()))?;
    let images_dir = image_directory(parent_dir).await?;

    for idx in 0..=1000usize {
        let candidate = if idx == 0 {
            format!("{clean_stem}.{ext}")
        } else {
            format!("{clean_stem}-{idx}.{ext}")
        };
        let safe = sanitize_image_name(&candidate)?;
        let image_path = images_dir.join(&safe);
        if tokio::fs::symlink_metadata(&image_path).await.is_ok() {
            continue;
        }
        match write_image_atomically(&image_path, image_data.clone()).await {
            Ok(()) => return Ok(format!("./images/{safe}")),
            Err(CommandError::AlreadyExists(_)) => continue,
            Err(err) => return Err(err),
        }
    }
    Err(CommandError::WriteError("Too many identically named images in ./images".into()))
}

/// Copy a dropped external image into `./images/` beside the active note
/// without overwriting existing images, returning `./images/<name>`. IMG-06.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn import_dropped_image(
    app: tauri::AppHandle,
    md_file_path: String,
    source_path: String,
) -> Result<String, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        ensure_note_path(&app, &md_file_path, false)?;
        ensure_mobile_path_allowed(&app, std::path::Path::new(&source_path))
            .map_err(CommandError::ReadError)?;
    }
    import_dropped_image_inner(&md_file_path, &source_path).await
}

fn validate_image_extension(path: &std::path::Path) -> Result<(), CommandError> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_IMAGE_EXTS.contains(&ext.as_str()) {
        return Err(CommandError::ReadError(format!(
            "Unsupported image extension '.{}'",
            ext
        )));
    }
    Ok(())
}

/// Reject a relative image path that tries to escape the document folder or name
/// an absolute location. Mirrors the front-end `isUnsafeRelativePath` guard so the
/// boundary is enforced in Rust too — the front-end is not a trust boundary.
fn validate_rel_path(rel: &str) -> Result<(), CommandError> {
    if rel.is_empty() || rel.contains('\0') {
        return Err(CommandError::ReadError("Invalid image path".to_string()));
    }
    // Reject Windows drive-letter prefixes (e.g. "C:/...") explicitly — on a
    // non-Windows host they don't parse as an absolute Prefix component, so the
    // checks below would miss them.
    let b = rel.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return Err(CommandError::ReadError(
            "Image path must be relative".to_string(),
        ));
    }
    let p = std::path::Path::new(rel);
    if p.is_absolute() {
        return Err(CommandError::ReadError(
            "Image path must be relative".to_string(),
        ));
    }
    for comp in p.components() {
        match comp {
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err(CommandError::ReadError(
                    "Image path escapes the document folder".to_string(),
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Read an image that lives under `base_dir` (the open markdown file's directory)
/// and return its raw bytes. Replaces the front-end's `plugin-fs` readFile so we
/// no longer need a broad `fs:allow-read **` capability (SECURITY-02). Validates
/// the relative path, enforces the image size cap, and canonicalizes both base
/// and target to guarantee the resolved file is still inside `base_dir` — which
/// also blocks symlinked escapes (SECURITY-05). Mobile builds additionally
/// confine `base_dir` itself to the app's private storage, so even a
/// hand-crafted IPC call can't aim the base at a folder outside the sandbox.
/// Bytes are returned via `tauri::ipc::Response` so large images skip
/// JSON-array serialization.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn read_image_file(
    app: tauri::AppHandle,
    base_dir: String,
    rel_path: String,
) -> Result<Response, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&base_dir))
        .map_err(CommandError::ReadError)?;

    let data = read_image_file_inner(&base_dir, &rel_path).await?;
    Ok(Response::new(data))
}

async fn read_image_file_inner(base_dir: &str, rel_path: &str) -> Result<Vec<u8>, CommandError> {
    validate_rel_path(rel_path)?;
    validate_image_extension(std::path::Path::new(rel_path))?;
    let base = PathBuf::from(base_dir);
    let full = base.join(rel_path);

    let metadata = tokio::fs::metadata(&full)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;
    if !metadata.is_file() {
        return Err(CommandError::ReadError("not a regular file".into()));
    }
    if metadata.len() > MAX_IMAGE_BYTES as u64 {
        return Err(CommandError::TooLarge(format!(
            "Image is {} MB; maximum is {} MB",
            metadata.len() / (1024 * 1024),
            MAX_IMAGE_BYTES / (1024 * 1024),
        )));
    }

    // canonicalize() resolves symlinks; the containment check then guarantees the
    // real file is inside the document folder.
    let canon_base = tokio::fs::canonicalize(&base)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;
    let canon_full = tokio::fs::canonicalize(&full)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;
    if !canon_full.starts_with(&canon_base) {
        return Err(CommandError::ReadError(
            "Image path escapes the document folder".to_string(),
        ));
    }

    let path = canon_full.to_str().ok_or_else(|| CommandError::ReadError("Invalid image path".into()))?;
    read_bounded(path, MAX_IMAGE_BYTES as u64).await.map(|(bytes, _)| bytes)
}

// ===== AI API key — OS keychain (SECURITY-01) =====
//
// Desktop: stored in the platform credential store instead of plaintext
// localStorage. Mobile (Android/iOS): keyring has no backend there, so the key
// lives in an app-private data file with an atomic temp+rename write — inside
// the app sandbox this is the same threat class as the localStorage the app
// already uses for every non-secret setting.
//
// The front end keeps endpoint + model in localStorage (non-secret) and routes
// only the key through these commands, with a localStorage fallback on the JS
// side when no keychain is available (e.g. a headless Linux box).
//
// NOTE: the service name stays "marklite" (the app's pre-rename name) on
// purpose — changing it would orphan every existing user's stored API key.
// Same reasoning as the bundle identifier in tauri.conf.json.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const AI_KEY_SERVICE: &str = "marklite";
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const AI_KEY_ACCOUNT: &str = "ai-api-key";
/// The Microsoft Store copy has its own settings, so it needs its own key too:
/// with one entry for both, a key saved in one copy went to the server that the
/// other copy was set up for. STORE-08.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn ai_key_service() -> &'static str {
    if cfg!(target_os = "windows") && crate::store::is_store_install() {
        "Paperling (Microsoft Store)"
    } else {
        AI_KEY_SERVICE
    }
}

/// Copy the key alongside its endpoint during the same profile import.
/// An existing credential may belong to a previous Store installation.
#[cfg(target_os = "windows")]
pub fn copy_ai_key_to_store_copy() -> bool {
    let entry = |service: &str| keyring::Entry::new(service, AI_KEY_ACCOUNT);
    let copy = || -> Result<(), keyring::Error> {
        let own = entry(ai_key_service())?;
        match entry(AI_KEY_SERVICE)?.get_password() {
            Ok(key) => own.set_password(&key),
            Err(keyring::Error::NoEntry) => match own.delete_credential() {
                Err(keyring::Error::NoEntry) => Ok(()),
                other => other,
            },
            Err(error) => Err(error),
        }
    };
    copy().is_ok()
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
pub fn get_ai_key() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    if !crate::store::ai_key_read_allowed() {
        return Ok(String::new());
    }
    let entry = keyring::Entry::new(ai_key_service(), AI_KEY_ACCOUNT).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(p) => Ok(p),
        Err(keyring::Error::NoEntry) => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
pub fn set_ai_key(key: String) -> Result<(), String> {
    let entry = keyring::Entry::new(ai_key_service(), AI_KEY_ACCOUNT).map_err(|e| e.to_string())?;
    if key.is_empty() {
        // Empty key == "clear it". A missing entry is already the desired state.
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    } else {
        entry.set_password(&key).map_err(|e| e.to_string())
    }?;
    #[cfg(target_os = "windows")]
    crate::store::acknowledge_ai_key()?;
    Ok(())
}

// --- Mobile variants: app-private file, no keyring. Same JS contract. ---

#[cfg(any(target_os = "android", target_os = "ios"))]
fn mobile_key_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not resolve app data dir: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("ai-key"))
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[tauri::command]
pub fn get_ai_key(app: tauri::AppHandle) -> Result<String, String> {
    let path = mobile_key_path(&app)?;
    match std::fs::read_to_string(&path) {
        Ok(key) => Ok(key.trim().to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[tauri::command]
pub fn set_ai_key(app: tauri::AppHandle, key: String) -> Result<(), String> {
    let path = mobile_key_path(&app)?;
    if key.is_empty() {
        // Empty key == "clear it". A missing file is already the desired state.
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    }
    // Keep interrupted writes in a private staging directory. Android's
    // backup rules exclude this directory as well as the final key. ANDR-09.
    use std::io::Write as _;
    use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
    let staging = path.with_file_name("paperling-private-tmp");
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&staging)
        .map_err(|e| e.to_string())?;
    if !std::fs::symlink_metadata(&staging).map_err(|e| e.to_string())?.is_dir() {
        return Err("Private staging directory unavailable".to_string());
    }
    let tmp = PathBuf::from(unique_temp_path(&staging.join("ai-key").to_string_lossy(), "paperling-tmp"));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    let result = file.write_all(key.as_bytes()).and_then(|()| file.sync_all());
    drop(file);
    result.and_then(|()| std::fs::rename(&tmp, &path)).map_err(|err| {
        let _ = std::fs::remove_file(&tmp);
        err.to_string()
    })
}

// ===== "Open with" handoff (Android intent → frontend) =====
//
// The Kotlin side (CI patch: scripts/patch-android-open-with.mjs) copies a
// file opened from another app into the app cache and writes incoming.json
// there. The webview peeks at the current marker on cold launch, then
// acknowledges its token through the Android bridge after opening it.

/// The pending intent-opened file handed over by the Android side.
/// Deserialize: the command also parses the incoming.json marker into it.
#[derive(Debug, Serialize, Deserialize)]
pub struct IncomingFile {
    pub path: String,
    pub name: String,
    #[serde(default)]
    pub token: Option<String>,
}

#[tauri::command]
pub async fn get_incoming_file(app: tauri::AppHandle) -> Result<Option<IncomingFile>, String> {
    use tauri::Manager;
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Could not resolve the cache dir: {e}"))?;
    let marker = cache.join("incoming.json");
    peek_incoming(&marker).await
}

async fn peek_incoming(marker: &std::path::Path) -> Result<Option<IncomingFile>, String> {
    // Only Kotlin's serialized acknowledgement may remove a matching marker.
    // A cold-start read can fail (or the webview can be destroyed) before
    // the note actually becomes visible. A newer intent can also arrive.
    let raw = match tokio::fs::read_to_string(marker).await {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Could not read the handoff marker: {e}")),
    };
    let parsed: IncomingFile = serde_json::from_str(&raw)
        .map_err(|e| format!("Corrupted handoff marker: {e}"))?;
    Ok(Some(parsed))
}

// ===== Mobile notes root =====
//
// Android scoped storage makes OS-picked files untrustworthy for std::fs
// (SAF hands back URI-form identifiers), so the mobile shell works inside one
// app-private folder. This command resolves and creates it, seeding a first
// note so a brand-new install has something to tap. Desktop ignores it.

/// The notes root returned by `get_notes_dir`.
#[derive(Debug, Serialize)]
pub struct NotesDir {
    pub path: String,
    /// True when the folder had to be created (first launch).
    pub created: bool,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
const NOTES_WELCOME_MD: &str = r#"# Welcome to Paperling

This is your notes folder. Everything here lives **on this device**, in the
app's private storage. No account, no sync, works offline.

## Try it
- Tap **Edit** in the bottom bar to write, **Read** to preview
- Open **Files** in the bottom bar to browse or create a note
- Use the **More** menu at the top for save, find and export
- Save a copy to Downloads before uninstalling. Private notes are removed with the app.

## Markdown in 30 seconds
**bold**, *italic*, `inline code`, and [links](https://github.com/Razee4315/Paperling)

- bullet lists
- [x] and task lists

```rust
fn main() {
    println!("code blocks render too");
}
```

> Quotes, tables, math like $x^2$, and mermaid diagrams all render in Read mode.

Delete or rewrite this note whenever you like. It is yours.
"#;

#[tauri::command]
pub async fn get_notes_dir(app: tauri::AppHandle) -> Result<NotesDir, String> {
    use tauri::Manager;
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not resolve app data dir: {e}"))?;
    let dir = base.join("notes");
    let created = !dir.try_exists().map_err(|e| e.to_string())?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("Could not create notes folder: {e}"))?;
    private_child(&base, "notes")?;

    // Seed a first note only on a genuinely fresh folder, mobile only — the
    // command exists cross-platform, but desktop sessions never call it.
    // This MUST be a #[cfg] attribute block, not `if created && cfg!(...)`:
    // cfg!() compiles BOTH branches at runtime-bool cost, so the desktop build
    // would reference the mobile-only NOTES_WELCOME_MD and fail E0425 (exactly
    // what desktop CI caught after the merge, hidden from android CI, which
    // compiles only the mobile cfg).
    #[cfg(any(target_os = "android", target_os = "ios"))]
    if created {
        let welcome = dir.join("Welcome.md");
        match save_checked(welcome.to_string_lossy().into_owned(), NOTES_WELCOME_MD.into(), None, true, None).await {
            Ok(_) | Err(CommandError::AlreadyExists(_)) => {}
            Err(e) => return Err(format!("Could not write the welcome note: {e}")),
        }
    }

    Ok(NotesDir {
        path: dir.to_string_lossy().into_owned(),
        created,
    })
}

// Legacy command retained for an explicit diagnostic. A process-wide exit
// skipped every pending close/save guard on desktop and Android. The phone
// now finishes its Activity through the approved, one-use bridge request.
#[tauri::command]
pub fn exit_app() -> Result<(), String> {
    Err("Use the guarded close action to leave Paperling".into())
}

#[cfg(test)]
mod tests {
    use super::{
        apply_eol, create_folder_inner, create_temp, find_backlinks_in_tree,
        import_dropped_image_inner, list_workspace_notes_inner, read_file_inner,
        read_image_file_inner, rename_path_inner, restore_path_inner, sanitize_image_name,
        save_file_inner, search_markdown_tree, trash_path_inner, unique_temp_path, validate_entry_name,
        validate_rel_path, write_export_file_inner, Eol,
    };
    use crate::text_encoding::TextEncoding;

    /// A fresh temp folder for one encoding test.
    fn encoding_test_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("paperling-enc-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn cancelled_stages_are_removed_but_a_reused_name_is_left_alone() {
        let dir = encoding_test_dir("pending");
        let path = dir.join("staged");
        let stage = || {
            let file = std::fs::File::create_new(&path).unwrap();
            super::StagedFile::write(path.to_string_lossy().into_owned(), file, b"draft").unwrap()
        };
        drop(stage());
        assert!(!path.exists());
        let original = stage();
        std::fs::rename(&path, dir.join("outgoing")).unwrap();
        std::fs::write(&path, "another").unwrap();
        drop(original);
        assert_eq!(std::fs::read(&path).unwrap(), b"another");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Fixtures as literal bytes, with their CRLF, so a passing test means the
    /// exact file came back and not merely equivalent text.
    fn encoded_fixtures() -> Vec<(&'static str, Vec<u8>, TextEncoding)> {
        vec![
            ("utf8", "h\u{e9}llo\r\nw\u{f6}rld\r\n".as_bytes().to_vec(), TextEncoding::Utf8),
            ("utf8-bom", b"\xEF\xBB\xBF# Hi\r\n".to_vec(), TextEncoding::Utf8Bom),
            (
                "utf16le",
                vec![0xFF, 0xFE, b'H', 0, 0x2D, 0x4E, 0x3D, 0xD8, 0x00, 0xDE, 0x0D, 0, 0x0A, 0, b'i', 0],
                TextEncoding::Utf16Le,
            ),
            (
                "utf16be",
                vec![0xFE, 0xFF, 0, b'H', 0x4E, 0x2D, 0xD8, 0x3D, 0xDE, 0x00, 0, 0x0D, 0, 0x0A, 0, b'i'],
                TextEncoding::Utf16Be,
            ),
            ("win1252", b"caf\xE9 \x93hi\x94 \x80\r\n".to_vec(), TextEncoding::Windows1252),
        ]
    }

    #[test]
    fn the_legacy_exit_command_never_terminates_a_session() {
        assert!(super::exit_app().is_err());
    }

    #[test]
    fn the_notes_root_must_be_an_actual_directory() {
        let dir = encoding_test_dir("notes-root");
        let notes = dir.join("notes");
        std::fs::write(&notes, b"ordinary file").unwrap();
        assert!(super::private_child(&dir, "notes").is_err());
        std::fs::remove_file(&notes).unwrap();
        std::fs::create_dir(&notes).unwrap();
        assert_eq!(super::private_child(&dir, "notes").unwrap(), notes.canonicalize().unwrap());
        #[cfg(unix)]
        {
            let alias = dir.join("data");
            std::os::unix::fs::symlink(&dir, &alias).unwrap();
            assert!(super::private_child(&alias, "notes").is_ok());
            std::os::unix::fs::symlink(&notes, dir.join("open")).unwrap();
            assert!(super::private_child(&dir, "open").is_err());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn opening_a_handoff_does_not_consume_the_only_restart_marker() {
        let dir = encoding_test_dir("handoff");
        let marker = dir.join("incoming.json");
        tauri::async_runtime::block_on(async {
            assert!(super::peek_incoming(&marker).await.unwrap().is_none());
            std::fs::write(&marker, r#"{"path":"note.md","name":"note.md"}"#).unwrap();
            let legacy = super::peek_incoming(&marker).await.unwrap().unwrap();
            assert!(legacy.token.is_none());
            let payload = r#"{"path":"next.md","name":"next.md","token":"second"}"#;
            std::fs::write(&marker, payload).unwrap();
            let next = super::peek_incoming(&marker).await.unwrap().unwrap();
            assert_eq!(next.token.as_deref(), Some("second"));
            assert_eq!(std::fs::read_to_string(&marker).unwrap(), payload);
            std::fs::write(&marker, "{").unwrap();
            assert!(super::peek_incoming(&marker).await.is_err());
            assert!(marker.exists());
        });
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn temp_paths_are_unique_per_call() {
        let a = unique_temp_path("C:/n/a.md", "paperling-tmp");
        let b = unique_temp_path("C:/n/a.md", "paperling-tmp");
        assert_ne!(a, b);
        assert!(a.starts_with("C:/n/a.md.") && a.ends_with(".paperling-tmp"));
    }

    #[test]
    fn a_note_with_a_very_long_name_can_be_saved() {
        // 243 bytes: a legal file name everywhere, but not with a suffix added.
        let name = format!("{}.md", "\u{7b46}".repeat(80));
        let tmp = unique_temp_path(&format!("notes/{name}"), "paperling-tmp");
        let tmp_name = tmp.strip_prefix("notes/").unwrap();
        assert!(tmp_name.len() <= 255, "{} bytes", tmp_name.len());
        assert!(tmp_name.starts_with('\u{7b46}') && tmp_name.ends_with(".paperling-tmp"));

        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("long-name");
            let path = dir.join(&name);
            std::fs::write(&path, "old").unwrap();
            save_file_inner(path.to_string_lossy().into_owned(), "new".into(), None)
                .await
                .unwrap();
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn a_read_only_file_is_not_replaced() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("permissions");
            let path = dir.join("locked.md");
            std::fs::write(&path, "keep me").unwrap();
            let writable = std::fs::metadata(&path).unwrap().permissions();
            let mut locked = writable.clone();
            locked.set_readonly(true);
            std::fs::set_permissions(&path, locked).unwrap();

            let error = save_file_inner(path.to_string_lossy().into_owned(), "new".into(), None)
                .await
                .unwrap_err();
            assert!(matches!(error, super::CommandError::WriteError(ref message) if message == "the file is read-only"));
            let export_err = write_export_file_inner(path.to_string_lossy().into_owned(), vec![1], Some(&crate::file_commit::revision(b"keep me"))).await.unwrap_err();
            assert!(matches!(export_err, super::CommandError::WriteError(ref message) if message == "the file is read-only"));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "keep me");
            // Nothing left beside it either.
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

            // Writable again, or Windows can't delete the folder.
            std::fs::set_permissions(&path, writable).unwrap();
            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn whole_word_matching_respects_word_boundaries() {
        let contains_whole_word = |line: &str, query: &str| {
            super::matching_line(line, &super::literal_search(query, true).unwrap(), true).0 > 0
        };
        assert!(contains_whole_word("the cat sat", "cat"));
        assert!(contains_whole_word("cat", "cat"));
        assert!(contains_whole_word("(cat)", "cat"));
        assert!(!contains_whole_word("concatenate", "cat"));
        assert!(!contains_whole_word("cat_food", "cat"));
        assert!(contains_whole_word("scat cat", "cat"));
        assert!(!contains_whole_word("écat", "cat"));
    }

    #[test]
    fn entry_names_are_single_portable_components() {
        assert_eq!(validate_entry_name("  Notes ").unwrap(), "Notes");
        for bad in ["", ".", "..", "a/b", "a\\b", "c:x", "x?", "trail.", ".hidden", "CON.md", "com1", "LPT8"] {
            assert!(validate_entry_name(bad).is_err(), "{bad:?} should be refused");
        }
    }

    #[test]
    fn explorer_ops_create_rename_and_trash_without_overwriting() {
        tauri::async_runtime::block_on(async {
            let dir = std::env::temp_dir().join(format!("paperling-files-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let root = dir.to_string_lossy().into_owned();

            let folder = create_folder_inner(root.clone(), "Ideas".into()).await.unwrap();
            assert!(std::path::Path::new(&folder).is_dir());
            assert!(create_folder_inner(root.clone(), "Ideas".into()).await.is_err());

            let a = dir.join("a.md");
            std::fs::write(&a, "A").unwrap();
            std::fs::write(dir.join("b.md"), "B").unwrap();
            // Renaming onto an existing file is refused; nothing is lost.
            assert!(rename_path_inner(a.to_string_lossy().into_owned(), "b.md".into()).await.is_err());
            let renamed = rename_path_inner(a.to_string_lossy().into_owned(), "c.md".into()).await.unwrap();
            assert_eq!(std::fs::read_to_string(&renamed).unwrap(), "A");

            // Trash twice with the same name: both survive in .trash.
            let t1 = trash_path_inner(renamed.clone()).await.unwrap();
            std::fs::write(dir.join("c.md"), "C2").unwrap();
            let t2 = trash_path_inner(dir.join("c.md").to_string_lossy().into_owned()).await.unwrap();
            assert_ne!(t1, t2);
            assert_eq!(std::fs::read_to_string(&t1).unwrap(), "A");
            assert_eq!(std::fs::read_to_string(&t2).unwrap(), "C2");
            assert!(!dir.join("c.md").exists());

            // Undo puts one back under its old name; the second can't follow,
            // because that would overwrite the first. FILES-13.
            let original = dir.join("c.md").to_string_lossy().into_owned();
            restore_path_inner(t2.clone(), original.clone()).await.unwrap();
            assert_eq!(std::fs::read_to_string(&original).unwrap(), "C2");
            assert!(restore_path_inner(t1.clone(), original.clone()).await.is_err());
            assert_eq!(std::fs::read_to_string(&t1).unwrap(), "A");
            // Only out of .trash, and only back to the folder beside it.
            let elsewhere = dir.join("sub").join("c.md").to_string_lossy().into_owned();
            assert!(restore_path_inner(t1, elsewhere).await.is_err());
            assert!(restore_path_inner(original.clone(), format!("{original}.moved")).await.is_err());

            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[cfg(unix)]
    #[test]
    fn save_writes_through_symlinks_and_keeps_permissions() {
        use std::os::unix::fs::PermissionsExt;
        tauri::async_runtime::block_on(async {
            let dir = std::env::temp_dir().join(format!("paperling-link-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let real = dir.join("real.md");
            let link = dir.join("link.md");
            std::fs::write(&real, "old").unwrap();
            std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
            std::os::unix::fs::symlink(&real, &link).unwrap();

            save_file_inner(link.to_string_lossy().into_owned(), "new".into(), None).await.unwrap();

            assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
            assert_eq!(std::fs::read_to_string(&real).unwrap(), "new");
            let mode = std::fs::metadata(&real).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);

            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn search_drafts_obey_the_same_boundaries_as_disk_results() {
        let dir = encoding_test_dir("draft-eligibility");
        let root = dir.join("notes");
        let folder = root.join("inner");
        std::fs::create_dir_all(&folder).unwrap();
        let canonical = root.canonicalize().unwrap();
        let eligible = |leaf: &str| super::eligible_search_path(&root, &canonical, &root.join(leaf), super::SEARCH_MAX_FILE_BYTES);
        std::fs::write(folder.join("draft.md"), "x").unwrap();
        assert!(eligible("inner/draft.md"));
        std::fs::write(dir.join("outside.md"), "x").unwrap();
        assert!(!eligible("../outside.md"));
        assert!(!eligible("missing.md"));
        for leaf in ["target/out.md", ".hidden.md", "node_modules/dep.txt", "inner/other.csv"] {
            let file = root.join(leaf);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "x").unwrap();
            assert!(!eligible(leaf));
        }
        std::fs::File::create(root.join("big.md")).unwrap().set_len(super::SEARCH_MAX_FILE_BYTES + 1).unwrap();
        assert!(!eligible("big.md"));
        assert!(super::eligible_search_path(&root, &canonical, &root.join("big.md"), super::MAX_TEXT_FILE_BYTES));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&folder, root.join("link")).unwrap();
            std::os::unix::fs::symlink(dir.join("outside.md"), folder.join("outside.md")).unwrap();
            assert!(!eligible("link/draft.md"));
            assert!(!eligible("inner/outside.md"));
        }
        let needle = super::literal_search("x", false).unwrap();
        assert_eq!(super::matching_line("x\u{345}", &needle, true).0, 1);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn search_finds_matches_recursively_and_case_insensitively() {
        let dir = std::env::temp_dir().join(format!("paperling-search-{}", std::process::id()));
        let sub = dir.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(dir.join("a.md"), "Hello World\nsecond line").unwrap();
        std::fs::write(sub.join("b.md"), "nothing here\nanother WORLD ref").unwrap();
        std::fs::write(dir.join("c.txt"), "world in a plain-text note").unwrap();
        std::fs::write(dir.join("d.json"), "world but not a note").unwrap();

        let results = search_markdown_tree(dir.clone(), "world", false, false, &|| true);

        // Markdown and plain-text notes match; other files are ignored.
        assert_eq!(results.len(), 3);
        assert!(results.iter().all(|r| r.name != "d.json"));
        let a = results.iter().find(|r| r.name == "a.md").unwrap();
        assert_eq!(a.matches.len(), 1);
        assert_eq!(a.matches[0].line, 1);
        assert_eq!(a.matches[0].text, "Hello World");
        let b = results.iter().find(|r| r.name == "sub/b.md").unwrap();
        assert_eq!(b.matches[0].line, 2);

        // Case-sensitive search misses the lowercase/uppercase variants.
        let cs = search_markdown_tree(dir.clone(), "world", true, false, &|| true);
        assert_eq!(cs.len(), 1); // only the all-lowercase .txt line

        // Whole word: "worlds" must not count.
        std::fs::write(dir.join("e.md"), "worlds apart").unwrap();
        let ww = search_markdown_tree(dir.clone(), "world", false, true, &|| true);
        assert!(ww.iter().all(|r| r.name != "e.md"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn search_skips_hidden_and_ignored_dirs() {
        let dir =
            std::env::temp_dir().join(format!("paperling-search-skip-{}", std::process::id()));
        let hidden = dir.join(".git");
        let modules = dir.join("node_modules");
        std::fs::create_dir_all(&hidden).unwrap();
        std::fs::create_dir_all(&modules).unwrap();
        std::fs::write(dir.join("keep.md"), "needle").unwrap();
        std::fs::write(dir.join(".private.md"), "needle").unwrap();
        std::fs::write(hidden.join("x.md"), "needle").unwrap();
        std::fs::write(modules.join("y.md"), "needle").unwrap();

        let results = search_markdown_tree(dir.clone(), "needle", false, false, &|| true);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].name, "keep.md");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_temp_file_never_opens_what_is_already_there() {
        tauri::async_runtime::block_on(async {
            let dir = std::env::temp_dir().join(format!("paperling-temp-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let note = dir.join("a.md").to_string_lossy().into_owned();
            // The names are counted up, so the next few are known.
            let next = unique_temp_path(&note, "t");
            let count: u64 = next.rsplit('.').nth(1).unwrap().parse().unwrap();
            let planted: Vec<String> = (1..40).map(|i| next.replace(&format!(".{count}.t"), &format!(".{}.t", count + i))).collect();
            for path in &planted {
                std::fs::write(path, "mine").unwrap();
            }
            let (tmp, file) = create_temp(&note, "t").unwrap();
            drop(file);
            assert!(!planted.contains(&tmp));
            assert!(planted.iter().all(|path| std::fs::read_to_string(path).unwrap() == "mine"));
            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn a_superseded_search_stops() {
        let dir = encoding_test_dir("stop");
        std::fs::write(dir.join("a.md"), "world").unwrap();
        let scan = |current: bool| super::search_scan(dir.clone(), "world", false, false, &|| current);
        let (matches, partial) = scan(true);
        assert_eq!(matches.len(), 1);
        assert!(!partial);
        let (matches, partial) = scan(false);
        assert!(matches.is_empty() && partial);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn wiki_targets_and_backlinks_agree_on_extensions_and_escaped_hashes() {
        let dir = encoding_test_dir("wiki-escaped");
        let source = dir.join("source.md");
        for name in ["Foo.md.md", "C#.md", "C%23.md", "Other.mdx", "A.md"] {
            std::fs::write(dir.join(name), "body").unwrap();
        }
        let index = super::LinkIndex::new(&dir);
        assert_eq!(index.wiki(&source, "Foo.md"), None);
        assert_eq!(index.wiki(&source, "Foo.md.md"), Some(dir.join("Foo.md.md")));
        assert_eq!(index.wiki(&source, "Other"), Some(dir.join("Other.mdx")));
        assert_eq!(index.wiki(&source, "a"), Some(dir.join("A.md")));
        for (raw, expected) in [("C%23", "C#.md"), ("C%2523", "C%23.md")] {
            let line = format!("[[{raw}#methods|Label]]");
            assert!(super::line_links_to_target(&line, &source, &dir.join(expected), &index));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn backlinks_match_exact_wikilinks_and_relative_markdown_links() {
        let dir = std::env::temp_dir().join(format!("paperling-backlinks-{}", std::process::id()));
        let sub = dir.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let target = dir.join("Target Note.md");
        std::fs::write(&target, "# Target\n[[Target Note]]").unwrap();
        std::fs::write(
            dir.join("wiki.md"),
            "[[Target Note|alias]]\n[[Target Note#Heading]]\n[[Target Notebook]]",
        )
        .unwrap();
        std::fs::write(
            sub.join("relative.md"),
            "[target](<../Target Note.md#section>)\n![image](<../Target Note.md>)",
        )
        .unwrap();
        std::fs::write(sub.join("not-sibling.md"), "[[Target Note]]").unwrap();
        std::fs::write(sub.join("percent.mdown"), "[target](../Target%20Note.md)").unwrap();
        std::fs::write(dir.join("example.md"), "~~~md\n[[Target Note]]\n~~~").unwrap();
        std::fs::write(dir.join(".secret.md"), "[[Target Note]]").unwrap();

        let results = find_backlinks_in_tree(
            std::fs::canonicalize(&dir).unwrap(),
            std::fs::canonicalize(&target).unwrap(),
            &|| true,
        );

        assert_eq!(results.len(), 4);
        let wiki = results
            .iter()
            .find(|result| result.name == "wiki.md")
            .unwrap();
        assert_eq!(wiki.matches.len(), 2);
        let relative = results
            .iter()
            .find(|result| result.name == "sub/relative.md")
            .unwrap();
        assert_eq!(relative.matches.len(), 1);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn save_file_writes_atomically_and_returns_mtime() {
        // Plain current-thread runtime: tokio's "fs" feature doesn't include
        // the macros feature, so no #[tokio::test] here.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let dir = std::env::temp_dir().join(format!("paperling-test-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("doc.md").to_string_lossy().to_string();

            let mtime = save_file_inner(path.clone(), "hello".into(), None).await.unwrap();
            assert!(mtime > 0);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "hello");

            // Overwrite must replace the existing file (rename-over semantics).
            let mtime2 = save_file_inner(path.clone(), "world".into(), None).await.unwrap();
            assert!(mtime2 >= mtime);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "world");

            // No temp file left behind.
            let leftovers: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().contains("paperling-tmp"))
                .collect();
            assert!(leftovers.is_empty());

            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn apply_eol_converts_and_normalizes() {
        // LF stays LF.
        assert_eq!(apply_eol("a\nb\nc", Eol::Lf), "a\nb\nc");
        // LF content → CRLF on save.
        assert_eq!(apply_eol("a\nb\nc", Eol::Crlf), "a\r\nb\r\nc");
        // Never doubles up if some \r slipped in.
        assert_eq!(apply_eol("a\r\nb", Eol::Crlf), "a\r\nb");
        assert_eq!(apply_eol("a\r\nb", Eol::Lf), "a\nb");
    }

    #[test]
    fn read_file_normalizes_crlf_to_lf() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let dir =
                std::env::temp_dir().join(format!("paperling-read-eol-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("crlf.md").to_string_lossy().to_string();

            // A CRLF file must come back LF-only, matching what CodeMirror
            // will hold — otherwise a freshly opened file reads as dirty.
            std::fs::write(&path, "one\r\ntwo\r\n").unwrap();
            let fd = read_file_inner(path).await.unwrap();
            assert_eq!(fd.content, "one\ntwo\n");

            std::fs::remove_dir_all(&dir).ok();
        });
    }
    #[test]
    fn save_checks_content_even_when_size_and_mtime_match() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("conflict");
            let doc = dir.join("note.md");
            let path = doc.to_string_lossy().into_owned();
            let initial = super::save_checked(path.clone(), "one".into(), None, true, None).await.unwrap();
            let stamp = std::fs::metadata(&doc).unwrap().modified().unwrap();
            let last = read_file_inner(path.clone()).await.unwrap();
            assert_eq!(last.revision, initial.revision);
            std::fs::write(&doc, "two").unwrap();
            std::fs::OpenOptions::new().write(true).open(&doc).unwrap().set_modified(stamp).unwrap();
            let err = super::save_checked(path.clone(), "own".into(), None, false, Some(&last.revision)).await.unwrap_err();
            assert!(matches!(err, super::CommandError::Changed(_)));
            let collision = super::save_checked(path.clone(), String::new(), None, true, None).await.unwrap_err();
            assert!(matches!(collision, super::CommandError::AlreadyExists(_)));
            assert_eq!(std::fs::read_to_string(&doc).unwrap(), "two");
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
            std::fs::remove_file(&doc).unwrap();
            assert!(super::save_checked(path, "own".into(), None, false, Some(&last.revision)).await.is_err());
            assert!(!doc.exists());
            std::fs::remove_dir_all(dir).ok();
        });
    }

    #[test]
    fn two_creators_and_two_writers_cannot_both_win() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("race");
            let path = dir.join("note.md").to_string_lossy().into_owned();
            let (a, b) = tokio::join!(
                super::save_checked(path.clone(), "one".into(), None, true, None),
                super::save_checked(path.clone(), "two".into(), None, true, None)
            );
            assert_ne!(a.is_ok(), b.is_ok());
            assert!(matches!((&a, &b), (Err(super::CommandError::AlreadyExists(_)), _) | (_, Err(super::CommandError::AlreadyExists(_)))));
            let receipt = a.or(b).unwrap();
            let (a, b) = tokio::join!(
                super::save_checked(path.clone(), "three".into(), None, false, Some(&receipt.revision)),
                super::save_checked(path.clone(), "four".into(), None, false, Some(&receipt.revision))
            );
            assert_ne!(a.is_ok(), b.is_ok());
            assert!(matches!((&a, &b), (Err(super::CommandError::Changed(_)), _) | (_, Err(super::CommandError::Changed(_)))));
            assert_eq!(a.or(b).unwrap().revision, read_file_inner(path).await.unwrap().revision);
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
            std::fs::remove_dir_all(dir).ok();
        });
    }

    #[test]
    fn long_first_line_and_bare_cr_roundtrip() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("long-cr");
            let path = dir.join("note.md").to_string_lossy().into_owned();
            for eol in ["\r\n", "\r"] {
                std::fs::write(&path, format!("{}{eol}line two", "a".repeat(80_000))).unwrap();
                save_file_inner(path.clone(), "one\ntwo".into(), None).await.unwrap();
                assert_eq!(std::fs::read_to_string(&path).unwrap(), format!("one{eol}two"));
            }
            std::fs::remove_dir_all(dir).ok();
        });
    }

    #[cfg(unix)]
    #[test]
    fn temp_starts_private_and_a_dangling_link_survives_saves() {
        use std::os::unix::fs::PermissionsExt;
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("private");
            let path = dir.join("link.md").to_string_lossy().into_owned();
            let (tmp, file) = create_temp(&path, "test").unwrap();
            assert_eq!(std::fs::metadata(tmp).unwrap().permissions().mode() & 0o077, 0);
            drop(file);
            std::os::unix::fs::symlink(dir.join("missing.md"), &path).unwrap();
            assert!(super::save_checked(path.clone(), String::new(), None, true, None).await.is_err());
            assert!(save_file_inner(path.clone(), "new".into(), None).await.is_err());
            assert!(std::fs::symlink_metadata(path).unwrap().is_symlink());
            std::fs::remove_dir_all(dir).ok();
        });
    }

    #[test]
    fn search_counts_occurrences_and_reports_the_actual_version() {
        let dir = encoding_test_dir("count");
        std::fs::create_dir_all(dir.join("drafts")).unwrap();
        let text = format!("{} ſ S\n{}", "a".repeat(600), "s s\r".repeat(60));
        std::fs::write(dir.join("drafts").join("draft.md"), &text).unwrap();
        let results = search_markdown_tree(dir.clone(), "s", false, true, &|| true);
        assert_eq!(results.len(), 1);
        let result = &results[0];
        assert_eq!(result.name, "drafts/draft.md");
        assert_eq!(result.revision, super::revision(text.as_bytes()));
        assert_eq!(result.match_count, 122);
        assert_eq!(result.matches.len(), 50);
        assert!(result.truncated && result.matches[0].text.contains("ſ S"));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_utf16_file_with_a_new_leading_nul_is_not_mistaken_for_utf32_on_reopen() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("utf16-nul");
            let doc = dir.join("note.md");
            let bytes = [0xff, 0xfe, b'A', 0];
            std::fs::write(&doc, bytes).unwrap();
            let path = doc.to_string_lossy().into_owned();
            let err = save_file_inner(path.clone(), "\0draft".into(), None).await.unwrap_err();
            assert_eq!(err.to_string(), "Ambiguous encoding: utf-16le");
            assert_eq!(std::fs::read(&doc).unwrap(), bytes);
            save_file_inner(path.clone(), "\0draft".into(), Some(TextEncoding::Utf8)).await.unwrap();
            assert_eq!(read_file_inner(path).await.unwrap().content, "\0draft");
            std::fs::remove_dir_all(dir).unwrap();
        });
    }


    #[test]
    fn save_file_preserves_crlf_line_endings() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let dir = std::env::temp_dir().join(format!("paperling-eol-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("crlf.md").to_string_lossy().to_string();

            // Seed a CRLF file, then "edit" it with LF-only content (as the editor
            // would hand us) and confirm the CRLF convention survives the save.
            std::fs::write(&path, "one\r\ntwo\r\n").unwrap();
            save_file_inner(path.clone(), "one\ntwo\nthree".into(), None)
                .await
                .unwrap();
            assert_eq!(
                std::fs::read_to_string(&path).unwrap(),
                "one\r\ntwo\r\nthree"
            );

            // A brand-new file keeps the editor's LF.
            let lf_path = dir.join("new.md").to_string_lossy().to_string();
            save_file_inner(lf_path.clone(), "a\nb".into(), None).await.unwrap();
            assert_eq!(std::fs::read_to_string(&lf_path).unwrap(), "a\nb");

            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn every_encoding_opens_and_saves_back_byte_identically() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("round-trip");
            for (name, bytes, encoding) in encoded_fixtures() {
                let path = dir.join(format!("{name}.md")).to_string_lossy().into_owned();
                std::fs::write(&path, &bytes).unwrap();

                let fd = read_file_inner(path.clone()).await.unwrap();
                assert_eq!(fd.encoding, encoding, "{name}");
                assert!(!fd.content.contains('\r'), "{name}: editor text is LF-only");

                save_file_inner(path.clone(), fd.content.clone(), Some(fd.encoding)).await.unwrap();
                assert_eq!(std::fs::read(&path).unwrap(), bytes, "{name}: remembered encoding");

                // The same save from a caller that never read the file.
                save_file_inner(path.clone(), fd.content, None).await.unwrap();
                assert_eq!(std::fs::read(&path).unwrap(), bytes, "{name}: encoding from disk");
            }
            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn editing_a_utf16_file_keeps_its_encoding_and_crlf() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("utf16-edit");
            let path = dir.join("ps.md").to_string_lossy().into_owned();
            std::fs::write(&path, [0xFF, 0xFE, b'a', 0, 0x0D, 0, 0x0A, 0]).unwrap();

            save_file_inner(path.clone(), "a\nb".into(), Some(TextEncoding::Utf16Le)).await.unwrap();

            let expected = [0xFF, 0xFE, b'a', 0, 0x0D, 0, 0x0A, 0, b'b', 0];
            assert_eq!(std::fs::read(&path).unwrap(), expected);
            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn refused_encodings_never_touch_the_file() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("unrepresentable");
            let path = dir.join("legacy.md").to_string_lossy().into_owned();
            let original = b"caf\xE9\r\n".to_vec();
            std::fs::write(&path, &original).unwrap();

            for encoding in [Some(TextEncoding::Windows1252), None] {
                let err = save_file_inner(path.clone(), "caf\u{e9} \u{4e2d}\n".into(), encoding)
                    .await
                    .unwrap_err();
                // Pinned to UNREPRESENTABLE in src/utils/fileIO.ts.
                assert_eq!(err.to_string(), "Unrepresentable text: windows-1252 cannot store U+4E2D");
                assert_eq!(std::fs::read(&path).unwrap(), original);
            }
            for text in ["Â£", "ÿþlegacy", "þÿlegacy", "ï»¿legacyé", "café\0"] {
                let err = save_file_inner(path.clone(), text.into(), Some(TextEncoding::Windows1252))
                    .await.unwrap_err();
                assert_eq!(err.to_string(), "Ambiguous encoding: windows-1252");
                assert_eq!(std::fs::read(&path).unwrap(), original);
            }
            let entries = std::fs::read_dir(&dir).unwrap().count();
            assert_eq!(entries, 1, "no temp file may be left behind");

            // Outside the BMP the code point is five digits, still parseable.
            let err = save_file_inner(path.clone(), "\u{1F600}".into(), Some(TextEncoding::Windows1252))
                .await
                .unwrap_err();
            assert_eq!(err.to_string(), "Unrepresentable text: windows-1252 cannot store U+1F600");

            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn converting_to_utf8_keeps_the_text_and_line_endings() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("convert");
            let legacy = dir.join("legacy.md").to_string_lossy().into_owned();
            std::fs::write(&legacy, b"caf\xE9\r\n").unwrap();
            let utf16 = dir.join("utf16.md").to_string_lossy().into_owned();
            std::fs::write(&utf16, [0xFF, 0xFE, b'a', 0, 0x0D, 0, 0x0A, 0]).unwrap();

            for path in [&legacy, &utf16] {
                save_file_inner(path.clone(), "caf\u{e9} \u{4e2d}\n".into(), Some(TextEncoding::Utf8))
                    .await
                    .unwrap();
                let bytes = std::fs::read(path).unwrap();
                assert_eq!(bytes, "caf\u{e9} \u{4e2d}\r\n".as_bytes());
                let fd = read_file_inner(path.clone()).await.unwrap();
                assert_eq!(fd.encoding, TextEncoding::Utf8);
            }
            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn files_that_cannot_open_safely_fail_with_a_reason() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("refused");
            // Even a missing-file error contains the filename. Check the decoder's reason.
            let damaged = dir.join("first.md").to_string_lossy().into_owned();
            std::fs::write(&damaged, [0xFF, 0xFE, b'H', 0, b'i']).unwrap();
            let err = read_file_inner(damaged).await.unwrap_err();
            assert!(matches!(&err, super::CommandError::ReadError(reason) if reason.contains("damaged")), "{err}");

            let binary = dir.join("second.md").to_string_lossy().into_owned();
            std::fs::write(&binary, b"\x89PNG\0\0").unwrap();
            let err = read_file_inner(binary).await.unwrap_err();
            assert!(matches!(&err, super::CommandError::ReadError(reason) if reason.contains("binary")), "{err}");

            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn the_size_limit_applies_to_the_encoded_bytes() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("size");
            let path = dir.join("big.md").to_string_lossy().into_owned();
            // The UTF-16 code units fill the entire limit. The two-byte BOM
            // must push this save over it, even though the UTF-8 input fits.
            let text = "a".repeat((super::MAX_TEXT_FILE_BYTES / 2) as usize);
            let err = save_file_inner(path.clone(), text, Some(TextEncoding::Utf16Le)).await.unwrap_err();
            assert!(matches!(&err, super::CommandError::TooLarge(_)));
            assert!(err.to_string().starts_with("File too large"));
            assert!(!std::path::Path::new(&path).exists());
            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn search_reads_notes_in_every_encoding_and_still_skips_binaries() {
        let dir = encoding_test_dir("search");
        for (name, bytes, _) in encoded_fixtures() {
            std::fs::write(dir.join(format!("{name}.md")), bytes).unwrap();
        }
        std::fs::write(dir.join("binary.md"), b"\xFFneedle\0").unwrap();

        let legacy = search_markdown_tree(dir.clone(), "\u{201c}hi\u{201d}", true, false, &|| true);
        assert_eq!(legacy.len(), 1);
        assert_eq!(legacy[0].name, "win1252.md");

        let wide = search_markdown_tree(dir.clone(), "H\u{4e2d}", true, false, &|| true);
        let mut names: Vec<_> = wide.iter().map(|r| r.name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["utf16be.md", "utf16le.md"]);

        assert!(search_markdown_tree(dir.clone(), "needle", true, false, &|| true).is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn stylesheet_reads_are_bounded_and_scoped_to_the_document_directory() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("style");
            let folder = dir.join("note");
            std::fs::create_dir_all(&folder).unwrap();
            let root = folder.to_str().unwrap();
            std::fs::write(folder.join("local.css"), "body{}").unwrap();
            std::fs::write(folder.join("note.txt"), "text").unwrap();
            std::fs::write(dir.join("outside.css"), "private").unwrap();
            let huge = folder.join("huge.css");
            std::fs::File::create(&huge).unwrap().set_len(1024 * 1024 + 1).unwrap();
            assert!(matches!(
                super::read_stylesheet(root, huge.to_str().unwrap()).await,
                Err(super::CommandError::TooLarge(_))
            ));
            let css = super::read_stylesheet(root, folder.join("local.css").to_str().unwrap()).await.unwrap();
            assert_eq!(css.content, "body{}");
            for bad in ["note.txt", "../outside.css"] {
                assert!(super::read_stylesheet(root, folder.join(bad).to_str().unwrap()).await.is_err());
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(dir.join("outside.css"), folder.join("link.css")).unwrap();
                assert!(super::read_stylesheet(root, folder.join("link.css").to_str().unwrap()).await.is_err());
            }
            std::fs::remove_dir_all(dir).ok();
        });
    }

    #[test]
    fn rel_path_accepts_safe_relatives() {
        assert!(validate_rel_path("images/foo.png").is_ok());
        assert!(validate_rel_path("foo.png").is_ok());
        assert!(validate_rel_path("a/b/c.webp").is_ok());
    }

    #[test]
    fn rel_path_rejects_escapes_and_absolutes() {
        assert!(validate_rel_path("").is_err());
        assert!(validate_rel_path("../foo.png").is_err());
        assert!(validate_rel_path("images/../../secret").is_err());
        assert!(validate_rel_path("/etc/passwd").is_err());
        assert!(validate_rel_path("\0").is_err());
        // Windows absolute / drive-prefixed paths.
        assert!(validate_rel_path("C:/Windows/system.ini").is_err());
    }

    #[test]
    fn accepts_basename() {
        assert_eq!(sanitize_image_name("foo.png").unwrap(), "foo.png");
        assert_eq!(
            sanitize_image_name("image-1234-abc.jpg").unwrap(),
            "image-1234-abc.jpg"
        );
    }

    #[test]
    fn rejects_traversal() {
        assert!(sanitize_image_name("../foo.png").is_err());
        assert!(sanitize_image_name("..\\foo.png").is_err());
        assert!(sanitize_image_name("foo/bar.png").is_err());
        assert!(sanitize_image_name("photo:other.png").is_err());
        assert!(sanitize_image_name("foo\\bar.png").is_err());
        assert!(sanitize_image_name("..").is_err());
        assert!(sanitize_image_name(".").is_err());
        assert!(sanitize_image_name("").is_err());
        assert!(sanitize_image_name("\0").is_err());
    }

    #[test]
    fn rejects_non_image_extensions() {
        assert!(sanitize_image_name("malware.exe").is_err());
        assert!(sanitize_image_name("script.lnk").is_err());
        assert!(sanitize_image_name("payload.dll").is_err());
        assert!(sanitize_image_name("noext").is_err());
        assert!(sanitize_image_name("trailing.").is_err());
        // Extension matching is case-insensitive — uppercase OK.
        assert!(sanitize_image_name("photo.PNG").is_ok());
        assert!(sanitize_image_name("photo.JpG").is_ok());
    }

    #[test]
    fn accepts_all_whitelisted_extensions() {
        for ext in &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico"] {
            let name = format!("img.{}", ext);
            assert!(sanitize_image_name(&name).is_ok(), "rejected {}", name);
        }
    }

    #[test]
    fn write_export_file_writes_bytes_atomically() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let dir = std::env::temp_dir()
                .join(format!("paperling-export-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("out.html").to_string_lossy().to_string();

            write_export_file_inner(path.clone(), b"<html>hi</html>".to_vec(), None)
                .await
                .unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), b"<html>hi</html>");

            // A stale destination or a name taken during conversion must survive.
            let first = super::revision(b"<html>hi</html>");
            let wrong = super::revision(b"other");
            for expected in [None, Some(wrong.as_str())] {
                assert!(write_export_file_inner(path.clone(), b"stale".to_vec(), expected).await.is_err());
                assert_eq!(std::fs::read(&path).unwrap(), b"<html>hi</html>");
            }
            write_export_file_inner(path.clone(), b"v2".to_vec(), Some(&first))
                .await
                .unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), b"v2");

            // No temp file left behind.
            let leftovers: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().contains("paperling-export-tmp"))
                .collect();
            assert!(leftovers.is_empty());

            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn export_length_includes_the_limit_and_rejects_the_next_byte() {
        // Exercise the writer's real boundary without allocating 512 MiB.
        let limit = super::MAX_EXPORT_BYTES;
        assert!(super::validate_export_length(limit - 1).is_ok());
        assert!(super::validate_export_length(limit).is_ok());
        assert!(matches!(
            super::validate_export_length(limit + 1),
            Err(super::CommandError::TooLarge(_))
        ));
    }

    #[test]
    fn write_export_file_rejects_bad_paths_and_missing_directories() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            // Empty and NUL-containing paths are refused outright.
            assert!(write_export_file_inner(String::new(), b"x".to_vec(), None)
                .await
                .is_err());
            assert!(write_export_file_inner("out\0.html".into(), b"x".to_vec(), None)
                .await
                .is_err());

            // A write that fails (target dir doesn't exist) must not leave a
            // tmp file behind in a surprising place, and must error.
            let missing =
                std::env::temp_dir().join(format!("no-such-dir-{}", std::process::id()));
            let path = missing.join("out.html").to_string_lossy().to_string();
            assert!(write_export_file_inner(path, b"x".to_vec(), None).await.is_err());
        });
    }

    #[test]
    fn write_export_file_writes_empty_payload() {
        // Zero-byte exports (an empty DOCX edge case) must still produce the
        // file, not error — validation is about the PATH and the SIZE CAP,
        // not about demanding content.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let dir = std::env::temp_dir()
                .join(format!("paperling-export-empty-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("out.docx").to_string_lossy().to_string();
            write_export_file_inner(path.clone(), Vec::new(), None).await.unwrap();
            assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn rename_updates_casing_and_read_image_checks_extension() {
        tauri::async_runtime::block_on(async {
            let dir = std::env::temp_dir()
                .join(format!("paperling-rust-hardening-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();

            let lower = dir.join("case.md");
            std::fs::write(&lower, "casing").unwrap();
            let upper = rename_path_inner(lower.to_string_lossy().into_owned(), "Case.md".into())
                .await
                .unwrap();
            assert_eq!(
                std::path::Path::new(&upper)
                    .file_name()
                    .and_then(|n| n.to_str()),
                Some("Case.md")
            );
            assert_eq!(std::fs::read_to_string(&upper).unwrap(), "casing");
            // A case-insensitive lookup also finds an unchanged lowercase name.
            // Inspect the actual directory entry and check for abandoned staging files.
            let names: Vec<_> = std::fs::read_dir(&dir).unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect();
            assert_eq!(names, [std::ffi::OsString::from("Case.md")]);

            // Two files whose names differ only in case are two files on Linux.
            let other = dir.join("CASE.md");
            if !other.exists() {
                std::fs::write(&other, "other").unwrap();
                assert!(rename_path_inner(upper.clone(), "CASE.md".into()).await.is_err());
                assert_eq!(std::fs::read_to_string(&other).unwrap(), "other");
                assert_eq!(std::fs::read_to_string(&upper).unwrap(), "casing");
            }

            std::fs::write(dir.join("note.txt"), "secret").unwrap();
            std::fs::write(dir.join("pic.png"), [0x89, b'P', b'N', b'G']).unwrap();
            let base = dir.to_string_lossy().into_owned();
            assert!(read_image_file_inner(&base, "note.txt").await.is_err());
            assert_eq!(
                read_image_file_inner(&base, "pic.png").await.unwrap(),
                vec![0x89, b'P', b'N', b'G']
            );

            std::fs::remove_dir_all(&dir).ok();
        });
    }

    // This fixture needs a filesystem that accepts arbitrary non-UTF-8 names.
    #[cfg(target_os = "linux")]
    #[test]
    fn search_cannot_return_a_lossy_alias_of_another_note() {
        use std::os::unix::ffi::OsStringExt;
        let dir = encoding_test_dir("nonunicode");
        let invalid = std::ffi::OsString::from_vec(b"a\xff.md".to_vec());
        std::fs::write(dir.join(invalid), "needle").unwrap();
        std::fs::write(dir.join("a\u{fffd}.md"), "different note").unwrap();
        let (matches, partial) = super::search_scan(dir.clone(), "needle", true, false, &|| true);
        assert!(matches.is_empty() && partial);
        let (notes, partial) = super::workspace_scan(&dir).unwrap();
        assert!(partial);
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].name, "a\u{fffd}.md");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn partial_scans_never_look_like_definitive_misses() {
        let dir = encoding_test_dir("coverage");
        let child = dir.join("nested/one/two/three/four/five/six/seven/eight");
        std::fs::create_dir_all(&child).unwrap();
        std::fs::write(child.join("guide.md"), "no match").unwrap();
        let (files, partial) = super::workspace_scan(&dir).unwrap();
        assert!(files.is_empty() && partial);
        let big = std::fs::File::create(dir.join("large.md")).unwrap();
        big.set_len(super::SEARCH_MAX_FILE_BYTES + 1).unwrap();
        drop(big);
        let (matches, partial) = super::search_scan(dir.clone(), "needle", true, false, &|| true);
        assert!(matches.is_empty() && partial);
        let result = super::ScanResult::output(matches, partial, Some(true));
        assert_eq!(serde_json::to_value(result).unwrap(), serde_json::json!({"partial":true,"files":[]}));
        let legacy = super::ScanResult::<String>::output(vec![], true, None);
        assert_eq!(serde_json::to_value(legacy).unwrap(), serde_json::json!([]));
        let needle = super::literal_search("x", true).unwrap();
        let calls = std::cell::Cell::new(0);
        let found = super::scan_line(&"x".repeat(10_000), &needle, false, &|| {
            calls.set(calls.get() + 1);
            calls.get() == 1
        });
        assert_eq!(found, None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn list_workspace_notes_walks_nested_notes_and_skips_hidden() {
        let dir = std::env::temp_dir()
            .join(format!("paperling-ws-notes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Projects/Deep")).unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();

        std::fs::write(dir.join("Welcome.md"), "# Welcome").unwrap();
        std::fs::write(dir.join("Projects/Roadmap.markdown"), "# Roadmap").unwrap();
        std::fs::write(dir.join("Projects/Deep/notes.txt"), "text note").unwrap();
        std::fs::write(dir.join("Projects/pic.png"), [1u8, 2, 3]).unwrap();
        std::fs::write(dir.join(".git/secret.md"), "hidden").unwrap();
        std::fs::write(dir.join("node_modules/pkg/readme.md"), "ignored").unwrap();

        let entries = list_workspace_notes_inner(&dir).unwrap();
        let names: Vec<_> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["Projects/Deep/notes.txt", "Projects/Roadmap.markdown", "Welcome.md"]
        );
        assert!(entries.iter().all(|e| !e.is_dir));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn images_requires_a_real_directory_beside_the_document() {
        tauri::async_runtime::block_on(async {
            let root = encoding_test_dir("images");
            let child = root.join("images");
            std::fs::write(&child, "existing note").unwrap();
            assert!(super::image_directory(&root).await.is_err());
            assert_eq!(std::fs::read_to_string(&child).unwrap(), "existing note");
            std::fs::remove_file(&child).unwrap();
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&root, &child).unwrap();
                assert!(super::image_directory(&root).await.is_err());
                std::fs::remove_file(&child).unwrap();
            }
            let (left, right) = tokio::join!(super::image_directory(&root), super::image_directory(&root));
            assert_eq!(left.unwrap(), child.canonicalize().unwrap());
            assert_eq!(right.unwrap(), child.canonicalize().unwrap());
            std::fs::remove_dir_all(root).unwrap();
        });
    }

    #[test]
    fn import_dropped_image_copies_without_clobbering_and_rejects_bad_ext() {
        tauri::async_runtime::block_on(async {
            let dir = std::env::temp_dir()
                .join(format!("paperling-drop-img-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("note_dir")).unwrap();
            let note = dir.join("note_dir/note.md");
            std::fs::write(&note, "# Note").unwrap();

            let src_clean = dir.join("my photo (1).png");
            let bytes = vec![0x89u8, b'P', b'N', b'G', 0x0D, 0x0A];
            std::fs::write(&src_clean, &bytes).unwrap();

            let note_s = note.to_string_lossy().into_owned();
            let src_s = src_clean.to_string_lossy().into_owned();
            let first = import_dropped_image_inner(&note_s, &src_s).await.unwrap();
            let second = import_dropped_image_inner(&note_s, &src_s).await.unwrap();
            assert_eq!(first, "./images/my-photo-1.png");
            assert_eq!(second, "./images/my-photo-1-1.png");
            assert_eq!(std::fs::read(dir.join("note_dir/images/my-photo-1.png")).unwrap(), bytes);
            assert_eq!(std::fs::read(dir.join("note_dir/images/my-photo-1-1.png")).unwrap(), bytes);

            let exe = dir.join("bad.exe");
            std::fs::write(&exe, b"MZ").unwrap();
            assert!(import_dropped_image_inner(&note_s, &exe.to_string_lossy()).await.is_err());

            std::fs::remove_dir_all(&dir).ok();
        });
    }
}
