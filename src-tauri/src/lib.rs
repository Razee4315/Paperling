mod ai;
mod commands;
mod file_commit;
mod pdf;
mod store;
mod text_encoding;

use commands::{
    create_folder, encode_document, exit_app, find_backlinks, get_ai_key, get_file_info, get_incoming_file,
    get_notes_dir, import_dropped_image, list_directory_files, list_workspace_notes, read_file,
    read_image_file, rename_path, restore_path, save_file, save_image, search_files, set_ai_key,
    trash_path, validate_search_paths, write_export_file,
};
use std::collections::VecDeque;
use std::sync::Mutex;
#[cfg(desktop)]
use tauri::Emitter;
use tauri::Manager;

/// Files the OS asked us to open (double-clicking a .md): from argv on
/// Windows/Linux, from an open-documents event on macOS. They wait here until
/// the frontend takes them, one per `get_cli_file` call.
///
/// Every path goes through this queue, also while the app is running. Opening
/// three selected notes with the app closed starts three processes on Windows:
/// the first becomes the app, and the other two hand over their path while the
/// first is still starting. Those were pushed as events that no listener heard
/// yet, so only one note opened. BOOT-07.
struct OsFiles(Mutex<VecDeque<String>>);

/// Markdown under its common extensions, compared case-insensitively. A
/// double-clicked `README.MD` (common on Windows) used to be ignored, so the
/// app opened the last session instead of the file. BOOT-04. Plain text and HTML
/// are here for "Open with", though not in fileAssociations: Paperling must not
/// compete with the system's text editor or browser as the default app (#295).
/// "Open with" on a .txt used to start the app and then ignore the file. BOOT-08.
const LAUNCH_EXTENSIONS: [&str; 9] =
    ["md", "markdown", "mdown", "mkd", "mdx", "txt", "text", "html", "htm"];

fn is_document(path: &str) -> bool {
    std::path::Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| LAUNCH_EXTENSIONS.iter().any(|known| ext.eq_ignore_ascii_case(known)))
}

/// Every document among the process arguments (skipping argv[0]), as absolute
/// paths. `paperling notes.md` in a terminal names a file next to that
/// terminal's folder, which a running Paperling started elsewhere could not
/// find, and which the next launch's session restore could not find either.
/// BOOT-08.
fn document_args(args: &[String], cwd: &str) -> Vec<String> {
    args.iter()
        .skip(1)
        .filter(|a| is_document(a))
        .map(|a| {
            let joined = std::path::Path::new(cwd).join(a);
            let absolute = std::path::absolute(&joined).unwrap_or(joined);
            absolute.to_string_lossy().into_owned()
        })
        .collect()
}

