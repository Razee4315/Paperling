//! Silent "Save as PDF" export.
//!
//! The previous PDF export drove the webview's print pipeline (`window.print()`),
//! which pops the OS print dialog — the user then has to pick "Save as PDF" and a
//! location inside that dialog. People expect "Export → PDF" to behave like
//! "Export → HTML": ask once where to save, then write the file.
//!
//! On Windows we render the export HTML in a hidden WebView2 and call its native
//! `PrintToPdf`, which writes a vector PDF straight to a path with no dialog (and
//! keeps selectable text, real Unicode and working links). macOS does the same
//! dance with WKWebView: an `NSPrintOperation` whose job disposition is "save to
//! URL" writes a paginated vector PDF with no panels. WKWebView has no JS
//! `window.print()` at all — wry only shims it for WebView2 — so the frontend's
//! iframe print fallback silently did nothing on macOS (#96). Linux keeps the
//! in-webview print flow, which WebKitGTK does implement, so this command is a
//! stub there.

#[cfg(any(target_os = "windows", target_os = "macos"))]
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(any(target_os = "windows", target_os = "macos"))]
static EXPORT_SEQ: AtomicU64 = AtomicU64::new(0);

#[cfg(any(target_os = "windows", target_os = "macos"))]
const MAX_PDF_HTML_BYTES: usize = 512 * 1024 * 1024;

#[cfg(any(target_os = "windows", target_os = "macos"))]
#[tauri::command]
pub async fn export_pdf(
    app: tauri::AppHandle,
    html: String,
    path: String,
    expected_revision: Option<String>,
) -> Result<(), String> {
    use std::sync::Mutex;
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    use tokio::{sync::oneshot, time::timeout};

    if html.len() > MAX_PDF_HTML_BYTES {
        return Err("Document HTML is too large for PDF export".into());
    }

    let seq = EXPORT_SEQ.fetch_add(1, Ordering::Relaxed);

    // The native print engines render whatever the webview currently shows, so
    // we need an isolated webview displaying ONLY the export document — not the
    // editor UI. A data: URL would blow past WebView2's ~2 MB navigation cap
    // once images are inlined as base64, so stage the HTML in a temp file and
    // load that instead (macOS follows the same route for symmetry).
    //
    // Claim a private, new file. The export webview has no IPC capabilities.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = if expected_revision.is_some() {
        crate::commands::resolve_save_target(&path)
            .await
            .map_err(|e| e.to_string())?
    } else {
        path
    };
    let stage = PdfStage::new(std::path::Path::new(&path), seq, nanos)
        .map_err(|e| format!("Failed to stage PDF: {e}"))?;
    let target = stage
        .path
        .to_str()
        .ok_or("Invalid PDF staging path")?
        .to_owned();
    // A cancelled writer still owns cleanup. Keep blocking disk I/O off the
    // async runtime even for a large export with embedded images.
    let temp = crate::store::temp_dir().join(format!("paperling-export-{nanos}-{seq}"));
    let temp = crate::commands::stage_bytes(
        temp.to_str().ok_or("Invalid HTML staging path")?,
        "html",
        html.into_bytes(),
    )
    .await
    .map_err(|e| format!("Failed to stage export HTML: {e}"))?;
    let url = tauri::Url::from_file_path(temp.path())
        .map_err(|_| "Failed to build a URL for the export file")?;

    // Signalled once the hidden webview has finished loading the document.
    let (load_tx, load_rx) = oneshot::channel::<()>();
    // on_page_load is `Fn + Send + Sync` and fires for every load event, so the
    // sender lives behind a Mutex and is consumed on the first "Finished".
    let load_tx = Mutex::new(Some(load_tx));

    let label = format!("pdf-export-{seq}");
    let allowed = url.clone();
    let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(url.clone()))
        .on_navigation(move |request| *request == allowed)
        .visible(false)
        .skip_taskbar(true)
        .title("")
        // ~US Letter at 96dpi so the on-screen layout settles before the print
        // engine re-flows to the real page size.
        .inner_size(816.0, 1056.0)
        .on_page_load(move |_w, payload| {
            if payload.url() == &url
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
            {
                if let Ok(mut guard) = load_tx.lock() {
                    if let Some(tx) = guard.take() {
                        let _ = tx.send(());
                    }
                }
            }
        })
        .build();
    let view = ExportView {
        window: built.map_err(|e| format!("Failed to create the export view: {e}"))?,
        _html: temp,
    };

    // Wait for the document to load before printing so we never capture a blank
    // or half-rendered page. Bounded so a stuck load can't hang the export.
    if !matches!(
        timeout(std::time::Duration::from_secs(30), load_rx).await,
        Ok(Ok(()))
    ) {
        return Err("Timed out rendering the document for PDF export".into());
    }

    // The export CSS pulls no web fonts (system/local only) and images are
    // inlined, so a short settle is enough for layout to finalize.
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;

    // The native print call must run on the UI thread that owns the webview
    // (WebView2's PrintToPdf pumps messages there; NSPrintOperation is
    // AppKit-main-thread only), so do the work inside with_webview and report
    // back.
    let (done_tx, done_rx) = oneshot::channel::<Result<(), String>>();
    if let Err(e) = view.window.with_webview(move |platform| {
        let result = unsafe { print_to_pdf(platform, &target) };
        let _ = done_tx.send(result);
    }) {
        return Err(format!("Failed to access the export view: {e}"));
    }

    match timeout(std::time::Duration::from_secs(120), done_rx).await {
        Ok(Ok(Ok(()))) => finish_pdf(&stage, &path, expected_revision.as_deref()).await,
        Ok(Ok(Err(error))) => Err(error),
        Ok(Err(_)) => Err("The print engine stopped unexpectedly".into()),
        Err(_) => Err("Timed out writing the PDF".into()),
    }
}

