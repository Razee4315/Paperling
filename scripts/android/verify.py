"""CI checks for the generated Tauri project, test APKs and signed release APK."""

import hashlib
from io import BytesIO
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


check(os.environ.get("GITHUB_ACTIONS") == "true", "Run this check in an Android build workflow.")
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
    base = Path(os.environ.get("ANDROID_HOME") or "/usr/local/lib/android/sdk") / group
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
ANALYZER = sdk_tool("cmdline-tools", "bin/apkanalyzer")
AAPT = sdk_tool("build-tools", "aapt2")
DEXDUMP = sdk_tool("build-tools", "dexdump")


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
              and schemes <= {"content", "file"},
              f"Unexpected VIEW filter: categories={categories!r}, schemes={schemes!r}, types={types!r}")
        if types & {"text/html", "application/xhtml+xml"}:
            check(schemes == {"content", "file"}, "HTML must be restricted to local files")
        supported.update(types)
    check(launcher, "Missing launcher intent")
    check({"text/markdown", "text/x-markdown", "text/plain", "text/html",
           "application/xhtml+xml"} <= supported, "Incomplete Open with support")
    resources = None
    for attribute, name in BACKUP.items():
        value = app.get(ANDROID + attribute, "")
        # Some SDK versions print numeric IDs. Resolve them against this APK.
        numeric = re.fullmatch(r"@(?:ref/)?(0x[\da-fA-F]+|\d+)", value)
        if apk and numeric:
            resource_id = f"0x{int(numeric[1], 0):08x}"
            if resources is None:
                resources = subprocess.check_output([AAPT, "dump", "resources", apk], text=True)
            check(re.search(rf"(?im)^\s*resource\s+{resource_id}\s+(?:\S+:)?xml/{name}\b", resources),
                  f"Unexpected resource for {attribute}")
        else:
            check(re.fullmatch(rf"@(?:[^:]+:)?xml/{name}", value), f"Unexpected {attribute}")


def version_code(version):
    # ANDR-REL-04. Tauri derives this from semver. Android uses the numeric
    # code to reject downgrades even if the displayed version looks correct.
    check(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version), "Expected a three-part Android version")
    major, minor, patch = map(int, version.split("."))
    code = major * 1_000_000 + minor * 1_000 + patch
    check(1 <= code <= 2_100_000_000, "Android versionCode outside the supported range")
    return code


def validate_identity(root, *, previous=False):
    app = root.find("application")
    check(app is not None, "Missing application")
    version = root.get(ANDROID + "versionName", "")
    check(root.get("package") == PACKAGE and (previous or version == VERSION),
          "APK identity/version differs from the Tauri config")
    code = version_code(version)
    check(root.get(ANDROID + "versionCode") == str(code) and root.get(ANDROID + "versionCodeMajor", "0") == "0",
          f"APK versionCode must be {code} for {version}")
    if previous:
        check(code < version_code(VERSION), "Expected a strictly older Android release for the upgrade")
    sdk = root.find("uses-sdk")
    check(sdk is not None and sdk.get(ANDROID + "minSdkVersion") == str(MIN_SDK),
          "APK minimum SDK differs from the Android config")
    check(app.get(ANDROID + "debuggable", "false") == "false", "Unexpected debuggable APK")
    return code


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
    rules = PROJECT / "app/paperling-bridge.pro"
    check(('include("**/*.pro")' in signing or rules.name in signing) and rules.is_file()
          and "-keepattributes RuntimeVisibleAnnotations" in rules.read_text()
          and "@android.webkit.JavascriptInterface public <methods>;" in rules.read_text(),
          "Missing Android bridge keep rules")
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
        files = [gradle, rules, PROJECT / ".paperling-icons-padded", manifest]
        files.extend((MAIN / "java").rglob("MainActivity.kt"))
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
        listing = subprocess.check_output([DEXDUMP, "-a", path], text=True, errors="replace")
    return bridge_in_listing(listing)


