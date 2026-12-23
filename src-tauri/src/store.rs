//! What is different when an app store installed this copy. STORE-01.
//!
//! The Microsoft Store package holds the same program as the website installer.
//! It is told apart at run time, by the identity Windows gives a packaged app,
//! so there is no second build that could drift from the tested one. Snap and
//! Flatpak are recognised the same way.
//!
//! Two things change in such a copy:
//!  - the store updates it, so the self-updater is never registered (lib.rs);
//!  - on Windows it keeps its data in its own package folder. Windows redirects
//!    only NEW files under AppData for a packaged app, while files that already
//!    exist there are changed in place. Sharing `com.saqla.marklite` with a
//!    website copy would leave one browser database half in each place, and
//!    settings, unsaved text and file history live in that database. STORE-02.

/// True when a store, not Paperling, installs the updates of this copy.
pub fn is_store_install() -> bool {
    #[cfg(target_os = "windows")]
    {
        windows_package::has_identity()
    }
    #[cfg(target_os = "linux")]
    {
        std::path::Path::new("/.flatpak-info").exists()
            || std::env::current_exe()
                .is_ok_and(|exe| runs_from_snap(&exe, std::env::var_os("SNAP")))
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        false
    }
}

/// `SNAP` alone proves nothing: it is inherited, so an AppImage started from a
/// snap's terminal has it too. The program must also live inside that snap.
#[cfg(any(target_os = "linux", test))]
fn runs_from_snap(exe: &std::path::Path, snap: Option<std::ffi::OsString>) -> bool {
    snap.is_some_and(|dir| !dir.is_empty() && exe.starts_with(dir))
}

#[tauri::command(rename = "is_store_install")]
pub fn is_store_install_command() -> bool {
    is_store_install()
}

/// Where to put short-lived files. A packaged Windows app gets its own real
/// folder: its writes to %TEMP% may be redirected, and the WebView2 process that
/// has to open the file is not part of the package.
#[cfg(any(target_os = "windows", target_os = "macos"))]
pub fn temp_dir() -> std::path::PathBuf {
    #[cfg(target_os = "windows")]
    if let Some(dir) = windows_package::temp_dir() {
        return dir;
    }
    std::env::temp_dir()
}

/// Everything that must happen before the first window exists. False means the
/// app can't run here and the user has been told why.
#[cfg(target_os = "windows")]
pub fn prepare() -> bool {
    if tauri::webview_version().is_err() {
        windows_package::explain_missing_webview();
        return false;
    }
    if let Some(data) = windows_package::data_dir() {
        bring_over_website_profile(&data);
        // WebView2 reads this before its own arguments, so every window of the
        // app, the hidden PDF one included, ends up in this folder.
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &data);
    }
    true
}

#[cfg(not(target_os = "windows"))]
pub fn prepare() -> bool {
    true
}

/// First start of the store copy: take over what the website version knows.
///
/// Two starts at once (two files opened together) both come here, before the
/// single-instance lock exists, so a lock file lets the second one wait for the
/// first. Windows drops it when a process ends, however that happens. The copy
/// can fail for a moment, because the browser of a website version closed just
/// now still holds its files. Nothing is copied on a later start, so giving up
/// silently would lose the settings for good. STORE-07.
#[cfg(target_os = "windows")]
fn bring_over_website_profile(data: &std::path::Path) {
    let webview = data.join("EBWebView");
    let key_missing = data.join("ai-key-not-copied");
    if webview.exists() {
        if key_missing.exists() && crate::commands::copy_ai_key_to_store_copy(false) {
            let _ = std::fs::remove_file(&key_missing);
        }
        return;
    }
    let Some(old) = website_profile() else {
        return;
    };
    let import = || -> std::io::Result<()> {
        // Held until the copy is complete.
        let lock = std::fs::File::create(data.join("import.lock"))?;
        lock.lock()?;
        if webview.exists() || windows_package::another_copy_is_running() {
            return Ok(());
        }
        import_profile(&old, &webview)?;
        // The password store can be busy for a moment. The next start tries again.
        if !crate::commands::copy_ai_key_to_store_copy(true) {
            let _ = std::fs::write(&key_missing, "");
        }
        Ok(())
    };
    loop {
        for _ in 0..20 {
            match import() {
                Ok(()) => return,
                // Only "in use by another program" passes by itself; a full disk
                // doesn't, and trying it 20 times just keeps the window away.
                Err(error) if !matches!(error.raw_os_error(), Some(32 | 33)) => break,
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(250)),
            }
        }
        if !windows_package::ask_to_retry_import() {
            return;
        }
    }
}

