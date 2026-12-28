// GitHub runner, stable Chrome. Use Paperling's DEV-only fake disk. No real
// documents, credentials or model requests should enter this run or its artifacts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const mode = process.argv[2];
assert.ok(["app", "site"].includes(mode), "Usage: node scripts/browser/smoke.mjs app|site");
const app = mode === "app";
const base = app ? "http://127.0.0.1:1420/" : "http://127.0.0.1:4321/Paperling/";
const dir = "browser-results";
const failures = [];
const findings = [];
const scenarios = [];
let browser, axe;
const button = (page, name) => page.getByRole("button", { name, exact: true });
const note = "C:\\Notes\\Welcome.md";
const ideas = "C:\\Notes\\Ideas.md";
const query = "?fakefs=1&store=1&cli=" + encodeURIComponent(note);
const phoneQuery = "?mobile=1&fakefs=1&store=1";
const saveNow = "File has unsaved changes. Save now";

async function waitForServer() {
    const deadline = performance.now() + 60_000;
    let last = "no response";
    while (performance.now() < deadline) {
        const wait = Math.max(1, Math.min(3000, Math.ceil(deadline - performance.now())));
        try {
            const response = await fetch(base, { signal: AbortSignal.timeout(wait), redirect: "manual" });
            last = "HTTP " + response.status + " " + response.statusText;
            void response.body?.cancel().catch(() => {});
            if (response.ok && performance.now() <= deadline) return;
        } catch (error) {
            last = String(error.cause ?? error);
        }
        const remaining = deadline - performance.now();
        if (remaining > 0) await delay(Math.min(500, remaining));
    }
    throw new Error("Server not ready after 60s at " + base + ". Last result: " + last);
}

function failure(name, error) {
    const detail = name + ": " + (error.stack || String(error));
    failures.push(detail);
    console.error(detail);
}

const writeJson = (name, data) => writeFile(dir + "/" + name + ".json", JSON.stringify(data, null, 2) + "\n");
const report = () => writeJson("checks", { mode, scenarios, findings, failures });

// Run the full default axe ruleset. Enforce names, labels, keyboard access
// and ARIA semantics. Keep the other findings, including contrast, available
// in the log and per-screen reports for human review.
const enforced = new Set([
    "aria-command-name", "aria-dialog-name", "aria-hidden-focus", "aria-input-field-name",
    "aria-allowed-role", "aria-required-children", "aria-required-attr", "aria-required-parent", "aria-roles", "aria-toggle-field-name",
    "aria-valid-attr", "aria-valid-attr-value", "button-name", "document-title",
    "frame-title", "html-has-lang", "image-alt", "input-button-name", "label",
    "landmark-no-duplicate-main", "landmark-no-duplicate-banner", "link-name", "nested-interactive", "select-name", "summary-name",
]);

async function capture(page, name, details = {}, audit = true) {
    const state = { name, viewport: page.viewportSize(), ...details };
    findings.push(state);
    try {
        if (audit) await page.evaluate(() => document.fonts.ready.then(() => true));
        await page.screenshot({ path: dir + "/" + name + ".png", animations: "disabled" });
        state.focus = await page.evaluate(() => {
            const el = document.activeElement;
            return { tag: el?.tagName, role: el?.getAttribute("role"), label: el?.getAttribute("aria-label") };
        });
        if (!audit) return;
        if (!(await page.evaluate(() => Boolean(window.axe)))) await page.addScriptTag({ path: axe });
        state.violations = await page.evaluate(async () => {
            const result = await window.axe.run(document, { resultTypes: ["violations"] });
            return result.violations.map(({ id, impact, nodes, help }) => ({
                id, impact, help,
                elements: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
            }));
        });
        const summary = state.violations.map(({ id, elements }) => id + " (" + elements.length + ")").join(", ");
        console.log(name, summary || "no automatic axe violations");
        for (const item of state.violations) {
            if (enforced.has(item.id)) failure(name, item.id + " " + JSON.stringify(item.elements));
        }
    } finally {
        await writeJson(name, state);
    }
}

async function scenario(name, width, height, run, { touch = false, motion = "reduce", ai = false } = {}) {
    const started = performance.now();
    const errorsBefore = failures.length;
    let context, page;
    try {
        context = await browser.newContext({
            viewport: { width, height }, locale: "en-US", colorScheme: "light",
            reducedMotion: motion, hasTouch: touch, serviceWorkers: "block",
        });
        // Only the local fixture server is in scope, including in AI scenarios.
        await context.route("**/*", (route) => {
            const url = new URL(route.request().url());
            return url.origin === new URL(base).origin || ["data:", "blob:"].includes(url.protocol)
                ? route.continue() : route.abort();
        });
        if (app) await context.addInitScript(({ origin, ai }) => {
            if (location.origin !== origin) return;
            localStorage.setItem("paperling:defaultsVersion", "2");
            localStorage.setItem("paperling:tourDone", "true");
            localStorage.setItem("paperling:autoSave", "false");
            localStorage.setItem("paperling:openInReader", "true");
            if (ai) {
                localStorage.setItem("paperling:aiEnabled", "true");
                localStorage.setItem("paperling:aiEndpoint", JSON.stringify("http://127.0.0.1:11434/v1/chat/completions"));
                localStorage.setItem("paperling:aiModel", JSON.stringify("browser-fixture"));
            }
        }, { origin: new URL(base).origin, ai });
        page = await context.newPage();
        page.setDefaultTimeout(15_000);
        page.setDefaultNavigationTimeout(30_000);
        page.on("pageerror", (error) => failure(name, error));
        page.on("dialog", async (dialog) => {
            failure(name, "unexpected browser dialog " + dialog.type());
            await dialog.dismiss().catch((error) => failure(name, error));
        });
        await run(page);
    } catch (error) {
        failure(name, error);
        if (page && !page.isClosed()) {
            await capture(page, name + "-failure", { error: String(error) }, false)
                .catch((problem) => failure(name + " screenshot", problem));
        }
    } finally {
        await context?.close().catch((error) => failure(name + " cleanup", error));
        const passed = failures.length === errorsBefore;
        scenarios.push({ name, passed, durationMs: Math.round(performance.now() - started) });
        await report();
        console.log(name, passed ? "passed" : "failed");
    }
}

