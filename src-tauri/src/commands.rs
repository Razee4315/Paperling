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
const ALLOWED_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"];

/// Error type for file operation commands
#[derive(Debug, Error)]
pub enum CommandError {
    #[error("File not found: {0}")]
    FileNotFound(String),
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
}

/// Line-ending convention of a file.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Eol {
    Lf,
    Crlf,
}

/// Detect a file's dominant line ending by reading just its first chunk and
/// inspecting the first newline. `\r\n` → Crlf, a bare `\n` → Lf, and a file with
/// no newline at all (or that can't be read) falls back to Lf. Cheap: we never
/// read more than the first 64 KB regardless of file size. EOL-01.
async fn detect_file_eol(path: &str) -> Eol {
    use tokio::io::AsyncReadExt;
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return Eol::Lf,
    };
    let mut buf = vec![0u8; 64 * 1024];
    let n = match file.read(&mut buf).await {
        Ok(n) => n,
        Err(_) => return Eol::Lf,
    };
    if first_newline_is_crlf(&buf[..n]) {
        Eol::Crlf
    } else {
        Eol::Lf
    }
}

/// A file's encoding as stored on disk, for a save whose caller never read it.
/// A file that won't decode was not readable as text anyway, so it stays plain
/// UTF-8, which is what every save did before encodings were tracked. ENC-03.
async fn detect_file_encoding(path: &str) -> TextEncoding {
    if tokio::fs::metadata(path)
        .await
        .is_ok_and(|meta| meta.len() > MAX_TEXT_FILE_BYTES)
    {
        return TextEncoding::Utf8;
    }
    match tokio::fs::read(path).await {
        Ok(bytes) => decode_text(bytes).map_or(TextEncoding::Utf8, |(_, encoding)| encoding),
        Err(_) => TextEncoding::Utf8,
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
async fn create_temp(path: &str, tag: &str) -> Result<(String, tokio::fs::File), CommandError> {
    let mut tries = 0;
    loop {
        let tmp = unique_temp_path(path, tag);
        match tokio::fs::OpenOptions::new().write(true).create_new(true).open(&tmp).await {
            Ok(file) => return Ok((tmp, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && tries < 100 => tries += 1,
            Err(e) => return Err(CommandError::WriteError(e.to_string())),
        }
    }
}

/// The file a save should actually replace. If `path` is a symlink, the
/// atomic temp+rename would replace the LINK with a regular file (breaking
/// dotfile/stow setups and notes linked into several folders), so the write
/// goes to the link's target instead. A dangling link falls back to `path`.
/// SAVE-04.
async fn resolve_save_target(path: &str) -> String {
    match tokio::fs::symlink_metadata(path).await {
        Ok(meta) if meta.file_type().is_symlink() => match tokio::fs::canonicalize(path).await {
            Ok(real) => real.to_string_lossy().into_owned(),
            Err(_) => path.to_string(),
        },
        _ => path.to_string(),
    }
}

/// Carry the replaced file's permissions over to the temp file before the
/// rename, so a 0600 note doesn't come back 0644 after a save. Unix only: on
/// Windows the only "permission" is read-only, and a read-only temp file
/// couldn't be cleaned up if the rename failed. SAVE-04.
#[cfg(unix)]
async fn copy_permissions(from: &str, to: &str) {
    if let Ok(meta) = tokio::fs::metadata(from).await {
        let _ = tokio::fs::set_permissions(to, meta.permissions()).await;
    }
}

#[cfg(not(unix))]
async fn copy_permissions(_from: &str, _to: &str) {}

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
    let resolved = if path.exists() {
        std::fs::canonicalize(path)
    } else {
        let parent = path.parent().ok_or("Invalid path")?;
        let name = path.file_name().ok_or("Invalid path")?;
        std::fs::canonicalize(parent).map(|p| p.join(name))
    }
    .map_err(|e| e.to_string())?;

    for root in [app.path().app_data_dir(), app.path().app_cache_dir()] {
        let root = root.map_err(|e| e.to_string())?;
        if let Ok(canon_root) = std::fs::canonicalize(&root) {
            if resolved.starts_with(&canon_root) {
                return Ok(resolved);
            }
        }
    }
    Err("Path is outside the app's private storage".to_string())
}

/// Upper bound on a single export write. An HTML export with embedded images
/// or an image-heavy DOCX can legitimately reach tens of MB, so this is set
/// well above the document limit — it only exists so a future bug can't turn
/// the export path into an unbounded disk fill.
const MAX_EXPORT_BYTES: u64 = 512 * 1024 * 1024;

/// Write export output (standalone HTML text, or DOCX/PDF bytes) to the exact
/// path the user picked in a save dialog. This command replaces the webview's
/// blanket `fs:scope **` write grant (issue #91, item 1): the capability file
/// now grants the fs plugin NOTHING, so a compromised renderer cannot read,
/// enumerate, rename, or delete files — the only export surface left is this
/// one create-or-overwrite write of dialog-chosen paths.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn write_export_file(
    app: tauri::AppHandle,
    path: String,
    data: Vec<u8>,
) -> Result<(), CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path))
        .map_err(CommandError::WriteError)?;
    write_export_file_inner(path, data).await
}