/// The browser profile of a website copy, when this user has one.
#[cfg(target_os = "windows")]
fn website_profile() -> Option<std::path::PathBuf> {
    let local = std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
    let profile = local.join("com.saqla.marklite").join("EBWebView");
    profile.is_dir().then_some(profile)
}

/// Settings, open tabs, unsaved text and chats, and the file history. The rest
/// of a profile is caches, which the browser builds again.
#[cfg(any(target_os = "windows", test))]
const PROFILE_DATA: [&str; 2] = ["Local Storage", "IndexedDB"];

/// The new profile appears under its real name only when it is complete, so a
/// crash or power cut halfway can't leave half a database that the next start
/// would take for the real one. STORE-07.
#[cfg(any(target_os = "windows", test))]
fn import_profile(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    let unfinished = to.with_extension("importing");
    if unfinished.exists() {
        std::fs::remove_dir_all(&unfinished)?;
    }
    std::fs::create_dir_all(&unfinished)?;
    copy_profile(from, &unfinished)?;
    std::fs::rename(&unfinished, to)
}

/// Copy what matters from the website version's profile, once, so moving to the
/// store version keeps it. The original is only read. All or nothing: a
/// half-copied database would be worse than starting fresh. STORE-03.
#[cfg(any(target_os = "windows", test))]
fn copy_profile(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    let result = PROFILE_DATA.iter().try_for_each(|name| {
        let source = from.join("Default").join(name);
        if source.is_dir() {
            copy_tree(&source, &to.join("Default").join(name))?;
        }
        Ok(())
    });
    if result.is_err() {
        let _ = std::fs::remove_dir_all(to);
    }
    result
}