const fileStrip = (page) => page.getByRole("group", { name: "Open files", exact: true });
const fileButton = (page, name) => fileStrip(page).getByRole("button", { name, exact: true });

async function focused(locator) {
    // Focus can be restored on the frame after a popover unmounts.
    await locator.and(locator.page().locator(":focus")).waitFor();
}

// CSS visibility alone doesn't catch overflow:hidden clipping, neighboring
// buttons covering each other or a popover extending beyond the viewport.
async function bounds(locator, { parent, minimum = 1, hit = true } = {}) {
    await locator.waitFor();
    const box = await locator.evaluate(async (el) => {
        // A menu can be translated between two consecutive measurements.
        // Finish its finite entrance and layout animations before sampling.
        const animations = el.getAnimations().filter((a) => a.playState === "running" &&
            Number.isFinite(a.effect?.getComputedTiming().endTime));
        await Promise.allSettled(animations.map((animation) => animation.finished));
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const rect = el.getBoundingClientRect();
        const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return { ...rect.toJSON(), hit: el.contains(target), vw: innerWidth, vh: innerHeight };
    });
    const containing = parent ?? { left: 0, top: 0, right: box.vw, bottom: box.vh };
    assert.ok(box.width >= minimum && box.height >= minimum &&
        box.top >= containing.top - 0.5 && box.left >= containing.left - 0.5 &&
        box.bottom <= containing.bottom + 0.5 && box.right <= containing.right + 0.5 &&
        (!hit || box.hit), String(locator) + " clipped or covered: " + JSON.stringify({ box, containing }));
    return box;
}

async function editorText(page, fragment) {
    // Highlighting can split a phrase between multiple sibling spans.
    await page.waitForFunction((text) => [...document.querySelectorAll(".cm-content")].some((el) =>
        el.getClientRects().length && el.innerText.includes(text)), fragment);
}

const disk = (page, path) => page.evaluate((path) => window.__fakefs.read(path), path);
async function verifyDisk(page, path, expected) {
    await page.waitForFunction((path) => window.__fakefs.read(path) !== undefined, path);
    assert.equal(await page.evaluate((path) => window.__fakefs.encodingOf(path), path), "utf-8");
    const actual = Buffer.from(await disk(page, path), "utf8");
    assert.deepEqual(actual, Buffer.from(expected, "utf8"), "Exact UTF-8 contents of " + path);
    return actual.length;
}

async function cancelClose(page, draft, saveLabel = saveNow) {
    const dialog = page.getByRole("alertdialog", { name: "Unsaved Changes", exact: true });
    await dialog.waitFor();
    await button(dialog, "Cancel").press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await button(page, saveLabel).waitFor();
    await editorText(page, draft);
}

async function firstNote(page) {
    await page.goto(base + "?fakefs=1&store=1");
    const welcome = page.getByRole("heading", { level: 1, name: "Paperling", exact: true });
    const home = page.locator("main");
    await welcome.waitFor();
    assert.equal(await home.locator("ul").count(), 0);
    const create = button(home, "New file");
    await create.focus();
    await capture(page, "welcome-empty");
    await create.press("Enter");
    const editor = page.locator(".cm-content:visible").first();
    await editor.waitFor();
    await page.waitForFunction(() => document.activeElement?.classList.contains("cm-content"));
    const draft = "Starter note — café 東京";
    await page.keyboard.insertText(draft);
    await editorText(page, draft);
    // Before first save the button opens a picker even on a pristine
    // tab. Verify the unsaved state independently of the chosen path.
    const firstSave = "Choose where to save this note";
    const dirty = fileButton(page, "Untitled-1.md (unsaved changes)");
    await button(page, firstSave).waitFor();
    assert.equal(await dirty.getAttribute("aria-current"), "page");
    const close = button(page, "Close Untitled-1.md");
    await close.press("Enter");
    await page.locator("#unsaved-dialog-title").waitFor();
    await capture(page, "first-note-unsaved");
    await cancelClose(page, draft, firstSave);
    assert.equal(await dirty.getAttribute("aria-current"), "page");
    await focused(close);
    const path = "C:\\Notes\\Starter.md";
    await page.evaluate((path) => { window.__fakefs.nextSave = path; }, path);
    await button(page.locator("header"), "Save").press("Enter");
    await fileButton(page, "Starter.md").waitFor();
    await button(page, "File saved").waitFor();
    const bytes = await verifyDisk(page, path, draft);
    await button(page, "Close Starter.md").press("Enter");
    await welcome.waitFor();
    const recent = home.locator('button[aria-keyshortcuts="Shift+F10"]').filter({ hasText: "Starter.md" });
    await recent.press("Shift+F10");
    const pin = page.getByRole("menu", { name: "More actions for Starter.md", exact: true })
        .getByRole("menuitem", { name: "Pin", exact: true });
    await focused(pin);
    assert.equal(await recent.getAttribute("aria-expanded"), "true");
    await capture(page, "welcome-recent-menu");
    await page.keyboard.press("Escape");
    await pin.waitFor({ state: "hidden" });
    await recent.and(page.locator(":focus")).waitFor();
    assert.equal(await recent.getAttribute("aria-expanded"), "false");
    await page.keyboard.press("Enter");
    await fileButton(page, "Starter.md").waitFor();
    await page.getByRole("button", { name: "Reader mode", exact: true, pressed: true }).waitFor();
    await home.getByText(draft, { exact: true }).and(home.locator(":visible")).waitFor();
    await verifyDisk(page, path, draft);
    await capture(page, "first-note-reopened", { bytes });
}

