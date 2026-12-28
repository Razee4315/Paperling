// Installs the Store package on a clean Windows runner and uses it like a person
// would (STORE-06): settings brought over from the website version, open from a
// file, type, save, export, close, reopen, update, uninstall.
//
// It installs and removes Paperling for real, so it only runs in CI.
//
// Usage: node scripts/test-msix.mjs <older.msix> <newer.msix> <website setup.exe> <results folder>
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") throw new Error("This installs and removes Paperling for real and changes system settings. It is meant for GitHub's throwaway runners only.");
const [older, newer, setup, results] = process.argv.slice(2);
if (!results) throw new Error("Usage: test-msix.mjs <older.msix> <newer.msix> <setup.exe> <results>");
mkdirSync(results, { recursive: true });

const PORT = 9333;
const LOCAL = process.env.LOCALAPPDATA;
const WEBSITE_EXE = join(LOCAL, "Paperling", "paperling.exe");
const WEBSITE_DATA = join(LOCAL, "com.saqla.marklite");
const NOTES = join(process.env.USERPROFILE, "Documents", "Paperling tëst 日本");
const report = [];
const numbers = {};

const ps = (script) => execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${script}`], { encoding: "utf8" }).trim();
const quote = (text) => `'${text.replaceAll("'", "''")}'`;

async function until(what, check, seconds = 30) {
    const end = Date.now() + seconds * 1000;
    let last;
    while (Date.now() < end) {
        try {
            const value = await check();
            if (value) return value;
        } catch (error) { last = error; }
        await sleep(250);
    }
    throw new Error(`Timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
}

async function step(name, run) {
    const start = Date.now();
    try {
        const note = await run();
        report.push({ name, ok: true, note: note ?? "" });
        console.log(`PASS  ${name}${note ? ` (${note})` : ""} [${Date.now() - start} ms]`);
    } catch (error) {
        report.push({ name, ok: false, note: error.message });
        console.log(`FAIL  ${name}: ${error.message}`);
        await screen(`failed-${report.length}`).catch(() => {});
    }
}
function expect(condition, message) {
    if (!condition) throw new Error(message);
}

// ---- the app's own page, over the browser's debugging port ----

class Page {
    static async open() {
        const target = await until("the app's page", async () => {
            const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
            return list.find((t) => t.type === "page" && t.url.includes("tauri.localhost"));
        });
        const page = new Page();
        page.socket = new WebSocket(target.webSocketDebuggerUrl);
        page.waiting = new Map();
        page.next = 0;
        await new Promise((resolve, reject) => { page.socket.onopen = resolve; page.socket.onerror = () => reject(new Error("debugger refused")); });
        page.socket.onmessage = ({ data }) => {
            const message = JSON.parse(data);
            page.waiting.get(message.id)?.(message);
            page.waiting.delete(message.id);
        };
        await until("the interface", () => page.eval("document.querySelector('#root')?.childElementCount > 0"));
        return page;
    }
    send(method, params = {}) {
        const id = ++this.next;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${method} got no answer`)), 90_000);
            this.waiting.set(id, (message) => {
                clearTimeout(timer);
                if (message.error) reject(new Error(message.error.message));
                else resolve(message.result);
            });
            this.socket.send(JSON.stringify({ id, method, params }));
        });
    }
    async eval(expression) {
        const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.exception?.value ?? exceptionDetails.text);
        return result.value;
    }
    invoke(command, args = {}) {
        return this.eval(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
    }
    async key(key, code, modifiers, keyCode) {
        for (const type of ["rawKeyDown", "keyUp"]) await this.send("Input.dispatchKeyEvent", { type, key, code, modifiers, windowsVirtualKeyCode: keyCode });
    }
    async screenshot(name) {
        const { data } = await this.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(join(results, `${name}.png`), Buffer.from(data, "base64"));
    }
    close() { this.socket.close(); }
}