/// The write_export_file body, app-handle-free so the unit tests can drive it
/// without a Tauri harness.
async fn write_export_file_inner(path: String, data: Vec<u8>) -> Result<(), CommandError> {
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
    if data.len() as u64 > MAX_EXPORT_BYTES {
        return Err(CommandError::TooLarge(format!(
            "Export is {} MB; maximum is {} MB",
            data.len() / (1024 * 1024),
            MAX_EXPORT_BYTES / (1024 * 1024),
        )));
    }

    let path = resolve_save_target(&path).await;
    #[cfg(unix)]
    let target_exists = PathBuf::from(&path).exists();

    // Atomic write, same scheme as `save_file`: temp file in the target's
    // directory (so the rename never crosses a filesystem boundary), fsync
    // before the rename, no temp left behind on failure. A crash mid-export
    // can leave a `.paperling-export-tmp` file, never a truncated export.
    let (tmp, mut f) = create_temp(&path, "paperling-export-tmp").await?;
    {
        use tokio::io::AsyncWriteExt;
        if let Err(e) = f.write_all(&data).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(CommandError::WriteError(e.to_string()));
        }
        if let Err(e) = f.sync_all().await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(CommandError::WriteError(e.to_string()));
        }
    }
    drop(f);
    #[cfg(unix)]
    if target_exists {
        copy_permissions(&path, &tmp).await;
    }
    if let Err(e) = tokio::fs::rename(&tmp, &path).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(CommandError::WriteError(e.to_string()));
    }
    Ok(())
}

/// Read a markdown file from disk. Mobile builds first confine `path` to the
/// app's private storage (SECURITY-02); desktop accepts any path (by design).
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn read_file(app: tauri::AppHandle, path: String) -> Result<FileData, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path)).map_err(CommandError::ReadError)?;
    read_file_inner(path).await
}

/// The read_file body, app-handle-free so the unit tests can drive it without
/// a Tauri harness.
async fn read_file_inner(path: String) -> Result<FileData, CommandError> {
    let file_path = PathBuf::from(&path);

    if !file_path.exists() {
        return Err(CommandError::FileNotFound(path));
    }

    // Stat first so we can refuse oversized files before pulling them into
    // memory. Without this, opening a multi-GB log accidentally renamed `.md`
    // would freeze the UI thread for tens of seconds.
    let metadata = tokio::fs::metadata(&file_path)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;

    // A device or pipe behind a harmless name has no size and never ends.
    if !metadata.is_file() {
        return Err(CommandError::ReadError("not a regular file".into()));
    }

    if metadata.len() > MAX_TEXT_FILE_BYTES {
        return Err(CommandError::TooLarge(format!(
            "File is {} MB; maximum is {} MB",
            metadata.len() / (1024 * 1024),
            MAX_TEXT_FILE_BYTES / (1024 * 1024),
        )));
    }

    let bytes = tokio::fs::read(&file_path)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;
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
    })
}

/// Save content to a file. Returns the new last-modified time (ms since epoch)
/// so the frontend can track external changes without a second stat call.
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
) -> Result<u64, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path))
        .map_err(CommandError::WriteError)?;
    save_file_inner(path, content, encoding).await
}

