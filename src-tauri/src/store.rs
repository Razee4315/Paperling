//! What is different when an app store installed this copy. STORE-01.
//!
//! The Microsoft Store package holds the same program as the website installer.
//! It is told apart at run time, by the identity Windows gives a packaged app,
//! so there is no second build that could drift from the tested one. Snap and
//! Flatpak are recognised at run time too. The Nix flake marks its own build.
//!
//! Two things change in such a copy:
//!  - updates are managed externally, so lib.rs never registers the updater.
//!  - on Windows it keeps its data in its own package folder. Windows redirects
//!    only NEW files under AppData for a packaged app, while files that already
//!    exist there are changed in place. Sharing `com.saqla.marklite` with a
//!    website copy would leave one browser database half in each place, and
//!    settings, unsaved text and file history live in that database. STORE-02.

/// True when an external package manager handles updates for this copy.
pub fn is_store_install() -> bool {
    #[cfg(target_os = "windows")]
    {
        windows_package::has_identity()
    }
    #[cfg(target_os = "linux")]
    {
        managed_linux_install(
            option_env!("PAPERLING_NIX_PACKAGE"),
            std::path::Path::new("/.flatpak-info").exists(),
            std::env::current_exe().is_ok_and(|exe| runs_from_snap(&exe, std::env::var_os("SNAP"))),
        )
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        false
    }
}

/// PKG-03. A direct Cargo build has no installer identity. The flake marks
/// its executable at compile time so running an AppImage from a Nix shell
/// cannot suppress that AppImage's update checks.
#[cfg(any(target_os = "linux", test))]
fn managed_linux_install(nix_marker: Option<&str>, flatpak: bool, snap: bool) -> bool {
    nix_marker == Some("1") || flatpak || snap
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

#[cfg(target_os = "windows")]
static STORE_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

#[cfg(any(target_os = "windows", test))]
const KEY_BLOCKER: &str = "ai-key-not-copied";

// STORE-09. An old installation's Credential Manager entry can survive
// uninstall. The import marker remains a read barrier across crashes, failed
// key copies and restarts. Never infer ownership from an entry's existence.
#[cfg(target_os = "windows")]
pub fn ai_key_read_allowed() -> bool {
    !windows_package::has_identity() || STORE_DIR.get().is_some_and(|dir| key_read_allowed(dir))
}

#[cfg(target_os = "windows")]
pub fn acknowledge_ai_key() -> Result<(), String> {
    if !windows_package::has_identity() {
        return Ok(());
    }
    let dir = STORE_DIR.get().ok_or("Store profile unavailable")?;
    clear_key_blocker(dir).map_err(|_| "Could not confirm the Store credential change".to_string())
}

#[cfg(any(target_os = "windows", test))]
fn key_read_allowed(data: &std::path::Path) -> bool {
    matches!(profile_directory(data), Ok(true))
        && matches!(plain_metadata(&data.join(KEY_BLOCKER)), Ok(None))
}

#[cfg(any(target_os = "windows", test))]
fn clear_key_blocker(data: &std::path::Path) -> std::io::Result<()> {
    match std::fs::remove_file(data.join(KEY_BLOCKER)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

/// Everything that must happen before the first window exists. False means the
/// app can't run here and the user has been told why.
#[cfg(target_os = "windows")]
pub fn prepare() -> bool {
    if tauri::webview_version().is_err() {
        windows_package::explain_missing_webview();
        return false;
    }
    if !windows_package::has_identity() {
        return true;
    }
    // STORE-10. A transient failure to locate LocalState cannot switch
    // WebView2 to a different database, especially the website copy's.
    loop {
        if let Some(data) = windows_package::data_dir() {
            if prepare_store_profile(&data).is_ok() {
                let chosen = STORE_DIR.get_or_init(|| data);
                std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", chosen);
                return true;
            }
        }
        if !windows_package::ask_to_retry_storage() {
            return false;
        }
    }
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
fn prepare_store_profile(data: &std::path::Path) -> std::io::Result<()> {
    if !data.is_absolute() || !profile_directory(data)? {
        return Err(std::io::Error::other("Missing package storage"));
    }
    let lock_path = data.join("import.lock");
    if plain_metadata(&lock_path)?.is_some_and(|meta| !meta.is_file()) {
        return Err(std::io::Error::other("Invalid import lock"));
    }
    let lock = std::fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)?;
    lock.lock()?;
    if !begin_store_profile(data)? {
        return Ok(());
    }
    // A recently closed website copy may still own its mutex. Give it a
    // short grace period before handing off to a live instance.
    if windows_package::another_copy_is_running() {
        std::thread::sleep(std::time::Duration::from_millis(250));
        if windows_package::another_copy_is_running() {
            return Ok(());
        }
    }
    let mut selected = None;
    let mut import = || -> std::io::Result<()> {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .filter(|dir| dir.is_absolute())
            .ok_or_else(|| std::io::Error::other("Missing local application folder"))?;
        attempt_import(
            data,
            &local,
            &mut selected,
            windows_package::another_copy_is_running,
            crate::commands::copy_ai_key_to_store_copy,
        )
    };
    loop {
        for _ in 0..20 {
            match import() {
                Ok(()) => return Ok(()),
                // Retry file sharing violations and a changing snapshot.
                // Permanent errors (e.g. a full disk) go straight to the UI.
                Err(error)
                    if error.kind() != std::io::ErrorKind::Interrupted
                        && !matches!(error.raw_os_error(), Some(32 | 33)) =>
                {
                    break
                }
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(250)),
            }
        }
        if !windows_package::ask_to_retry_import() {
            return Ok(());
        }
    }
}

/// Only a genuinely missing entry is optional. Permission failures,
/// dangling links, junctions and unexpected file types must stop a copy.
#[cfg(any(target_os = "windows", test))]
fn plain_metadata(path: &std::path::Path) -> std::io::Result<Option<std::fs::Metadata>> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(std::io::Error::other("Unexpected profile reparse point"));
        }
    }
    if !meta.is_dir() && !meta.is_file() {
        return Err(std::io::Error::other("Unexpected profile entry"));
    }
    Ok(Some(meta))
}