async function desktop(page) {
    await page.goto(base + query);
    const bold = page.locator("[data-source-line] strong").filter({ hasText: "fake disk" }).first();
    await bold.waitFor();
    const original = await disk(page, note);
    await capture(page, "reader");
    // Select text before CodeMirror has ever mounted. The selection must
    // reach the lazy editor, not the next note or the source line's start.
    await bold.selectText();
    await page.waitForFunction(() => window.getSelection().toString().trim() === "fake disk");
    await button(page, "Edit mode").click();
    const editor = page.locator(".cm-content:visible").first();
    await editor.waitFor();
    await page.waitForFunction(() =>
        document.activeElement?.classList.contains("cm-content") && window.getSelection().toString() === "fake disk");
    await page.keyboard.insertText("fixture disk");
    await editorText(page, "fixture disk");
    const saved = original.replace("**fake disk**", "**fixture disk**");
    const save = button(page.locator("header"), "Save");
    await button(page, saveNow).waitFor();
    await save.press("Enter");
    await button(page, "File saved").waitFor();
    assert.equal(await save.getAttribute("aria-disabled"), "true");
    await focused(save);
    const bytes = await verifyDisk(page, note, saved);
    assert.equal(await page.evaluate(() => JSON.stringify(window.__fakefs.log).includes("fixture disk")), false);
    await capture(page, "keyboard-save", { bytes });

    await button(page, "Split view").click();
    const divider = page.getByRole("separator", { name: "Resize editor and preview panes" });
    await divider.focus();
    const before = Number(await divider.getAttribute("aria-valuenow"));
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction((value) => Number(document.activeElement?.getAttribute("aria-valuenow")) > value, before);
    await page.keyboard.press("Enter");
    await page.locator("[data-source-line] strong").filter({ hasText: "fixture disk" }).first().waitFor();
    await capture(page, "split");

    await button(page, "Edit mode").click();
    await editor.focus();
    await page.keyboard.press("Control+End");
    const change = "A second, unsaved edit — café";
    await page.keyboard.insertText(change);
    await editorText(page, change);
    const copy = "C:\\Notes\\Safe copy.md";
    const external = "# External version\n";
    await page.evaluate(({ path, copy, external }) => {
        window.__fakefs.write(path, external);
        window.__fakefs.nextSave = new Promise((resolve) => {
            window.finishConflictPicker = () => resolve(copy);
        });
    }, { path: note, copy, external });
    await page.keyboard.press("Control+s");
    const conflict = page.locator("#conflict-dialog-title");
    await conflict.waitFor();
    await page.keyboard.press("Escape");
    await capture(page, "conflict");
    assert.ok(await conflict.isVisible(), "Escape cannot choose a conflict winner");
    await verifyDisk(page, note, external);
    await button(page, "Save a copy…").click();
    await page.waitForFunction(() => window.__fakefs.nextSave === null);
    // Exercise the real Tauri close listener during the native dialog.
    await page.evaluate(() => window.__fakefs.emit("tauri://close-requested", null));
    await page.getByText("A save is still in progress. Try again when it finishes.", { exact: true }).first().waitFor({ state: "visible" });
    assert.equal(await page.locator('[aria-modal="true"]').count(), 1, "Close must not open a second dialog");
    assert.equal(await disk(page, copy), undefined);
    assert.ok(await conflict.isVisible());
    await page.evaluate(() => { window.finishConflictPicker(); delete window.finishConflictPicker; });
    const copyBytes = await verifyDisk(page, copy, saved + change);
    const originalBytes = await verifyDisk(page, note, external);
    assert.ok(await conflict.isVisible(), "Saving a copy must leave the conflict open");
    await button(page, "Keep editing without saving").click();
    await conflict.waitFor({ state: "hidden" });
    await button(page, saveNow).waitFor();
    await editorText(page, change);
    await verifyDisk(page, note, external);
    await capture(page, "conflict-deferred", { copyBytes, originalBytes });
    await page.evaluate(() => window.__fakefs.emit("tauri://close-requested", null));
    await cancelClose(page, change);
    await verifyDisk(page, note, external);
    await verifyDisk(page, copy, saved + change);
}

