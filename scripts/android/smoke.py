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
BASE = json.loads(Path("src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
MOBILE = json.loads(Path("src-tauri/tauri.android.conf.json").read_text(encoding="utf-8"))
PACKAGE = MOBILE.get("identifier", BASE["identifier"])


def adb(*args, timeout=30):
    return subprocess.check_output(["adb", "-s", SERIAL, *args], timeout=timeout)


def targets(root):
    # WebView can expose a button's name on a child instead of the clickable
    # node. Use only visible bounds from this application.
    labels = {}
    for node in root.iter("node"):
        if node.get("package") != PACKAGE or node.get("enabled") != "true":
            continue
        rect = re.fullmatch(r"\[(\d+),(\d+)]\[(\d+),(\d+)]", node.get("bounds", ""))
        if not rect:
            continue
        left, top, right, bottom = map(int, rect.groups())
        if right <= left or bottom <= top:
            continue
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


def screen(name, *required, absent=()):
    # ANDR-21. An Activity can start successfully with an empty WebView.
    # Wait for the accessible controls on each screen, including after Back.
    deadline = time.monotonic() + 60
    labels = {}
    path = f"/sdcard/paperling-{name}.xml"
    while time.monotonic() < deadline:
        try:
            adb("shell", "uiautomator", "dump", path, timeout=15)
            xml = adb("exec-out", "cat", path)
            labels = targets(XML.fromstring(xml))
            (RESULTS / f"{name}.xml").write_bytes(xml)
            if all(label in labels for label in required) and not any(label in labels for label in absent):
                screenshot(name)
                print(f"Verified {name}: {', '.join(required)}", flush=True)
                return labels
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, XML.ParseError):
            # Starting WebView and opening the keyboard can interrupt a dump.
            pass
        time.sleep(1)
    raise RuntimeError(f"Expected {required} on {name}, found {list(labels)[:40]}")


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
        welcome = screen("welcome", "Open", "New", "Settings")
        adb("shell", "input", "tap", *welcome["Settings"])
        screen("settings", "Appearance", "Close settings")
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        welcome = screen("back", "Open", "New", "Settings", absent=("Close settings",))
        adb("shell", "input", "tap", *welcome["New"])
        screen("note", "Choose where to save this note", "Find")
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