#[cfg(any(target_os = "windows", test))]
fn profile_directory(path: &std::path::Path) -> std::io::Result<bool> {
    match plain_metadata(path)? {
        None => Ok(false),
        Some(meta) if meta.is_dir() => Ok(true),
        Some(_) => Err(std::io::Error::other("Expected a profile directory")),
    }
}

/// The marker must be durable before either a copied profile or a fresh
/// one becomes visible. Reuse a marker left by an interrupted first launch.
#[cfg(any(target_os = "windows", test))]
fn begin_store_profile(data: &std::path::Path) -> std::io::Result<bool> {
    if profile_directory(&data.join("EBWebView"))? {
        return Ok(false);
    }
    // Run while holding import.lock, even if the website copy disappeared.
    // Never erase an unrecognized directory solely because its name matches.
    clear_staged_import(&data.join("EBWebView.importing"))?;
    clear_staged_import(&data.join("EBWebView.importing-v2"))?;
    let marker = data.join(KEY_BLOCKER);
    match plain_metadata(&marker)? {
        None => std::fs::File::create_new(marker)?.sync_all()?,
        Some(meta) if meta.is_file() => {}
        Some(_) => return Err(std::io::Error::other("Invalid credential marker")),
    }
    Ok(true)
}

#[cfg(any(target_os = "windows", test))]
mod profile;

#[cfg(any(target_os = "windows", test))]
struct ImportSource {
    profile: std::path::PathBuf,
    databases: Vec<&'static str>,
    required: profile::Required,
    website: bool,
}

#[cfg(any(target_os = "windows", test))]
fn import_source(local: &std::path::Path) -> std::io::Result<Option<ImportSource>> {
    if !profile_directory(local)? {
        return Err(std::io::ErrorKind::NotFound.into());
    }
    // Recover the former Store fallback once if it contains a profile.
    // Always run in LocalState, even when the old source still exists.
    for (folder, website) in [
        ("com.saqla.marklite.store", false),
        ("com.saqla.marklite", true),
    ] {
        let root = local.join(folder);
        let profile = root.join("EBWebView");
        let default = profile.join("Default");
        if !profile_directory(&root)?
            || !profile_directory(&profile)?
            || !profile_directory(&default)?
        {
            continue;
        }
        let databases = databases(&default)?;
        if databases.is_empty() {
            continue;
        }
        let required = profile::Inventory::read(&default, &databases)?.required;
        // Empty folders and diagnostic logs from an abandoned Store
        // launch must not take precedence over real website settings.
        let populated = required.iter().any(|data| {
            !matches!(
                data,
                profile::Content::Current(_) | profile::Content::Manifest(_)
            )
        });
        if website || populated {
            return Ok(Some(ImportSource {
                profile,
                databases,
                required,
                website,
            }));
        }
    }
    Ok(None)
}