// Validate bytes from the real conversion code. Only the OS dialog and
// file write are mocked. Keep raw fixture documents out of the logs.
async function exportDocument(page, format) {
    await page.goto(base + query);
    await page.locator(".katex .katex-html").first().waitFor();
    const original = await disk(page, note);
    const addition = "Dernière ligne — café 東京";
    await button(page, "Edit mode").click();
    const editor = page.locator(".cm-content:visible").first();
    await editor.press("Control+End");
    const expression = "\\mathbb{R} + \\sum_{i=1}^{n} x_i";
    const math = format === "html" ? "\n\n$" + expression + "$" : "";
    await page.keyboard.insertText("\n" + addition + math);
    await editorText(page, addition);
    const path = "C:\\Notes\\Check." + format;
    await page.evaluate((path) => {
        window.__fakefs.nextSave = path;
        window.fixtureWrites = [];
        window.__fakefs.captureExport = (destination, data) => {
            window.fixtureWrites.push({ destination, data });
        };
    }, path);
    const trigger = button(page.locator("header"), "Export document");
    await trigger.click();
    const menu = page.getByRole("menu", { name: "Export formats", exact: true });
    await menu.getByRole("menuitem", { name: format === "html" ? "HTML" : "Word (.docx)", exact: true }).click();
    await page.waitForFunction(() => window.fixtureWrites.length > 0, undefined, { timeout: 40_000 });
    await trigger.waitFor();
    const summary = await page.evaluate(({ path, addition }) => {
        const writes = window.fixtureWrites;
        const meta = window.__fakefs.log.filter(({ cmd }) => cmd === "write_export_file");
        return {
            destinations: writes.map((item) => item.destination),
            bytes: writes[0].data.length, writes: meta.length,
            safe: meta[0]?.args.path === path && !("data" in meta[0].args) &&
                !JSON.stringify(window.__fakefs.log).includes(addition),
        };
    }, { path, addition });
    assert.deepEqual(summary.destinations, [path]);
    assert.equal(summary.writes, 1);
    assert.ok(summary.safe);
    assert.ok(summary.bytes > 1000 && summary.bytes < 8 * 1024 * 1024);
    await editorText(page, addition);
    await button(page, saveNow).waitFor();
    assert.equal(await page.evaluate(() => window.__fakefs.log.some(({ cmd }) => cmd === "save_file")), false);
    await verifyDisk(page, note, original);
    let checks;
    if (format === "docx") {
        const bytes = await page.evaluate(() => Array.from(window.fixtureWrites[0].data));
        const result = spawnSync(process.platform === "win32" ? "python" : "python3", [
            "-I", fileURLToPath(new URL("./check_docx.py", import.meta.url)), addition,
        ], { input: Buffer.from(bytes), timeout: 10000, encoding: "utf8" });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, result.stderr);
        checks = JSON.parse(result.stdout);
        assert.equal(checks.bytes, summary.bytes);
    } else {
        checks = await page.evaluate(({ addition }) => {
            const raw = new TextDecoder("utf-8", { fatal: true }).decode(window.fixtureWrites[0].data);
            const out = new DOMParser().parseFromString(raw, "text/html");
            const css = [...out.querySelectorAll("style")].map((s) => s.textContent).join("\n");
            const urls = [...css.matchAll(/url\(\s*['"]?([^)'"]+)/gi)].map((match) => match[1]);
            return {
                title: out.title, creator: out.querySelector('meta[name="generator"]')?.content,
                csp: out.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content,
                heading: out.querySelector("article h1")?.textContent.trim(),
                latest: out.querySelector("article")?.textContent.includes(addition),
                tasks: [...out.querySelectorAll('input[type="checkbox"]')].map((el) => [el.checked, el.disabled]),
                formulas: [...out.querySelectorAll('article .katex annotation[encoding="application/x-tex"]')]
                    .map((el) => el.textContent),
                charset: out.head.querySelector("meta[charset]")?.getAttribute("charset"),
                fontFaces: (css.match(/@font-face/g) || []).length,
                inline: urls.length > 0 && urls.every((url) => url.startsWith("data:")) && !css.includes("@import"),
                unwanted: out.querySelectorAll('script,link[rel="stylesheet"],button,[contenteditable],.katex-error,[data-pending],img[src^="blob:"]').length,
            };
        }, { addition });
        assert.equal(checks.title, "Welcome");
        assert.equal(checks.creator, "Paperling");
        assert.equal(checks.csp,
            "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'");
        assert.equal(checks.heading, "Welcome to the notes folder");
        assert.ok(checks.latest);
        assert.deepEqual(checks.tasks, [[false, true], [true, true]]);
        assert.deepEqual(checks.formulas, ["E = mc^2", expression]);
        assert.equal(checks.charset, "UTF-8");
        assert.ok(checks.fontFaces > 0 && checks.inline, "Offline formula fonts were not embedded");
        assert.equal(checks.unwanted, 0);
        checks.rendered = await checkOfflineMath(page);
    }
    console.log("Checked", format, summary.bytes, "bytes");
    await writeJson("export-" + format, {
        bytes: summary.bytes, writes: summary.writes, logRedacted: summary.safe, sourceUnchanged: true, checks,
    });
}

async function checkOfflineMath(page) {
    const raw = await page.evaluate(() => new TextDecoder("utf-8", { fatal: true })
        .decode(window.fixtureWrites[0].data));
    const offline = await page.context().newPage();
    const blocked = [];
    try {
        await offline.route("**/*", (route) => {
            blocked.push(new URL(route.request().url()).protocol);
            return route.abort();
        });
        offline.on("pageerror", (error) => failure("offline-math", error));
        await offline.setContent(raw, { waitUntil: "load", timeout: 15_000 });
        assert.equal(await offline.title(), "Welcome");
        const families = await offline.evaluate(async () => {
            const required = new Map();
            for (const el of document.querySelectorAll(".katex-html span")) {
                const sample = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE)
                    .map((n) => n.textContent).join("").trim();
                if (!sample) continue;
                const style = getComputedStyle(el);
                const family = style.fontFamily.match(/KaTeX_\w+/)?.[0];
                if (!family) continue;
                const font = style.fontStyle + " " + style.fontWeight + ' 16px "' + family + '"';
                required.set(font, { family, sample: (required.get(font)?.sample ?? "") + sample });
            }
            const found = new Set();
            for (const [font, { family, sample }] of required) {
                const faces = await document.fonts.load(font, sample);
                if (!faces.length || faces.some((face) => face.status !== "loaded")) {
                    throw new Error("Cannot load exported font " + font);
                }
                found.add(family);
            }
            await document.fonts.ready;
            if ([...document.fonts].some((face) => face.status === "error")) throw new Error("Invalid embedded font");
            if (document.querySelectorAll("article .katex-html").length !== 2) throw new Error("Expected both formulae");
            return [...found].sort();
        });
        for (const family of ["KaTeX_Main", "KaTeX_Math", "KaTeX_AMS"]) {
            assert.ok(families.includes(family), "Missing formula font " + family + " in " + families.join(", "));
        }
        assert.deepEqual(blocked, []);
        return { families, interceptedRequests: blocked.length };
    } finally {
        await offline.close();
    }
}

async function tabs(page) {
    await page.goto(base + query);
    const tab = (name) => fileButton(page, name);
    const welcome = tab("Welcome.md");
    const other = tab("Ideas.md");
    const editor = page.locator(".cm-content:visible").first();
    async function checkCaret(name, view, line, column) {
        const label = "Ln " + line + ", Col " + column;
        await page.locator("footer").getByText(label, { exact: true }).waitFor();
        // Wait past any pane-reveal callback that could reset a restored cursor.
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        assert.equal(await tab(name).getAttribute("aria-current"), "page");
        assert.equal(await fileStrip(page).locator('[aria-current="page"]').count(), 1);
        assert.equal(await button(page, view).getAttribute("aria-pressed"), "true");
        assert.ok((await page.locator("footer").innerText()).includes(label));
        const pos = await page.evaluate(() => window.__t.pos());
        if (pos) assert.deepEqual([pos.line, pos.col], [line, column]);
        return { file: name, view, line, column };
    }
    await welcome.waitFor();
    await button(page, "Edit mode").click();
    await editorText(page, "title: Welcome");
    await editor.press("Control+Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Home");
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
    const first = ["Welcome.md", "Edit mode", 2, 6];
    await checkCaret(...first);

    await page.evaluate((path) => { window.__fakefs.nextOpen = [path]; }, ideas);
    await button(page, "Open file").click();
    await other.waitFor();
    await page.locator("[data-source-line]").filter({ hasText: "Build a better" }).first().waitFor();
    assert.equal(await button(page, "Reader mode").getAttribute("aria-pressed"), "true");
    await button(page, "Split view").click();
    await editorText(page, "Build a better");
    await editor.press("Control+Home");
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
    const second = ["Ideas.md", "Split view", 1, 4];
    await checkCaret(...second);

    await welcome.click();
    await editorText(page, "title: Welcome");
    await capture(page, "tabs-restored-edit", await checkCaret(...first));
    await other.click();
    await editorText(page, "Build a better");
    await capture(page, "tabs-restored-split", await checkCaret(...second));

    // Verify the restored insertion point by typing, even if the DEV-only
    // CodeMirror inspector isn't present in this version of CodeMirror.
    const original = await disk(page, ideas);
    await focused(editor);
    await page.keyboard.insertText("!");
    await editorText(page, "# I!deas");
    await button(page, saveNow).press("Enter");
    await button(page, "File saved").waitFor();
    await focused(button(page, "File saved"));
    const bytes = await verifyDisk(page, ideas, original.replace("# Ideas", "# I!deas"));
    await page.locator("[data-preview-pane] h1").filter({ hasText: "I!deas" }).first().waitFor();
    await capture(page, "keyboard-status-save", { bytes });
}

async function settings(page) {
    await page.goto(base + query);
    await button(page, "Reader mode").waitFor();
    await page.keyboard.press("Control+,");
    const search = page.getByLabel("Search settings", { exact: true });
    await search.fill("autosave");
    await page.getByRole("switch", { name: "Autosave", exact: true }).waitFor();
    await capture(page, "settings-compact");
    await search.fill("keyboard");
    await page.keyboard.press("Escape");
    assert.ok(await search.isVisible(), "First Escape should only clear the filter");
    await page.waitForFunction((input) => input.value === "", await search.elementHandle());
    assert.equal(await search.inputValue(), "");
    await focused(search);
    await capture(page, "settings-cleared");
    await page.keyboard.press("Escape");
    await search.waitFor({ state: "hidden" });
}

async function compact(page, mac) {
    await page.goto(base + query + (mac ? "&macwindow=1" : ""));
    await page.locator("[data-source-line] strong").filter({ hasText: "fake disk" }).first().waitFor();
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const prefix = "desktop-" + page.viewportSize().width + (mac ? "-mac" : "");
    const header = page.locator("header");
    const title = await bounds(header.getByText("Welcome.md", { exact: true }), { hit: false });
    assert.ok(title.width >= 32 && (!mac || title.left >= 86), "Filename must clear the window controls");
    const names = ["New file", "Open file", "Save", "Export document", "Options", "AI assistant", "Settings"];
    if (!mac) names.push("Minimize", "Maximize", "Close");
    const controls = {};
    let previous = title;
    for (const name of names) {
        const box = await bounds(button(header, name), { minimum: 24 });
        assert.ok(box.left >= previous.right - 0.5, name + " overlaps its neighbor");
        previous = controls[name] = box;
    }
    const strip = await bounds(fileStrip(page));
    await bounds(button(page, "Close Welcome.md"), { parent: strip, minimum: 24 });
    previous = await bounds(button(page, "New tab"), { minimum: 24 });
    for (const name of ["Reader mode", "Split view", "Edit mode"]) {
        const box = await bounds(button(page, name), { minimum: 24 });
        assert.ok(box.left >= previous.right - 0.5 && box.bottom <= strip.bottom + 1, name + " overlaps its row");
        const label = button(page, name).locator("span:not([aria-hidden])");
        assert.ok(await label.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1), name + " is truncated");
        previous = controls[name] = box;
    }
    await capture(page, prefix + "-toolbar", { title, controls });

    const trigger = button(header, "Export document");
    await trigger.press("ArrowDown");
    const formats = page.getByRole("menu", { name: "Export formats" });
    const exports = formats.getByRole("menuitem");
    await formats.locator(":focus").waitFor();
    await page.keyboard.press("End");
    await focused(exports.last());
    const exportMenu = await bounds(formats);
    await bounds(exports.last(), { parent: exportMenu });
    await capture(page, prefix + "-export", { exportMenu });
    await page.keyboard.press("Escape");
    await formats.waitFor({ state: "hidden" });
    await focused(trigger);

    const options = button(header, "Options");
    await options.click();
    const menu = page.getByRole("menu", { name: "Options", exact: true });
    const recent = menu.getByRole("menuitem", { name: "Recent", exact: true });
    const moreMenu = await bounds(menu);
    await recent.press("ArrowRight");
    const files = page.getByRole("menu", { name: "Recent files" });
    const flyout = await bounds(files);
    const row = await bounds(recent, { parent: moreMenu });
    if (flyout.left < row.right && flyout.right > row.left) {
        assert.ok(Math.abs(flyout.top - row.bottom) <= 1 || Math.abs(flyout.bottom - row.top) <= 1,
            "No gap or overlap between Recent and its flyout");
    }
    const item = files.getByRole("menuitem").first();
    await bounds(item, { parent: flyout });
    await capture(page, prefix + "-recent", { moreMenu, row, flyout });
    await page.keyboard.press("ArrowLeft");
    await files.waitFor({ state: "hidden" });
    await focused(recent);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await focused(options);
}

async function mobile(page) {
    await page.goto(base + phoneQuery);
    const menu = button(page, "Menu");
    await menu.waitFor();
    await page.waitForFunction(() => [window.__paperlingOnOpenFile, window.__paperlingOpenFile, window.__paperlingBack]
        .every((handler) => typeof handler === "function"));
    await page.evaluate((path) => window.__paperlingOpenFile(path, "Welcome.md"), note);
    const edit = button(page, "Edit");
    await edit.waitFor();
    assert.equal(await edit.getAttribute("aria-pressed"), null);
    await page.locator("[data-source-line] strong").filter({ hasText: "fake disk" }).first().waitFor();
    assert.equal(await page.locator(".cm-content").count(), 0, "Cold Reader must not load the editor");
    const strip = await bounds(fileStrip(page));
    await bounds(button(page, "Close Welcome.md"), { parent: strip, minimum: 44 });
    await capture(page, "phone-reader");
    await menu.tap();
    const popup = page.locator("#mobile-app-menu");
    await popup.waitFor();
    // Android keeps AI unavailable even if an old desktop preference is present.
    assert.equal(await popup.getByRole("menuitem", { name: "AI assistant" }).count(), 0);
    await page.locator("[inert] .tab-strip").waitFor({ state: "attached" });
    await capture(page, "phone-menu");
    await menu.tap();
    await popup.waitFor({ state: "hidden" });
    await button(page, "More actions for Welcome.md").tap();
    const move = page.getByRole("menuitem", { name: "Move left" });
    await bounds(move, { minimum: 44 });
    await capture(page, "phone-tab-actions");
    assert.equal(await page.evaluate(() => window.__paperlingBack()), true);
    await move.waitFor({ state: "hidden" });
    await edit.tap();
    await editorText(page, "fake disk");
    await capture(page, "phone-edit");
    await button(page, "Read").tap();
    const files = button(page, "Files");
    await files.tap();
    const closeExplorer = page.getByRole("button", { name: "Close file explorer" }).first();
    await closeExplorer.waitFor();
    assert.equal(await files.getAttribute("aria-pressed"), "true");
    await capture(page, "phone-files");
    const panel = page.locator('[data-panel="left"]');
    await page.waitForFunction(() => document.querySelector('[data-panel="left"]')?.contains(document.activeElement));
    await panel.getByRole("list", { name: "Files and folders", exact: true }).waitFor();
    const stops = await panel.evaluate((el) => [...el.querySelectorAll("button, input, [tabindex], a[href]")]
        .filter((item) => item.tabIndex >= 0 && !item.matches(":disabled") && item.getClientRects().length).length);
    assert.ok(stops > 1);
    for (const key of ["Tab", "Shift+Tab"]) {
        const visited = new Set();
        for (let n = 0; n <= stops; ++n) {
            await page.keyboard.press(key);
            const index = await panel.evaluate((el) => [...el.querySelectorAll("*")].indexOf(document.activeElement));
            assert.ok(index >= 0, key + " left the Files sheet");
            visited.add(index);
        }
        assert.ok(visited.size > 1, key + " kept focus frozen on a single control");
    }
    assert.equal(await page.evaluate(() => window.__paperlingBack()), true);
    await closeExplorer.waitFor({ state: "hidden" });
    await edit.waitFor();
    assert.equal(await files.getAttribute("aria-pressed"), "false");
}

async function phoneSave(page) {
    await page.goto(base + phoneQuery);
    await button(page, "Menu").tap();
    await page.getByRole("menuitem", { name: "New note", exact: true }).tap();
    const firstSave = button(page, "Choose where to save this note");
    await bounds(firstSave, { minimum: 44 });
    const status = page.locator("header").getByRole("status");
    await status.filter({ hasText: "Not saved yet" }).waitFor({ state: "attached" });
    const editor = page.locator(".cm-content:visible").first();
    await editor.focus();
    const draft = "First phone note — 東京";
    await page.keyboard.insertText(draft);
    await editorText(page, draft);
    await status.filter({ hasText: "Unsaved changes" }).waitFor({ state: "attached" });
    assert.equal(await status.textContent(), "Unsaved changes");
    await capture(page, "phone-first-save");
    await firstSave.tap();
    const name = page.getByRole("textbox", { name: "Note name" });
    await name.fill("Phone draft");
    await page.locator("#saveas-filename").filter({ hasText: "Phone draft.md" }).waitFor();
    await capture(page, "phone-save-as");
    await button(page, "Save to Notes").tap();
    const path = "C:\\Notes\\Phone draft.md";
    const bytes = await verifyDisk(page, path, draft);
    const saved = button(page, "File saved");
    await saved.waitFor();
    assert.equal(await saved.getAttribute("aria-disabled"), "true");
    assert.equal(await status.textContent(), "Saved");
    await fileButton(page, "Phone draft.md").waitFor();
    await capture(page, "phone-first-saved", { bytes });

    await editor.press("Control+End");
    await page.keyboard.insertText("!");
    await button(page, saveNow).press("Enter");
    await saved.waitFor();
    await focused(saved);
    await capture(page, "phone-keyboard-saved", { bytes: await verifyDisk(page, path, draft + "!") });
}

// The AI panel is desktop-only. At a phone-sized desktop viewport it must
// close on proposal so both review commands are visible without scrolling.
async function compactAI(page) {
    await page.goto(base + "?mobile=0&fakefs=1&store=1&fixtures=1&cli=" + encodeURIComponent(ideas));
    const fixtures = page.getByText("Browser test fixtures", { exact: true });
    await fixtures.click();
    await page.getByLabel("AI fixture response").selectOption("edit");
    await fixtures.click();
    // The developer-only launcher would otherwise cover the note.
    await fixtures.evaluate((el) => { el.closest("details").hidden = true; });
    await button(page, "AI assistant").click();
    const panel = page.getByRole("complementary", { name: "AI assistant" });
    await panel.getByRole("button", { name: /^agent$/i }).click();
    const prompt = "Add a sentence at the end.";
    await panel.getByRole("textbox", { name: "Describe the change…" }).fill(prompt);
    const original = await disk(page, ideas);
    const assistant = await bounds(panel);
    const documentArea = await bounds(page.locator("main"), { hit: false });
    await bounds(button(panel, "Send"), { parent: assistant, minimum: 24 });
    assert.ok(documentArea.width >= 320 && documentArea.height >= 155 &&
        documentArea.bottom <= assistant.top + 1, "The document should stay readable above AI");
    await bounds(button(page, "Close Ideas.md"), { minimum: 24 });
    await capture(page, "compact-ai-compose", { assistant, documentArea });
    await button(panel, "Send").click();
    const reject = button(page, "Reject remaining");
    const accept = button(page, "Accept remaining");
    await reject.waitFor();
    await panel.waitFor({ state: "hidden" });
    const proposal = "Improved by the browser AI fixture.";
    await editorText(page, proposal);
    assert.equal(await page.locator(".cm-content:visible").first().getAttribute("aria-readonly"), "true");
    assert.equal(await button(page, "Edit mode").getAttribute("aria-pressed"), "true");
    assert.equal(await button(page, "AI assistant").getAttribute("aria-pressed"), "false");
    const rejectBox = await bounds(reject, { minimum: 24 });
    const acceptBox = await bounds(accept, { minimum: 24 });
    assert.ok(acceptBox.left >= rejectBox.right || acceptBox.top >= rejectBox.bottom);
    const trace = await page.evaluate(() => window.__fakefs.log);
    assert.ok(trace.some(({ cmd }) => cmd === "ai_request"));
    assert.ok(!JSON.stringify(trace).includes(prompt));
    await verifyDisk(page, ideas, original);
    await capture(page, "compact-ai-review", { rejectBox, acceptBox });
    await reject.click();
    await reject.waitFor({ state: "hidden" });
    await page.waitForFunction((proposal) => [...document.querySelectorAll(".cm-content")].some((editor) =>
        editor.getClientRects().length && editor.innerText.includes("Build a better") &&
        !editor.innerText.includes(proposal)), proposal);
    await button(page, "File saved").waitFor();
    await capture(page, "compact-ai-rejected", { bytes: await verifyDisk(page, ideas, original) });
}

async function center(locator) {
    await locator.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
}

async function reducedMotion(page) {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => !document.documentElement.classList.contains("motion"));
    await page.locator("#features:not([data-animated])").waitFor({ state: "attached" });
    const visible = await page.evaluate(() => {
        const elements = document.querySelectorAll(".hero .say, .release dl > div, .end .buddy");
        return elements.length > 1 && [...elements].every((el) => {
            const style = getComputedStyle(el);
            return style.visibility === "visible" && style.opacity === "1" && style.transform === "none";
        }) && Number(getComputedStyle(document.querySelector(".hero h1")).getPropertyValue("--raw")) === 0;
    });
    assert.ok(visible, "Motion preference must not leave faded or hidden sections behind");
    assert.ok(await page.locator("#download .buddy").evaluate((el) => {
        const box = el.getBoundingClientRect();
        const section = el.closest("section").getBoundingClientRect();
        return box.top < section.bottom && box.bottom > section.top;
    }), "Reduced motion left the mascot outside its section");
}

