"""CI-only checks for the generated Tauri project and the installable test APK."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import tomllib
import xml.etree.ElementTree as XML
from zipfile import ZipFile


def check(ok, message):
    if not ok:
        sys.exit(f"::error::{message}")


check(os.environ.get("GITHUB_ACTIONS") == "true", "Run this check in Android Test Build.")
PROJECT = Path("src-tauri/gen/android")
MAIN = PROJECT / "app/src/main"
OUTPUT = PROJECT / "app/build/outputs/apk"
ANDROID = "{http://schemas.android.com/apk/res/android}"
CONFIG = json.loads(Path("src-tauri/tauri.conf.json").read_text())
MOBILE = json.loads(Path("src-tauri/tauri.android.conf.json").read_text())
PACKAGE = MOBILE.get("identifier", CONFIG["identifier"])
VERSION = MOBILE.get("version", CONFIG["version"])
MIN_SDK = MOBILE["bundle"]["android"]["minSdkVersion"]
LIBRARY = tomllib.loads(Path("src-tauri/Cargo.toml").read_text())["lib"]["name"]
STRING = "Ljava/lang/String;"
METHODS = {
    "openDocument": "()V",
    "canSaveToDownloads": "()Z",
    "finishApp": f"({STRING})V",
    "updateOpenMirrors": f"({STRING})V",
    "acknowledgeOpen": f"({STRING * 2})V",
    "saveToDownloads": f"({STRING * 4}Z)V",
    "syncToSource": f"({STRING * 4})V",
    "syncBytesToSource": f"({STRING * 4})V",
}
BACKUP = {
    "fullBackupContent": "paperling_backup_rules",
    "dataExtractionRules": "paperling_data_extraction_rules",
}


def sdk_tool(group, name):
    base = Path(os.environ["ANDROID_HOME"]) / group
    versions = sorted(
        (p for p in base.glob("*") if re.fullmatch(r"\d+(\.\d+)*", p.name)),
        key=lambda p: tuple(map(int, p.name.split("."))), reverse=True,
    )
    for version in [base / "latest", *versions]:
        tool = version / name
        if tool.is_file() and os.access(tool, os.X_OK):
            return tool
    sys.exit(f"::error::No preinstalled {name} under {base}")


SIGNER = sdk_tool("build-tools", "apksigner")
AAPT = sdk_tool("build-tools", "aapt2")
DEXDUMP = sdk_tool("build-tools", "dexdump")
ANALYZER = sdk_tool("cmdline-tools", "bin/apkanalyzer")


def validate_manifest(root, apk=None):
    # Inspect both the generated XML and Gradle's merged binary manifest.
    app = root.find("application")
    check(app is not None, "Missing application")
    names = {".MainActivity", "MainActivity", PACKAGE + ".MainActivity",
             "${applicationId}.MainActivity"}
    activities = [a for a in app.findall("activity") if a.get(ANDROID + "name") in names]
    check(len(activities) == 1 and activities[0].get(ANDROID + "exported") == "true",
          "Expected one exported MainActivity")
    launcher = False
    supported = set()
    for intent in activities[0].findall("intent-filter"):
        actions = {a.get(ANDROID + "name") for a in intent.findall("action")}
        categories = {c.get(ANDROID + "name") for c in intent.findall("category")}
        if "android.intent.action.MAIN" in actions and "android.intent.category.LAUNCHER" in categories:
            launcher = True
        if "android.intent.action.VIEW" not in actions:
            continue
        types = {d.get(ANDROID + "mimeType") for d in intent.findall("data")} - {None}
        schemes = {d.get(ANDROID + "scheme") for d in intent.findall("data")} - {None}
        check("android.intent.category.DEFAULT" in categories
              and "android.intent.category.BROWSABLE" not in categories
              and schemes <= {"content", "file"}, "Unexpected VIEW filter")
        if types & {"text/html", "application/xhtml+xml"}:
            check(schemes == {"content", "file"}, "HTML must be restricted to local files")
        supported.update(types)
    check(launcher, "Missing launcher intent")
    check({"text/markdown", "text/x-markdown", "text/plain", "text/html",
           "application/xhtml+xml"} <= supported, "Incomplete Open with support")
    for attribute, name in BACKUP.items():
        value = app.get(ANDROID + attribute, "")
        # Some SDK versions print numeric IDs. Resolve them against this APK.
        numeric = re.fullmatch(r"@(?:ref/)?(0x[\da-fA-F]+|\d+)", value)
        if apk and numeric:
            resource_id = f"0x{int(numeric[1], 0):08x}"
            table = subprocess.check_output([AAPT, "dump", "resources", apk], text=True)
            check(re.search(rf"(?im)^\s*resource\s+{resource_id}\s+(?:\S+:)?xml/{name}\b", table),
                  f"Unexpected resource for {attribute}")
        else:
            check(re.fullmatch(rf"@(?:[^:]+:)?xml/{name}", value), f"Unexpected {attribute}")
    if apk:
        check(root.get("package") == PACKAGE and root.get(ANDROID + "versionName") == VERSION,
              "APK identity/version differs from the Tauri config")
        sdk = root.find("uses-sdk")
        check(sdk is not None and sdk.get(ANDROID + "minSdkVersion") == str(MIN_SDK),
              "APK minimum SDK differs from the Android config")
        check(app.get(ANDROID + "debuggable", "false") == "false", "Unexpected debuggable APK")


def validate_rules():
    def exclusions(node):
        check(node is not None, "Missing backup rule group")
        return {(child.get("domain"), child.get("path")) for child in node.findall("exclude")}

    rules = MAIN / "res/xml"
    legacy = XML.parse(rules / (BACKUP["fullBackupContent"] + ".xml")).getroot()
    current = XML.parse(rules / (BACKUP["dataExtractionRules"] + ".xml")).getroot()
    private = {("file", "external-uris.json"), ("root", "ai-key"), ("root", "paperling-private-tmp/")}
    cloud = private | {("root", "notes/"), ("root", "app_webview/")}
    check(cloud <= exclusions(legacy) and cloud <= exclusions(current.find("cloud-backup"))
          and private <= exclusions(current.find("device-transfer")), "Missing private data exclusions")


def validate_project():
    check(not any(OUTPUT.rglob("*.apk")), "Unexpected APK before the build")
    check(not os.path.lexists(PROJECT / "keystore.properties"), "Unexpected signing configuration")
    gradle = PROJECT / "app/build.gradle.kts"
    signing = gradle.read_text()
    check("PAPERLING-RELEASE-SIGNING" in signing and 'signingConfigs.getByName("debug")' in signing,
          "Missing Gradle test signing fallback")
    manifest = MAIN / "AndroidManifest.xml"
    validate_manifest(XML.parse(manifest).getroot())
    validate_rules()
    activities = list((MAIN / "java").rglob("MainActivity.kt"))
    check(len(activities) == 1, "Expected one MainActivity.kt")
    kotlin = activities[0].read_text()
    methods = re.findall(r"@android\.webkit\.JavascriptInterface\s+fun\s+(\w+)\(", kotlin)
    check(sorted(methods) == sorted(METHODS), "Unexpected JavaScript bridge methods")
    check("import androidx.activity.enableEdgeToEdge" in kotlin and "WindowInsetsCompat.Type.ime()" in kotlin,
          "Missing edge-to-edge or IME insets support")

    def snapshot():
        files = [gradle, PROJECT / ".paperling-icons-padded", manifest, *activities]
        files.extend(p for p in (MAIN / "res").rglob("*") if p.is_file())
        return {p: hashlib.sha256(p.read_bytes()).digest() for p in files}

    before = snapshot()
    subprocess.run(["node", "scripts/patch-android-release-signing.mjs", gradle], check=True)
    subprocess.run(["node", "scripts/patch-android-open-with.mjs", PROJECT], check=True)
    check(before == snapshot(), "Repeat patch changed Android sources, icons or resources")
    print("Verified generated Tauri project and repeat patch.")


def has_bridge_class(dex):
    # A method reference, string literal or field name can survive even when
    # shrinking has removed the JavaScript bridge implementation. Check for
    # public method definitions together on a single class. Its generated
    # Kotlin name is deliberately unspecified and may change between builds.
    if not all(name.encode() in dex for name in METHODS):
        return False
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "classes.dex"
        path.write_bytes(dex)
        listing = subprocess.check_output([DEXDUMP, path], text=True, errors="replace")
    method = re.compile(r"name\s*:\s*'(\w+)'\s+type\s*:\s*'(\([^']*\)[^']+)'\s+access\s*:[^\n]*\bPUBLIC\b")
    return any(METHODS.items() <= set(method.findall(block))
               for block in re.split(r"(?m)^Class #\d+", listing)[1:])


def validate_apk(apk):
    # Android's verifier checks signing schemes for all supported SDKs.
    # The debug key can rotate after cache eviction. Report its fingerprint
    # for comparing test installs without opening any signing credential.
    signature = subprocess.check_output(
        [SIGNER, "verify", "--verbose", "--print-certs", apk], text=True)
    names = re.findall(r"^Signer #\d+ certificate DN: (.+)$", signature, re.M)
    check(len(names) == 1 and re.search(r"(?:^|,\s*)CN=Android Debug(?:,|$)", names[0]),
          "Expected one Android debug signer")
    fingerprint = re.search(r"^Signer #1 certificate SHA-256 digest: ([a-fA-F0-9]{64})$", signature, re.M)
    check(fingerprint, "Missing test certificate fingerprint")

    manifest = subprocess.check_output([ANALYZER, "manifest", "print", apk])
    validate_manifest(XML.fromstring(manifest), apk)
    with ZipFile(apk) as archive:
        # Tauri can use 'universal' in the filename even for an ARM64 build.
        libs = [p for p in archive.namelist() if p.startswith("lib/") and p.endswith(".so")]
        check(libs.count(f"lib/arm64-v8a/lib{LIBRARY}.so") == 1, "Missing or duplicate Rust library")
        for lib in libs:
            check(lib.startswith("lib/arm64-v8a/"), "Unexpected ABI in ARM64 test build")
            with archive.open(lib) as stream:
                header = stream.read(64)
            # ELF64, little endian, ET_DYN, EM_AARCH64.
            check(len(header) == 64 and header.startswith(b"\x7fELF\x02\x01")
                  and struct.unpack_from("<HH", header, 16) == (3, 183), "Invalid ARM64 shared library")

        # Callback names are JavaScript literals. Native methods, in
        # contrast, must be defined on the same bridge object.
        missing = {"PaperlingAndroid", "__paperlingConfirmFinish", "__paperlingOpenFile",
                   "__paperlingOnSaveResult", "__paperlingOnSyncResult", "__paperlingOnLateSyncFailure"}
        bridge = False
        for entry in archive.namelist():
            if re.fullmatch(r"classes\d*\.dex", entry):
                dex = archive.read(entry)
                missing = {name for name in missing if name.encode() not in dex}
                bridge = bridge or has_bridge_class(dex)
        check(not missing, f"Missing Android callback literals in DEX: {sorted(missing)}")
        check(bridge, "No class defines all public Android bridge methods with the expected signatures")

    with apk.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    print(f"{apk.name}: {PACKAGE} {VERSION}, min SDK {MIN_SDK}, ARM64")
    print(f"APK SHA-256: {digest}\nTest certificate SHA-256: {fingerprint[1]}")


def stage_apks():
    apks = sorted(OUTPUT.rglob("*.apk"))
    check(apks, f"No APK produced under {OUTPUT}")
    destination = Path(os.environ["RUNNER_TEMP"]) / "paperling-android-apks"
    destination.mkdir()
    for source in apks:
        check(source.is_file() and not source.is_symlink() and source.stat().st_size,
              "Expected a nonempty APK file")
        check(re.fullmatch(r"[\w-][\w.-]*\.apk", source.name) and "release" in source.name.lower(),
              "Expected a release-profile test APK")
        target = destination / source.name
        check(not target.exists(), "Duplicate APK filename")
        shutil.copyfile(source, target)
        validate_apk(target)


if sys.argv[1:] == ["project"]:
    validate_project()
elif sys.argv[1:] == ["apk"]:
    stage_apks()
else:
    sys.exit("Usage: verify.py project|apk")