// STORE-11. Keep the same source and expected databases for automatic and
// manual retries. A vanished database must never turn into a successful
// partial import, or make us silently switch from a Store to a website copy.
#[cfg(any(target_os = "windows", test))]
fn attempt_import(
    data: &std::path::Path,
    local: &std::path::Path,
    selected: &mut Option<ImportSource>,
    is_running: impl Fn() -> bool,
    copy_key: impl FnOnce() -> bool,
) -> std::io::Result<()> {
    if selected.is_none() {
        *selected = import_source(local)?;
    }
    if let Some(source) = selected.as_ref() {
        finish_import(data, source, is_running, copy_key)?;
    }
    Ok(())
}

// A website launch between profile publication and credential adoption
// leaves the durable key blocker in place, even if a copy already started.
#[cfg(any(target_os = "windows", test))]
fn copy_while_idle(is_running: impl Fn() -> bool, copy: impl FnOnce() -> bool) -> bool {
    !is_running() && copy() && !is_running()
}

#[cfg(any(target_os = "windows", test))]
fn finish_import(
    data: &std::path::Path,
    source: &ImportSource,
    is_running: impl Fn() -> bool,
    copy_key: impl FnOnce() -> bool,
) -> std::io::Result<()> {
    let copied_settings = import_profile(
        &source.profile,
        &data.join("EBWebView"),
        &source.databases,
        &source.required,
        &is_running,
    )?;
    // Only this import can pair the website's credential with the settings
    // just copied. On failure keep the marker until an explicit key change.
    // Neither a prior Store copy nor history alone carries the website's
    // server settings. Its Local Storage must actually have been copied.
    if source.website && copied_settings && copy_while_idle(is_running, copy_key) {
        let _ = clear_key_blocker(data);
    }
    Ok(())
}

/// Settings, open tabs, unsaved text and chats, and the file history. The rest
/// of a profile is caches, which the browser builds again.
#[cfg(any(target_os = "windows", test))]
const PROFILE_DATA: [&str; 2] = ["Local Storage", "IndexedDB"];

#[cfg(any(target_os = "windows", test))]
fn databases(default: &std::path::Path) -> std::io::Result<Vec<&'static str>> {
    let mut present = Vec::new();
    for name in PROFILE_DATA {
        if profile_directory(&default.join(name))? {
            present.push(name);
        }
    }
    Ok(present)
}

// STORE-12. Mark a staging directory before copying any user data. A
// later fresh start can recognize and clear our incomplete private copy
// even when there is no longer an import source.
#[cfg(any(target_os = "windows", test))]
const IMPORT_MARK: &str = ".paperling-profile-in-progress";

#[cfg(any(target_os = "windows", test))]
fn clear_staged_import(stage: &std::path::Path) -> std::io::Result<()> {
    if !profile_directory(stage)? {
        return Ok(());
    }
    let marker = stage.join(IMPORT_MARK);
    if !plain_metadata(&marker)?.is_some_and(|m| m.is_file() && m.len() == 0) {
        return Ok(());
    }
    // No caches or unrelated files belong at the top level of our copy.
    for entry in std::fs::read_dir(stage)? {
        let entry = entry?;
        if entry.file_name() != IMPORT_MARK
            && (entry.file_name() != "Default" || !profile_directory(&entry.path())?)
        {
            return Ok(());
        }
    }
    std::fs::remove_dir_all(stage)
}

/// The new profile appears under its real name only when it is complete, so a
/// crash or power cut halfway can't leave half a database that the next start
/// would take for the real one. Returns whether Local Storage contained
/// any data. STORE-07/11.
#[cfg(any(target_os = "windows", test))]
fn import_profile(
    from: &std::path::Path,
    to: &std::path::Path,
    expected: &[&str],
    required: &profile::Required,
    is_running: impl FnOnce() -> bool,
) -> std::io::Result<bool> {
    if profile_directory(to)? {
        return Err(std::io::ErrorKind::AlreadyExists.into());
    }
    let mut unfinished = to.with_extension("importing");
    clear_staged_import(&unfinished)?;
    if profile_directory(&unfinished)? {
        // An older, unmarked directory might be the user's only copy.
        unfinished = to.with_extension("importing-v2");
        clear_staged_import(&unfinished)?;
    }
    std::fs::create_dir(&unfinished)?;
    let result = (|| {
        std::fs::File::create_new(unfinished.join(IMPORT_MARK))?.sync_all()?;
        let copied_settings = copy_profile(from, &unfinished, expected, required)?;
        if is_running() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "Another copy opened during import",
            ));
        }
        std::fs::rename(&unfinished, to)?;
        let _ = std::fs::remove_file(to.join(IMPORT_MARK));
        Ok(copied_settings)
    })();
    if result.is_err() {
        // Only remove staging we created ourselves. Never remove a
        // profile that appeared at the destination during the import.
        let _ = std::fs::remove_dir_all(&unfinished);
    }
    result
}