async function site(page, phone) {
    const prefix = phone ? "website-phone" : "website-desktop";
    await page.goto(base);
    await page.locator("#editor[data-ready]").waitFor({ state: "attached" });
    const input = page.locator("#note");
    const demo = page.locator("#demo");
    if (phone) {
        await reducedMotion(page);
        const menu = page.getByLabel("Navigation menu", { exact: true });
        await menu.tap();
        const nav = page.getByRole("navigation", { name: "Mobile navigation" });
        await nav.waitFor();
        await capture(page, "website-phone-menu");
        await page.keyboard.press("Escape");
        await nav.waitFor({ state: "hidden" });
        await focused(menu);
    } else {
        await page.locator("html.motion.live.clean").waitFor({ state: "attached" });
        await center(demo);
        await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".hero .say")).opacity) < 0.1);
        // Start at the last desktop header link. Tab must reach the faded
        // hero and reveal its CTAs, without a programmatic focus on them.
        await page.locator(".nav-inner > .button").focus();
        await page.keyboard.press("Tab");
        const links = page.locator(".hero-actions a");
        await focused(links.first());
        await bounds(links.first());
        await page.keyboard.press("Tab");
        await focused(links.last());
        await bounds(links.last());
        assert.equal(await page.locator(".hero .say").evaluate((el) => getComputedStyle(el).opacity), "1");
        await capture(page, "website-keyboard-focus");
        await links.last().blur();
        await center(demo);
        await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".hero .say")).opacity) < 0.1);
        await reducedMotion(page);
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    }
    await capture(page, prefix);
    const themes = page.locator("#themes button");
    await center(page.locator("#themes"));
    assert.equal(await themes.count(), 7);
    const swatches = [];
    for (const swatch of await themes.all()) swatches.push(await bounds(swatch, { minimum: 44 }));
    await center(demo);
    const container = await bounds(demo);
    const modes = {};
    for (const mode of ["Reader", "Split", "Edit"]) {
        modes[mode] = await bounds(button(demo, mode), { parent: container, minimum: 44 });
    }
    await button(demo, "Split").click();
    await demo.locator('[data-mode="Split"][aria-pressed=true]').waitFor();
    await capture(page, prefix + "-split", { swatches, container, modes });
    await button(demo, "Reader").click();
    await button(demo, "Edit").click();
    await focused(input);
    assert.equal(await page.locator("#preview").evaluate((node) => node.inert), true);
    const sample = await input.inputValue();
    const draft = "# A browser-only note\n\nA **small** change.";
    await input.fill(draft);
    if (!phone) {
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.locator("html.motion #features[data-animated]").waitFor({ state: "attached" });
        // Interrupt the animated theme reveal with an editor interaction.
        await page.locator('#themes [data-theme="Light"]').click();
        await input.focus();
        await page.locator('#themes [data-theme="Light"][aria-pressed=true]').waitFor();
        await page.locator("html:not(.repaint)").waitFor({ state: "attached" });
        assert.equal(await demo.evaluate((node) => node.style.viewTransitionName), "");
        await page.locator('#themes [data-theme="Paper"]').click();
        await reducedMotion(page);
        await page.locator('#themes [data-theme="Paper"][aria-pressed=true]').waitFor();
        await page.locator("html:not(.repaint)").waitFor({ state: "attached" });
        assert.equal(await demo.evaluate((node) => node.style.viewTransitionName), "");
        assert.equal(await input.inputValue(), draft);
    }
    await input.evaluate((node) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "x".repeat(5100));
        const paste = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
        node.dispatchEvent(paste);
        if (!paste.defaultPrevented) throw new Error("Oversized paste was silently truncated");
    });
    assert.equal(await input.inputValue(), draft);
    assert.match(await page.locator("#demo-warning").textContent(), /Nothing was pasted/);
    await center(demo);
    await capture(page, prefix + "-edit");
    await page.locator("#reset").click();
    assert.equal(await input.inputValue(), sample);
    await page.locator("#reset").click();
    assert.equal(await input.inputValue(), draft);
    await button(demo, "Reader").click();
    await page.locator("#preview strong").filter({ hasText: "small" }).waitFor();
    assert.equal(await input.evaluate((node) => node.inert), true);
    await center(page.locator("#themes"));
    await page.locator('#themes [data-theme="Dark"]').click();
    await page.locator('#themes [data-theme="Dark"][aria-pressed=true]').waitFor();
    await center(demo);
    await capture(page, prefix + "-reader");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