def bridge_in_listing(listing):
    # dexdump -a prints annotation sets before the definitions of the same
    # class number. It identifies annotated members by name, so reject
    # ambiguous overloads. Class, field and parameter annotations don't count.
    method = re.compile(r"name\s*:\s*'(\w+)'\s+type\s*:\s*'(\([^']*\)[^']+)'\s+access\s*:\s*([^\n]+)")
    interface = re.compile(r"(?m)^[ \t]*VISIBILITY_RUNTIME[ \t]+Landroid/webkit/JavascriptInterface;")
    marked = set()
    parts = re.split(r"(?m)^Class #(\d+)[ \t]+(annotations:|-)[ \t]*$", listing)
    for index, kind, body in zip(parts[1::3], parts[2::3], parts[3::3]):
        if kind == "annotations:":
            names = []
            for group in re.split(r"(?m)^Annotations on ", body):
                member = re.match(r"method #\d+ '([^']+)'[ \t]*\n", group)
                if member and interface.search(group):
                    names.append(member[1])
            if sorted(names) == sorted(METHODS):
                marked.add(index)
        elif index in marked:
            members = [(name, desc, access) for name, desc, access in method.findall(body) if name in METHODS]
            if (sorted((name, desc) for name, desc, _ in members) == sorted(METHODS.items())
                    and all("PUBLIC" in flags and "STATIC" not in flags and "ABSTRACT" not in flags
                            for _, _, flags in members)):
                return True
    return False


def test_bridge_listing():
    header = "Class #3 annotations:\nAnnotations on class\n  VISIBILITY_RUNTIME Lother;\n"
    runtime = "VISIBILITY_RUNTIME Landroid/webkit/JavascriptInterface;"
    notes = "".join(f"Annotations on method #{i} '{name}'\n  {runtime}\n"
                    for i, name in enumerate(METHODS))
    definitions = "".join(
        f"  name : '{name}'\n  type : '{desc}'\n  access : 0x0011 (PUBLIC FINAL)\n"
        for name, desc in METHODS.items())
    body = "Class #3            -\n  Class descriptor : 'La/b$1;'\n" + definitions
    check(bridge_in_listing(header + notes + body), "Bridge fixture not recognized")
    for edited in (notes.replace(runtime, "VISIBILITY_BUILD Landroid/webkit/JavascriptInterface;", 1),
                   notes.replace("'openDocument'", "'openDocument' parameters"),
                   notes.replace("method #1", "field #1")):
        check(edited != notes, "Bridge annotation mutation did not change the fixture")
        check(not bridge_in_listing(header + edited + body), "Invalid bridge annotation accepted")
    # Duplicate actual definitions, independent of punctuation in class
    # descriptors. Every negative test must exercise a different input.
    mutations = {
        "other class": body.replace("Class #3", "Class #4"),
        "missing method": body.replace("name : 'openDocument'", "name : 'unrelated'"),
        "wrong return type": body.replace("()V", "()I", 1),
        "static": body.replace("FINAL", "STATIC", 1),
        "private": body.replace("PUBLIC", "PRIVATE", 1),
        "abstract": body.replace("FINAL", "ABSTRACT", 1),
        "duplicate": body + definitions,
        "overload": body + "  name : 'openDocument'\n  type : '(I)V'\n  access : 0x0011 (PUBLIC FINAL)\n",
    }
    for label, edited in mutations.items():
        check(edited != body, f"Bridge method fixture unchanged ({label})")
        check(not bridge_in_listing(header + notes + edited), f"Invalid bridge method accepted ({label})")


def verify_signer(argument, certificate=b"", *, release=False):
    # Keep the SDK check independent of the certificate comparison. Both
    # must succeed. A human-readable signer label is never a gate.
    if argument != "--self-test":
        subprocess.run([SIGNER, "verify", "--verbose", argument], check=True)
    # Use the same SDK installation as the mandatory CLI check. Preflight
    # Java source-file support and the public apksig API before compilation.
    tools = SIGNER.resolve().parent
    jar = tools / "lib/apksigner.jar"
    check(jar.is_file(), f"Missing apksigner.jar for Build Tools {tools.name}")
    helper = Path(__file__).with_name("CheckSigner.java")
    check(helper.is_file(), "Missing Android certificate checker")
    print(f"Checking APK signer with Android Build Tools {tools.name}", flush=True)
    command = ["java", "--class-path", jar, helper]
    if release:
        command.append("--release")
    result = subprocess.run([*command, argument], input=certificate)
    check(result.returncode == 0, "Android signer verification failed. See SDK diagnostics above.")