// STORE-13. The inactive editor can stay mounted. Wait for the visible tab
// and the session to agree on the selected fixture before a reload or keypress.
async function activeNote(page, file, text) {
    const name = basename(file);
    await until(`the active note ${name}`, async () => {
        const path = await page.eval(`(() => {
            const session = JSON.parse(localStorage.getItem("paperling:session"));
            return document.querySelector('[data-tab-select][aria-current=page]')?.title === ${JSON.stringify(name)} &&
                document.body.innerText.includes(${JSON.stringify(text)}) &&
                session?.tabs?.[session.activeIndex]?.path;
        })()`);
        return path && basename(path) === name;
    });
}

// Wait for two consecutive ready samples. Ignore repeating animations
// such as the caret but let finite transitions and font swaps finish.
async function readyForPicture(page, name, ...selectors) {
    let previous = false;
    await until(name, async () => {
        const ready = await page.eval(`
            ${JSON.stringify(selectors)}.every(s => document.querySelector(s)?.getClientRects().length) &&
            document.fonts.status === "loaded" &&
            !document.getAnimations().some(a => (a.pending || a.playState === "running") &&
                Number.isFinite(a.effect?.getComputedTiming().endTime))`);
        const stable = previous && ready;
        previous = ready;
        return stable;
    });
}

