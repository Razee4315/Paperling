"""Exercise the downloaded ARM64 APK on the clean GitHub Actions emulator."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as XML


RESULTS = Path("android-results")
SERIAL = "emulator-5554"
DRAFT = "paperling731"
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
        # Compare with this device's unobstructed portrait viewport. A
        # change of a few pixels at the gesture bar is not a keyboard.
        if full_view[3] - view[3] < (full_view[3] - full_view[1]) // 8:
            return f"WebView did not resize for the keyboard: {full_view} to {view}"
    elif view != full_view:
        return f"Back did not restore the full WebView: {view}, expected {full_view}"
    return None


def screen(name, *required, absent=(), validate=None):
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


def main(directory):
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("ANDROID_SERIAL") != SERIAL:
        sys.exit("This check requires the dedicated Actions emulator.")
    if b"paperling" not in adb("emu", "avd", "name").splitlines():
        sys.exit("Refusing to install outside the Paperling virtual device.")
    apks = list(directory.glob("*.apk"))
    if len(apks) != 1 or not apks[0].is_file() or apks[0].is_symlink():
        sys.exit("Expected one verified test APK.")
    apk = apks[0]
    with apk.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    print(f"Installing {apk.name}, SHA-256 {digest}", flush=True)
    RESULTS.mkdir(exist_ok=True)
    try:
        if b"Success" not in adb("install", "--no-incremental", str(apk), timeout=90):
            raise RuntimeError("APK installation failed.")
        launch = adb("shell", "am", "start", "-W", "-n", f"{PACKAGE}/.MainActivity", timeout=60)
        print(launch.decode(errors="replace"), flush=True)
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
        screen("keyboard-back", *controls, "Unsaved changes", *NAV,
               validate=lambda root: note_problem(root, full_view, DRAFT, keyboard=False))
    except Exception:
        try:
            screenshot("failure")
            (RESULTS / "crash.txt").write_bytes(adb("logcat", "-b", "crash", "-d", "-t", "100"))
        except (subprocess.SubprocessError, RuntimeError) as error:
            print(f"Could not capture emulator diagnostics: {error}", file=sys.stderr)
        raise


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: smoke.py <downloaded APK directory>")
    main(Path(sys.argv[1]))