def validate_arm64(archive):
    # Tauri can use 'universal' in the filename even for an ARM64 build.
    libs = [p for p in archive.namelist() if p.startswith("lib/") and p.endswith(".so")]
    check(libs.count(f"lib/arm64-v8a/lib{LIBRARY}.so") == 1, "Missing or duplicate Rust library")
    check(len(set(libs)) == len(libs), "Duplicate native library")
    for lib in libs:
        check(re.fullmatch(r"lib/arm64-v8a/[^/]+\.so", lib), "Unexpected ABI in ARM64 APK")
        with archive.open(lib) as stream:
            header = stream.read(64)
        # ELF64, little endian, ET_DYN, EM_AARCH64.
        check(len(header) == 64 and header.startswith(b"\x7fELF\x02\x01")
              and struct.unpack_from("<HH", header, 16) == (3, 183), "Invalid ARM64 shared library")


def validate_bridge(archive):
    # Callback names are JavaScript literals. Native methods must be
    # defined on the same bridge object, even in a multidex APK.
    missing = {"PaperlingAndroid", "__paperlingConfirmFinish", "__paperlingOpenFile",
               "__paperlingBack", "__paperlingPendingErrors", "paperling:device-file-error",
               "__paperlingOnSaveResult", "__paperlingOnSyncResult", "__paperlingOnLateSyncFailure"}
    bridge = False
    for entry in archive.namelist():
        if re.fullmatch(r"classes\d*\.dex", entry):
            dex = archive.read(entry)
            missing = {name for name in missing if name.encode() not in dex}
            bridge = bridge or has_bridge_class(dex)
    check(not missing, f"Missing Android callback literals in DEX: {sorted(missing)}")
    check(bridge, "No class defines the expected eight runtime-annotated Android bridge methods")


def validate_apk_contents(apk, *, previous=False):
    # ANDR-REL-05. Inspect the exact staged bytes after checking the relevant
    # certificate. Only the upgrade baseline can predate today's intents,
    # backup resources and JavaScript bridge.
    root = XML.fromstring(subprocess.check_output([ANALYZER, "manifest", "print", apk]))
    code = validate_identity(root, previous=previous)
    with ZipFile(apk) as archive:
        validate_arm64(archive)
        if not previous:
            validate_manifest(root, apk)
            validate_bridge(archive)
    print(f"Verified {apk.name} for {PACKAGE} {root.get(ANDROID + 'versionName')}, "
          f"versionCode {code}, min SDK {MIN_SDK}, ARM64")


def validate_test_apk(apk):
    # Export only the public certificate from AGP's standard CI debug store.
    # Its well-known Android SDK defaults are unrelated to release signing.
    store = Path.home() / ".android/debug.keystore"
    check(store.is_file() and not store.is_symlink(), "Missing runner debug signing store")
    cert = subprocess.check_output([
        "keytool", "-exportcert", "-keystore", store, "-alias", "androiddebugkey",
        "-storepass", "android",
    ], stdin=subprocess.DEVNULL)
    check(cert, "Empty public certificate from the runner debug store")
    verify_signer(apk, cert)
    validate_apk_contents(apk)
    fingerprint = hashlib.sha256(cert).hexdigest()
    print(f"Verified test certificate SHA-256: {fingerprint}")

    with apk.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    print(f"APK SHA-256: {digest}")
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
        summary.write(f"### {apk.name}\n\nARM64 test APK for {PACKAGE} {VERSION}, min SDK {MIN_SDK}.\n\n"
                      f"- APK SHA-256 `{digest}`\n- Debug certificate SHA-256 `{fingerprint}`\n\n")


def is_release_apk_name(name):
    # ANDR-REL-02. Both workflows require a visible filename with a distinct
    # release token. A substring also matched "prerelease" and "unreleased".
    return re.fullmatch(r"(?:[\w-][\w.-]*[-_.])?release(?:[-_.][\w.-]+)?\.apk", name) is not None


def select_release(apks):
    # Never pick one of several outputs by filesystem traversal order.
    if len(apks) != 1 or not is_release_apk_name(apks[0].name):
        return None
    return apks[0]