/** The whole desktop: shows what is really on screen, title bar and dialogs too. */
async function screen(name) {
    ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object Drawing.Bitmap $b.Width,$b.Height; [Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $i.Save(${quote(join(results, `${name}.png`))})`);
}

const processes = () => ps("(Get-Process paperling -ErrorAction SilentlyContinue).Id -join ','");
/** Close like the user does, and expect the program to be gone soon after. */
async function closeApp() {
    ps("Get-Process paperling | Where-Object MainWindowHandle -ne 0 | ForEach-Object { [void]$_.CloseMainWindow() }");
    await until("the app to close", () => processes() === "", 15);
}
/** Start to first picture, and memory of the app with its browser processes. */
async function measure(page, label) {
    const painted = await until("first paint", () => page.eval("(() => { const p = performance.getEntriesByName('first-contentful-paint')[0]; return p && performance.timeOrigin + p.startTime; })()"));
    const started = Number(ps("[DateTimeOffset]::new((Get-Process paperling | Sort-Object StartTime | Select-Object -First 1).StartTime).ToUnixTimeMilliseconds()"));
    await sleep(6000);
    const megabytes = Number(ps(`$all=Get-CimInstance Win32_Process; $ids=@((Get-Process paperling).Id); do { $n=$ids.Count; $ids=@($ids)+@($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object ProcessId) } while ($ids.Count -gt $n); [math]::Round((Get-Process -Id $ids -ErrorAction SilentlyContinue | Measure-Object PrivateMemorySize64 -Sum).Sum/1MB)`));
    numbers[label] = { startToFirstPaintMs: Math.round(painted - started), privateMemoryMB: megabytes };
    return `${numbers[label].startToFirstPaintMs} ms to first paint, ${megabytes} MB`;
}

const packageInfo = () => JSON.parse(ps("Get-AppxPackage | Where-Object { $_.Name -like '*Paperling*' } | Select-Object -First 1 Name,PackageFullName,PackageFamilyName,InstallLocation,@{n='Version';e={\"$($_.Version)\"}} | ConvertTo-Json") || "null");
const startStoreApp = () => ps(`Start-Process ('shell:AppsFolder\\' + ${quote(packageInfo().PackageFamilyName)} + '!Paperling')`);
/** What Explorer does for "Open with > Paperling", without depending on the
 *  default app: it starts the package's own entry for .md files. */
const openWithStoreApp = (file) => ps(`
$id = (Get-Item 'HKCU:\\Software\\Classes\\.md\\OpenWithProgids').Property | Where-Object {
  (Get-ItemProperty "HKCU:\\Software\\Classes\\$_\\Application" -ErrorAction SilentlyContinue).AppUserModelID -eq ${quote(`${family}!Paperling`)} } | Select-Object -First 1
if (-not $id) { throw 'Windows does not list the app for .md files' }
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Opener {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Info { public int size; public uint mask; public IntPtr window; public string verb, file, args, folder; public int show; public IntPtr app, list; public string progId; public IntPtr key; public uint hotkey; public IntPtr icon, process; }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool ShellExecuteEx(ref Info info);
  public static void Open(string progId, string path) {
    var info = new Info { mask = 0x1 | 0x100, file = path, progId = progId, show = 1 }; // CLASSNAME, NOASYNC
    info.size = Marshal.SizeOf(info);
    if (!ShellExecuteEx(ref info)) throw new System.ComponentModel.Win32Exception(); } }
'@
[Opener]::Open($id, ${quote(file)})`);

/** Names, sizes and contents of the website version's database. */
function fingerprint(folder) {
    const hash = createHash("sha256");
    for (const name of ["Local Storage", "IndexedDB"]) {
        const dir = join(folder, "EBWebView", "Default", name);
        for (const file of existsSync(dir) ? readdirSync(dir, { recursive: true }).sort() : []) {
            const path = join(dir, String(file));
            if (statSync(path).isFile()) hash.update(String(file)).update(readFileSync(path));
        }
    }
    return hash.digest("hex");
}

// Run in the two actual WebViews. Read mode must never create a new
// database to stand in for one missing from the migration.
function migrationRecord(seed, packaged) {
    return new Promise((resolve, reject) => {
        const value = packaged ? "Store copy — 日本" : "Paperling migration — 日本";
        const payload = (packaged ? "fedcba9876543210" : "0123456789abcdef").repeat(8192);
        const open = indexedDB.open("paperling-ci-migration", 1);
        open.onupgradeneeded = () => {
            if (seed) open.result.createObjectStore("history");
            else open.transaction.abort();
        };
        open.onerror = () => reject(open.error);
        open.onblocked = () => reject(new Error("Migration fixture blocked"));
        open.onsuccess = () => {
            const db = open.result;
            try {
                if (!db.objectStoreNames.contains("history")) throw new Error("Missing IndexedDB store");
                const tx = db.transaction("history", seed ? "readwrite" : "readonly");
                const store = tx.objectStore("history");
                if (seed) store.put({ value, blob: new Blob([payload]) }, "note");
                const read = store.get("note");
                tx.onabort = () => { db.close(); reject(tx.error); };
                tx.oncomplete = () => {
                    db.close();
                    const row = read.result;
                    if (row?.value !== value || !(row.blob instanceof Blob)) {
                        reject(new Error("Missing IndexedDB record"));
                        return;
                    }
                    row.blob.text().then((text) => resolve(text === payload), reject);
                };
            } catch (error) {
                db.close();
                reject(error);
            }
        };
    });
}

async function checkMigration(page, seed = false, packaged = false) {
    expect(await page.eval(`(${migrationRecord})(${seed},${packaged})`), "IndexedDB blob changed");
}

// ---- the test ----

// For the whole machine: a program with administrator rights, as on a runner,
// ignores the same setting under the user.
ps(`New-Item 'HKLM:\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments' -Force | New-ItemProperty -Name 'paperling.exe' -Value '--remote-debugging-port=${PORT}' -Force | Out-Null`);
rmSync(NOTES, { recursive: true, force: true });
mkdirSync(NOTES, { recursive: true });
const note = join(NOTES, "Note – mit Ümlaut.md");
const original = "# First line\n\nMath $\\mathbb{R}$ and a [link](https://example.com).\n";
const typed = "Typed in the store version: äöü 日本語 🎉";
const websiteNote = join(NOTES, "Website session.md");
writeFileSync(websiteNote, "# Restored website session\n");
let page;
let websiteData;
let family;

async function withWebsite(files, run) {
    spawn(WEBSITE_EXE, files, { detached: true, stdio: "ignore" }).unref();
    let website;
    try {
        website = await Page.open();
        return await run(website);
    } finally {
        website?.close();
        if (processes()) await closeApp();
    }
}

await step("website version: install, first start, change a setting", async () => {
    execFileSync(setup, ["/S"]);
    expect(existsSync(WEBSITE_EXE), "not installed");
    const note1 = await withWebsite([websiteNote], async (first) => {
        const speed = await measure(first, "website 1.5.0, first start");
        await first.eval("localStorage.setItem('paperling-theme','nord'); localStorage.setItem('paperling:tourDone','true')");
        await first.invoke("set_ai_key", { key: "ci-website-value" });
        await checkMigration(first, true);
        return speed;
    });
    const again = await withWebsite([], async (second) => {
        const speed = await measure(second, "website 1.5.0, second start");
        await checkMigration(second);
        await second.screenshot("before-website");
        return speed;
    });
    await sleep(2000);
    websiteData = fingerprint(WEBSITE_DATA);
    return `${note1}; ${again}`;
});

await step("store package: installs", () => {
    ps(`Add-AppxPackage ${quote(older)}`);
    const installed = packageInfo();
    expect(installed.Version === "1.0.0.0", "unexpected starting Store version");
    family = installed.PackageFamilyName;
    return `${installed.PackageFullName}, ${Math.round(Number(ps(`(Get-ChildItem ${quote(installed.InstallLocation)} -Recurse -File | Measure-Object Length -Sum).Sum`)) / 1048576)} MB on disk`;
});

await step("first start: window on screen, settings brought over", async () => {
    startStoreApp();
    page = await Page.open();
    const speed = await measure(page, "store package, first start");
    expect(await page.invoke("is_store_install") === true, "connected to the wrong window");
    expect(await until("a visible window", () => ps("@(Get-Process paperling | Where-Object MainWindowHandle -ne 0).Count") === "1"), "no window");
    expect(await page.eval("localStorage.getItem('paperling-theme')") === "nord", "the theme of the website version did not come over");
    expect(await page.invoke("get_ai_key") === "ci-website-value", "the AI key of the website version did not come over");
    await checkMigration(page);
    // Distinguish persistence from reimport at the next launch and upgrade.
    await checkMigration(page, true, true);
    await screen("store-first-start");
    await page.screenshot("store-first-start-page");
    return speed;
});

await step("it knows it is a store copy, and has no updater", async () => {
    expect(await page.invoke("is_store_install") === true, "is_store_install is false");
    const answer = await page.invoke("plugin:updater|check").then(() => "answered", (error) => error.message);
    expect(/not found/i.test(answer), `the updater is there: ${answer}`);
    // First-start measurement already waited six seconds after first paint.
    // That covers the four-second startup check without a second fixed delay.
    expect(!(await page.eval("!!document.querySelector('[role=dialog][aria-label*=pdate]')")), "an update dialog appeared");
});

await step("its data is in its own folder, the website version's is untouched", () => {
    expect(existsSync(join(LOCAL, "Packages", family, "LocalState", "EBWebView", "Default", "Local Storage")), "no data in LocalState");
    expect(fingerprint(WEBSITE_DATA) === websiteData, "the website version's database was changed");
});

await step("a link can't replace the app", async () => {
    await page.eval("void (location.href = 'https://example.com/')");
    await sleep(1500);
    expect((await page.eval("location.href")).includes("tauri.localhost"), "the window left the app");
});

await step("opens a Markdown file from Windows", async () => {
    // A restored website tab cannot prove that activation reached us.
    expect(!(await page.eval("document.body.innerText.includes('First line')")), "test note was already open");
    writeFileSync(note, original);
    openWithStoreApp(note);
    await activeNote(page, note, "First line");
    expect(ps("@(Get-Process paperling).Count") === "1", "a second copy is running");
});

await step("typing and Ctrl+S reach the file", async () => {
    await activeNote(page, note, "First line");
    expect(readFileSync(note, "utf8") === original, "unexpected initial note contents");
    // Use the settings event for this session only. Keep the migrated preference
    // intact, including the difference between a missing key and an explicit false.
    const stored = await page.eval("localStorage.getItem('paperling:autoSave')");
    const enabled = JSON.parse(stored ?? "true");
    expect(typeof enabled === "boolean", "unexpected autosave preference");
    const autosave = (value) => page.eval(`window.dispatchEvent(new CustomEvent(
        "paperling:autosave-toggle", { detail: { enabled: ${value} } }))`);
    try {
        await autosave(false);
        // Start in Reader even if the imported profile opened this note in Edit.
        await page.eval(`document.querySelector('[data-tour=mode] button[aria-label="Reader mode"]').click()`);
        await until("Reader mode", () => page.eval(`!!document.querySelector('[aria-label="Reader mode"][aria-pressed=true]')`));
        await page.key("e", "KeyE", 2, 69);
        await until("the active editor", () => page.eval(`
            !!document.querySelector('[aria-label="Edit mode"][aria-pressed=true]') &&
            !!document.querySelector('.cm-content[contenteditable=true]')?.getClientRects().length &&
            document.querySelector('.cm-content').innerText.includes("First line")`));
        await page.eval("document.querySelector('.cm-content').focus()");
        expect(await page.eval("document.activeElement.matches('.cm-content')"), "editor did not take focus");
        // Only a manual save increments savePulse. Autosave alone could otherwise
        // pass the disk check with a broken Ctrl+S.
        expect(await page.eval("!!document.querySelector('[data-tour=save] [data-dot]:not(.save-pulse)')"), "unexpected prior manual save");
        await page.key("End", "End", 2, 35);
        await page.send("Input.insertText", { text: typed });
        await until("the unsaved edit", () => page.eval(`
            document.activeElement.matches('.cm-content') &&
            document.activeElement.textContent.includes(${JSON.stringify(typed)}) &&
            !!document.querySelector('[data-tour=save][aria-disabled=false]')`));
        expect(readFileSync(note, "utf8") === original, "note changed before Ctrl+S");
        await page.key("s", "KeyS", 2, 83);
        await until("the manual save receipt", () => page.eval(
            "!!document.querySelector('[data-tour=save][aria-disabled=true] [data-dot].save-pulse')"));
        expect(readFileSync(note, "utf8") === original + typed, "saved text differs from the full edit");
        await page.screenshot("store-editor");
    } finally {
        await autosave(enabled);
        expect(await page.eval("localStorage.getItem('paperling:autoSave')") === stored, "autosave preference changed");
    }
});

await step("a Windows contrast theme shows what is on and selected", async () => {
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }, { name: "prefers-color-scheme", value: "dark" }] });
    try {
        await page.eval("window.dispatchEvent(new CustomEvent('paperling:open-settings', { detail: { section: 'ai' } }))");
        await readyForPicture(page, "contrast settings", ".settings-shell [role=switch]");
        expect(await page.eval("matchMedia('(forced-colors: active)').matches"), "forced colors did not activate");
        await page.screenshot("contrast-theme-settings");
        const border = await page.eval("getComputedStyle(document.querySelector('.settings-shell [role=switch] > span:last-child')).borderTopStyle");
        expect(border === "solid", "switches have no outline");
    } finally {
        await page.send("Emulation.setEmulatedMedia", { features: [] });
        await page.eval(`document.querySelector('.settings-shell button[aria-label="Close settings"]')?.click()`);
        await until("settings to close", () => page.eval("!document.querySelector('.settings-shell')"));
    }
});

await step("PDF export writes a file", async () => {
    const pdf = join(NOTES, "Export.pdf");
    await page.invoke("export_pdf", { html: "<!doctype html><meta charset=utf-8><h1>Export</h1><p>Text</p>", path: pdf });
    expect(readFileSync(pdf).subarray(0, 5).toString() === "%PDF-", "not a PDF");
    return `${statSync(pdf).size} bytes`;
});

await step("the AI key goes to the Credential Manager and can be removed", async () => {
    await page.invoke("set_ai_key", { key: "ci-test-value" });
    expect(await page.invoke("get_ai_key") === "ci-test-value", "not stored");
    await page.invoke("set_ai_key", { key: "" });
    expect(await page.invoke("get_ai_key") === "", "not removed");
});

await step("closes, reopens where it was", async () => {
    await activeNote(page, note, "First line");
    page.close();
    await closeApp();
    startStoreApp();
    page = await Page.open();
    const speed = await measure(page, "store package, second start");
    expect(await page.invoke("get_ai_key") === "", "deleted Store key reappeared");
    await checkMigration(page, false, true);
    await activeNote(page, note, typed);
    return speed;
});

await step("pictures for the store listing", async () => {
    const fence = "```";
    const folder = join(process.env.USERPROFILE, "Documents", "Notes");
    mkdirSync(folder, { recursive: true });
    const trip = join(folder, "Trip to Lisbon.md");
    writeFileSync(trip, `---
title: Trip to Lisbon
tags: [travel, spring]
---

# Trip to Lisbon

Four days, two people, one small suitcase. Hotel details are in [[Packing list]].

## Before we go

- [x] Book the train to the airport
- [x] Reserve the tram tour
- [ ] Download the offline map

> [!TIP] Early start
> The viewpoint at Graça is quiet before nine.

## Budget

| What | Days | Per day | Total |
| :-- | --: | --: | --: |
| Hotel | 4 | 95 € | 380 € |
| Food | 4 | 40 € | 160 € |
| Tickets | 2 | 25 € | 50 € |
`);
    writeFileSync(join(folder, "Packing list.md"), "# Packing list\n\n- [ ] Passport\n- [ ] Camera\n\nBack to [[Trip to Lisbon]].\n");
    const physics = join(folder, "Physics notes.md");
    writeFileSync(physics, `# Waves

The speed of a wave is its wavelength times its frequency:

$$v = \\lambda f, \\qquad E = h f = \\frac{hc}{\\lambda}$$

## From light to charge

${fence}mermaid
graph LR
  A[Sunlight] --> B[Panel]
  B --> C{Battery full?}
  C -->|no| D[Charge]
  C -->|yes| E[Send to grid]
${fence}

${fence}python
def wavelength(speed, frequency):
    # Metres, from metres per second and hertz.
    return speed / frequency
${fence}
`);
    mkdirSync(join(results, "listing"), { recursive: true });
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1.2, mobile: false });
    const shot = async (name, ...selectors) => {
        // Nothing under the mouse, or a button looks chosen.
        await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 500 });
        await readyForPicture(page, name, ...selectors);
        await page.screenshot(join("listing", name));
    };
    const theme = async (name) => {
        const previous = await page.eval("performance.timeOrigin");
        await page.eval(`localStorage.setItem("paperling-theme", ${JSON.stringify(name)})`);
        await page.send("Page.reload");
        await until(`the new ${name} document`, () => page.eval(`
            performance.timeOrigin !== ${previous} &&
            document.documentElement.dataset.theme === ${JSON.stringify(name)} &&
            !!document.querySelector('[data-tab-select][aria-current=page]')`));
    };
    const show = async (file, text) => {
        openWithStoreApp(file);
        await activeNote(page, file, text);
    };
    const view = async (name) => {
        const selector = name === "Reader" ? 'button[aria-label="Reader mode"]' : 'button[aria-label="Split view"]';
        await page.eval(`document.querySelector('${selector}').click()`);
        await until(name, () => page.eval(`document.querySelector('${selector}').getAttribute('aria-pressed') === 'true'`));
    };
    try {
        await page.key("w", "KeyW", 2, 87);
        await until("the test tab to close", () => page.eval(`
            ![...document.querySelectorAll('[data-tab-select]')].some(b => b.title === ${JSON.stringify(basename(note))})`));
        await show(trip, "Before we go");
        await theme("paper");
        await activeNote(page, trip, "Before we go");
        await view("Reader");
        const table = ".markdown-body[aria-busy=false] table";
        await shot("1-reader", table);
        await view("Split");
        await shot("2-split", table, ".cm-content");
        await show(physics, "From light to charge");
        await view("Reader");
        await theme("graphite");
        await activeNote(page, physics, "From light to charge");
        await shot("3-math-and-diagrams", ".mermaid-rendered svg", ".markdown-body .katex");
        await page.key("e", "KeyE", 10, 69); // Ctrl+Shift+E
        await show(trip, "Before we go");
        await shot("4-files", '[data-panel="left"] [data-file-entry][aria-current=page]');
        await page.key("e", "KeyE", 10, 69);
        await show(physics, "From light to charge");
        await theme("light");
        await activeNote(page, physics, "From light to charge");
        await page.eval("window.dispatchEvent(new CustomEvent('paperling:open-settings'))");
        await shot("5-themes", ".settings-shell");
        await page.key("Escape", "Escape", 0, 27);
        await until("settings to close", () => page.eval("!document.querySelector('.settings-shell')"));
    } finally {
        await page.send("Emulation.clearDeviceMetricsOverride");
    }
    await show(note, typed);
});