/// The exact bytes a save writes for `path`: its line endings and encoding kept,
/// refused when a character doesn't fit or the document is too large.
async fn document_bytes(
    path: &str,
    content: String,
    encoding: Option<TextEncoding>,
    file_exists: bool,
) -> Result<Vec<u8>, CommandError> {
    let content = if file_exists {
        apply_eol(&content, detect_file_eol(path).await)
    } else {
        content
    };

    let encoding = match encoding {
        Some(encoding) => encoding,
        None if file_exists => detect_file_encoding(path).await,
        None => TextEncoding::Utf8,
    };
    // Encode before touching the disk: a character the encoding can't store
    // stops the save here with the file exactly as it was. ENC-04.
    let bytes = encode_text(content, encoding)
        .map_err(|c| CommandError::Unrepresentable(encoding.name(), c as u32))?;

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
    Ok(bytes)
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
) -> Result<Option<Vec<u8>>, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path))
        .map_err(CommandError::WriteError)?;
    let file_exists = PathBuf::from(&path).exists();
    let bytes = document_bytes(&path, content.clone(), encoding, file_exists).await?;
    Ok((bytes != content.as_bytes()).then_some(bytes))
}

/// The save_file body, app-handle-free so the unit tests can drive it without
/// a Tauri harness.
async fn save_file_inner(
    path: String,
    content: String,
    encoding: Option<TextEncoding>,
) -> Result<u64, CommandError> {
    // Write through a symlink to its target instead of replacing the link.
    // SAVE-04.
    let path = resolve_save_target(&path).await;

    // Preserve the on-disk file's line ending. The editor hands us `\n`-only
    // content; if the existing file uses CRLF we write CRLF back, so opening and
    // saving a Windows file doesn't rewrite every line and produce a noisy diff.
    // A brand-new file (save-as / new note) has no existing EOL, so we keep the
    // editor's LF. EOL-01.
    let file_exists = PathBuf::from(&path).exists();
    // A rename needs permission on the FOLDER, not on the file, so on Linux and
    // macOS a file its owner had made read-only was replaced all the same, by
    // autosave without a word. Windows does refuse, with a bare "Access is
    // denied". Say it here, before anything is written. SAVE-09.
    if file_exists
        && tokio::fs::metadata(&path)
            .await
            .is_ok_and(|meta| meta.permissions().readonly())
    {
        return Err(CommandError::WriteError("the file is read-only".into()));
    }
    let bytes = document_bytes(&path, content, encoding, file_exists).await?;

    // Same directory as the target so the rename never crosses a filesystem
    // boundary (cross-device renames aren't atomic and can fail outright).
    let (tmp, mut f) = create_temp(&path, "paperling-tmp").await?;

    // Write, then fsync BEFORE the rename. Without the sync, a crash right after
    // the rename can leave the (renamed) file present but empty/partial on disk,
    // because the directory entry can reach disk before the data does. An editor
    // whose whole job is not losing words should pay this cost. SAVE-02.
    {
        use tokio::io::AsyncWriteExt;
        if let Err(e) = f.write_all(&bytes).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(CommandError::WriteError(e.to_string()));
        }
        if let Err(e) = f.sync_all().await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(CommandError::WriteError(e.to_string()));
        }
    }
    drop(f);
    if file_exists {
        copy_permissions(&path, &tmp).await;
    }

    if let Err(e) = tokio::fs::rename(&tmp, &path).await {
        // Don't leave the temp file behind on failure.
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(CommandError::WriteError(e.to_string()));
    }

    let metadata = tokio::fs::metadata(&path)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;
    Ok(mtime_ms(&metadata))
}