def test_release_guards():
    check(version_code("1.5.0") == 1_005_000 and version_code("1.6.3") == 1_006_003,
          "Unexpected Tauri versionCode formula")
    root = XML.Element("manifest", {"package": PACKAGE, ANDROID + "versionName": VERSION})
    XML.SubElement(root, "application")
    XML.SubElement(root, "uses-sdk", {ANDROID + "minSdkVersion": str(MIN_SDK)})
    code = version_code(VERSION)
    root.set(ANDROID + "versionCode", str(code))
    validate_identity(root)
    for value, previous in ((str(code), True), (str(code - 1), False), ("", False)):
        root.set(ANDROID + "versionCode", value)
        try:
            validate_identity(root, previous=previous)
        except SystemExit:
            continue
        sys.exit("::error::Invalid versionCode or same-version upgrade accepted")
    root.set(ANDROID + "versionName", "1.0.0")
    root.set(ANDROID + "versionCode", "1000000")
    validate_identity(root, previous=True)

    universal = Path("app-universal-release.apk")
    arm64 = Path("app-arm64-release.apk")
    for apk in (universal, arm64, Path("release.apk"), Path("app_release.arm64.apk")):
        check(is_release_apk_name(apk.name) and select_release([apk]) == apk,
              f"Valid release APK rejected: {apk}")
    for name in ("app-debug.apk", "app-prerelease.apk", "app-unreleased.apk", "app-release2.apk",
                 ".app-release.apk", "app release.apk", "app-release.apk.bak"):
        check(not is_release_apk_name(name) and select_release([Path(name)]) is None,
              f"Invalid release APK accepted: {name}")
    for invalid in ([], [universal, arm64], [universal, Path("app-debug.apk")]):
        check(select_release(invalid) is None, "Ambiguous or wrong release output accepted")

    lib = f"lib/arm64-v8a/lib{LIBRARY}.so"
    header = bytearray(64)
    header[:6] = b"\x7fELF\x02\x01"
    struct.pack_into("<HH", header, 16, 3, 183)
    wrong = bytearray(header)
    struct.pack_into("<H", wrong, 18, 62)  # EM_X86_64 under the expected ARM64 name.
    for files, error in (
        ({lib: header}, None),
        ({"lib/arm64-v8a/libother.so": header}, "Missing or duplicate Rust library"),
        ({lib: header, "lib/x86_64/libother.so": wrong}, "Unexpected ABI in ARM64 APK"),
        ({lib: wrong}, "Invalid ARM64 shared library"),
    ):
        data = BytesIO()
        with ZipFile(data, "w") as archive:
            for name, content in files.items():
                archive.writestr(name, content)
        with ZipFile(data) as archive:
            try:
                validate_arm64(archive)
            except SystemExit as exc:
                if not error or exc.code != f"::error::{error}":
                    raise
            else:
                check(not error, f"Invalid APK fixture accepted ({error})")


def validate_signed_apk(apk, *, previous=False):
    verify_signer(apk, release=True)
    validate_apk_contents(apk, previous=previous)


def stage_release():
    check(os.environ["VERSION"] == VERSION and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", VERSION),
          "Release version differs from the Tauri configuration or is invalid")
    apks = sorted(OUTPUT.rglob("*.apk"))
    source = select_release(apks)
    check(source is not None, f"Expected exactly one release APK under {OUTPUT}, found {apks}")
    check(source.is_file() and not source.is_symlink() and source.stat().st_size,
          "Expected a nonempty release APK file")

    # A fresh directory also keeps stale files out of the manual dry-run artifact.
    # Validate the copy used by both upload paths. Never read a release private key.
    directory = Path("dist-apk")
    directory.mkdir()
    target = directory / f"Paperling_{VERSION}_aarch64.apk"
    shutil.copyfile(source, target)
    validate_signed_apk(target)


def stage_apks():
    apks = sorted(OUTPUT.rglob("*.apk"))
    check(apks, f"No APK produced under {OUTPUT}")
    destination = Path(os.environ["RUNNER_TEMP"]) / "paperling-android-apks"
    destination.mkdir()
    for source in apks:
        check(source.is_file() and not source.is_symlink() and source.stat().st_size,
              "Expected a nonempty APK file")
        check(is_release_apk_name(source.name), "Expected a release-profile test APK")
        target = destination / source.name
        check(not target.exists(), "Duplicate APK filename")
        shutil.copyfile(source, target)
        validate_test_apk(target)


if sys.argv[1:] == ["project"]:
    verify_signer("--self-test")
    test_bridge_listing()
    test_release_guards()
    validate_project()
elif sys.argv[1:] == ["apk"]:
    stage_apks()
elif sys.argv[1:] == ["release"]:
    stage_release()
elif len(sys.argv) == 4 and sys.argv[1] == "upgrade":
    validate_signed_apk(Path(sys.argv[2]), previous=True)
    validate_signed_apk(Path(sys.argv[3]))
else:
    sys.exit("Usage: verify.py project|apk|release|upgrade <previous.apk> <candidate.apk>")