await step("updates over itself and keeps everything", async () => {
    await page.eval("localStorage.setItem('paperling-theme','midnight')");
    await sleep(1500);
    page.close();
    await closeApp();
    const before = packageInfo();
    ps(`Add-AppxPackage ${quote(newer)}`);
    const after = packageInfo();
    const version = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).version + ".0";
    expect(after.Name === before.Name && after.PackageFamilyName === family &&
        after.PackageFullName !== before.PackageFullName && after.Version === version,
        "upgrade changed identity or did not install the built version");
    expect(ps(`[version]${quote(after.Version)} -gt [version]${quote(before.Version)}`) === "True",
        "installed version did not increase");
    startStoreApp();
    page = await Page.open();
    expect(await page.eval("localStorage.getItem('paperling-theme')") === "midnight", "settings lost");
    expect(await page.invoke("get_ai_key") === "", "upgrade restored a deleted Store key");
    await checkMigration(page, false, true);
    await activeNote(page, note, typed);
    return packageInfo().PackageFullName;
});

await step("uninstalls cleanly while running", async () => {
    page.close();
    const full = packageInfo().PackageFullName;
    const place = packageInfo().InstallLocation;
    ps(`Remove-AppxPackage ${quote(full)}`);
    await until("the program to go", () => processes() === "", 20);
    expect(packageInfo() === null, "still listed");
    await until("its folder to go", () => !existsSync(join(LOCAL, "Packages", family, "LocalState")), 20);
    expect(!existsSync(join(place, "paperling.exe")), "the program is still there");
    expect(existsSync(note), "the user's note is gone");
    expect(readFileSync(note, "utf8") === original + typed, "the user's saved edit changed");
});