/// Give the OS print pipeline an exclusive destination on the target volume.
/// Never print over an existing document, even if rendering times out.
#[cfg(any(target_os = "windows", target_os = "macos", test))]
struct PdfStage {
    dir: std::path::PathBuf,
    path: std::path::PathBuf,
    directory: std::sync::Arc<same_file::Handle>,
    owner: std::sync::Arc<std::sync::Mutex<Option<same_file::Handle>>>,
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
impl PdfStage {
    fn new(destination: &std::path::Path, seq: u64, nanos: u128) -> std::io::Result<Self> {
        if destination.file_name().is_none() {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        let dir = destination.with_file_name(format!(
            ".paperling-pdf-{}-{nanos:x}-{seq:x}",
            std::process::id()
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        }
        #[cfg(not(unix))]
        std::fs::create_dir(&dir)?;
        let directory = std::sync::Arc::new(same_file::Handle::from_path(&dir)?);
        Ok(Self {
            path: dir.join("output.pdf"),
            dir,
            directory,
            owner: Default::default(),
        })
    }
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
impl Drop for PdfStage {
    fn drop(&mut self) {
        let (dir, path) = (self.dir.clone(), self.path.clone());
        let (directory, owner) = (self.directory.clone(), self.owner.clone());
        let mut unlinked = false;
        let mut remove = move || -> std::io::Result<()> {
            // Never follow a replacement directory or unlink a different
            // file that arrived after validation or a failed cleanup.
            if !original_directory(&dir, &directory)? {
                return Ok(());
            }
            if unlinked {
                return std::fs::remove_dir(&dir);
            }
            let mut bound = owner.lock().unwrap_or_else(|err| err.into_inner());
            match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() => {
                    let candidate = same_file::Handle::from_path(&path)?;
                    if bound.as_ref().is_some_and(|handle| *handle != candidate) {
                        return Ok(());
                    }
                    *bound = Some(candidate);
                    std::fs::remove_file(&path)?;
                }
                Ok(_) => return Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(err),
            }
            // Close our last handle before removing the folder. Windows
            // can leave the output delete-pending until then. A retry may
            // now remove only the empty directory, never a new occupant.
            *bound = None;
            unlinked = true;
            // Never recursively remove unexpected entries.
            std::fs::remove_dir(&dir)
        };
        if remove().is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound) {
            retry_in_background(remove);
        }
    }
}

/// Read a numeric value from the printer's final dictionary. The final
/// root is an indirect reference, so this reads its object number.
#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn dict_number(dict: &[u8], key: &[u8]) -> Option<u64> {
    let value = dict
        .windows(key.len() + 1)
        .position(|part| part.starts_with(key) && part[key.len()].is_ascii_whitespace())?
        + key.len();
    let bytes = dict[value..].trim_ascii_start();
    let n = bytes.iter().take_while(|v| v.is_ascii_digit()).count();
    std::str::from_utf8(&bytes[..n]).ok()?.parse().ok()
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn stream_complete(dict: &[u8], eol: &[u8], start: u64, tail: &[u8], tail_offset: u64) -> bool {
    let Some(length) = dict_number(dict, b"/Length") else {
        return false;
    };
    let newline = if eol.starts_with(b"\r\n") {
        2
    } else if eol.starts_with(b"\n") {
        1
    } else {
        return false;
    };
    let Some(end) = (start + newline).checked_add(length) else {
        return false;
    };
    let Some(stop) = tail_offset.checked_add(tail.len() as u64) else {
        return false;
    };
    // Binary data can end with whitespace. Strip only the optional CRLF
    // or LF between the declared payload and the endstream keyword.
    length > 0
        && match stop.checked_sub(end) {
            Some(0) => true,
            Some(1) => tail.ends_with(b"\n") || tail.ends_with(b"\r"),
            Some(2) => tail.ends_with(b"\r\n"),
            _ => false,
        }
}

/// Validate every declared subsection, with constant memory. A truncated
/// table followed by a trailer must not count as a completed print job.
#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn complete_table(file: &mut std::fs::File, limit: u64) -> bool {
    use std::io::{BufReader, Read};
    let mut input = BufReader::new(file.take(limit))
        .bytes()
        .map_while(Result::ok)
        .peekable();
    let mut field = || {
        let mut text = String::new();
        text.push(char::from(input.find(|ch| !ch.is_ascii_whitespace())?));
        while input
            .peek()
            .is_some_and(|ch| !ch.is_ascii_whitespace() && *ch != b'<')
        {
            if text.len() >= 20 {
                return None;
            }
            text.push(char::from(input.next()?));
        }
        Some(text)
    };
    if field().as_deref() != Some("xref") {
        return false;
    }
    let mut entries = 0u64;
    loop {
        let Some(first) = field() else { return false };
        if first == "trailer" {
            return entries > 0;
        }
        if !first.bytes().all(|c| c.is_ascii_digit()) {
            return false;
        }
        let Some(count) = field().and_then(|value| value.parse::<u64>().ok()) else {
            return false;
        };
        if count == 0 || count > limit / 18 {
            return false;
        }
        for _ in 0..count {
            let number =
                |v: String, width| v.len() == width && v.bytes().all(|c| c.is_ascii_digit());
            if !field().is_some_and(|v| number(v, 10))
                || !field().is_some_and(|v| number(v, 5))
                || !matches!(field().as_deref(), Some("f" | "n"))
            {
                return false;
            }
        }
        entries += count;
    }
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn original_directory(
    dir: &std::path::Path,
    directory: &same_file::Handle,
) -> std::io::Result<bool> {
    Ok(
        std::fs::symlink_metadata(dir)?.is_dir()
            && same_file::Handle::from_path(dir)? == *directory,
    )
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn complete_output(
    path: &std::path::Path,
    directory: &same_file::Handle,
    owner: &std::sync::Mutex<Option<same_file::Handle>>,
) -> std::io::Result<Option<crate::file_commit::StagedFile>> {
    use std::io::{Read, Seek, SeekFrom};
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    if !original_directory(parent, directory)? {
        return Err(std::io::Error::other("Print directory changed"));
    }
    let name = path
        .to_str()
        .ok_or(std::io::ErrorKind::InvalidInput)?
        .to_owned();
    let mut file = std::fs::File::options().read(true).write(true).open(path)?;
    let reader = std::fs::File::open(path)?;
    {
        let candidate = same_file::Handle::from_file(reader.try_clone()?)?;
        let mut bound = owner.lock().unwrap_or_else(|err| err.into_inner());
        if !original_directory(parent, directory)?
            || bound.as_ref().is_some_and(|handle| *handle != candidate)
            || candidate != same_file::Handle::from_file(file.try_clone()?)?
        {
            return Err(std::io::Error::other(
                "Print output changed during validation",
            ));
        }
        *bound = Some(candidate);
    }
    let staged = crate::file_commit::StagedFile::capture(name, reader, false)
        .map_err(|e| std::io::Error::other(e.to_string()))?;
    let len = staged.metadata().len();
    if len > crate::commands::MAX_EXPORT_BYTES {
        return Err(std::io::Error::other("PDF exceeds the export size limit"));
    }
    let mut header = [0; 5];
    if len < 10 {
        return Ok(None);
    }
    file.read_exact(&mut header)?;
    if header != *b"%PDF-" {
        return Ok(None);
    }
    let mut tail = vec![0; 64 * 1024];
    let start = len.saturating_sub(tail.len() as u64);
    file.seek(SeekFrom::Start(start))?;
    let bytes = &mut tail[..(len - start) as usize];
    file.read_exact(bytes)?;
    let Some(body) = bytes.trim_ascii_end().strip_suffix(b"%%EOF") else {
        return Ok(None);
    };
    // Both native printers use a final startxref. Only read bounded windows,
    // and accept classic xref tables and cross-reference stream objects.
    let mut trailer = body
        .rsplit(|ch| ch.is_ascii_whitespace())
        .filter(|s| !s.is_empty());
    let offset = trailer
        .next()
        .and_then(|s| std::str::from_utf8(s).ok()?.parse::<u64>().ok());
    if trailer.next() != Some(b"startxref".as_slice()) {
        return Ok(None);
    }
    let Some(offset) = offset.filter(|&n| n >= 8 && n < len) else {
        return Ok(None);
    };
    let Some(end) = body.windows(9).rposition(|part| part == b"startxref") else {
        return Ok(None);
    };
    let section_end = start + end as u64;
    if section_end <= offset {
        return Ok(None);
    }
    let section_len = section_end - offset;
    let suffix = &body[offset.saturating_sub(start) as usize..end];
    let mut prefix = vec![0; section_len.min(64 * 1024) as usize];
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(&mut prefix)?;
    let contains = |buffer: &[u8], needle: &[u8]| buffer.windows(needle.len()).any(|s| s == needle);
    let trailer_keys = |dict: &[u8]| {
        dict.trim_ascii_end().ends_with(b">>")
            && matches!((dict_number(dict, b"/Size"), dict_number(dict, b"/Root")),
                (Some(size), Some(root)) if root > 0 && root < size)
    };
    let valid = if prefix.starts_with(b"xref") {
        file.seek(SeekFrom::Start(offset))?;
        trailer_keys(suffix) && complete_table(&mut file, section_len)
    } else {
        // A stream dictionary can be longer than a single sector. Bound
        // header inspection, and only accept terminators from THIS object.
        let Some(begin) = prefix.windows(6).position(|part| part == b"stream") else {
            return Ok(None);
        };
        let dictionary = &prefix[..begin];
        let mut fields = dictionary
            .split(|ch| ch.is_ascii_whitespace())
            .filter(|s| !s.is_empty());
        let digits = |v: &[u8]| v.iter().all(u8::is_ascii_digit);
        let closed = suffix
            .trim_ascii_end()
            .strip_suffix(b"endobj")
            .and_then(|s| s.trim_ascii_end().strip_suffix(b"endstream"));
        fields.next().is_some_and(digits)
            && fields.next().is_some_and(digits)
            && fields.next().is_some_and(|s| s.starts_with(b"obj"))
            && trailer_keys(dictionary)
            && contains(dictionary, b"/XRef")
            && contains(dictionary, b"/W")
            && closed.is_some_and(|s| {
                stream_complete(
                    dictionary,
                    &prefix[begin + 6..],
                    offset + begin as u64 + 6,
                    s,
                    start.max(offset),
                )
            })
    };
    if !valid {
        return Ok(None);
    }
    file.sync_all()?;
    Ok(Some(staged))
}

#[cfg(test)]
fn completed_size(stage: &PdfStage) -> std::io::Result<Option<u64>> {
    Ok(
        complete_output(&stage.path, &stage.directory, &stage.owner)?
            .map(|file| file.metadata().len()),
    )
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
async fn finish_pdf(
    stage: &PdfStage,
    destination: &str,
    revision: Option<&str>,
) -> Result<(), String> {
    use std::time::{Duration, Instant};
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut last_stamp = None;
    let staged = loop {
        let candidate = stage.path.clone();
        let owner = stage.owner.clone();
        let directory = stage.directory.clone();
        let output =
            tokio::task::spawn_blocking(move || complete_output(&candidate, &directory, &owner))
                .await
                .map_err(|e| e.to_string())?;
        let output = match output {
            Ok(result) => result,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::UnexpectedEof
                ) =>
            {
                None
            }
            #[cfg(windows)]
            Err(e) if matches!(e.raw_os_error(), Some(32 | 33)) && Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(200)).await;
                continue;
            }
            Err(e) => return Err(e.to_string()),
        };
        // WebView2 has reported completion. On macOS the asynchronous job
        // only reported starting, so also wait for a stable final length.
        if let Some(file) = output {
            let stamp = (
                file.metadata().len(),
                file.metadata().modified().map_err(|e| e.to_string())?,
            );
            if cfg!(target_os = "windows") || last_stamp == Some(stamp) {
                break file;
            }
            last_stamp = Some(stamp);
        } else {
            last_stamp = None;
        }
        if cfg!(target_os = "windows") || Instant::now() >= deadline {
            return Err("The print engine did not produce a complete PDF".into());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    crate::file_commit::publish(
        staged,
        destination,
        revision,
        crate::commands::MAX_EXPORT_BYTES,
    )
    .await
    .map_err(|e| e.to_string())
}

/// Close and release temporary document data on early return or cancellation,
/// including while the printer is still holding a file handle.
#[cfg(any(target_os = "windows", target_os = "macos"))]
struct ExportView {
    window: tauri::WebviewWindow,
    _html: crate::file_commit::StagedFile,
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
impl Drop for ExportView {
    fn drop(&mut self) {
        let _ = self.window.close();
    }
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn retry_in_background(remove: impl FnMut() -> std::io::Result<()> + Send + 'static) {
    let _ = std::thread::Builder::new().spawn(move || {
        if let Err(error) = retry_temp_cleanup(remove, || {
            std::thread::sleep(std::time::Duration::from_millis(100))
        }) {
            eprintln!("PDF temporary file cleanup failed: {error}");
        }
    });
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn retry_temp_cleanup(
    mut remove: impl FnMut() -> std::io::Result<()>,
    mut wait: impl FnMut(),
) -> std::io::Result<()> {
    for attempt in 0..20 {
        match remove() {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) if attempt == 19 => return Err(e),
            Err(_) => wait(),
        }
    }
    unreachable!("bounded cleanup loop always returns")
}

/// Drive WebView2's native `PrintToPdf` to `path` and block (pumping the message
/// loop) until it finishes. Must be called on the UI thread.
///
/// # Safety
/// Calls into the WebView2 COM interfaces; the controller must belong to a live
/// webview on the current (UI) thread.
#[cfg(target_os = "windows")]
unsafe fn print_to_pdf(
    platform: tauri::webview::PlatformWebview,
    path: &str,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2PrintSettings, ICoreWebView2_7,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows::core::{Interface, HSTRING, PCWSTR};

    let webview = platform
        .controller()
        .CoreWebView2()
        .map_err(|e| format!("WebView2 unavailable: {e}"))?;
    // PrintToPdf arrived in ICoreWebView2_7 (WebView2 Runtime 87+); every
    // currently shipping Evergreen runtime is far newer, but fail clearly if a
    // machine somehow has an ancient one.
    let webview7: ICoreWebView2_7 = webview
        .cast()
        .map_err(|e| format!("This WebView2 runtime is too old to export PDF: {e}"))?;

    let path_h = HSTRING::from(path);

    PrintToPdfCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            // None = default print settings (portrait, default page size/margins,
            // which the document's @page CSS overrides).
            webview7
                .PrintToPdf(
                    PCWSTR(path_h.as_ptr()),
                    None::<&ICoreWebView2PrintSettings>,
                    &handler,
                )
                .map_err(Into::into)
        }),
        Box::new(|result, is_success| {
            result?;
            if is_success {
                Ok(())
            } else {
                Err(windows::core::Error::new(
                    windows::core::HRESULT(-1),
                    "WebView2 reported the PDF export failed",
                ))
            }
        }),
    )
    .map_err(|e| format!("PDF export failed: {e}"))
}

/// Start an `NSPrintOperation` on the WKWebView that saves a paginated PDF to
/// `path` with no print or progress panel. Returns once the operation has been
/// kicked off; the caller polls for the written file. Must be called on the
/// main thread (with_webview guarantees that).
///
/// # Safety
/// Calls into the AppKit/WebKit Objective-C runtime; the pointers must belong
/// to a live webview on the current (main) thread.
#[cfg(target_os = "macos")]
unsafe fn print_to_pdf(
    platform: tauri::webview::PlatformWebview,
    path: &str,
) -> Result<(), String> {
    use objc2::runtime::{AnyObject, ProtocolObject};
    use objc2_app_kit::{
        NSPrintInfo, NSPrintJobSavingURL, NSPrintSaveJob, NSPrintingPaginationMode, NSWindow,
    };
    use objc2_foundation::{NSObjectProtocol, NSString, NSURL};
    use objc2_web_kit::WKWebView;

    let webview = (platform.inner() as *mut WKWebView)
        .as_ref()
        .ok_or("WKWebView unavailable")?;
    let ns_window = (platform.ns_window() as *mut NSWindow)
        .as_ref()
        .ok_or("Export window unavailable")?;

    // printOperationWithPrintInfo: arrived in macOS 11; guard so an unsupported
    // OS fails with a clear message instead of an unrecognized-selector crash.
    if !webview.respondsToSelector(objc2::sel!(printOperationWithPrintInfo:)) {
        return Err("PDF export requires macOS 11 or later".into());
    }

    // Fresh print info (NOT sharedPrintInfo — mutating that would leak the
    // save-to-file disposition into every later print in the process). The
    // "save" disposition + saving URL is what makes this silent: the print
    // engine writes the PDF itself, no dialog involved.
    let print_info = NSPrintInfo::new();
    print_info.setJobDisposition(NSPrintSaveJob);
    let url = NSURL::fileURLWithPath(&NSString::from_str(path));
    let url_obj: &AnyObject = &url;
    print_info
        .dictionary()
        .setObject_forKey(url_obj, ProtocolObject::from_ref(NSPrintJobSavingURL));

    // WKWebView's print pipeline ignores the document's @page CSS, so mirror
    // the export stylesheet's `@page { margin: 18mm 16mm }` here.
    const MM_TO_PT: f64 = 72.0 / 25.4;
    print_info.setTopMargin(18.0 * MM_TO_PT);
    print_info.setBottomMargin(18.0 * MM_TO_PT);
    print_info.setLeftMargin(16.0 * MM_TO_PT);
    print_info.setRightMargin(16.0 * MM_TO_PT);
    // Scale content to the page width, paginate vertically.
    print_info.setHorizontalPagination(NSPrintingPaginationMode::Fit);
    print_info.setVerticalPagination(NSPrintingPaginationMode::Automatic);

    let op = webview.printOperationWithPrintInfo(&print_info);
    op.setShowsPrintPanel(false);
    op.setShowsProgressPanel(false);
    // WKWebView hands the operation a zero-sized print view, which renders as
    // blank pages; give it the webview's bounds so content actually lays out.
    if let Some(view) = op.view() {
        view.setFrame(webview.frame());
    }

    // With both panels disabled nothing modal is actually shown; this just runs
    // the operation against the (hidden) export window. The delegate-less form
    // may complete asynchronously — the caller waits for the file.
    op.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
        ns_window,
        None,
        None,
        std::ptr::null_mut(),
    );

