// Exercise the patch against a generated-template fixture twice. Kotlin
// compilation and device behavior are verified separately by Android CI.
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

describe("Android generated activity (#252/#253/#254)", () => {
    it("patches UI-thread bridge checks and reserves IME space idempotently", () => {
        const dir = mkdtempSync(join(tmpdir(), "paperling-android-patch-"));
        try {
            const main = join(dir, "app/src/main");
            mkdirSync(join(main, "java/test"), { recursive: true });
            writeFileSync(join(main, "AndroidManifest.xml"), '<manifest><application><activity android:name=".MainActivity">\n</activity></application></manifest>');
            const file = join(main, "java/test/MainActivity.kt");
            writeFileSync(file, 'package test\nimport android.os.Bundle\nclass MainActivity : TauriActivity() {\n  override fun onCreate(savedInstanceState: Bundle?) {\n    super.onCreate(savedInstanceState)\n  }\n}\n');
            writeFileSync(join(dir, ".paperling-icons-padded"), "fixture");
            const run = () => execFileSync(process.execPath, ["scripts/patch-android-open-with.mjs", dir], { encoding: "utf8" });
            run();
            const manifest = readFileSync(join(main, "AndroidManifest.xml"), "utf8");
            const activity = readFileSync(file, "utf8");
            for (const method of ["openDocument", "saveToDownloads", "syncToSource"]) {
                expect(activity).toMatch(new RegExp(`fun ${method}\\([^]*?runOnUiThread \\{[^]*?isAppOrigin`));
            }
            expect(activity).toContain("maxOf(bars.bottom, ime.bottom)");
            expect(activity).toContain('uri.host == "tauri.localhost"');
            expect(activity).toContain("reportPickerError");
            // ANDR-02 (#305): write permissions, URI tracking, write-back, and backup exclusion.
            expect(activity).toContain("FLAG_GRANT_WRITE_URI_PERMISSION");
            expect(activity).toContain("FLAG_GRANT_PERSISTABLE_URI_PERMISSION");
            expect(activity).toContain("takePersistableUriPermission");
            expect(activity).toContain('openOutputStream(uri, "wt")');
            expect(activity).toContain("__paperlingOnSyncResult");
            expect(activity).toContain("MediaColumns.IS_PENDING");
            expect(activity).toContain("contentResolver.delete(uri, null, null)");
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

            run();
            expect(readFileSync(file, "utf8")).toBe(activity);
            expect(readFileSync(join(main, "AndroidManifest.xml"), "utf8")).toBe(manifest);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });
});