await step("the website version still has its own settings", async () => {
    expect(fingerprint(WEBSITE_DATA) === websiteData, "its database was changed");
    await withWebsite([], async (website) => {
        expect(await website.eval("localStorage.getItem('paperling-theme')") === "nord", "settings lost");
        await checkMigration(website);
        // The store copy saved and deleted a key of its own in between.
        expect(await website.invoke("get_ai_key") === "ci-website-value", "its AI key was changed by the store copy");
    });
});

const failed = report.filter((r) => !r.ok);
const summary = [
    "## Store package test", "",
    "| | Step | Note |", "| --- | --- | --- |",
    ...report.map((r) => `| ${r.ok ? "PASS" : "**FAIL**"} | ${r.name} | ${r.note.replaceAll("|", "\\|").replaceAll("\n", " ")} |`), "",
    "| Measured | Start to first paint | Private memory |", "| --- | --- | --- |",
    ...Object.entries(numbers).map(([name, n]) => `| ${name} | ${n.startToFirstPaintMs} ms | ${n.privateMemoryMB} MB |`), "",
].join("\n");
writeFileSync(join(results, "summary.md"), summary);
writeFileSync(join(results, "numbers.json"), JSON.stringify({ report, numbers }, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, summary, { flag: "a" });
console.log(`${report.length - failed.length} of ${report.length} steps passed`);
process.exit(failed.length ? 1 : 0);