/// Copy what matters from the website version's profile, once, so moving to the
/// store version keeps it. The original is only read. All or nothing: a
/// half-copied database would be worse than starting fresh. STORE-03.
#[cfg(any(target_os = "windows", test))]
fn copy_profile(
    from: &std::path::Path,
    to: &std::path::Path,
    expected: &[&str],
    required: &profile::Required,
) -> std::io::Result<bool> {
    if !profile_directory(from)? || expected.is_empty() {
        return Err(std::io::ErrorKind::NotFound.into());
    }
    let default = from.join("Default");
    let inventory = profile::Inventory::read(&default, expected)?;
    inventory.copy_to(&default, &to.join("Default"), expected, required)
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
        folder(ApplicationData::LocalFolder)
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

    pub fn ask_to_retry_storage() -> bool {
        let answer = unsafe {
            MessageBoxW(
                None,
                w!("Paperling cannot access its Microsoft Store data folder. Opening a different folder could hide your saved settings and unsaved notes.\n\nCheck storage access and available space, then choose Retry. Cancel closes Paperling."),
                w!("Paperling"),
                MB_RETRYCANCEL | MB_ICONERROR,
            )
        };
        answer == IDRETRY
    }

    pub fn ask_to_retry_import() -> bool {
        let answer = unsafe {
            MessageBoxW(
                None,
                w!("Paperling could not import your previous settings, open notes and file history.\n\nClose other copies of Paperling, check folder access and free space, then choose Retry. Cancel starts with fresh settings and leaves your previous data in place."),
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
    use super::{
        attempt_import, begin_store_profile, clear_key_blocker, copy_profile, finish_import,
        import_profile, import_source, key_read_allowed, managed_linux_install, runs_from_snap,
        KEY_BLOCKER,
    };
    use std::path::{Path, PathBuf};

    fn test_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("paperling-store-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn linux_update_checks_skip_nix_flatpak_and_snap_packages() {
        assert!(managed_linux_install(Some("1"), false, false));
        assert!(managed_linux_install(None, true, false));
        assert!(managed_linux_install(None, false, true));
        assert!(!managed_linux_install(None, false, false));
        assert!(!managed_linux_install(Some("0"), false, false));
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

    fn manifest(dir: &Path, suffix: &str) {
        let name = format!("MANIFEST-{suffix}");
        std::fs::write(dir.join(&name), "manifest").unwrap();
        std::fs::write(dir.join("CURRENT"), format!("{name}\n")).unwrap();
    }

    #[test]
    fn torn_manifest_cannot_publish_even_if_an_older_generation_remains() {
        let dir = test_dir("manifest");
        let storage = dir.join("com.saqla.marklite/EBWebView/Default/Local Storage/leveldb");
        std::fs::create_dir_all(&storage).unwrap();
        std::fs::write(storage.join("000001.log"), "settings").unwrap();
        manifest(&storage, "000001");
        let source = import_source(&dir).unwrap().unwrap();
        assert!(begin_store_profile(&dir).unwrap());
        let retry = || {
            let result = finish_import(&dir, &source, || false, || panic!("invalid profile"));
            assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::Interrupted);
            assert!(!dir.join("EBWebView").exists());
            assert!(!dir.join("EBWebView.importing").exists());
            assert!(!key_read_allowed(&dir));
        };
        let current = storage.join("CURRENT");
        std::fs::remove_file(&current).unwrap();
        retry();
        for invalid in [
            "",
            "../MANIFEST-000001\n",
            "MANIFEST-000001",
            "MANIFEST-000002\n",
        ] {
            std::fs::write(&current, invalid).unwrap();
            retry();
        }
        std::fs::write(storage.join("MANIFEST-000002"), "").unwrap();
        retry();
        manifest(&storage, "000002");
        finish_import(&dir, &source, || false, || true).unwrap();
        assert!(key_read_allowed(&dir));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_new_website_instance_prevents_publication_before_key_import() {
        let dir = test_dir("handoff");
        let storage = dir.join("com.saqla.marklite/EBWebView/Default/Local Storage/leveldb");
        std::fs::create_dir_all(&storage).unwrap();
        std::fs::write(storage.join("000001.log"), "settings").unwrap();
        manifest(&storage, "000001");
        let source = import_source(&dir).unwrap().unwrap();
        assert!(begin_store_profile(&dir).unwrap());
        let error = finish_import(
            &dir,
            &source,
            || {
                assert!(dir
                    .join("EBWebView.importing/Default/Local Storage/leveldb/CURRENT")
                    .is_file());
                true
            },
            || panic!("website running"),
        )
        .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::Interrupted);
        assert!(!dir.join("EBWebView").exists());
        assert!(!dir.join("EBWebView.importing").exists());
        assert!(!key_read_allowed(&dir));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn settings_and_history_are_copied_and_the_original_stays() {
        let dir = test_dir("copy");
        let (old, new) = (dir.join("old"), dir.join("new"));
        let storage = old.join("Default/Local Storage/leveldb");
        std::fs::create_dir_all(&storage).unwrap();
        manifest(&storage, "000001");
        std::fs::write(storage.join("000003.log"), "settings").unwrap();
        std::fs::create_dir_all(old.join("Default/Cache")).unwrap();
        std::fs::write(old.join("Default/Cache/data_0"), "cache").unwrap();

        copy_profile(
            &old,
            &new,
            &["Local Storage"],
            &super::profile::Required::new(),
        )
        .unwrap();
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
        std::fs::File::create_new(dir.join("EBWebView.importing").join(super::IMPORT_MARK))
            .unwrap();
        std::fs::write(unfinished.join("half"), "1").unwrap();

        import_profile(
            &old,
            &new,
            &["IndexedDB"],
            &super::profile::Required::new(),
            || false,
        )
        .unwrap();
        assert!(new.join("Default/IndexedDB/whole").exists());
        assert!(!new.join("Default/IndexedDB/half").exists());
        assert!(!dir.join("EBWebView.importing").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_fresh_start_only_clears_our_recognized_private_staging() {
        let dir = test_dir("abandoned");
        let stage = dir.join("EBWebView.importing");
        let db = stage.join("Default/IndexedDB");
        std::fs::create_dir_all(&db).unwrap();
        std::fs::write(db.join("history"), "private draft").unwrap();
        assert!(begin_store_profile(&dir).unwrap());
        assert!(db.join("history").exists());
        std::fs::File::create_new(stage.join(super::IMPORT_MARK)).unwrap();
        assert!(begin_store_profile(&dir).unwrap());
        assert!(!stage.exists());
        assert!(!key_read_allowed(&dir));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_empty_legacy_database_does_not_hide_a_website_profile() {
        let dir = test_dir("empty-legacy");
        let leveldb = dir.join("com.saqla.marklite.store/EBWebView/Default/Local Storage/leveldb");
        std::fs::create_dir_all(&leveldb).unwrap();
        std::fs::write(leveldb.join("LOCK"), "").unwrap();
        std::fs::write(leveldb.join("LOG"), "started").unwrap();
        manifest(&leveldb, "000001");
        std::fs::write(leveldb.join("000030.dbtmp"), "uncommitted").unwrap();
        std::fs::write(leveldb.join("000001.log"), "").unwrap();
        let db = dir.join("com.saqla.marklite.store/EBWebView/Default/IndexedDB");
        std::fs::create_dir_all(&db).unwrap();
        let web = dir.join("com.saqla.marklite/EBWebView/Default/Local Storage/leveldb");
        std::fs::create_dir_all(&web).unwrap();
        manifest(&web, "000001");
        std::fs::write(web.join("000003.ldb"), "website").unwrap();
        std::fs::create_dir(db.join("app.indexeddb.leveldb")).unwrap();
        std::fs::write(leveldb.join("000001.log"), "data").unwrap();
        assert!(!import_source(&dir).unwrap().unwrap().website);
        std::fs::write(leveldb.join("000001.log"), "").unwrap();
        let source = import_source(&dir).unwrap().unwrap();
        assert!(source.website);
        assert!(begin_store_profile(&dir).unwrap());
        finish_import(&dir, &source, || false, || true).unwrap();
        assert!(key_read_allowed(&dir));
        assert!(db.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn retries_require_the_populated_origin_but_allow_rotating_logs_and_buckets() {
        let dir = test_dir("nested");
        let web = dir.join("com.saqla.marklite/EBWebView/Default");
        let storage = web.join("Local Storage/leveldb");
        let origin = web.join("IndexedDB/paperling.indexeddb.leveldb");
        let blobs = web.join("IndexedDB/paperling.indexeddb.blob");
        std::fs::create_dir_all(&storage).unwrap();
        std::fs::create_dir_all(&origin).unwrap();
        std::fs::create_dir_all(blobs.join("1/a")).unwrap();
        manifest(&storage, "000001");
        std::fs::write(storage.join("000003.log"), "settings").unwrap();
        manifest(&origin, "000001");
        std::fs::write(origin.join("000001.ldb"), "history").unwrap();
        std::fs::write(blobs.join("1/a/file"), "record").unwrap();
        assert!(begin_store_profile(&dir).unwrap());
        let mut selected = None;
        let staging = dir.join("EBWebView.importing");
        std::fs::write(&staging, "blocked").unwrap();
        let mut attempt = || attempt_import(&dir, &dir, &mut selected, || false, || true);
        assert!(attempt().is_err());
        std::fs::remove_file(&staging).unwrap();
        std::fs::remove_dir_all(&storage).unwrap();
        assert!(attempt().is_err());
        std::fs::create_dir(&storage).unwrap();
        std::fs::write(storage.join("LOG"), "startup").unwrap();
        manifest(&storage, "000004");
        assert!(attempt().is_err());
        std::fs::write(storage.join("000004.ldb"), "settings").unwrap();
        std::fs::remove_file(origin.join("000001.ldb")).unwrap();
        assert!(attempt().is_err());
        assert!(!staging.exists());
        assert!(!dir.join("EBWebView").exists());
        assert!(!key_read_allowed(&dir));
        std::fs::write(origin.join("000002.ldb"), "history").unwrap();
        std::fs::rename(blobs.join("1/a"), blobs.join("1/b")).unwrap();
        attempt().unwrap();
        let installed = dir.join("EBWebView/Default");
        assert!(installed.join("Local Storage/leveldb/000004.ldb").is_file());
        assert!(installed
            .join("IndexedDB/paperling.indexeddb.blob/1/b/file")
            .is_file());
        assert!(key_read_allowed(&dir));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_change_after_inventory_is_retryable_even_if_all_databases_remain() {
        let dir = test_dir("mid-copy");
        let default = dir.join("Default");
        let db = default.join("IndexedDB");
        std::fs::create_dir_all(&db).unwrap();
        std::fs::write(db.join("data"), "history").unwrap();
        let expected = ["IndexedDB"];
        let before = super::profile::Inventory::read(&default, &expected).unwrap();
        std::fs::write(db.join("new"), "arrived").unwrap();
        let error = before
            .copy_to(&default, &dir.join("staging"), &expected, &before.required)
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::Interrupted);
        std::fs::write(db.join("data"), "").unwrap();
        let truncated = super::profile::Inventory::read(&default, &expected).unwrap();
        assert!(truncated
            .copy_to(&default, &dir.join("retry"), &expected, &before.required)
            .is_err());
        std::fs::remove_file(db.join("data")).unwrap();
        let after = super::profile::Inventory::read(&default, &expected).unwrap();
        assert!(after
            .copy_to(&default, &dir.join("retry"), &expected, &before.required)
            .is_err());
        assert!(!dir.join("retry").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failed_copy_leaves_nothing_behind() {
        let dir = test_dir("fail");
        let (old, new) = (dir.join("old"), dir.join("new"));
        std::fs::create_dir_all(old.join("Default/Local Storage")).unwrap();
        std::fs::write(old.join("Default/Local Storage/a"), "1").unwrap();
        // A file in place of the second source database used to be
        // skipped, publishing the first database as a complete profile.
        std::fs::write(old.join("Default/IndexedDB"), "not a directory").unwrap();

        assert!(import_profile(
            &old,
            &new,
            &["Local Storage", "IndexedDB"],
            &super::profile::Required::new(),
            || false
        )
        .is_err());
        assert!(!new.with_extension("importing").exists());
        assert!(!new.exists());
        assert!(old.join("Default/Local Storage/a").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn failed_key_import_and_interruption_never_adopt_an_older_store_entry() {
        let dir = test_dir("key-blocker");
        let data = dir.join("LocalState");
        std::fs::create_dir(&data).unwrap();
        let storage = dir.join("com.saqla.marklite/EBWebView/Default/Local Storage/leveldb");
        std::fs::create_dir_all(&storage).unwrap();
        manifest(&storage, "000001");
        std::fs::write(storage.join("000001.ldb"), "website").unwrap();
        let source = import_source(&dir).unwrap().unwrap();
        assert!(source.website);
        assert!(begin_store_profile(&data).unwrap());
        assert!(!key_read_allowed(&data));
        // Simulate a restart after creating the marker but before the copy.
        assert!(begin_store_profile(&data).unwrap());
        finish_import(
            &data,
            &source,
            || false,
            || {
                assert!(data.join("EBWebView/Default/Local Storage").is_dir());
                assert!(!key_read_allowed(&data));
                false
            },
        )
        .unwrap();
        // Profile is now complete. Never retry against the later website
        // configuration or accept a key left by an earlier Store install.
        assert!(!begin_store_profile(&data).unwrap());
        assert!(!key_read_allowed(&data));
        clear_key_blocker(&data).unwrap(); // explicit successful key write
        assert!(key_read_allowed(&data));
        assert!(!begin_store_profile(&data).unwrap());
        assert!(key_read_allowed(&data));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_website_launch_during_key_transfer_keeps_the_marker() {
        let dir = test_dir("active-website");
        let storage = dir.join("com.saqla.marklite/EBWebView/Default/Local Storage/leveldb");
        std::fs::create_dir_all(&storage).unwrap();
        manifest(&storage, "000001");
        std::fs::write(storage.join("000001.log"), "settings").unwrap();
        let source = import_source(&dir).unwrap().unwrap();
        assert!(begin_store_profile(&dir).unwrap());
        let running = std::cell::Cell::new(false);
        finish_import(
            &dir,
            &source,
            || running.get(),
            || {
                running.set(true);
                true
            },
        )
        .unwrap();
        assert!(running.get());
        assert!(!super::copy_while_idle(
            || running.get(),
            || panic!("active website")
        ));
        assert!(!key_read_allowed(&dir));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn successful_matching_import_allows_key_reads() {
        let dir = test_dir("matched-key");
        // Abandoned origin with no records must not block unrelated data.
        let empty =
            dir.join("com.saqla.marklite/EBWebView/Default/IndexedDB/empty.indexeddb.leveldb");
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::write(empty.join("MANIFEST-000001"), "metadata").unwrap();
        let storage = dir.join("com.saqla.marklite/EBWebView/Default/Local Storage/leveldb");
        std::fs::create_dir_all(&storage).unwrap();
        manifest(&storage, "000001");
        std::fs::write(storage.join("000001.log"), "settings").unwrap();
        let source = import_source(&dir).unwrap().unwrap();
        assert!(begin_store_profile(&dir).unwrap());
        finish_import(&dir, &source, || false, || true).unwrap();
        assert!(key_read_allowed(&dir));
        assert!(!dir.join(KEY_BLOCKER).exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn history_without_website_settings_keeps_key_reads_blocked() {
        let dir = test_dir("history-only");
        let web = dir.join("com.saqla.marklite/EBWebView/Default");
        std::fs::create_dir_all(web.join("IndexedDB")).unwrap();
        std::fs::write(web.join("IndexedDB/history"), "notes").unwrap();
        for folder in ["absent", "empty", "diagnostic"] {
            if folder == "diagnostic" {
                std::fs::write(web.join("Local Storage/leveldb/LOG"), "startup").unwrap();
                std::fs::write(web.join("Local Storage/leveldb/other.log"), "diagnostic").unwrap();
            }
            if folder == "empty" {
                std::fs::create_dir_all(web.join("Local Storage/leveldb")).unwrap();
                std::fs::write(web.join("Local Storage/leveldb/LOCK"), "").unwrap();
            }
            let data = dir.join(folder);
            std::fs::create_dir(&data).unwrap();
            assert!(begin_store_profile(&data).unwrap());
            let source = import_source(&dir).unwrap().unwrap();
            finish_import(&data, &source, || false, || panic!("no settings")).unwrap();
            assert!(data.join("EBWebView/Default/IndexedDB/history").is_file());
            assert!(!key_read_allowed(&data));
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn retries_cannot_drop_a_database_or_switch_to_another_profile() {
        let dir = test_dir("retry");
        let web = dir.join("com.saqla.marklite/EBWebView/Default/Local Storage");
        let old = dir.join("com.saqla.marklite.store/EBWebView/Default");
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join("settings"), "website").unwrap();
        std::fs::create_dir_all(old.join("IndexedDB")).unwrap();
        std::fs::create_dir_all(old.join("Local Storage")).unwrap();
        std::fs::write(old.join("Local Storage/settings"), "store").unwrap();
        assert!(begin_store_profile(&dir).unwrap());

        // Fail the first attempt after selecting a source, then remove
        // first one database and then the entire selected profile.
        let staging = dir.join("EBWebView.importing");
        std::fs::write(&staging, "blocked").unwrap();
        let mut selected = None;
        let mut attempt = || {
            attempt_import(
                &dir,
                &dir,
                &mut selected,
                || false,
                || panic!("wrong source"),
            )
        };
        assert!(attempt().is_err());
        std::fs::remove_file(staging).unwrap();
        std::fs::remove_dir(old.join("IndexedDB")).unwrap();
        assert!(attempt().is_err());
        std::fs::remove_dir_all(&old).unwrap();
        assert!(attempt().is_err());
        assert!(!dir.join("EBWebView").exists());
        assert!(!key_read_allowed(&dir));

        // The original set comes back. It is safe to finish the same import.
        std::fs::create_dir_all(old.join("IndexedDB")).unwrap();
        std::fs::create_dir_all(old.join("Local Storage")).unwrap();
        std::fs::write(old.join("Local Storage/settings"), "store").unwrap();
        attempt().unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("EBWebView/Default/Local Storage/settings")).unwrap(),
            "store"
        );
        assert!(!key_read_allowed(&dir));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn legacy_store_profile_precedes_website_without_importing_website_credentials() {
        let dir = test_dir("legacy-store");
        let web = dir.join("com.saqla.marklite/EBWebView/Default/IndexedDB");
        let old = dir.join("com.saqla.marklite.store/EBWebView/Default/Local Storage");
        std::fs::create_dir_all(&web).unwrap();
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("settings"), "mine").unwrap();
        let source = import_source(&dir).unwrap().unwrap();
        assert!(!source.website);
        assert!(begin_store_profile(&dir).unwrap());
        finish_import(
            &dir,
            &source,
            || false,
            || panic!("wrong credential source"),
        )
        .unwrap();
        assert!(dir
            .join("EBWebView/Default/Local Storage/settings")
            .is_file());
        assert!(old.join("settings").is_file());
        assert!(!key_read_allowed(&dir));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn inaccessible_or_wrong_profile_types_are_not_fresh_installs() {
        let dir = test_dir("wrong-type");
        assert!(import_source(&dir).unwrap().is_none());
        let web = dir.join("com.saqla.marklite/EBWebView");
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(web.join("Default"), "not a folder").unwrap();
        assert!(import_source(&dir).is_err());

        let installed = dir.join("EBWebView");
        std::fs::write(&installed, "existing").unwrap();
        assert!(begin_store_profile(&dir).is_err());
        assert!(import_profile(
            &web,
            &installed,
            &["IndexedDB"],
            &super::profile::Required::new(),
            || false
        )
        .is_err());
        assert_eq!(std::fs::read_to_string(&installed).unwrap(), "existing");
        std::fs::create_dir(dir.join(KEY_BLOCKER)).unwrap();
        assert!(!key_read_allowed(&dir));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_link_inside_the_database_aborts_the_entire_import() {
        let dir = test_dir("link");
        let old = dir.join("old");
        let new = dir.join("EBWebView");
        let db = old.join("Default/IndexedDB");
        std::fs::create_dir_all(&db).unwrap();
        std::os::unix::fs::symlink(dir.join("missing"), db.join("external")).unwrap();
        assert!(import_profile(
            &old,
            &new,
            &["IndexedDB"],
            &super::profile::Required::new(),
            || false
        )
        .is_err());
        assert!(!new.exists());
        assert!(!new.with_extension("importing").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_disappearing_database_cannot_publish_a_partial_profile_or_copy_a_key() {
        let dir = test_dir("source-gone");
        let db = dir.join("com.saqla.marklite/EBWebView/Default/IndexedDB");
        std::fs::create_dir_all(&db).unwrap();
        std::fs::create_dir_all(dir.join("com.saqla.marklite/EBWebView/Default/Local Storage"))
            .unwrap();
        let source = import_source(&dir).unwrap().unwrap();
        assert!(begin_store_profile(&dir).unwrap());
        std::fs::remove_dir(db).unwrap();
        assert!(finish_import(&dir, &source, || false, || panic!("no profile")).is_err());
        assert!(!dir.join("EBWebView").exists());
        assert!(!dir.join("EBWebView.importing").exists());
        assert!(!key_read_allowed(&dir));
        std::fs::remove_dir_all(&dir).ok();
    }
}