/// Every document among the URLs of a macOS open-documents event.
/// `to_file_path` percent-decodes, so paths with spaces come back intact.
#[cfg(target_os = "macos")]
fn document_urls(urls: &[tauri::Url]) -> Vec<String> {
    urls.iter()
        .filter(|u| u.scheme() == "file")
        .filter_map(|u| u.to_file_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
        .filter(|p| is_document(p))
        .collect()
}

/// Surface the window, queue the files and tell the frontend to look. The event
/// carries nothing: a frontend that is not listening yet finds the files in the
/// queue when it starts, so it does not matter which side is ready first.
#[cfg(desktop)]
fn hand_over(app: &tauri::AppHandle, paths: Vec<String>) {
    let window = app.get_webview_window("main");
    if let Some(window) = &window {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    if paths.is_empty() {
        return;
    }
    app.state::<OsFiles>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .extend(paths);
    if let Some(window) = &window {
        let _ = window.emit("file-open-from-cli", ());
    }
}

// macOS never puts a double-clicked file in argv. Finder launches (or
// re-activates) the app and then sends an open-documents Apple Event, which
// Tauri surfaces as `RunEvent::Opened`. Without this the file was dropped and
// the last session restored, cold or warm; the single-instance plugin can't
// help because macOS doesn't start a second process. BOOT-02.
// The run loop at the end of `run` hands those files to `hand_over`.

/// PULL model for the OS-opened file. The old design pushed an event after a
/// fixed 500 ms sleep, which raced the webview: on slow cold starts the event
/// fired before the JS listener existed and was silently lost, so the
/// last-session restore won and the app showed the previous file instead of
/// the one the user double-clicked. Now the frontend asks for the path when
/// it is actually ready, before deciding whether to restore the last session.
/// Taken from the queue, so a webview reload doesn't re-open it.
#[tauri::command]
fn get_cli_file(state: tauri::State<OsFiles>) -> Option<String> {
    state.0.lock().unwrap_or_else(|e| e.into_inner()).pop_front()
}

/// Id of the macOS menu's Quit item, see `mac_menu`.
#[cfg(target_os = "macos")]
const QUIT_ID: &str = "paperling-quit";

/// Tauri's default macOS menu with a Quit that asks first. CLOSE-04.
///
/// The default Quit item sends `terminate:` to NSApp. tao's delegate implements
/// only `applicationWillTerminate:`, so AppKit ends the process there and then:
/// no window close request, no exit request, and Cmd+Q walked past the
/// unsaved-changes dialog. This one closes the main window instead, which is
/// what the red button does.
#[cfg(target_os = "macos")]
fn mac_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};
    let menu = Menu::default(app)?;
    // The app's own menu comes first, and Quit is its last item.
    if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.into_iter().next() {
        let count = app_menu.items()?.len();
        if count > 0 {
            app_menu.remove_at(count - 1)?;
        }
        let quit = MenuItem::with_id(app, QUIT_ID, "Quit Paperling", true, Some("CmdOrCtrl+Q"))?;
        app_menu.append(&quit)?;
    }
    Ok(menu)
}