    Ok(())
}

/// Linux falls back to the in-webview print flow handled in the frontend
/// (WebKitGTK implements `window.print()`); this command should never be called
/// there. Kept so `generate_handler!` resolves on every platform.
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
#[tauri::command]
pub async fn export_pdf(
    _app: tauri::AppHandle,
    _html: String,
    _path: String,
    _expected_revision: Option<String>,
) -> Result<(), String> {
    Err("Direct PDF export is only available on Windows and macOS".into())
}

#[cfg(test)]
mod cleanup_tests {
    use super::retry_temp_cleanup;
    use std::io::{Error, ErrorKind};

    #[test]
    fn retries_a_locked_file_then_succeeds() {
        let mut calls = 0;
        let mut waits = 0;
        retry_temp_cleanup(
            || {
                calls += 1;
                if calls < 3 {
                    Err(Error::from(ErrorKind::PermissionDenied))
                } else {
                    Ok(())
                }
            },
            || waits += 1,
        )
        .unwrap();
        assert_eq!((calls, waits), (3, 2));
    }

    #[test]
    fn already_removed_is_success_without_waiting() {
        retry_temp_cleanup(
            || Err(Error::from(ErrorKind::NotFound)),
            || panic!("unexpected wait"),
        )
        .unwrap();
    }