#[cfg(any(target_os = "windows", test))]
fn copy_tree(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
mod windows_package {
    use std::path::PathBuf;
    use windows::core::{w, HSTRING};
    use windows::Storage::{ApplicationData, StorageFolder};
    use windows::Win32::Foundation::{CloseHandle, APPMODEL_ERROR_NO_PACKAGE};
    use windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;
    use windows::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDRETRY, IDYES, MB_ICONERROR, MB_ICONWARNING, MB_RETRYCANCEL, MB_YESNO,
        SW_SHOWNORMAL,
    };

    pub fn has_identity() -> bool {
        let mut length = 0u32;
        // Asks only for the length: outside a package this is the one error.
        unsafe { GetCurrentPackageFullName(&mut length, None) != APPMODEL_ERROR_NO_PACKAGE }
    }

    fn folder(
        pick: impl Fn(&ApplicationData) -> windows::core::Result<StorageFolder>,
    ) -> Option<PathBuf> {
        if !has_identity() {
            return None;
        }
        let path: HSTRING = ApplicationData::Current()
            .and_then(|data| pick(&data)?.Path())
            .ok()?;
        Some(PathBuf::from(path.to_os_string()))
    }

    pub fn data_dir() -> Option<PathBuf> {
        // Should Windows ever not name the folder, a folder of our own still keeps
        // this copy out of the website version's database.
        folder(ApplicationData::LocalFolder).or_else(|| {
            let local = PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
            let own = local.join("com.saqla.marklite.store");
            (has_identity() && std::fs::create_dir_all(&own).is_ok()).then_some(own)
        })
    }

    pub fn temp_dir() -> Option<PathBuf> {
        folder(ApplicationData::TemporaryFolder)
    }

    /// The single-instance plugin's lock. While a website copy holds it, its
    /// database is in use and this process is about to hand over and exit.
    pub fn another_copy_is_running() -> bool {
        match unsafe {
            OpenMutexW(
                SYNCHRONIZATION_SYNCHRONIZE,
                false,
                w!("com.saqla.marklite-sim"),
            )
        } {
            Ok(handle) => {
                let _ = unsafe { CloseHandle(handle) };
                true
            }
            Err(_) => false,
        }
    }

    pub fn ask_to_retry_import() -> bool {
        let answer = unsafe {
            MessageBoxW(
                None,
                w!("Paperling could not bring over the settings, open notes and file history of the version from the website, because another program is using them or the disk is full.\n\nClose the other Paperling, check the free space and choose Retry. With Cancel, this version starts with fresh settings. Your note files are not affected."),
                w!("Paperling"),
                MB_RETRYCANCEL | MB_ICONWARNING,
            )
        };
        answer == IDRETRY
    }

    /// Without WebView2 there is no window to show a message in, and the app
    /// used to end without a word. Windows 11 has it; a few Windows 10 PCs and
    /// the portable copy may not. STORE-04.
    pub fn explain_missing_webview() {
        let answer = unsafe {
            MessageBoxW(
                None,
                w!("Paperling needs the Microsoft Edge WebView2 Runtime, which is missing on this PC. It is a free part of Windows from Microsoft.\n\nOpen the download page now? Start Paperling again after installing it."),
                w!("Paperling"),
                MB_YESNO | MB_ICONERROR,
            )
        };
        if answer == IDYES {
            unsafe {
                ShellExecuteW(
                    None,
                    w!("open"),
                    w!("https://developer.microsoft.com/microsoft-edge/webview2/consumer/"),
                    None,
                    None,
                    SW_SHOWNORMAL,
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{copy_profile, import_profile, runs_from_snap};
    use std::path::{Path, PathBuf};

    fn test_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("paperling-store-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_a_program_inside_the_snap_counts_as_the_snap() {
        let snap = Some("/snap/paperling/3".into());
        assert!(runs_from_snap(
            Path::new("/snap/paperling/3/usr/bin/paperling"),
            snap.clone()
        ));
        // An AppImage started from another snap's terminal inherits SNAP.
        assert!(!runs_from_snap(
            Path::new("/home/me/Paperling.AppImage"),
            snap
        ));
        assert!(!runs_from_snap(Path::new("/usr/bin/paperling"), None));
        assert!(!runs_from_snap(
            Path::new("/usr/bin/paperling"),
            Some("".into())
        ));
    }

    #[test]
    fn settings_and_history_are_copied_and_the_original_stays() {
        let dir = test_dir("copy");
        let (old, new) = (dir.join("old"), dir.join("new"));
        let storage = old.join("Default/Local Storage/leveldb");
        std::fs::create_dir_all(&storage).unwrap();
        std::fs::write(storage.join("000003.log"), "settings").unwrap();
        std::fs::create_dir_all(old.join("Default/Cache")).unwrap();
        std::fs::write(old.join("Default/Cache/data_0"), "cache").unwrap();

        copy_profile(&old, &new).unwrap();
        let copied = new.join("Default/Local Storage/leveldb/000003.log");
        assert_eq!(std::fs::read_to_string(copied).unwrap(), "settings");
        assert!(!new.join("Default/Cache").exists());
        assert_eq!(
            std::fs::read_to_string(storage.join("000003.log")).unwrap(),
            "settings"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn what_an_interrupted_copy_left_is_not_used() {
        let dir = test_dir("interrupted");
        let (old, new) = (dir.join("old"), dir.join("EBWebView"));
        std::fs::create_dir_all(old.join("Default/IndexedDB")).unwrap();
        std::fs::write(old.join("Default/IndexedDB/whole"), "2").unwrap();
        let unfinished = dir.join("EBWebView.importing/Default/IndexedDB");
        std::fs::create_dir_all(&unfinished).unwrap();
        std::fs::write(unfinished.join("half"), "1").unwrap();

        import_profile(&old, &new).unwrap();
        assert!(new.join("Default/IndexedDB/whole").exists());
        assert!(!new.join("Default/IndexedDB/half").exists());
        assert!(!dir.join("EBWebView.importing").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_failed_copy_leaves_nothing_behind() {
        let dir = test_dir("fail");
        let (old, new) = (dir.join("old"), dir.join("new"));
        std::fs::create_dir_all(old.join("Default/Local Storage")).unwrap();
        std::fs::write(old.join("Default/Local Storage/a"), "1").unwrap();
        std::fs::create_dir_all(old.join("Default/IndexedDB")).unwrap();
        std::fs::write(old.join("Default/IndexedDB/b"), "2").unwrap();
        // A file where the second folder has to go makes that copy fail.
        std::fs::create_dir_all(new.join("Default")).unwrap();
        std::fs::write(new.join("Default/IndexedDB"), "in the way").unwrap();

        assert!(copy_profile(&old, &new).is_err());
        assert!(!new.exists());
        assert!(old.join("Default/Local Storage/a").exists());
        std::fs::remove_dir_all(&dir).ok();
    }
}
