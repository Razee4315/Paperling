// Exercise the patch against a generated-template fixture twice. Kotlin
// compilation runs in Android CI. Provider and device behavior need separate checks.
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import sharp from "sharp";

function expectOrder(code: string, ...steps: string[]) {
    let offset = 0;
    for (const step of steps) {
        const at = code.indexOf(step, offset);
        expect(at, `Missing or out of order: ${step}`).toBeGreaterThanOrEqual(0);
        offset = at + step.length;
    }
}

// Exercise the actual script embedded in MainActivity. The native IME and
// Activity lifecycle still need Android coverage. ANDR-19.
function checkBackHandler(activity: string) {
    const back = activity.slice(activity.indexOf("private fun setupBackHandler()"), activity.indexOf("private fun findWebView("));
    expectOrder(back, "override fun handleOnBackPressed()", "if (isDestroyed || isFinishing) return",
        "insets.isVisible(WindowInsetsCompat.Type.ime())", ".hide(WindowInsetsCompat.Type.ime())", "return",
        "val web = findWebView(decor)", 'url == "about:blank"', "moveTaskToBack(false)", "return",
        "if (!isAppOrigin(web))", "finish()", "return", "try {", "web.evaluateJavascript(backScript)",
        'background == "true" && isAppOrigin(web) && web === findWebView(window.decorView)',
        "moveTaskToBack(false)", "catch (_: RuntimeException)");
    expect(back).toMatch(/if \(!isAppOrigin\(web\)\) \{\s*finish\(\)\s*return\s*\}/);
    expect(back.match(/\bfinish\(\)/g)).toHaveLength(1);
    const script = back.match(/val backScript = """([\s\S]*?)"""\.trimIndent\(\)/)?.[1];
    expect(script).toBeDefined();
    const press = (window: Record<string, unknown>) => runInNewContext(script!, { window });
    let requests = 0;
    let presses = 0;
    const app = {
        location: { origin: "https://tauri.localhost" },
        PaperlingAndroid: { finishApp: () => { requests++; } },
        __paperlingBack: () => { presses++; return true; },
    };
    press({ ...app, location: { origin: "https://tauri.localhost.example" } });
    expect(presses).toBe(0);
    // No file bridge is needed to close a sheet. An unhandled press
    // can background the task, but never approves destroying it.
    expect(press({ ...app, PaperlingAndroid: undefined })).toBe(false);
    expect(press({ ...app, PaperlingAndroid: { get finishApp(): never { throw new Error("detached"); } } })).toBe(false);
    expect(press({ ...app, __paperlingBack: undefined })).toBe(true);
    expect(press({ ...app, __paperlingBack: () => { throw new Error("unmounted"); } })).toBe(false);
    for (const result of [true, false, null, undefined, "0"]) {
        let guarded: unknown;
        expect(press({ ...app, __paperlingBack: (value: unknown) => {
            guarded = value;
            presses++;
            return result;
        } })).toBe(result === false);
        expect(guarded).toBe(true);
    }
    expect(presses).toBe(7);
    expect(requests).toBe(0);

    // Only the page requests a clean exit. Repeated Back cannot start
    // another request until the pending confirmation clears.
    const clean: Record<string, unknown> = {
        ...app, location: { origin: "http://tauri.localhost" },
        __paperlingBack() {
            clean.__paperlingConfirmFinish = () => true;
            app.PaperlingAndroid.finishApp();
            return true;
        },
    };
    press(clean);
    press(clean);
    expect(requests).toBe(1);
    delete clean.__paperlingConfirmFinish;
    press(clean);
    expect(requests).toBe(2);
}

