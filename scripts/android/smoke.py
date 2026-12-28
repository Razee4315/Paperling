"""Exercise the downloaded ARM64 APK on the clean GitHub Actions emulator."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from threading import Timer
import time
import xml.etree.ElementTree as XML


RESULTS = Path("android-results")
SERIAL = "emulator-5554"
DRAFT = "paperling731"
DOWNLOAD_NAME = "paperling731.md"
NAV = ("Files", "Outline", "Read")
BASE = json.loads(Path("src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
MOBILE = json.loads(Path("src-tauri/tauri.android.conf.json").read_text(encoding="utf-8"))
PACKAGE = MOBILE.get("identifier", BASE["identifier"])


def adb(*args, timeout=30):
    return subprocess.check_output(["adb", "-s", SERIAL, *args], timeout=timeout)


def bounds(node):
    if node is None:
        return None
    rect = re.fullmatch(r"\[(\d+),(\d+)]\[(\d+),(\d+)]", node.get("bounds", ""))
    if rect:
        left, top, right, bottom = map(int, rect.groups())
        if right > left and bottom > top:
            return left, top, right, bottom
    return None


def app_node(root, kind):
    return root.find(f".//node[@package='{PACKAGE}'][@class='{kind}']")


def targets(root, state=None):
    # WebView can expose a button's name on a child instead of the clickable
    # node. Use only visible bounds from this application.
    labels = {}
    for node in root.iter("node"):
        if node.get("package") != PACKAGE or node.get("enabled") != "true":
            continue
        if state and node.get(state) != "true":
            continue
        rect = bounds(node)
        if not rect:
            continue
        left, top, right, bottom = rect
        for key in ("text", "content-desc"):
            label = node.get(key, "").strip()
            if label and (label not in labels or node.get("clickable") == "true"):
                labels[label] = (str((left + right) // 2), str((top + bottom) // 2))
    return labels


def screenshot(name):
    png = adb("exec-out", "screencap", "-p")
    if not png.startswith(b"\x89PNG\r\n\x1a\n"):
        raise RuntimeError("Could not capture the emulator display")
    (RESULTS / f"{name}.png").write_bytes(png)


def settings_problem(root):
    # The dialog and its navigation are also named Settings. Only the
    # clickable opener and the other covered buttons must be absent.
    leaked = {"Open", "New", "Settings", "Menu", "Search commands and notes"} & targets(root, "clickable").keys()
    if leaked:
        return f"Controls still accessible behind Settings: {sorted(leaked)}"


def keyboard_visible(full_view, view):
    # Ignore a few pixels of variation at the gesture bar.
    return full_view[3] - view[3] >= (full_view[3] - full_view[1]) // 8


def note_problem(root, full_view, draft, keyboard):
    # The first WebView is the native view, padded above the IME by
    # MainActivity. Its virtual accessibility child rounds to CSS pixels.
    view = bounds(app_node(root, "android.webkit.WebView"))
    field = app_node(root, "android.widget.EditText")
    editor = bounds(field)
    if not view or not editor:
        return "Missing note editor or WebView bounds"
    if field.get("text", "").strip() != draft:
        return f"Unexpected draft in the editor: {field.get('text')!r}"
    if editor[1] < view[1] - 4 or editor[3] > view[3] + 4:
        return f"Editor {editor} extends outside WebView {view}"
    if keyboard:
        if field.get("focused") != "true":
            return "Note editor did not receive focus"
        if not keyboard_visible(full_view, view):
            return f"WebView did not resize for the keyboard: {full_view} to {view}"
    elif view != full_view:
        return f"Back did not restore the full WebView: {view}, expected {full_view}"
    return None


def screen(name, *required, absent=(), validate=None, keep_first=False):
    # ANDR-21. An Activity can start successfully with an empty WebView.
    # Wait for the accessible controls on each screen, including after Back.
    deadline = time.monotonic() + 60
    labels = {}
    previous = None
    problem = "No usable accessibility dump"
    while time.monotonic() < deadline:
        try:
            # Never count a stale file as a second matching frame when
            # UiAutomator cannot get an idle window during a transition.
            path = f"/sdcard/paperling-{name}-{time.monotonic_ns()}.xml"
            adb("shell", "uiautomator", "dump", path, timeout=15)
            xml = adb("exec-out", "cat", path)
            root = XML.fromstring(xml)
            labels = targets(root)
            if keep_first:
                (RESULTS / f"{name}-first.xml").write_bytes(xml)
                keep_first = False
            (RESULTS / f"{name}.xml").write_bytes(xml)
            missing = [label for label in required if label not in labels]
            visible = [label for label in absent if label in labels]
            if missing or visible:
                problem = f"Missing {missing}, unexpected {visible}"
            else:
                problem = validate(root) if validate else None
            # ANDR-21. The first dump can precede the keyboard animation
            # even though the screenshot already shows an open keyboard.
            view = bounds(app_node(root, "android.webkit.WebView"))
            frame = (labels, view, bounds(app_node(root, "android.widget.EditText")))
            if not problem and view and previous == frame:
                screenshot(name)
                print(f"Verified {name}: {', '.join(required)}, WebView {view}", flush=True)
                return labels, view
            previous = frame if not problem and view else None
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, XML.ParseError) as error:
            # Starting WebView and opening the keyboard can interrupt a dump.
            previous = None
            problem = str(error)
        time.sleep(1)
    raise RuntimeError(f"{name}: {problem or 'Layout did not settle'}, found {list(labels)[:40]}")


def install(apk, *, upgrade=False):
    with apk.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    print(f"{'Upgrading to' if upgrade else 'Installing'} {apk.name}, SHA-256 {digest}", flush=True)
    flags = ["-r"] if upgrade else []
    if b"Success" not in adb("install", "--no-incremental", *flags, str(apk), timeout=90).splitlines():
        raise RuntimeError("APK installation failed.")
    launch = adb("shell", "am", "start", "-W", "-n", f"{PACKAGE}/.MainActivity", timeout=60)
    print(launch.decode(errors="replace"), flush=True)


def upgrade_with_preference(previous, apk):
    # ANDR-REL-04. The emulator uses English. A translated welcome screen
    # therefore proves an app preference survived the package replacement.
    # WebView doesn't reliably expose the selected state of toggle buttons.
    install(previous)
    welcome, full = screen("previous", "Open", "New", "Settings")
    adb("shell", "input", "tap", *welcome["Settings"])
    settings, view = screen("previous-settings", "Appearance")
    # 1.5.0 focuses the search box. Dismiss its keyboard if it opened
    # before looking up the language button in the unobstructed viewport.
    if keyboard_visible(full, view):
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        settings, _ = screen("previous-languages", "Appearance", "Deutsch")
    if "Deutsch" not in settings:
        raise RuntimeError("Previous release has no visible German language button")
    adb("shell", "input", "tap", *settings["Deutsch"])
    screen("previous-german", "Darstellung", "Sprache", absent=("Appearance",))

    install(apk, upgrade=True)
    # Older dialogs can expose the controls behind them. Require the
    # translated welcome on its own before touching the upgraded UI.
    welcome, _ = screen("upgraded-german", "Öffnen", "Neu", "Einstellungen",
                        absent=("Open", "New", "Darstellung", "Einstellungen schließen"))
    adb("shell", "input", "tap", *welcome["Einstellungen"])
    settings, _ = screen("upgraded-settings", "Darstellung", "English")
    adb("shell", "input", "tap", *settings["English"])
    screen("upgraded-english", "Appearance", "Close settings")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")


def download_snapshot(name):
    try:
        screenshot(name)
    except (OSError, subprocess.SubprocessError, RuntimeError):
        print(f"Could not capture {name}", file=sys.stderr)


def inspect_downloads(text):
    # ANDR-23. The provider can publish the bytes before the app adopts its
    # working copy. Check the clean emulator's public files on-device, even
    # under another name. Never print directory entries, hashes or contents.
    size = len(text.encode("utf-8"))
    expected = hashlib.sha256(text.encode("utf-8")).hexdigest()
    probe = f"""
        exec 2>/dev/null
        cd /sdcard/Download || exit 1
        for f in ./*; do
            [ -f "$f" ] && [ ! -L "$f" ] || continue
            count=$(stat -c %s "$f") || exit 1
            case "$f" in
                ./{DOWNLOAD_NAME}) kind=exact ;;
                ./{DRAFT}*) kind=suffix ;;
                *) [ "$count" = {size} ] || continue
                   kind=renamed ;;
            esac
            match=no
            if [ "$count" = {size} ]; then
                sum=$(sha256sum < "$f") || exit 1
                [ "${{sum%% *}}" != "{expected}" ] || match=yes
            fi
            [ "$kind" != renamed ] || [ "$match" = yes ] || continue
            echo "$kind $count $match"
        done
        exit 0
    """
    try:
        rows = adb("shell", probe, timeout=5).splitlines()
        summary = []
        for row in rows:
            if not re.fullmatch(rb"(exact|suffix|renamed) [0-9]+ (yes|no)", row):
                raise ValueError("Unexpected fixture check result")
            name, count, match = row.decode("ascii").split()
            summary.append(f"name={name} bytes={count} matches={match}")
        result = "\n".join(summary) or "No visible fixture file"
    except (OSError, subprocess.SubprocessError, ValueError):
        result = "Could not inspect the Downloads fixture"
    print(result, flush=True)
    try:
        (RESULTS / "download-state.txt").write_text(result + "\n", encoding="utf-8")
    except OSError:
        print("Could not save the Downloads diagnostic", file=sys.stderr)


def write_back_download(editor, full_view, path):
    # The first save creates a MediaStore entry. Only a subsequent edit
    # exercises writing back to its original URI from the private mirror.
    title = f"More actions for {DOWNLOAD_NAME}"
    adb("shell", "input", "tap", *editor)
    screen("download-edit", title, DRAFT,
           validate=lambda root: note_problem(root, full_view, DRAFT, keyboard=True))
    adb("shell", "input", "keyevent", "KEYCODE_MOVE_END")
    adb("shell", "input", "text", "abc")
    updated = DRAFT + "abc"
    expected = updated.encode("utf-8")

    def verify_bytes(_root):
        if adb("exec-out", "cat", path) != expected:
            return "Saved tab differs from the original Downloads file"

    try:
        # Autosave can finish before the first accessible frame. Only tap
        # Save when its enabled action is present on this edited note.
        edited, _ = screen("download-edited", title, updated, keep_first=True)
        save = edited.get("File has unsaved changes. Save now")
        if save:
            adb("shell", "input", "tap", *save)
        screen("download-updated", title, "Saved", updated,
               absent=("Save to Downloads", "Choose where to save this note", "Unsaved changes"),
               validate=verify_bytes, keep_first=True)
    except Exception:
        inspect_downloads(updated)
        raise
    print(f"Verified {path} now matches all {len(expected)} edited bytes", flush=True)


def save_to_downloads(save_button, full_view):
    # ANDR-23. The fixture's first line suggests this exact filename.
    # Never take a shell path from the UI or reuse a previous download.
    if adb("shell", "getprop", "ro.build.version.sdk").strip() != b"35":
        raise RuntimeError("The Downloads check requires the Android 15 emulator")
    path = f"/sdcard/Download/{DOWNLOAD_NAME}"
    adb("shell", "test", "!", "-e", path)
    adb("shell", "input", "tap", *save_button)
    # DLG-09. The native accessibility tree previously exposed the editor,
    # tabs and toolbar through Save As, even with the keyboard on screen.
    covered = ("Menu", "Find", "New tab", *NAV, DRAFT)
    choices, view = screen("save-note", DOWNLOAD_NAME, absent=covered)
    # The name field takes focus. Dismiss its keyboard before tapping the
    # destination if it opened, then use the new button coordinates.
    if keyboard_visible(full_view, view):
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        choices, _ = screen("save-destination", DOWNLOAD_NAME, "Save to Downloads", absent=covered)
    if "Save to Downloads" not in choices:
        raise RuntimeError("No visible Save to Downloads button")
    adb("shell", "input", "tap", *choices["Save to Downloads"])
    # UiAutomator waits for idle and can miss a two-second toast. Capture
    # the 15-second nativePicker timeout independently of a stalled dump.
    late = Timer(16, download_snapshot, args=("download-timeout",))
    late.start()
    try:
        time.sleep(0.6)
        download_snapshot("download-tapped")
        saved, _ = screen("download-saved", f"More actions for {DOWNLOAD_NAME}", "Saved", DRAFT,
                          absent=("Save to Downloads", "Choose where to save this note", "Unsaved changes"),
                          keep_first=True)
    except Exception:
        inspect_downloads(DRAFT)
        raise
    finally:
        late.cancel()
        late.join()
    expected = DRAFT.encode("utf-8")
    if adb("exec-out", "cat", path) != expected:
        raise RuntimeError("Published Downloads file differs from the typed note")
    print(f"Verified {path} matches all {len(expected)} typed bytes", flush=True)
    write_back_download(saved[DRAFT], full_view, path)


def main(directory, previous=None):
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("ANDROID_SERIAL") != SERIAL:
        sys.exit("This check requires the dedicated Actions emulator.")
    if b"paperling" not in adb("emu", "avd", "name").splitlines():
        sys.exit("Refusing to install outside the Paperling virtual device.")
    apks = list(directory.glob("*.apk"))
    if len(apks) != 1 or not apks[0].is_file() or apks[0].is_symlink():
        sys.exit("Expected one verified APK.")
    apk = apks[0]
    if previous is not None:
        # ANDR-REL-04. Verify both files against the same release certificate
        # and compare their actual version codes before touching the emulator.
        if not previous.is_file() or previous.is_symlink() or apk.samefile(previous):
            sys.exit("Expected a separate previous release APK.")
        subprocess.run([sys.executable, "-I", Path(__file__).with_name("verify.py"),
                        "upgrade", previous, apk], check=True, timeout=120)
        if adb("shell", "pm", "list", "packages", PACKAGE).strip():
            sys.exit("The upgrade check requires a fresh emulator.")
    RESULTS.mkdir(exist_ok=True)
    try:
        if previous is not None:
            upgrade_with_preference(previous, apk)
        else:
            install(apk)
        welcome, _ = screen("welcome", "Open", "New", "Settings", "Menu")
        adb("shell", "input", "tap", *welcome["Settings"])
        screen("settings", "Appearance", "Close settings", validate=settings_problem)
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        welcome, full_view = screen(
            "back", "Open", "New", "Settings", "Menu", absent=("Close settings",),
            validate=lambda root: None if "Settings" in targets(root, "focused") else "Settings lost focus",
        )
        # A virtual hardware keyboard can otherwise suppress the on-screen IME.
        adb("shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "1")
        adb("shell", "input", "tap", *welcome["New"])
        controls = ("Choose where to save this note", "Find")
        screen("note", *controls, absent=NAV,
               validate=lambda root: note_problem(root, full_view, "", keyboard=True))
        adb("shell", "input", "text", DRAFT)
        screen("typed", *controls, "Unsaved changes", absent=NAV,
               validate=lambda root: note_problem(root, full_view, DRAFT, keyboard=True))
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        editor, _ = screen("keyboard-back", *controls, "Unsaved changes", *NAV,
                           validate=lambda root: note_problem(root, full_view, DRAFT, keyboard=False))
        save_to_downloads(editor[controls[0]], full_view)
    except Exception:
        try:
            screenshot("failure")
            crash = adb("logcat", "-b", "crash", "-d", "-t", "100")
            (RESULTS / "crash.txt").write_text(f"Crash buffer populated={bool(crash.strip())}\n", encoding="utf-8")
        except (OSError, subprocess.SubprocessError, RuntimeError):
            print("Could not capture emulator diagnostics", file=sys.stderr)
        raise


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        sys.exit("Usage: smoke.py <downloaded APK directory> [previous-release.apk]")
    main(*map(Path, sys.argv[1:]))