/// Get just the file info without content (for status bar). Mobile builds
/// confine `path` to the app's private storage (SECURITY-02).
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn get_file_info(app: tauri::AppHandle, path: String) -> Result<FileInfo, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path))
        .map_err(CommandError::ReadError)?;

    let file_path = PathBuf::from(&path);

    if !file_path.exists() {
        return Err(CommandError::FileNotFound(path));
    }

    let metadata = tokio::fs::metadata(&file_path)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;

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
    ensure_mobile_path_allowed(&app, std::path::Path::new(&directory))
        .map_err(CommandError::ReadError)?;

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

        let entry_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|s| s.to_string())
            .unwrap_or_default();

        // Skip hidden files and directories (starting with a dot)
        if entry_name.starts_with('.') {
            continue;
        }

        if path.is_dir() {
            // Add directories
            entries.push(FileEntry {
                name: entry_name,
                path: path.to_string_lossy().to_string(),
                is_dir: true,
            });
        } else if path.is_file() {
            // Notes only: markdown plus the plain-text files the app opens.
            if is_note_file(&path) {
                entries.push(FileEntry {
                    name: entry_name,
                    path: path.to_string_lossy().to_string(),
                    is_dir: false,
                });
            }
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

/// Walk a workspace folder recursively for openable notes so Quick Switcher and
/// workspace wikilinks work across subfolders (NAV-05 / WIKI-02). Hidden dirs,
/// dependency caches, and symlinks are skipped, and depth/count are bounded.
fn list_workspace_notes_inner(root: &std::path::Path) -> Result<Vec<FileEntry>, CommandError> {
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
            break;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            if entries.len() >= MAX_NOTES {
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            if ft.is_dir() {
                if depth < MAX_DEPTH {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            if ft.is_file() && is_note_file(&path) {
                let Ok(rel) = path.strip_prefix(root) else {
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
    Ok(entries)
}

/// Recursive note listing for Quick Switcher and workspace wikilink lookup.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(unused_variables))]
#[tauri::command]
pub async fn list_workspace_notes(
    app: tauri::AppHandle,
    root: String,
) -> Result<Vec<FileEntry>, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&root))
        .map_err(CommandError::ReadError)?;

    tokio::task::spawn_blocking(move || list_workspace_notes_inner(std::path::Path::new(&root)))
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
    ensure_mobile_path_allowed(&app, std::path::Path::new(&parent)).map_err(CommandError::WriteError)?;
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
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path)).map_err(CommandError::WriteError)?;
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
    // Two-step temp swap when only casing changes so case-insensitive filesystems
    // (Windows NTFS, macOS APFS) reliably update the directory entry casing. RUST-01.
    let case_only = same_entry && source.file_name() != Some(std::ffi::OsStr::new(&new_name));
    if case_only {
        let stage = PathBuf::from(unique_temp_path(&path, "paperling-rename-tmp"));
        tokio::fs::rename(&source, &stage)
            .await
            .map_err(|e| CommandError::WriteError(e.to_string()))?;
        // With the source out of the way, whatever still answers to the new name is
        // another file: Linux keeps Note.md and note.md apart. FILES-12.
        if tokio::fs::symlink_metadata(&target).await.is_ok() {
            let _ = tokio::fs::rename(&stage, &source).await;
            return Err(CommandError::WriteError(format!("\"{}\" already exists", new_name)));
        }
        if let Err(e) = tokio::fs::rename(&stage, &target).await {
            let _ = tokio::fs::rename(&stage, &source).await;
            return Err(CommandError::WriteError(e.to_string()));
        }
    } else {
        tokio::fs::rename(&source, &target)
            .await
            .map_err(|e| CommandError::WriteError(e.to_string()))?;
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
    ensure_mobile_path_allowed(&app, std::path::Path::new(&path)).map_err(CommandError::WriteError)?;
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
    tokio::fs::rename(&source, &target)
        .await
        .map_err(|e| CommandError::WriteError(e.to_string()))?;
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
        ensure_mobile_path_allowed(&app, std::path::Path::new(&trashed)).map_err(CommandError::WriteError)?;
        ensure_mobile_path_allowed(&app, std::path::Path::new(&original)).map_err(CommandError::WriteError)?;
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
    tokio::fs::rename(&source, &target)
        .await
        .map_err(|e| CommandError::WriteError(e.to_string()))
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
) -> Result<Vec<FileSearchResult>, CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure_mobile_path_allowed(&app, std::path::Path::new(&directory))
        .map_err(CommandError::ReadError)?;
    // Counted before anything waits, so a slow older request can't end this one.
    let latest = Latest::begin(&SEARCHES);

    // Only a blank query is refused. Spaces around a word are part of what was
    // asked for, and "Replace all" works from these results. GS-07.
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let q = query;
    let root = PathBuf::from(&directory);
    if !root.is_dir() {
        return Err(CommandError::FileNotFound(directory));
    }

    // The walk is blocking I/O; keep it off the async runtime's worker threads.
    let whole_word = whole_word.unwrap_or(false);
    tokio::task::spawn_blocking(move || Ok(search_markdown_tree(root, &q, case_sensitive, whole_word, &|| latest.is_current())))
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?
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
    ensure_mobile_path_allowed(&app, std::path::Path::new(&directory))
        .map_err(CommandError::ReadError)?;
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

/// Synchronous, bounded recursive search used by `search_files`. Pulled out so
/// it can be unit-tested without a Tauri/async harness. `query` is assumed
/// not blank.
/// Does `haystack` contain `needle` as a whole word (not inside a longer run
/// of letters/digits/underscores)? Both are already case-folded the same way.
fn contains_whole_word(haystack: &str, needle: &str) -> bool {
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    haystack.match_indices(needle).any(|(i, m)| {
        let before = haystack[..i].chars().next_back();
        let after = haystack[i + m.len()..].chars().next();
        !before.is_some_and(is_word) && !after.is_some_and(is_word)
    })
}

/// A note's text for search and backlinks, decoded the way `read_file` decodes
/// it, so a note that opens is also a note that can be found. ENC-02.
fn read_note_text(path: &std::path::Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    decode_text(bytes).ok().map(|(text, _)| text)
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

fn search_markdown_tree(
    root: PathBuf,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    is_current: &dyn Fn() -> bool,
) -> Vec<FileSearchResult> {
    let needle = if case_sensitive {
        query.to_string()
    } else {
        query.to_lowercase()
    };
    let mut results: Vec<FileSearchResult> = Vec::new();
    let mut files_scanned = 0usize;
    let mut stack = vec![root];

    while let Some(dir) = stack.pop() {
        if results.len() >= SEARCH_MAX_RESULTS || files_scanned >= SEARCH_MAX_FILES || !is_current() {
            break;
        }
        let read_dir = match std::fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue, // unreadable dir — skip, don't fail the whole search
        };
        for entry in read_dir.flatten() {
            let path = entry.path();
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if file_type.is_symlink() {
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
                break;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.len() > SEARCH_MAX_FILE_BYTES {
                    continue;
                }
            }
            let Some(content) = read_note_text(&path) else {
                continue; // binary — skip
            };
            let mut matches = Vec::new();
            for (i, line) in content.lines().enumerate() {
                let haystack = if case_sensitive {
                    line.to_string()
                } else {
                    line.to_lowercase()
                };
                let hit = if whole_word {
                    contains_whole_word(&haystack, &needle)
                } else {
                    haystack.contains(&needle)
                };
                if hit {
                    let trimmed = line.trim();
                    // Char-boundary-safe truncation (byte slicing could panic on
                    // multibyte UTF-8).
                    let text = if trimmed.chars().count() > SEARCH_SNIPPET_CHARS {
                        let mut s: String = trimmed.chars().take(SEARCH_SNIPPET_CHARS).collect();
                        s.push('…');
                        s
                    } else {
                        trimmed.to_string()
                    };
                    matches.push(SearchMatch {
                        line: (i + 1) as u32,
                        text,
                    });
                    if matches.len() >= SEARCH_MAX_MATCHES_PER_FILE {
                        break;
                    }
                }
            }
            if !matches.is_empty() {
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default()
                    .to_string();
                results.push(FileSearchResult {
                    path: path.to_string_lossy().to_string(),
                    name,
                    matches,
                });
                if results.len() >= SEARCH_MAX_RESULTS {
                    break;
                }
            }
        }
    }

    results.sort_by_key(|r| r.name.to_lowercase());
    results
}

/// Bounded recursive backlink scan. This deliberately shares the same caps and
/// ignored-directory rules as global search so opening the panel cannot turn a
/// large workspace into an unbounded read.
fn find_backlinks_in_tree(root: PathBuf, target: PathBuf, is_current: &dyn Fn() -> bool) -> Vec<FileSearchResult> {
    let target_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let target_stem = target
        .file_stem()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let target_parent = target.parent().map(PathBuf::from);

    let mut results = Vec::new();
    let mut files_scanned = 0usize;
    let mut stack = vec![root];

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
            if file_type.is_symlink() {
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
            let is_markdown = path
                .extension()
                .and_then(|extension| extension.to_str())
                .map(|extension| {
                    extension.eq_ignore_ascii_case("md")
                        || extension.eq_ignore_ascii_case("markdown")
                })
                .unwrap_or(false);
            if !is_markdown || path == target {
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
            let Some(content) = read_note_text(&path) else {
                continue;
            };

            let mut matches = Vec::new();
            for (index, line) in content.lines().enumerate() {
                if line_links_to_target(
                    line,
                    &path,
                    &target,
                    target_parent.as_deref(),
                    &target_name,
                    &target_stem,
                ) {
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
                        line: (index + 1) as u32,
                        text,
                    });
                    if matches.len() >= SEARCH_MAX_MATCHES_PER_FILE {
                        break;
                    }
                }
            }
            if !matches.is_empty() {
                results.push(FileSearchResult {
                    name: path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or_default()
                        .to_string(),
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

fn line_links_to_target(
    line: &str,
    source: &std::path::Path,
    target: &std::path::Path,
    target_parent: Option<&std::path::Path>,
    target_name: &str,
    target_stem: &str,
) -> bool {
    // Wikilinks resolve beside their source file in Paperling. Support aliases
    // and heading fragments while avoiding prefix matches such as [[Notebook]].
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
        let normalized = raw_target.to_ascii_lowercase();
        if !raw_target.contains('/')
            && !raw_target.contains('\\')
            && source.parent() == target_parent
            && (normalized == target_name || normalized == target_stem)
        {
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
            let is_markdown = std::path::Path::new(destination)
                .extension()
                .and_then(|extension| extension.to_str())
                .map(|extension| {
                    extension.eq_ignore_ascii_case("md")
                        || extension.eq_ignore_ascii_case("markdown")
                })
                .unwrap_or(false);
            // A network path is never looked up: only drawing the list would make
            // Windows call that computer, and sign in to it. LINK-09.
            let on_network = destination.starts_with(['/', '\\']) && destination[1..].starts_with(['/', '\\']);
            if is_markdown && !on_network && !destination.contains("://") {
                if let Some(parent) = source.parent() {
                    if let Ok(resolved) = std::fs::canonicalize(parent.join(destination)) {
                        if resolved == target {
                            return true;
                        }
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
    if trimmed.contains('/') || trimmed.contains('\\') {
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
            "Image filename must end in .png/.jpg/.jpeg/.gif/.webp/.bmp/.svg".to_string(),
        )),
    }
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
    ensure_mobile_path_allowed(&app, std::path::Path::new(&md_file_path))
        .map_err(CommandError::WriteError)?;
    let md_path = PathBuf::from(&md_file_path);

    // Get the directory containing the markdown file
    let parent_dir = md_path
        .parent()
        .ok_or_else(|| CommandError::WriteError("Cannot determine parent directory".to_string()))?;

    // Create images subdirectory
    let images_dir = parent_dir.join("images");
    if !images_dir.exists() {
        tokio::fs::create_dir_all(&images_dir).await.map_err(|e| {
            CommandError::WriteError(format!("Failed to create images directory: {}", e))
        })?;
    }

    // Full path for the image (basename only, no traversal possible).
    let image_path = images_dir.join(&safe_name);

    // Atomic write via sibling temp file + sync + rename. RUST-04.
    write_image_atomically(&image_path, &image_data).await?;

    // Return relative path for markdown (./images/filename.png)
    Ok(format!("./images/{}", safe_name))
}

async fn write_image_atomically(
    image_path: &std::path::Path,
    image_data: &[u8],
) -> Result<(), CommandError> {
    let (tmp, mut f) = create_temp(&image_path.to_string_lossy(), "paperling-img-tmp").await?;
    {
        use tokio::io::AsyncWriteExt;
        if let Err(e) = f.write_all(image_data).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(CommandError::WriteError(format!(
                "Failed to write image: {e}"
            )));
        }
        if let Err(e) = f.sync_all().await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(CommandError::WriteError(format!(
                "Failed to write image: {e}"
            )));
        }
    }
    drop(f);
    if let Err(e) = tokio::fs::rename(&tmp, image_path).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(CommandError::WriteError(format!(
            "Failed to write image: {e}"
        )));
    }
    Ok(())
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

    let image_data = tokio::fs::read(src_path)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))?;
    if image_data.len() > MAX_IMAGE_BYTES {
        return Err(CommandError::TooLarge(format!(
            "Image is {} MB; maximum is {} MB",
            image_data.len() / (1024 * 1024),
            MAX_IMAGE_BYTES / (1024 * 1024),
        )));
    }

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
    let images_dir = parent_dir.join("images");
    if !images_dir.exists() {
        tokio::fs::create_dir_all(&images_dir).await.map_err(|e| {
            CommandError::WriteError(format!("Failed to create images directory: {e}"))
        })?;
    }

    let mut chosen = None;
    for idx in 0..=1000usize {
        let candidate = if idx == 0 {
            format!("{clean_stem}.{ext}")
        } else {
            format!("{clean_stem}-{idx}.{ext}")
        };
        let safe = sanitize_image_name(&candidate)?;
        if !images_dir.join(&safe).exists() {
            chosen = Some(safe);
            break;
        }
    }
    let safe_name = chosen.ok_or_else(|| {
        CommandError::WriteError("Too many identically named images in ./images".to_string())
    })?;
    let image_path = images_dir.join(&safe_name);
    write_image_atomically(&image_path, &image_data).await?;
    Ok(format!("./images/{safe_name}"))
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
        ensure_mobile_path_allowed(&app, std::path::Path::new(&md_file_path))
            .map_err(CommandError::WriteError)?;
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

    tokio::fs::read(&canon_full)
        .await
        .map_err(|e| CommandError::ReadError(e.to_string()))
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

/// Part of taking over the settings of the website version, whose server address
/// comes along: its key belongs to that address, and one that an earlier store
/// copy left behind does not. False when it has to be tried again; by then the
/// user may have entered a key here (`fresh` false), and that one stays.
#[cfg(target_os = "windows")]
pub fn copy_ai_key_to_store_copy(fresh: bool) -> bool {
    let entry = |service: &str| keyring::Entry::new(service, AI_KEY_ACCOUNT);
    let copy = || -> Result<(), keyring::Error> {
        let own = entry(ai_key_service())?;
        if !fresh && !matches!(own.get_password(), Err(keyring::Error::NoEntry)) {
            return Ok(());
        }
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
    }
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
    // Atomic write (SAVE-02 discipline): a kill mid-write must never leave a
    // truncated secret file — temp + rename keeps the previous key readable.
    let tmp = PathBuf::from(unique_temp_path(&path.to_string_lossy(), "paperling-tmp"));
    let write_res = (|| -> std::io::Result<()> {
        use std::io::Write as _;
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            f.write_all(key.as_bytes())?;
            f.sync_all()?;
        }
        #[cfg(not(unix))]
        {
            std::fs::write(&tmp, &key)?;
        }
        std::fs::rename(&tmp, &path)
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

// ===== "Open with" handoff (Android intent → frontend) =====
//
// The Kotlin side (CI patch: scripts/patch-android-open-with.mjs) copies a
// file opened from another app into the app cache and writes incoming.json
// there. The frontend pulls it once through this command — the marker is
// deleted on read, mirroring get_cli_file's take semantics so a webview
// reload doesn't re-open the same file.

/// The pending intent-opened file handed over by the Android side.
/// Deserialize: the command also parses the incoming.json marker into it.
#[derive(Debug, Serialize, Deserialize)]
pub struct IncomingFile {
    pub path: String,
    pub name: String,
}

#[tauri::command]
pub async fn get_incoming_file(app: tauri::AppHandle) -> Result<Option<IncomingFile>, String> {
    use tauri::Manager;
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Could not resolve the cache dir: {e}"))?;
    let marker = cache.join("incoming.json");
    if !marker.exists() {
        return Ok(None);
    }
    let raw = tokio::fs::read_to_string(&marker)
        .await
        .map_err(|e| format!("Could not read the handoff marker: {e}"))?;
    // Take semantics: delete the marker before parsing so a malformed file
    // can't wedge every future launch into the same error.
    let _ = tokio::fs::remove_file(&marker).await;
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
- Open **Files** in the bottom bar to browse, or **New** to create a note
- Use the **menu (top left)** for save, find, export and more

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
    let created = !dir.exists();
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("Could not create notes folder: {e}"))?;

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
        if !welcome.exists() {
            tokio::fs::write(&welcome, NOTES_WELCOME_MD)
                .await
                .map_err(|e| format!("Could not write the welcome note: {e}"))?;
        }
    }

    Ok(NotesDir {
        path: dir.to_string_lossy().into_owned(),
        created,
    })
}

// ===== Leave the app (mobile close flow) =====
//
// The unsaved-changes dialog's "discard / save and close" outcomes have no
// window to destroy on a phone: window controls are OS chrome there and the
// window capability is intentionally absent from mobile.json, so the frontend
// needs one guaranteed way out once the user has made an explicit choice
// (buffers were either saved or consciously abandoned). Desktop destroys the
// window instead and never calls this; the command is defined (and
// registered) cross-platform because the handler list is shared.

/// Terminate the process. Only the mobile shell invokes it.
#[tauri::command]
pub fn exit_app() {
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::{
        apply_eol, contains_whole_word, create_folder_inner, create_temp, find_backlinks_in_tree,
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
            let dir = encoding_test_dir("read-only");
            let path = dir.join("locked.md");
            std::fs::write(&path, "keep me").unwrap();
            let writable = std::fs::metadata(&path).unwrap().permissions();
            let mut locked = writable.clone();
            locked.set_readonly(true);
            std::fs::set_permissions(&path, locked).unwrap();

            let error = save_file_inner(path.to_string_lossy().into_owned(), "new".into(), None)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("read-only"), "{error}");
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
        for bad in ["", ".", "..", "a/b", "a\\b", "c:x", "x?", "trail."] {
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
        let b = results.iter().find(|r| r.name == "b.md").unwrap();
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
            let (tmp, file) = create_temp(&note, "t").await.unwrap();
            drop(file);
            assert!(!planted.contains(&tmp));
            assert!(planted.iter().all(|path| std::fs::read_to_string(path).unwrap() == "mine"));
            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn a_superseded_search_stops() {
        let dir = std::env::temp_dir().join(format!("paperling-stop-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.md"), "world").unwrap();
        assert!(search_markdown_tree(dir.clone(), "world", false, false, &|| false).is_empty());
        std::fs::remove_dir_all(&dir).ok();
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

        let results = find_backlinks_in_tree(
            std::fs::canonicalize(&dir).unwrap(),
            std::fs::canonicalize(&target).unwrap(),
            &|| true,
        );

        assert_eq!(results.len(), 2);
        let wiki = results
            .iter()
            .find(|result| result.name == "wiki.md")
            .unwrap();
        assert_eq!(wiki.matches.len(), 2);
        let relative = results
            .iter()
            .find(|result| result.name == "relative.md")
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
            let damaged = dir.join("damaged.md").to_string_lossy().into_owned();
            std::fs::write(&damaged, [0xFF, 0xFE, b'H', 0, b'i']).unwrap();
            let err = read_file_inner(damaged).await.unwrap_err().to_string();
            assert!(err.contains("damaged"), "{err}");

            let binary = dir.join("binary.md").to_string_lossy().into_owned();
            std::fs::write(&binary, b"\x89PNG\0\0").unwrap();
            let err = read_file_inner(binary).await.unwrap_err().to_string();
            assert!(err.contains("binary"), "{err}");

            std::fs::remove_dir_all(&dir).ok();
        });
    }

    #[test]
    fn the_size_limit_applies_to_the_encoded_bytes() {
        tauri::async_runtime::block_on(async {
            let dir = encoding_test_dir("size");
            let path = dir.join("big.md").to_string_lossy().into_owned();
            // 30 MB of ASCII fits as UTF-8 but is 60 MB as UTF-16, which
            // `read_file` would refuse to load back.
            let text = "a".repeat(30 * 1024 * 1024);
            let result = save_file_inner(path.clone(), text, Some(TextEncoding::Utf16Le)).await;
            assert!(result.unwrap_err().to_string().contains("too large"));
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
        for ext in &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"] {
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

            write_export_file_inner(path.clone(), b"<html>hi</html>".to_vec())
                .await
                .unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), b"<html>hi</html>");

            // Overwrite must replace the existing file (rename-over semantics).
            write_export_file_inner(path.clone(), b"v2".to_vec())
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
    fn write_export_file_rejects_bad_paths_and_oversize() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            // Empty and NUL-containing paths are refused outright.
            assert!(write_export_file_inner(String::new(), b"x".to_vec())
                .await
                .is_err());
            assert!(write_export_file_inner("out\0.html".into(), b"x".to_vec())
                .await
                .is_err());

            // A write that fails (target dir doesn't exist) must not leave a
            // tmp file behind in a surprising place, and must error.
            let missing =
                std::env::temp_dir().join(format!("no-such-dir-{}", std::process::id()));
            let path = missing.join("out.html").to_string_lossy().to_string();
            assert!(write_export_file_inner(path, b"x".to_vec()).await.is_err());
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
            write_export_file_inner(path.clone(), Vec::new()).await.unwrap();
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