    #[test]
    fn persistent_failure_is_bounded_and_reported() {
        let mut calls = 0;
        let mut waits = 0;
        let result = retry_temp_cleanup(
            || {
                calls += 1;
                Err(Error::from(ErrorKind::PermissionDenied))
            },
            || waits += 1,
        );
        assert!(result.is_err());
        assert_eq!((calls, waits), (20, 19));
    }

    fn one_page() -> String {
        use std::fmt::Write as _;
        let mut pdf = "%PDF-1.4\n".to_owned();
        let mut xref = "xref\n0 4\n0000000000 65535 f \n".to_owned();
        for (i, object) in [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Resources << >> >>",
        ]
        .iter()
        .enumerate()
        {
            writeln!(xref, "{:010} 00000 n ", pdf.len()).unwrap();
            writeln!(pdf, "{} 0 obj\n{object}\nendobj", i + 1).unwrap();
        }
        let offset = pdf.len();
        writeln!(
            pdf,
            "{xref}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{offset}\n%%EOF"
        )
        .unwrap();
        pdf
    }

    #[test]
    fn a_partial_pdf_cannot_replace_the_destination() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dest =
            std::env::temp_dir().join(format!("paperling-pdf-{}-{nanos}.pdf", std::process::id()));
        std::fs::write(&dest, "older").unwrap();
        let stage = super::PdfStage::new(&dest, 0, nanos).unwrap();
        assert!(super::PdfStage::new(&dest, 0, nanos).is_err());
        let stage_dir = stage.dir.clone();
        for bytes in [
            b"".as_slice(),
            b"%PDF-1.7\npartial",
            b"not a pdf\n%%EOF",
            b"%PDF-1.7\n%%EOF\nmore",
            b"%PDF-1.7\n...\n%%EOF\r\n",
            b"%PDF-1.7\nstartxref\n9\n%%EOF",
            b"%PDF-1.7\nxref\nstartxref\n90000\n%%EOF",
            b"%PDF-1.7\nxref\nstartxref\n9\n%%EOF",
        ] {
            std::fs::write(&stage.path, bytes).unwrap();
            assert_eq!(super::completed_size(&stage).unwrap(), None);
        }
        let pdf = one_page();
        std::fs::write(&stage.path, &pdf).unwrap();
        assert_eq!(
            super::completed_size(&stage).unwrap(),
            Some(pdf.len() as u64)
        );
        tauri::async_runtime::block_on(async {
            let path = dest.to_str().unwrap();
            assert!(super::finish_pdf(&stage, path, None).await.is_err());
            assert!(super::finish_pdf(&stage, path, Some("stale"))
                .await
                .is_err());
            assert_eq!(std::fs::read(&dest).unwrap(), b"older");
            let hash = crate::file_commit::revision(b"older");
            super::finish_pdf(&stage, path, Some(&hash)).await.unwrap();
        });
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), pdf);
        std::fs::remove_file(dest).unwrap();
        drop(stage);
        assert!(!stage_dir.exists());
    }

    #[test]
    fn a_validated_partial_output_is_cleaned_up_on_cancel() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dest = std::env::temp_dir().join("cancelled.pdf");
        let stage = super::PdfStage::new(&dest, 99, nanos).unwrap();
        let folder = stage.dir.clone();
        std::fs::write(&stage.path, b"%PDF-1.4\npartial").unwrap();
        assert_eq!(super::completed_size(&stage).unwrap(), None);
        drop(stage);
        std::fs::create_dir(&folder).unwrap();
        std::fs::remove_dir(&folder).unwrap();
    }

    #[test]
    fn replacement_directory_cannot_supply_the_first_print_output() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dest = std::env::temp_dir().join(format!("paperling-swap-{nanos}.pdf"));
        let stage = super::PdfStage::new(&dest, 100, nanos).unwrap();
        let moved = stage.dir.with_extension("moved");
        let folder = stage.dir.clone();
        let replacement = stage.path.clone();
        std::fs::rename(&stage.dir, &moved).unwrap();
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(&replacement, one_page()).unwrap();
        tauri::async_runtime::block_on(async {
            let path = dest.to_str().unwrap();
            assert!(super::finish_pdf(&stage, path, None).await.is_err());
            assert!(!dest.exists());
            std::fs::write(&dest, b"original").unwrap();
            let digest = crate::file_commit::revision(b"original");
            assert!(super::finish_pdf(&stage, path, Some(&digest))
                .await
                .is_err());
        });
        drop(stage);
        assert_eq!(std::fs::read(&dest).unwrap(), b"original");
        assert_eq!(std::fs::read_to_string(&replacement).unwrap(), one_page());
        std::fs::remove_file(&dest).unwrap();
        std::fs::remove_file(&replacement).unwrap();
        std::fs::remove_dir(&folder).unwrap();
        std::fs::remove_dir(&moved).unwrap();
    }

    #[test]
    fn cross_references_must_belong_to_the_final_section() {
        let dir = std::env::temp_dir().join(format!("paperling-xref-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let dest = dir.join("out.pdf");
        let stage = super::PdfStage::new(&dest, 0, 1).unwrap();
        let prefix = "%PDF-1.7\n1 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n";
        let unfinished = format!(
            "{prefix}2 0 obj\n<< /Type /XRef /Root 1 0 R /Size 3 /Length 9 /W [1 4 2] >>\nstartxref\n{}\n%%EOF\n", prefix.len()
        );
        for bad in [
            one_page().replacen("xref\n0 4\n", "xref\n0 9\n", 1),
            one_page().replace("/Root 1 0 R", "/Root 9 0 R"),
            one_page().replace("/Root 1 0 R >>", "/Root 1 0 R"),
            unfinished,
        ] {
            std::fs::write(&stage.path, bad).unwrap();
            assert_eq!(super::completed_size(&stage).unwrap(), None);
        }
        // Uncompressed xref stream. Include a dictionary larger than one sector.
        for padding in [0, 600] {
            let pdf = one_page().replace("%PDF-1.4", "%PDF-1.5");
            let (prefix, _) = pdf.split_once("xref\n").unwrap();
            let offset = prefix.len();
            let mut stream = format!(
                "{prefix}4 0 obj\n<< /Type /XRef /Size 5 /W [1 4 2] /Length 35 {} /Root 1 0 R >>\nstream\n",
                " ".repeat(padding)
            ).into_bytes();
            stream.extend_from_slice(&[0, 0, 0, 0, 0, 255, 255]);
            for at in ["1 0 obj", "2 0 obj", "3 0 obj"]
                .map(|id| prefix.find(id).unwrap())
                .into_iter()
                .chain([offset])
            {
                stream.push(1);
                stream.extend_from_slice(&(at as u32).to_be_bytes());
                stream.extend_from_slice(&[0, 0]);
            }
            let end = stream.len();
            stream.extend_from_slice(
                format!("\nendstream\nendobj\nstartxref\n{offset}\n%%EOF\n").as_bytes(),
            );
            std::fs::write(&stage.path, &stream).unwrap();
            assert_eq!(
                super::completed_size(&stage).unwrap(),
                Some(stream.len() as u64)
            );
            stream.drain(end - 2..end);
            std::fs::write(&stage.path, &stream).unwrap();
            assert_eq!(super::completed_size(&stage).unwrap(), None);
        }
        // Once validated, swapping even the staging name cannot publish
        // an unrelated document to either a new or a pre-existing target.
        std::fs::write(&stage.path, one_page()).unwrap();
        let file = super::complete_output(&stage.path, &stage.directory, &stage.owner)
            .unwrap()
            .unwrap();
        let old = dir.join("previous.pdf");
        std::fs::rename(&stage.path, &old).unwrap();
        std::fs::write(&stage.path, "partial").unwrap();
        let publish = crate::file_commit::publish(
            file,
            dest.to_str().unwrap(),
            None,
            crate::commands::MAX_EXPORT_BYTES,
        );
        assert!(tauri::async_runtime::block_on(publish).is_err());
        assert!(!dest.exists());
        let replacement = stage.path.clone();
        let folder = stage.dir.clone();
        drop(stage);
        assert_eq!(std::fs::read(&replacement).unwrap(), b"partial");
        std::fs::remove_file(replacement).unwrap();
        std::fs::remove_dir(folder).unwrap();
        std::fs::remove_file(old).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