async function siteGuides(page) {
    for (const slug of ["features", "guide", "compare", "faq", "privacy", "open-source"]) {
        const response = await page.goto(base + slug + "/");
        assert.equal(response?.status(), 200, slug);
        const heading = page.locator("main#content h1");
        await heading.waitFor();
        assert.ok((await heading.innerText()).trim(), slug + " needs a title");
        await page.evaluate(() => document.fonts.ready.then(() => true));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
            slug + " overflows the viewport");
        await capture(page, "website-" + slug + "-" + page.viewportSize().width);
    }
}

async function smallSite(page) {
    const { width, height } = page.viewportSize();
    const suffix = width + "x" + height;
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
    await page.goto(base);
    await page.locator("#editor[data-ready]").waitFor({ state: "attached" });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const actions = page.locator(".hero-actions");
    const buddy = page.locator(".hero .buddy");
    const links = await actions.locator("a").all();
    assert.ok(await fits());
    assert.ok((await actions.boundingBox()).y + (await actions.boundingBox()).height <= (await buddy.boundingBox()).y + 1,
        "Hero links overlap the mascot");
    await capture(page, "website-hero-" + suffix);
    for (const link of links) {
        await center(link);
        await bounds(link, { minimum: 44 });
    }
    await page.goto(base + "download/");
    const release = page.locator(".release a.button");
    await center(release);
    await bounds(release);
    await capture(page, "website-download-" + suffix);
    await page.locator("#android summary").click();
    await center(page.locator("#android summary"));
    assert.ok(await fits(), "Installer instructions overflow");
    await capture(page, "website-install-" + suffix);
}