/// Which pages a window may show. SEC-06.
///
/// A link that slips past the page's own click handling must not turn the app
/// into a browser: the window has no title bar, so there would be no way back,
/// and the page could pass itself off as Paperling. The hidden PDF window shows
/// one staged file and nothing else.
fn may_navigate(label: &str, url: &tauri::Url, development: Option<&tauri::Url>) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.scheme() == "about" {
        return matches!(url.path(), "blank" | "srcdoc") && url.query().is_none();
    }
    if label.starts_with("pdf-export-") {
        // The export WebviewWindowBuilder also restricts this to the exact
        // file URL created for this particular print job.
        return url.scheme() == "file";
    }
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" => {
            (url.host_str() == Some("tauri.localhost") && url.port().is_none())
                || development.is_some_and(|dev| dev.origin() == url.origin())
        }
        _ => false,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The data folder has to be settled before any window exists. STORE-02.
    if !store::prepare() {
        return;
    }

    let cwd = std::env::current_dir()
        .map(|dir| dir.to_string_lossy().into_owned())
        .unwrap_or_default();
    let cli_files = document_args(&std::env::args().collect::<Vec<_>>(), &cwd);

    // Desktop reassigns `builder` twice below (single-instance, window-state);
    // both blocks are compiled out on mobile, where the plain chain needs no
    // mut — hence the target-conditional lint allowance.
    #[cfg_attr(not(desktop), allow(unused_mut))]
    let mut builder = tauri::Builder::default()
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("navigation-guard")
                .on_navigation(|webview, url| {
                    let dev = if cfg!(dev) { webview.config().build.dev_url.as_ref() } else { None };
                    may_navigate(webview.label(), url, dev)
                })
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init());

    // Desktop only: forward a second launch's argv to the running instance.
    // A second launch (double-clicking another .md while Paperling runs)
    // forwards its argv here and exits; we surface the window and hand
    // the path to the existing frontend listener. Android launches one
    // activity per app — there is no second process to forward from.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            hand_over(app, document_args(&argv, &cwd));
        }));
    }

    // Remembers where the window was and how big it was across launches.
    // Geometry ONLY — the plugin's default flag set is all(), and three of
    // those flags fight code we already have:
    //   VISIBLE     restore_state ends in `show() + set_focus()`, which fires
    //               at window-ready and so undoes `visible: false` in
    //               tauri.conf.json. That flag plus revealMainWindow() is what
    //               kills the white startup flash on the dark theme.
    //   FULLSCREEN  useFullscreen tracks fullscreen in a ref because
    //               isFullscreen() lies on frameless windows (FULLSCREEN-01).
    //               Reopening fullscreen behind its back desyncs the title bar
    //               and eats the first F11 press. (macOS asks the window
    //               instead, FULLSCREEN-02; a launch straight into
    //               fullscreen is still not something we restore.)
    //   DECORATIONS not ours to restore: the window is frameless everywhere
    //               but macOS, where tauri.macos.conf.json gives it the
    //               system's title-bar buttons.
    //
    // Filtered to "main" as well, because the plugin manages EVERY window and
    // PDF export spins up its own (pdf.rs, label "pdf-export-{seq}"). Those are
    // deliberately hidden and deliberately sized to US Letter at 96dpi; letting
    // the plugin persist and then re-apply their geometry would mean a stale
    // saved size silently overriding the size pdf.rs asks for. A denylist can't
    // express this since the labels carry a counter.
    #[cfg(desktop)]
    {
        use tauri_plugin_window_state::StateFlags;
        builder = builder.plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
                .with_filter(|label| label == "main")
                .build(),
        );
    }

    #[cfg(target_os = "macos")]
    {
        builder = builder.menu(mac_menu).on_menu_event(|app, event| {
            if event.id().as_ref() != QUIT_ID {
                return;
            }
            match app.get_webview_window("main") {
                Some(window) => {
                    // The question must be on screen, not in the Dock.
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                    let _ = window.close();
                }
                None => app.exit(0),
            }
        });
    }

    builder
        .setup(|_app| {
            // Updater (GitHub latest.json) + process (relaunch after install)
            // are desktop-only plugins, hence registered here behind cfg
            // instead of in the unconditional plugin chain above. The closure
            // param carries the conventional underscore prefix: on mobile both
            // cfg blocks below vanish and the param would otherwise be flagged
            // as unused there.
            // A store copy is updated by its store, and store rules forbid an app
            // that replaces itself, so there the updater does not exist at all.
            // STORE-01.
            #[cfg(desktop)]
            {
                if !store::is_store_install() {
                    _app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                }
                _app.handle().plugin(tauri_plugin_process::init())?;
            }
            // UI-automation bridge for the Tauri MCP server. Desktop debug
            // builds only; bound to localhost so nothing on the network can
            // drive the app. (The crate is a desktop-only dependency too —
            // gating both sides keeps `cargo check --target aarch64-linux-android`
            // clean without pulling a WebSocket stack onto the phone.)
            #[cfg(all(debug_assertions, desktop))]
            {
                _app.handle().plugin(
                    tauri_plugin_mcp_bridge::Builder::new()
                        .bind_address("127.0.0.1")
                        .build(),
                )?;
            }
            // The window starts hidden and the page shows it. If the page never
            // gets that far, the app would run with nothing on screen. BOOT-10.
            #[cfg(desktop)]
            {
                let app = _app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(8)).await;
                    if let Some(window) = app.get_webview_window("main") {
                        if !window.is_visible().unwrap_or(true) {
                            let _ = window.show();
                        }
                    }
                });
            }
            Ok(())
        })
        .manage(OsFiles(Mutex::new(cli_files.into())))
        .manage(ai::AiCancel::default())
        .invoke_handler(tauri::generate_handler![
            read_file,
            save_file,
            write_export_file,
            get_file_info,
            list_directory_files,
            search_files,
            validate_search_paths,
            find_backlinks,
            create_folder,
            rename_path,
            trash_path,
            restore_path,
            encode_document,
            save_image,
            import_dropped_image,
            list_workspace_notes,
            read_image_file,
            get_ai_key,
            set_ai_key,
            get_notes_dir,
            get_incoming_file,
            exit_app,
            get_cli_file,
            store::is_store_install_command,
            pdf::export_pdf,
            ai::ai_request,
            ai::ai_cancel
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                hand_over(_app, document_urls(&urls));
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{document_args, is_document, may_navigate};

    #[test]
    fn windows_only_show_the_app_itself() {
        let ok = |label: &str, url: &str| may_navigate(label, &tauri::Url::parse(url).unwrap(), None);
        assert!(ok("main", "https://tauri.localhost/"));
        assert!(ok("main", "http://tauri.localhost/index.html"));
        assert!(ok("main", "tauri://localhost/"));
        assert!(ok("main", "about:srcdoc"));
        for url in ["https://evil.example/", "https://tauri.localhost.evil.example/", "file:///C:/a.html", "data:text/html,x"] {
            assert!(!ok("main", url), "{url}");
        }
        for other in ["tauri://other/", "about:settings", "https://tauri.localhost:1234/", "http://localhost:1420/", "https://name@tauri.localhost/"] {
            assert!(!ok("main", other), "{other}");
        }
        let dev = tauri::Url::parse("http://192.168.1.2:1420").unwrap();
        let can_develop = |s| may_navigate("main", &tauri::Url::parse(s).unwrap(), Some(&dev));
        assert!(can_develop("http://192.168.1.2:1420/index.html"));
        assert!(!can_develop("http://192.168.1.2:3000"));
        assert!(!can_develop("https://192.168.1.2:1420"));
        assert!(ok("pdf-export-0", "file:///C:/Temp/paperling-export.html"));
        assert!(!ok("pdf-export-0", "https://evil.example/"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn document_urls_decodes_file_urls_and_skips_the_rest() {
        let u = |s: &str| tauri::Url::parse(s).unwrap();
        assert_eq!(
            super::document_urls(&[u("file:///Users/me/My%20Notes/a.md")]),
            vec!["/Users/me/My Notes/a.md".to_string()]
        );
        // Several files selected in Finder arrive in one event. BOOT-07.
        assert_eq!(
            super::document_urls(&[u("file:///tmp/a.png"), u("file:///tmp/b.markdown"), u("file:///tmp/c.txt")]),
            vec!["/tmp/b.markdown".to_string(), "/tmp/c.txt".to_string()]
        );
        assert!(super::document_urls(&[u("https://example.com/a.md")]).is_empty());
    }

    fn v(args: &[&str]) -> Vec<String> {
        args.iter().map(|s| s.to_string()).collect()
    }

    /// An absolute path in this system's spelling.
    fn abs(name: &str) -> String {
        std::env::temp_dir().join(name).to_string_lossy().into_owned()
    }

    #[test]
    fn is_document_knows_the_extensions() {
        // BOOT-04: extension case and the other Markdown extensions. BOOT-08:
        // plain text, for "Open with".
        for name in ["README.MD", "page.mdx", "notes.mdown", "b.markdown", "todo.txt", "page.html"] {
            assert!(is_document(name), "{name}");
        }
        for name in ["notes.md.bak", "photo.png", "--flag", ""] {
            assert!(!is_document(name), "{name}");
        }
    }

    #[test]
    fn document_args_skips_argv0_flags_and_other_files() {
        // argv[0] itself never matches, even if the exe path looked odd
        assert!(document_args(&v(&["weird.md"]), "").is_empty());
        assert!(document_args(&v(&["paperling.exe", "--flag", "photo.png"]), "").is_empty());
    }

    #[test]
    fn document_args_takes_every_document_in_order() {
        let (x, y) = (abs("x.md"), abs("y.txt"));
        let found = document_args(&v(&["paperling.exe", "--verbose", &x, &y]), "");
        assert_eq!(found, vec![x, y]);
    }

    #[test]
    fn document_args_resolves_a_relative_path_against_the_callers_folder() {
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        assert_eq!(document_args(&v(&["paperling", "./notes.md"]), &cwd), vec![abs("notes.md")]);
    }
}