describe("Android generated activity (#252/#253/#254)", () => {
    it("keeps Tauri from adding a browsable filter after the Android patch (ANDR-20)", () => {
        // tauri-build rewrites the manifest during compilation, after the
        // template is checked. Android owns its local Open with filters.
        const desktop = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
        const mobile = JSON.parse(readFileSync("src-tauri/tauri.android.conf.json", "utf8"));
        expect(desktop.bundle.fileAssociations).toContainEqual(expect.objectContaining({ mimeType: "text/markdown" }));
        expect(mobile.bundle.fileAssociations).toEqual([]);
    });

    it("keeps each early file and error until the app registers handlers, in delivery order", () => {
        const html = readFileSync("index.html", "utf8");
        const bridge = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(([, code]) => code.includes("__paperlingOpenFile"));
        expect(bridge).toBeDefined();
        const handlers: Record<string, (event: { detail?: { message: string } }) => void> = {};
        const page = {
            addEventListener(name: string, handler: typeof handlers[string]) { handlers[name] = handler; },
        } as {
            __paperlingOpenFile: (path: string, name: string, token: string) => void;
            __paperlingPendingOpens: Array<{ token: string }>;
            __paperlingPendingErrors: Array<{ message?: string }>;
            __paperlingOnOpenFile?: (file: { token: string }) => void;
            __paperlingOnDeviceError?: (error: { message?: string }) => void;
            addEventListener: (name: string, handler: typeof handlers[string]) => void;
        };
        runInNewContext(bridge![1], { window: page });
        const error = handlers["paperling:device-file-error"];
        page.__paperlingOpenFile("/a.md", "a.md", "A");
        page.__paperlingOpenFile("/b.md", "b.md", "B");
        error({ detail: { message: "first" } });
        error({});
        const live: string[] = [];
        page.__paperlingOnOpenFile = (file) => live.push(file.token);
        page.__paperlingOnDeviceError = (event) => live.push(event.message ?? "");
        page.__paperlingOpenFile("/c.md", "c.md", "C");
        error({ detail: { message: "live" } });
        expect(page.__paperlingPendingOpens.map((file) => file.token)).toEqual(["A", "B"]);
        expect(page.__paperlingPendingErrors).toEqual([{ message: "first" }, {}]);
        expect(live).toEqual(["C", "live"]);
    });

    it("patches UI-thread bridge checks and reserves IME space idempotently", async () => {
        const dir = mkdtempSync(join(tmpdir(), "paperling-android-patch-"));
        try {
            const main = join(dir, "app/src/main");
            mkdirSync(join(main, "java/test"), { recursive: true });
            writeFileSync(join(main, "AndroidManifest.xml"), '<manifest><application><activity android:name=".MainActivity">\n</activity></application></manifest>');
            const file = join(main, "java/test/MainActivity.kt");
            writeFileSync(file, 'package test\nimport android.os.Bundle\nclass MainActivity : TauriActivity() {\n  override fun onCreate(savedInstanceState: Bundle?) {\n    super.onCreate(savedInstanceState)\n  }\n}\n');
            const icon = join(main, "res/mipmap-mdpi/ic_launcher_foreground.png");
            mkdirSync(join(main, "res/mipmap-mdpi"), { recursive: true });
            mkdirSync(join(main, "res/values"), { recursive: true });
            writeFileSync(join(main, "res/values/ic_launcher_background.xml"),
                '<resources><color name="ic_launcher_background">#ffffff</color></resources>');
            const original = await sharp({ create: { width: 20, height: 20, channels: 4, background: "red" } }).png().toBuffer();
            writeFileSync(icon, original);
            const run = () => execFileSync(process.execPath, ["scripts/patch-android-open-with.mjs", dir], { encoding: "utf8" });
            run();
            const manifest = readFileSync(join(main, "AndroidManifest.xml"), "utf8");
            const activity = readFileSync(file, "utf8");
            const rules = join(dir, "app/paperling-bridge.pro");
            const keep = readFileSync(rules, "utf8");
            expect(keep).toContain("-keepattributes RuntimeVisibleAnnotations");
            expect(keep).toContain("@android.webkit.JavascriptInterface public <methods>;");
            expect(activity.match(/^import androidx\.activity\.enableEdgeToEdge$/gm)).toHaveLength(1);
            for (const method of ["openDocument", "saveToDownloads", "syncToSource", "syncBytesToSource", "updateOpenMirrors", "acknowledgeOpen", "finishApp"]) {
                expect(activity).toMatch(new RegExp(`fun ${method}\\([^]*?runOnUiThread \\{[^]*?isAppOrigin`));
            }
            for (const method of ["attachDocumentBridge", "deliverToWebview", "reportPickerError", "webviewEval"]) {
                expect(activity).toMatch(new RegExp(`private fun ${method}\\([^\\n]*?\\) \\{\\s*if \\(isDestroyed \\|\\| isFinishing`));
            }
            expect(activity).toContain("maxOf(bars.bottom, ime.bottom)");
            checkBackHandler(activity);
            expect(activity).toContain('uri.host == "tauri.localhost"');
            expectOrder(activity, "fun finishApp(token: String)", "runOnUiThread {", "if (!isAppOrigin(web))",
                "window.location.origin === 'https://tauri.localhost'", "window.location.origin === 'http://tauri.localhost'",
                "window.__paperlingConfirmFinish(", "JSONObject.quote(token)", "try {", "web.evaluateJavascript(js)",
                'result == "true" && isAppOrigin(web) && web === findWebView(window.decorView)', "finish()",
                "catch (_: RuntimeException)");
            // ANDR-14: a page can reach 100% just before the early reload.
            // The old page must not accept events on behalf of its replacement.
            expectOrder(activity, 'if(!window.PaperlingAndroid)location.reload()',
                'private fun queueDelivery(', 'pendingDeliveries.addLast(', 'if (idle) deliverNext()',
                'private fun deliverNext()', '60_000L', 'pendingDeliveries.peekFirst()',
                '!documentBridgeAttached || web == null || !isAppOrigin(web)', 'val ready = ',
                'web.evaluateJavascript("(function(){" + ready + next.second + ";return true;})()")',
                'if (result == "true")', 'pendingDeliveries.removeFirst()', 'deliverNext()', 'retry()',
                'private fun deliverToWebview(', 'queueDelivery("window.__paperlingOpenFile(',
                'private fun reportPickerError(', 'queueDelivery("window.dispatchEvent(');
            expect(activity).not.toContain("web.progress");
            // Provider messages may include a private URI. Only our typed
            // failure codes may cross the JavaScript boundary. ANDR-15.
            expect(activity.match(/JSONObject\.quote\(bridgeError\(error\)\)/g)).toHaveLength(3);
            expect(activity).not.toContain("JSONObject.quote(error.message");
            expect(activity).toContain('is DocumentFailure -> error.code');
            expect(activity).toContain('else -> "device-failed"');
            expect(activity).toContain('throw DocumentFailure("source-read-only")');
            expect(activity).toContain('throw DocumentFailure("file-too-large")');
            const guard = activity.match(/val ready = "([^"]+)"/)?.[1];
            expect(guard).toBeDefined();
            const receive = (window: Record<string, unknown>) =>
                runInNewContext("(function(){" + guard + "window.calls++;return true;})()", { window });
            const oldPage = { calls: 0, __paperlingPendingErrors: [], __paperlingOpenFile() {} };
            expect(receive(oldPage)).toBe(false);
            expect(oldPage.calls).toBe(0);
            expect(receive({ PaperlingAndroid: {} })).toBe(false);
            const newPage = { ...oldPage, PaperlingAndroid: {} };
            expect(receive(newPage)).toBe(true);
            expect(newPage.calls).toBe(1);
            // ANDR-02 (#305): write permissions, URI tracking, write-back, and backup exclusion.
            expect(activity).toContain("FLAG_GRANT_WRITE_URI_PERMISSION");
            expect(activity).toContain("FLAG_GRANT_PERSISTABLE_URI_PERMISSION");
            expect(activity).toContain("takePersistableUriPermission");
            expect(activity).toContain('openOutputStream(uri, "wt")');
            expect(activity).toContain("__paperlingOnSyncResult");
            expectOrder(activity, "window.__paperlingOnSyncResult(false,error,id))return", "window.__paperlingOnLateSyncFailure(error)");
            // ANDR-24. Even hard links between app-private directories are
            // forbidden by Android. Never reopen a reserved name to write it.
            expect(activity).not.toMatch(/\bOs\.link\s*\(/);
            const exclusive = activity.slice(activity.indexOf("private fun writeExclusive("), activity.indexOf("private fun verifyDownload("));
            expectOrder(exclusive,
                "input.use { source ->", "OsConstants.O_WRONLY", "OsConstants.O_CREAT", "OsConstants.O_EXCL",
                "Os.open(destination.absolutePath, flags, 0x180)", "try {", "Os.fstat(fd).st_ino",
                "val count = source.read(buffer)", "while (offset < count)", "Os.write(fd, buffer, offset, count - offset)",
                "if (n <= 0) throw", "offset += n", "Os.fsync(fd)", "inode", "finally", "Os.close(fd)",
            );
            expect(exclusive).not.toMatch(/O_TRUNC|\.delete\(|\.renameTo\(|\.outputStream\(/);
            // ANDR-23. Partial reads can span several chunks. Reject truncation,
            // changed bytes and trailing data, including for an empty note.
            const readBack = activity.slice(activity.indexOf("private fun verifyDownload("), activity.indexOf("private fun performSaveToDownloads("));
            expectOrder(readBack,
                'contentResolver.openInputStream(uri) ?: throw DocumentFailure("source-unverified")',
                "input.use { stream ->", "var offset = 0", "while (offset < expected.size)",
                "val count = stream.read(buffer, 0, minOf(buffer.size, expected.size - offset))",
                'if (count <= 0) throw DocumentFailure("source-unverified")', "for (i in 0 until count)",
                'if (buffer[i] != expected[offset + i]) throw DocumentFailure("source-unverified")', "offset += count",
                'if (stream.read() != -1) throw DocumentFailure("source-unverified")',
            );
            expect(readBack).not.toMatch(/maxImportBytes|digestOf\(|sourceRevision\(|readBytes\(/);
            const download = activity.slice(activity.indexOf("private fun performSaveToDownloads("), activity.indexOf("override fun onActivityResult("));
            // HTML conflict copies use the same MIME type as exports. Neither
            // MIME type nor the choice to keep a mirror can bypass verification.
            expect(download.match(/maxImportBytes/g)).toHaveLength(1);
            expect(download.slice(download.indexOf("val uri ="), download.indexOf("verifyDownload(uri, bytes)")))
                .not.toMatch(/\b(?:mirror|mime|rawMime)\b/);
            expectOrder(download,
                "if (mirror && bytes.size > maxImportBytes)", "MediaColumns.IS_PENDING, 1",
                "contentResolver.openOutputStream(uri)", "out.write(bytes)", "out.flush()", "verifyDownload(uri, bytes)",
                "if (mirror) {", "workingDirFor(uri)",
                "writeExclusive(destination, bytes.inputStream())", "cache = destination to inode", "MediaColumns.IS_PENDING, 0",
                "requireCurrent(start)", "publicationStarted = true", "if (contentResolver.update(uri, done, null, null) != 1)",
                "cache?.let { rememberSourceUri(it.first, uri, true) }", "discardVerifiedRecovery(file, digestOf(bytes.inputStream()), inode)",
                'if (publicationStarted) throw DocumentFailure("source-unverified", t)', "contentResolver.delete(uri, null, null)",
            );
            expect(download.match(/rememberSourceUri\(/g)).toHaveLength(1);
            // ANDR-09: even death between truncate and the provider's
            // callback must leave the previous, verified version in Notes.
            const stage = activity.slice(activity.indexOf("private fun stageOriginal("), activity.indexOf("private fun publishRecovery("));
            expect(stage).toMatch(/if \(provider == null\) target\.inputStream\(\)[^]*openInputStream\(provider\)[^]*digestOf\(original, out\) != expected[^]*out\.fd\.sync\(\)[^]*digestOf\(staged\.inputStream\(\)\) != expected/);
            const publish = activity.slice(activity.indexOf("private fun publishRecovery("), activity.indexOf("private fun discardVerifiedRecovery("));
            expectOrder(publish, 'File(applicationInfo.dataDir, "notes")', 'File(notes, "Recovered-"',
                "val inode = writeExclusive(copy, staged.inputStream())", "try {", "digestOf(copy.inputStream()) != expected",
                "Os.lstat(copy.absolutePath).st_ino != inode", "syncDirectory(notes)", "return copy to inode", "catch (error: Exception)",
                "discardVerifiedRecovery(copy, expected, inode)", "throw error");
            expectOrder(activity, "private fun discardVerifiedRecovery(", "digestOf(copy.inputStream()) == expected",
                "Os.lstat(copy.absolutePath).st_ino == inode", "copy.delete()");
            const sync = activity.slice(activity.indexOf("private fun performSyncToSource("), activity.indexOf("// ANDR-01: every source"));
            expectOrder(sync,
                "val cacheRevision = revisions.substringBefore(':')", "val expected = revisions.substringAfter(':')",
                "stageOriginal(target, expected)", "digestOf(target.inputStream()) != cacheRevision",
                "if (sourceRevision(sourceUri) == next)", "reportVerifiedSync(requestId, next)", "return",
                "stageOriginal(target, expected, sourceUri)", "actual = sourceRevision(sourceUri)", "actual != expected",
                "val (copy, inode) = publishRecovery(staged, target, expected)", "sourceRevision(sourceUri) != expected",
                "requireCurrent(start)", "catch (error: Exception)",
                "discardVerifiedRecovery(copy, expected, inode)", "throw error", "openTruncatedOutputStream(sourceUri)",
                "sourceRevision(sourceUri) != next", "val after = try { sourceRevision(sourceUri) }",
                'if (after != next) throw DocumentFailure("source-recovered:" + copy.name, error)',
                "discardVerifiedRecovery(copy, expected, inode)", "__paperlingOnSyncResult(true", "JSONObject.quote(next)",
            );
            expect(sync.match(/openTruncatedOutputStream\(/g)).toHaveLength(1);
            expect(sync).not.toContain("copy.delete()");
            // An old hash can be a stale cloud read. From the first
            // destructive attempt until NEW bytes are verified, any error
            // keeps the recovery file available. ANDR-17.
            expect(sync).not.toContain("after == expected");
            expect(sync.slice(sync.indexOf("openTruncatedOutputStream(sourceUri)"),
                sync.indexOf("if (after != next)"))).not.toContain("discardVerifiedRecovery(");
            expect(activity).toContain('File.createTempFile("external-uris", ".tmp", privateStaging())');
            expect(activity).toContain('File(applicationInfo.dataDir, "paperling-private-tmp")');
            expect(activity).toContain("fun canSaveToDownloads(): Boolean = android.os.Build.VERSION.SDK_INT >= 29");
            expectOrder(activity, "fun acknowledgeOpen(", "enqueueDocument(", 'val marker = File(cacheDir, "incoming.json")',
                'pending.isNull("token")', 'token.isEmpty() && path.isNotBlank() && pending.optString("path") == path',
                'token.isNotBlank() && pending.optString("token") == token', "if (matches) marker.delete()");
            expectOrder(activity,
                "fun onActivityResult(", "enqueueDocument(", "importToCache(uri, safe)", "handoffImported(outFile)",
                "fun handleOpenIntent(", "enqueueDocument(", "importToCache(uri, safe)", "handoffImported(outFile)",
                "private fun handoffImported(", '.put("token", id)', "writeSyncedJson(temporary, payload)",
                'temporary.renameTo(File(cacheDir, "incoming.json"))',
                "deliverToWebview(outFile.absolutePath, outFile.name, token)",
            );
            expectOrder(activity,
                "private fun readExternalUriMap(", "file.readText(Charsets.UTF_8)", "parser.nextValue()",
                "catch (_: org.json.JSONException)", "privateStaging()", "file.renameTo(preserved)", "throw java.io.IOException",
                "val damaged = mutableListOf<String>()", "val entry = map.optJSONObject(key)", 'entry?.opt("uri") as? String',
                'entry?.opt("writable") !is Boolean', "damaged.add(key)", "if (damaged.isNotEmpty())",
                "writeExclusive(preserved, file.inputStream())", "syncDirectory(staging)",
                "for (key in damaged) map.remove(key)", "writeExternalUriMap(map)", "return map",
                "private fun syncDirectory(", "Os.fsync(dir)", "Os.close(dir)",
                "private fun writeSyncedJson(", "out.write(", "out.fd.sync()",
                "private fun protectedMirrors(", "live.toMutableSet()", "root.canonicalPath",
                "paths.add(root.absolutePath + suffix)", "paths.add(canonical + suffix)",
                "val live = protectedMirrors()", "if (k == newKey || k in live) continue", "if (entries.size < excess)",
                "writeExternalUriMap(map)", "private fun writeExternalUriMap(", "writeSyncedJson(tmp, map)", "tmp.renameTo(dest)",
                "private fun isOpenMirror(", "val live = protectedMirrors()",
                "file.absolutePath in live || canonicalPathOf(file) in live",
                "private fun priorMirror(", 'entry.optString("uri") != uri.toString()', "File(key).parent != parent",
                "if (isOpenMirror(file)) return file", "private fun importToCache(", "priorMirror(uri, dir, safe)",
                "isOpenMirror(outFile)) return outFile", "digestOf(src, dst)", "digestOf(outFile.inputStream()) == incoming",
                "isOpenMirror(outFile)) return outFile", "tmp.renameTo(outFile)",
            );
            const repaired = activity.slice(activity.indexOf("for (key in damaged) map.remove(key)"),
                activity.indexOf("private fun syncDirectory("));
            expect(repaired).not.toMatch(/\bthrow\b/);
            expectOrder(activity, "private fun lookupSourceUri(", "map.optJSONObject(canonicalPathOf(cacheFile)) ?: return null",
                "lookupSourceUri(target) ?: throw DocumentFailure(\"source-unavailable\")");
            expect(activity).not.toContain("Thread { perform");
            expect(activity).not.toContain('if (url == "about:blank") return true');
            expect(activity).toContain("maxImportBytes");
            expect(readFileSync(join(main, "res/xml/paperling_backup_rules.xml"), "utf8")).toContain("external-uris.json");
            expect(readFileSync(join(main, "res/xml/paperling_data_extraction_rules.xml"), "utf8")).toContain("external-uris.json");

            // ANDR-07: Tauri's data folder is the `root` domain. Rules for `file`
            // matched nothing, and the notes went into the Google backup.
            const oldRules = readFileSync(join(main, "res/xml/paperling_backup_rules.xml"), "utf8");
            const newRules = readFileSync(join(main, "res/xml/paperling_data_extraction_rules.xml"), "utf8");
            const cloud = newRules.slice(newRules.indexOf("<cloud-backup>"), newRules.indexOf("</cloud-backup>"));
            const transfer = newRules.slice(newRules.indexOf("<device-transfer>"));
            for (const path of ["ai-key", "notes/", "app_webview/"]) {
                expect(oldRules).toContain(`domain="root" path="${path}"`);
                expect(cloud).toContain(`domain="root" path="${path}"`);
            }
            for (const rules of [oldRules, cloud, transfer]) {
                expect(rules).toContain('domain="root" path="paperling-private-tmp/"');
                expect(rules).toContain('domain="file" path="external-uris.json"');
            }
            expect(transfer).toContain('domain="root" path="ai-key"');
            expect(transfer).not.toContain('path="notes/"');

            // ANDR-05 (#319): local HTML "Open with" intent-filter — content/file only, never web links.
            const manifestXml = manifest.replace(/<!--[\s\S]*?-->/g, "");
            const filters = [...manifestXml.matchAll(/<intent-filter>[\s\S]*?<\/intent-filter>/g)].map((m) => m[0]);
            const htmlFilter = filters.find((f) => f.includes('android:mimeType="text/html"'));
            expect(htmlFilter).toBeDefined();
            expect(htmlFilter).toContain('android.intent.action.VIEW');
            expect(htmlFilter).toContain('android.intent.category.DEFAULT');
            expect(htmlFilter).toContain('android:scheme="content"');
            expect(htmlFilter).toContain('android:scheme="file"');
            expect(htmlFilter).toContain('android:mimeType="text/html"');
            expect(htmlFilter).toContain('android:mimeType="application/xhtml+xml"');
            expect(htmlFilter).not.toMatch(/BROWSABLE/i);
            expect(htmlFilter).not.toMatch(/https?/i);
            expect(manifestXml).not.toMatch(/BROWSABLE/i);
            expect(manifestXml).not.toMatch(/android:scheme="https?"/i);

            // ANDR-05 (#319): scheme guard in handleOpenIntent, MIME-aware .html fallback & extension repair, blank display name guard.
            expect(activity).toMatch(
                /fun handleOpenIntent\(intent: Intent\?\)[\s\S]*?val uri = intent\.data \?: return[\s\S]*?if \(uri\.scheme != "content" && uri\.scheme != "file"\) return/
            );
            expect(activity).toContain('resolveImportedName(uri, intent.type, "opened.md", "opened.html")');
            expect(activity).toContain('resolveImportedName(uri, data?.type, "picked.md", "picked.html")');
            expect(activity).toContain('mime == "text/html" || mime == "application/xhtml+xml"');
            expect(activity).toContain('!display.lowercase().endsWith(".html") && !display.lowercase().endsWith(".htm")');
            expect(activity).toContain('return "$display.html"');
            expect(activity).toContain("cursor.getString(idx)?.takeIf { it.isNotBlank() }");

            const padded = readFileSync(icon);
            const pixels = await sharp(padded).ensureAlpha().raw().toBuffer();
            const alpha = (x: number, y: number) => pixels[4 * (y * 20 + x) + 3];
            expect([alpha(3, 10), alpha(4, 10), alpha(15, 10), alpha(16, 10)])
                .toEqual([0, 255, 255, 0]);
            const round = join(main, "res/mipmap-anydpi-v26/ic_launcher_round.xml");
            expect(readFileSync(round, "utf8")).toContain("@mipmap/ic_launcher_foreground");
            rmSync(round);
            run();
            expect(readFileSync(icon).equals(padded)).toBe(true);
            expect(readFileSync(round, "utf8")).toContain("@mipmap/ic_launcher_foreground");
            expect(readFileSync(file, "utf8")).toBe(activity);
            expect(readFileSync(join(main, "AndroidManifest.xml"), "utf8")).toBe(manifest);
            expect(readFileSync(rules, "utf8")).toBe(keep);
            writeFileSync(rules, "# custom rules");
            const custom = spawnSync(process.execPath, ["scripts/patch-android-open-with.mjs", dir], { encoding: "utf8" });
            expect(custom.status).toBe(1);
            expect(custom.stderr).toContain("Unexpected Android bridge rules");
            expect(readFileSync(rules, "utf8")).toBe("# custom rules");
            writeFileSync(rules, keep);
            // An older generated bridge has the same marker and incompatible
            // write signatures. Re-running must not silently package it.
            const stale = activity.replace("expected: String", "obsolete: String");
            expect(stale).not.toBe(activity);
            writeFileSync(file, stale);
            const outdated = spawnSync(process.execPath, ["scripts/patch-android-open-with.mjs", dir], { encoding: "utf8" });
            expect(outdated.status).toBe(1);
            expect(outdated.stderr).toContain("Outdated Android activity patch");
            expect(readFileSync(file, "utf8")).toBe(stale);
            writeFileSync(file, activity);
            // Do not trust a marker if someone recopied the icons or
            // another generation lost its HTML filter.
            const manifestPath = join(main, "AndroidManifest.xml");
            writeFileSync(manifestPath, manifest.replace("application/xhtml+xml", "text/plain"));
            const staleManifest = spawnSync(process.execPath, ["scripts/patch-android-open-with.mjs", dir], { encoding: "utf8" });
            expect(staleManifest.status).toBe(1);
            expect(staleManifest.stderr).toContain("Outdated Android manifest patch");
            writeFileSync(manifestPath, manifest);
            writeFileSync(icon, original);
            const drift = spawnSync(process.execPath, ["scripts/patch-android-open-with.mjs", dir], { encoding: "utf8" });
            expect(drift.status).toBe(1);
            expect(drift.stderr).toContain("Outdated launcher icon marker");
            expect(readFileSync(icon).equals(original)).toBe(true);
            rmSync(icon);
            const partial = spawnSync(process.execPath, ["scripts/patch-android-open-with.mjs", dir], { encoding: "utf8" });
            expect(partial.status).toBe(1);
            expect(partial.stderr).toContain("No mipmap-*/ic_launcher_foreground.png");
        } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 30_000);

    it("keeps CRLF, recognizes existing imports and backup rules and patches only MainActivity", async () => {
        const dir = mkdtempSync(join(tmpdir(), "paperling-android-drift-"));
        try {
            const main = join(dir, "app/src/main");
            const file = join(main, "java/test/MainActivity.kt");
            const manifestPath = join(main, "AndroidManifest.xml");
            mkdirSync(join(main, "java/test"), { recursive: true });
            mkdirSync(join(main, "res/mipmap-mdpi"), { recursive: true });
            mkdirSync(join(main, "res/values"), { recursive: true });
            writeFileSync(join(main, "res/values/ic_launcher_background.xml"),
                '<resources><color name="ic_launcher_background">#ffffff</color></resources>');
            await sharp({ create: { width: 20, height: 20, channels: 4, background: "red" } })
                .png().toFile(join(main, "res/mipmap-mdpi/ic_launcher_foreground.png"));
            const original = [
                "package test", "import androidx.activity.enableEdgeToEdge", "import android.os.Bundle",
                "class MainActivity : TauriActivity() {", "  override fun onCreate(savedInstanceState: Bundle?) {",
                "    enableEdgeToEdge()", "    super.onCreate(savedInstanceState)", "  }", "}", "",
            ].join("\r\n");
            const template = [
                '<manifest><application android:fullBackupContent = "@xml/paperling_backup_rules">',
                '<!-- <activity android:name=".MainActivity" /> -->',
                '<activity android:name=".SecondaryActivity"></activity>',
                '<activity android:name="test.MainActivity">', '    </activity>', '</application></manifest>',
            ].join("\r\n");
            writeFileSync(file, original);
            const attempt = () => spawnSync(process.execPath, ["scripts/patch-android-open-with.mjs", dir], { encoding: "utf8" });
            for (const [bad, reason] of [
                [template.replace("test.MainActivity", "test.Unknown"), "Expected one MainActivity"],
                [template.replace("@xml/paperling_backup_rules", "false"), "Conflicting android:fullBackupContent"],
                [template.replace("<application ", '<application android:fullBackupContent="@xml/paperling_backup_rules" '), "Conflicting android:fullBackupContent"],
            ]) {
                writeFileSync(manifestPath, bad);
                const failure = attempt();
                expect(failure.status).toBe(1);
                expect(failure.stderr).toContain(reason);
                expect(readFileSync(manifestPath, "utf8")).toBe(bad);
                expect(readFileSync(file, "utf8")).toBe(original);
            }
            writeFileSync(manifestPath, template);
            const modified = original.replace("  override", "  fun extra() {}\r\n  override");
            writeFileSync(file, modified);
            expect(attempt().stderr).toContain("Unrecognized MainActivity body");
            expect(readFileSync(file, "utf8")).toBe(modified);
            expect(readFileSync(manifestPath, "utf8")).toBe(template);
            writeFileSync(file, original);
            const success = attempt();
            expect(success.status, success.stderr).toBe(0);
            const activity = readFileSync(file, "utf8");
            const manifest = readFileSync(manifestPath, "utf8");
            expect(activity.match(/import androidx\.activity\.enableEdgeToEdge/g)).toHaveLength(1);
            expect(manifest).toContain('<activity android:name=".SecondaryActivity"></activity>');
            expectOrder(manifest, 'android:name="test.MainActivity"', "PAPERLING-OPEN-WITH", "</activity>");
            expect(manifest.match(/android:fullBackupContent/g)).toHaveLength(1);
            expect(manifest.match(/android:dataExtractionRules/g)).toHaveLength(1);
            expect(activity + manifest).not.toMatch(/(?<!\r)\n/);
            expect(attempt().status).toBe(0);
            expect(readFileSync(file, "utf8")).toBe(activity);
            expect(readFileSync(manifestPath, "utf8")).toBe(manifest);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 30_000);
});