await mkdir(dir, { recursive: true });
try {
    const { chromium } = await import("playwright-core");
    axe = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
    await waitForServer();
    browser = await chromium.launch({ channel: "chrome" });
    if (app) {
        await scenario("desktop", 1280, 800, desktop);
        await scenario("first-note", 800, 720, firstNote);
        await scenario("tabs", 1280, 800, tabs);
        for (const format of ["html", "docx"]) {
            await scenario("export-" + format, 1024, 768, (page) => exportDocument(page, format));
        }
        await scenario("settings", 600, 400, settings);
        await scenario("desktop-minimum", 480, 384, (page) => compact(page, false), { ai: true });
        await scenario("desktop-mac", 600, 480, (page) => compact(page, true), { ai: true });
        await scenario("mobile", 375, 760, mobile, { touch: true, ai: true });
        await scenario("mobile-save", 375, 760, phoneSave, { touch: true });
        await scenario("compact-ai", 400, 760, compactAI, { ai: true });
    } else {
        await scenario("public-site", 1280, 800, (page) => site(page, false), { motion: "no-preference" });
        await scenario("public-site-mobile", 375, 760, (page) => site(page, true), { touch: true });
        await scenario("website-guides", 1280, 800, siteGuides);
        await scenario("website-guides-mobile", 375, 760, siteGuides, { touch: true });
        await scenario("small-phone", 320, 568, smallSite, { touch: true });
        await scenario("landscape-phone", 640, 400, smallSite, { touch: true });
    }
} catch (error) {
    failure("browser checks", error);
} finally {
    await browser?.close().catch((error) => failure("browser cleanup", error));
    await report();
}
if (failures.length) process.exitCode = 1;
