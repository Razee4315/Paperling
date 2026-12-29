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
const python = process.platform === "win32" ? "python" : "python3";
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
const saveNow = "Unsaved — Save";
const phoneSaveNow = "File has unsaved changes. Save now";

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
    "frame-title", "html-has-lang", "image-alt", "input-button-name", "label", "label-content-name-mismatch",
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

async function scenario(name, width, height, run, { touch = false, motion = "reduce", ai = false, fresh = false, userAgent } = {}) {
    const started = performance.now();
    const errorsBefore = failures.length;
    let context, page;
    try {
        context = await browser.newContext({
            viewport: { width, height }, locale: "en-US", colorScheme: "light",
            reducedMotion: motion, hasTouch: touch, serviceWorkers: "block", userAgent,
        });
        // Only the local fixture server is in scope, including in AI scenarios.
        await context.route("**/*", (route) => {
            const url = new URL(route.request().url());
            return url.origin === new URL(base).origin || ["data:", "blob:"].includes(url.protocol)
                ? route.continue() : route.abort();
        });
        if (app && !fresh) await context.addInitScript(({ origin, ai }) => {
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

// DLG-08. A visual backdrop and aria-modal alone left the covered
// controls in Android's accessibility tree. Try focusing the live DOM
// nodes we captured before opening the dialog.
async function checkCovered(page, controls) {
    for (const control of controls) {
        await page.waitForFunction((el) => el.isConnected && !!el.closest("[inert]"), control);
        assert.ok(await control.evaluate((el) => {
            const previous = document.activeElement;
            el.focus();
            return previous === document.activeElement && !!previous?.closest('[role="dialog"]');
        }), "An underlying control stole focus from the dialog");
        await control.dispose();
    }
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

function recoveryIncludes(draft) {
    const { content, filePath } = typeof draft === "string" ? { content: draft } : draft;
    return JSON.parse(localStorage.getItem("paperling.buffer-backup.v1") ?? "[]")
        .some((entry) => entry.content === content && (filePath === undefined || entry.filePath === filePath));
}

// UPD-10. Recover an edit on launch so even a slow runner has unsaved
// work when the four-second update check fires. Use the desktop updater.
async function updater(page) {
    const url = base + "?fakefs=1&cli=" + encodeURIComponent(ideas);
    await page.goto(url);
    await fileButton(page, "Ideas.md").waitFor();
    const original = await disk(page, ideas);
    const edit = "Still writing — café";
    const draft = original + edit;
    await button(page, "Edit mode").click();
    await editorText(page, "Build a better");
    await page.locator(".cm-content:visible").first().press("ControlOrMeta+End");
    await page.keyboard.insertText(edit);
    const backup = { content: draft, filePath: ideas };
    await page.waitForFunction(recoveryIncludes, backup);

    await page.goto(url + "&update=1");
    const offer = page.getByRole("dialog", { name: "Update available", exact: true });
    const prompt = page.getByRole("alertdialog", { name: "Unsaved Changes", exact: true });
    await focused(offer);
    await page.evaluate(() => { window.__fakefs.updateFails = true; });
    await button(offer, "Update now").click();
    await focused(prompt);
    await offer.waitFor({ state: "hidden" });
    await prompt.getByText("Ideas.md", { exact: true }).waitFor();
    await button(prompt, "Don't Save").click();
    await offer.getByRole("alert").filter({ hasText: "The installer could not be started" }).waitFor();
    // UPD-11. The warning must give focus back to the update dialog.
    // The restored edit must still belong to its original file.
    await prompt.waitFor({ state: "hidden" });
    await focused(offer);
    assert.equal(await page.evaluate(recoveryIncludes, backup), true, "A failed install must restore recovery");
    await verifyDisk(page, ideas, original);
    await capture(page, "updater-failed");

    // Discard only authorized the failed attempt. Enable autosave while
    // the new decision holds it paused so the next write needs no keystroke.
    await button(offer, "Try Again").click();
    await focused(prompt);
    await offer.waitFor({ state: "hidden" });
    await page.evaluate(() => {
        localStorage.setItem("paperling:autoSave", "true");
        window.dispatchEvent(new CustomEvent("paperling:autosave-toggle", { detail: { enabled: true } }));
    });
    await button(prompt, "Cancel").click();
    await prompt.waitFor({ state: "hidden" });
    await offer.waitFor({ state: "hidden" });
    await page.waitForFunction(({ path, draft }) => window.__fakefs.read(path) === draft, { path: ideas, draft });
    await button(page.locator("footer"), "Saved").waitFor();
    await verifyDisk(page, ideas, draft);
    const commands = await page.evaluate(() => window.__fakefs.log.map(({ cmd }) => cmd)
        .filter(cmd => cmd.startsWith("plugin:updater|") || cmd.startsWith("plugin:process|") || cmd === "save_file"));
    assert.deepEqual(commands, ["plugin:updater|check", "plugin:updater|download", "plugin:updater|install", "save_file"]);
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
    await button(page.locator("footer"), "Not saved yet — Choose where to save this note").waitFor();
    await capture(page, "first-note-pristine");
    const draft = "Starter note — café 東京";
    await page.keyboard.insertText(draft);
    await editorText(page, draft);
    // Dirty status and the first-save action must both remain available
    // before closing and after cancelling the close.
    const firstSave = "Unsaved — Choose where to save this note";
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
    await button(page, "Saved").waitFor();
    // Hover pauses expiry while the keyboard opens the recent file menu.
    const confirmation = page.locator("[data-toast-stack]").getByText("File saved", { exact: true });
    await confirmation.hover();
    const bytes = await verifyDisk(page, path, draft);
    await button(page, "Close Starter.md").press("Enter");
    await welcome.waitFor();
    const recent = home.locator('button[aria-keyshortcuts="Shift+F10"]').filter({ hasText: "Starter.md" });
    await recent.press("Shift+F10");
    const pin = page.getByRole("menu", { name: "More actions for Starter.md", exact: true })
        .getByRole("menuitem", { name: "Pin", exact: true });
    await focused(pin);
    await bounds(pin);
    assert.equal(await pin.evaluate(el => {
        const toast = document.querySelector("[data-toast-stack]")?.getBoundingClientRect();
        if (!toast || toast.height === 0) throw new Error("Expected an active save confirmation");
        const row = el.closest('[role="menu"]').getBoundingClientRect();
        return row.left < toast.right && row.right > toast.left && row.top < toast.bottom && row.bottom > toast.top;
    }), false, "The save toast must leave the entire Pin command visible");
    assert.equal(await recent.getAttribute("aria-expanded"), "true");
    await capture(page, "welcome-recent-menu");
    await page.mouse.move(0, 0);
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

    // CLOSE-03. Hold the receipt after the original text has reached disk.
    // Typing while the dialog is hidden requires a new decision.
    await button(page, "Edit mode").click();
    await editor.press("ControlOrMeta+End");
    await page.keyboard.insertText(" requested");
    await editorText(page, "requested");
    await page.evaluate(() => {
        window.__fakefs.holdStat = new Promise((resolve) => { window.finishStat = resolve; });
        window.__fakefs.holdSaveReceipt = new Promise((resolve) => { window.finishWindowSave = resolve; });
        window.__fakefs.emit("tauri://close-requested", null);
    });
    const question = page.getByRole("alertdialog", { name: "Unsaved Changes", exact: true });
    await button(question, "Save").press("Enter");
    // While checking the same tab, the original question still owns Save.
    await question.locator('[aria-busy="true"]').waitFor();
    assert.equal(await button(question, "Don't Save").isDisabled(), true);
    await page.keyboard.press("Escape");
    assert.ok(await question.isVisible());
    await page.evaluate(() => {
        window.__fakefs.holdStat = undefined;
        window.finishStat();
        delete window.finishStat;
    });
    await page.waitForFunction(() => window.__fakefs.holdSaveReceipt === undefined);
    await question.waitFor({ state: "hidden" });
    await editor.press("ControlOrMeta+End");
    await page.keyboard.insertText(" newer");
    await editorText(page, "requested newer");
    await page.evaluate(() => { window.finishWindowSave(); delete window.finishWindowSave; });
    await cancelClose(page, "requested newer");
    await verifyDisk(page, path, draft + " requested");

    // CLOSE-07. Use the ordinary, unconflicted file with autosave enabled.
    // The fake host delays destruction, then refuses and returns to the app.
    const pending = draft + " requested newer";
    const writes = () => page.evaluate(() => window.__fakefs.log.filter(({ cmd }) => cmd === "save_file").length);
    const before = await writes();
    await page.evaluate(() => {
        localStorage.setItem("paperling:autoSave", "true");
        window.dispatchEvent(new CustomEvent("paperling:autosave-toggle", { detail: { enabled: true } }));
        window.__fakefs.holdDestroy = new Promise((resolve) => { window.finishDestroy = resolve; });
    });
    await page.evaluate(() => window.__fakefs.emit("tauri://close-requested", null));
    await question.waitFor();
    await page.waitForFunction(recoveryIncludes, pending);
    await button(question, "Don't Save").press("Enter");
    const locked = page.locator(".app-shell[inert]");
    await locked.waitFor({ state: "attached" });
    await focused(page.getByRole("dialog", { name: "Loading…", exact: true }));
    await page.waitForFunction(() => window.__fakefs.holdDestroy === undefined);
    assert.equal(await editor.evaluate((el) => { el.focus(); return document.activeElement === el; }), false);
    await page.keyboard.press("ControlOrMeta+n");
    await page.keyboard.insertText("blocked during close");
    assert.equal(await editor.evaluate((el) => el.innerText.includes("blocked during close")), false);
    await delay(1800); // A full autosave debounce must pass without a write.
    assert.equal(await writes(), before);
    assert.equal(await page.evaluate(recoveryIncludes, pending), false);
    await verifyDisk(page, path, draft + " requested");

    await page.evaluate(() => { window.finishDestroy(); delete window.finishDestroy; });
    await locked.waitFor({ state: "detached" });
    await focused(button(question, "Save"));
    assert.equal(await page.evaluate(recoveryIncludes, pending), true, "Failed close restores recovery data");
    await cancelClose(page, "requested newer");
    await page.waitForFunction(({ path, pending }) => window.__fakefs.read(path) === pending, { path, pending });
    await button(page.locator("footer"), "Saved").waitFor();
    assert.equal(await writes(), before + 1);
    await verifyDisk(page, path, pending);

    // TABS-27. A drop's metadata can arrive after a newer document opens.
    // Both files still belong in the strip, behind the user's chosen note.
    // TABS-28. The second image must not adopt the newly active note.
    const images = ["C:\\Notes\\First.png", "C:\\Notes\\Second.png"];
    const dropped = [...images, "C:\\Notes\\DropA.md", "C:\\Notes\\DropB.md"];
    await page.evaluate((paths) => {
        const fs = window.__fakefs;
        for (const path of paths) fs.write(path, "Dropped note");
        fs.holdStat = new Promise((resolve) => { window.releaseDropStat = resolve; });
        fs.emit("tauri://drag-drop", { paths });
    }, dropped);
    await page.waitForFunction((first) => window.__fakefs.log.some(({ cmd, args }) =>
        cmd === "get_file_info" && args.path === first), dropped[0]);
    await page.evaluate((path) => window.__fakefs.openFromOs(path), note);
    const chosen = fileButton(page, "Welcome.md");
    await chosen.waitFor();
    assert.equal(await chosen.getAttribute("aria-current"), "page");
    await page.evaluate(() => {
        window.__fakefs.holdStat = undefined;
        window.releaseDropStat();
        delete window.releaseDropStat;
    });
    await fileButton(page, "DropA.md").waitFor();
    await fileButton(page, "DropB.md").waitFor();
    assert.equal(await chosen.getAttribute("aria-current"), "page");
    const dropLog = await page.evaluate(() => window.__fakefs.log);
    const pathsFor = (command, paths) => dropLog
        .filter(({ cmd, args }) => cmd === command && paths.includes(args.path))
        .map(({ args }) => args.path);
    assert.deepEqual(pathsFor("get_file_info", images), images);
    assert.deepEqual(pathsFor("read_file", dropped), dropped.slice(images.length));
    assert.ok(!dropLog.some(({ cmd }) => cmd === "import_dropped_image"), "A pending drop must never import into a new note");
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
    await button(page, "Saved").waitFor();
    assert.equal(await save.getAttribute("aria-disabled"), "true");
    await focused(save);
    const bytes = await verifyDisk(page, note, saved);
    assert.equal(await page.evaluate(() => JSON.stringify(window.__fakefs.log).includes("fixture disk")), false);
    await capture(page, "keyboard-save", { bytes });

    await button(page, "Split view").click();
    const divider = page.getByRole("separator", { name: "Resize editor and preview panes" });
    await divider.focus();
    const left = page.locator("main [data-split-left]");
    const initialWidth = (await left.boundingBox()).width;
    assert.equal(await divider.getAttribute("aria-valuenow"), "50");
    await page.keyboard.press("ArrowRight");
    await divider.and(page.locator('[aria-valuenow="52"]')).waitFor();
    assert.ok((await left.boundingBox()).width > initialWidth, "The pane must move with its reported value");
    await page.keyboard.press("Enter");
    await divider.and(page.locator('[aria-valuenow="50"]')).waitFor();
    await focused(divider);
    assert.ok(Math.abs((await left.boundingBox()).width - initialWidth) < 1, "Enter must restore an even split");
    await page.locator("[data-source-line] strong").filter({ hasText: "fixture disk" }).first().waitFor();
    await capture(page, "split");

    await button(page, "Edit mode").click();
    await editor.focus();
    await page.keyboard.press("ControlOrMeta+End");
    const change = "A second, unsaved edit — café";
    await page.keyboard.insertText(change);
    await editorText(page, change);
    const copy = "C:\\Notes\\Safe copy.md";
    // A same-size external edit can keep our own last save timestamp.
    // The stale revision must then be rejected at save_file.
    const external = saved.replace("**fixture disk**", "**changed disk**");
    assert.ok(external !== saved, "The external edit must change the saved bytes");
    const { before, after } = await page.evaluate(async ({ path, copy, external }) => {
        const stat = () => window.__TAURI_INTERNALS__.invoke("get_file_info", { path, withRevision: true });
        const before = await stat();
        window.__fakefs.write(path, external, undefined, { preserveMtime: true });
        const after = await stat();
        window.__fakefs.observeSaveRevision = (target, revision) => {
            window.usedOldRevision = target === path && revision === before.revision;
        };
        window.__fakefs.nextSave = new Promise((resolve) => {
            window.finishConflictPicker = () => resolve(copy);
        });
        return { before, after };
    }, { path: note, copy, external });
    assert.equal(before.size, bytes);
    assert.equal(after.size, bytes);
    assert.equal(await verifyDisk(page, note, external), bytes);
    assert.ok(before.modified > 0 && before.modified === after.modified, "External edit changed the timestamp");
    assert.ok(before.revision && after.revision && before.revision !== after.revision, "Expected a new disk revision");
    const attempts = () => page.evaluate((path) => window.__fakefs.log.filter(({ cmd, args }) =>
        cmd === "save_file" && args.path === path).length, note);
    const earlier = await attempts();
    await page.keyboard.press("ControlOrMeta+s");
    const conflict = page.locator("#conflict-dialog-title");
    await conflict.waitFor();
    assert.equal(await attempts(), earlier + 1, "The save must reach the revision check");
    assert.equal(await page.evaluate(() => {
        delete window.__fakefs.observeSaveRevision;
        const observed = window.usedOldRevision;
        delete window.usedOldRevision;
        return observed;
    }), true, "A missing revision must not impersonate a stale one");
    assert.equal(await page.evaluate((text) => JSON.stringify(window.__fakefs.log).includes(text), change), false);
    await page.keyboard.press("Escape");
    await capture(page, "conflict");
    assert.ok(await conflict.isVisible(), "Escape cannot choose a conflict winner");
    await verifyDisk(page, note, external);
    await button(page, "Save a copy…").click();
    await page.waitForFunction(() => window.__fakefs.nextSave === null);
    // Exercise the real Tauri close listener during the native dialog.
    await page.evaluate(() => window.__fakefs.emit("tauri://close-requested", null));
    const notices = page.locator("[data-toast-stack]");
    const pending = notices.getByText("A save is still in progress. Try again when it finishes.", { exact: true });
    await pending.waitFor({ state: "visible" });
    assert.equal(await page.locator('[aria-modal="true"]').count(), 1, "Close must not open a second dialog");
    assert.equal(await disk(page, copy), undefined);
    assert.ok(await conflict.isVisible());
    await page.evaluate(() => { window.finishConflictPicker(); delete window.finishConflictPicker; });
    await notices.getByText("Copy saved — the conflicted file is untouched", { exact: true }).waitFor();
    assert.equal(await pending.count(), 0, "A completed copy must retire its pending notice");
    const copyBytes = await verifyDisk(page, copy, saved + change);
    const originalBytes = await verifyDisk(page, note, external);
    assert.ok(await conflict.isVisible(), "Saving a copy must leave the conflict open");
    await button(page, "Keep editing without saving").click();
    await conflict.waitFor({ state: "hidden" });
    await button(page, saveNow).waitFor();
    await editorText(page, change);
    await verifyDisk(page, note, external);
    const edited = page.locator('.title-edited[aria-hidden="false"]');
    await edited.waitFor();
    const titleInk = await edited.evaluate(async (el) => {
        await document.fonts.ready;
        const ctx = document.createElement("canvas").getContext("2d");
        const style = getComputedStyle(el);
        ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(" ");
        return { right: ctx.measureText(el.textContent).actualBoundingBoxRight, available: el.clientWidth };
    });
    assert.ok(titleInk.right > 0 && titleInk.right <= titleInk.available, "The italic Edited label must fit");
    await capture(page, "conflict-deferred", { copyBytes, originalBytes, titleInk });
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
    await editor.press("ControlOrMeta+End");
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
        const result = spawnSync(python, [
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

// CHROME-14. Check both the SVG box and the painted cross. A centered
// viewBox can still hide an asymmetric path or a translated wrapper.
async function checkCloseFeedback(target, name, { inactive = false } = {}) {
    const page = target.page();
    const moveAway = () => page.mouse.move(2, page.viewportSize().height - 2);
    async function sample(state) {
        await bounds(target, { minimum: 24 });
        const detail = await target.evaluate((el) => {
            const svg = el.querySelector("svg");
            const path = svg?.querySelector("path");
            const matrix = path?.getScreenCTM();
            if (!matrix) throw new Error("Missing Close SVG or path");
            const box = el.getBoundingClientRect();
            const icon = svg.getBoundingClientRect();
            const row = el.closest("[data-tab-id], header").getBoundingClientRect();
            const shape = path.getBBox();
            const ink = new DOMPoint(shape.x + shape.width / 2, shape.y + shape.height / 2).matrixTransform(matrix);
            const x = box.left + box.width / 2;
            const y = box.top + box.height / 2;
            const style = getComputedStyle(el);
            return {
                hovered: el.matches(":hover"), pressed: el.matches(":active"),
                paint: [style.backgroundColor, style.color, style.boxShadow],
                opacity: Number(getComputedStyle(svg).opacity),
                offsets: { iconX: icon.left + icon.width / 2 - x, iconY: icon.top + icon.height / 2 - y,
                    inkX: ink.x - x, inkY: ink.y - y, rowY: row.top + row.height / 2 - y },
            };
        });
        const label = name + " " + state;
        assert.equal(detail.hovered, state !== "idle", label);
        assert.equal(detail.pressed, state === "pressed", label);
        if (!inactive || state !== "idle") assert.ok(detail.opacity > 0.95, label + " hides its X");
        assert.ok(Object.values(detail.offsets).every((offset) => Math.abs(offset) <= 0.5),
            label + " is off center " + JSON.stringify(detail.offsets));
        return detail;
    }
    await moveAway();
    const idle = await sample("idle");
    await target.hover();
    const hover = await sample("hover");
    assert.notDeepEqual(hover.paint, idle.paint, name + " has no hover feedback");
    await page.mouse.down();
    try {
        const pressed = await sample("pressed");
        assert.notDeepEqual(pressed.paint, hover.paint, name + " has no press feedback");
        await capture(page, name, { idle, hover, pressed }, false);
    } finally {
        // Release outside the button even when a check or screenshot fails.
        await moveAway();
        await page.mouse.up();
    }
    await bounds(target, { minimum: 24 });
}

async function tabs(page) {
    await page.goto(base + query);
    const tab = (name) => fileButton(page, name);
    const welcome = tab("Welcome.md");
    const other = tab("Ideas.md");
    const editor = page.locator(".cm-content:visible").first();
    async function checkCaret(name, view, line, column) {
        const label = "Ln " + line + ", Col " + column;
        const caret = page.locator("footer").getByText(label, { exact: true });
        await caret.waitFor();
        // Wait past any pane-reveal callback that could reset a restored cursor.
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        assert.equal(await tab(name).getAttribute("aria-current"), "page");
        assert.equal(await fileStrip(page).locator('[aria-current="page"]').count(), 1);
        assert.equal(await button(page, view).getAttribute("aria-pressed"), "true");
        assert.ok(await caret.isVisible(), "Restored caret moved after revealing the pane");
        const pos = await page.evaluate(() => window.__t.pos());
        if (pos) assert.deepEqual([pos.line, pos.col], [line, column]);
        return { file: name, view, line, column };
    }
    await welcome.waitFor();
    await button(page, "Edit mode").click();
    await editorText(page, "title: Welcome");
    await editor.press("ControlOrMeta+Home");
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
    await editor.press("ControlOrMeta+Home");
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

    // TABS-05. Closing a dirty background tab must ask about that note
    // and leave the foreground note selected when the user cancels.
    const dirtyIdeas = tab("Ideas.md (unsaved changes)");
    const closeIdeas = tab("Close Ideas.md");
    await welcome.click();
    await editorText(page, "title: Welcome");
    await focused(editor);
    assert.equal(await welcome.getAttribute("aria-current"), "page");
    assert.equal(await dirtyIdeas.getAttribute("aria-current"), null);
    await closeIdeas.click();
    const prompt = page.getByRole("alertdialog", { name: "Unsaved Changes", exact: true });
    await prompt.getByText("Ideas.md", { exact: true }).waitFor();
    assert.doesNotMatch(await prompt.innerText(), /Welcome\.md/);
    await capture(page, "tabs-inactive-unsaved");
    await button(prompt, "Cancel").click();
    await prompt.waitFor({ state: "hidden" });
    await focused(closeIdeas);
    assert.equal(await welcome.getAttribute("aria-current"), "page");
    assert.equal(await dirtyIdeas.getAttribute("aria-current"), null);
    await verifyDisk(page, ideas, original);
    await dirtyIdeas.click();
    await editorText(page, "# I!deas");
    await focused(editor);
    await button(page, saveNow).press("Enter");
    await button(page, "Saved").waitFor();
    await focused(button(page, "Saved"));
    const bytes = await verifyDisk(page, ideas, original.replace("# Ideas", "# I!deas"));
    await page.locator("[data-preview-pane] h1").filter({ hasText: "I!deas" }).first().waitFor();
    await capture(page, "keyboard-status-save", { bytes });
    assert.equal(await page.locator(".app-titlebar").getByRole("button", { name: /^All commands/i }).count(), 0);
    assert.equal(await other.getAttribute("aria-current"), "page");
    assert.equal(await welcome.getAttribute("aria-current"), null);
    await checkCloseFeedback(tab("Close Ideas.md"), "tabs-active-close");
    await checkCloseFeedback(tab("Close Welcome.md"), "tabs-inactive-close", { inactive: true });
    assert.equal(await fileStrip(page).locator("[data-tab-id]").count(), 2);
    assert.equal(await other.getAttribute("aria-current"), "page", "Pressing Close must leave selection unchanged");

    // MODE-10. The code span folds to the spelling of a link destination
    // and title. A keystroke in Edit must never overwrite the hidden URL.
    const path = "C:\\Notes\\Guard.md";
    const source = '# Guard\n\n`(draft\n"memo")` [See](draft "memo")\n';
    await page.evaluate(({ path, source }) => {
        window.__fakefs.write(path, source);
        window.__fakefs.nextOpen = [path];
    }, { path, source });
    await button(page, "Open file").click();
    await tab("Guard.md").waitFor();
    const code = page.locator("[data-preview-pane] p code").filter({ hasText: '(draft "memo")' });
    await code.waitFor();
    await code.evaluate(async (el) => {
        const changed = new Promise((done) => document.addEventListener("selectionchange", () => done(), { once: true }));
        const selection = window.getSelection();
        selection.setBaseAndExtent(el.firstChild, 1, el.firstChild, 6);
        await changed;
    });
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "draft");
    await button(page, "Edit mode").click();
    await checkCaret("Guard.md", "Edit mode", 3, 3);
    await focused(editor);
    assert.ok(await page.evaluate(() => window.getSelection().isCollapsed));
    await page.keyboard.insertText("!");
    await editorText(page, "(!draft");
    await button(page, saveNow).press("Enter");
    await button(page, "Saved").waitFor();
    await verifyDisk(page, path, source.replace("(draft", "(!draft"));
}

async function settings(page) {
    async function checkAppearance() {
        const label = page.locator(".settings-destination").getByText("Appearance", { exact: true });
        const rows = await label.evaluate(async (el) => {
            await document.fonts.ready;
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getClientRects().length;
        });
        assert.equal(rows, 1, "Keep the English Appearance label on one line");
    }
    await page.goto(base + query);
    const reader = button(page, "Reader mode");
    await reader.focus();
    const behind = [await reader.elementHandle(), await button(page, "Settings").elementHandle()];
    await page.keyboard.press("ControlOrMeta+,");
    const search = page.getByLabel("Search settings", { exact: true });
    await focused(search);
    await checkCovered(page, behind);
    await search.fill("autosave");
    await page.getByRole("switch", { name: "Autosave", exact: true }).waitFor();
    await checkAppearance();
    await capture(page, "settings-compact");
    await search.fill("keyboard");
    await page.keyboard.press("Escape");
    // Native search inputs can clear themselves. The dialog must also
    // restore its unfiltered pane and keep keyboard focus in the field.
    await page.getByRole("dialog", { name: "Settings", exact: true })
        .getByRole("region", { name: "Appearance", exact: true }).waitFor();
    assert.equal(await search.inputValue(), "");
    await focused(search);
    await checkAppearance();
    await capture(page, "settings-cleared");
    await page.setViewportSize({ width: 480, height: 384 });
    await checkAppearance();
    await capture(page, "settings-minimum");
    await page.keyboard.press("Escape");
    await search.waitFor({ state: "hidden" });
    await focused(reader);
}

async function compact(page, mac) {
    await page.goto(base + query + (mac ? "&macwindow=1" : ""));
    await page.locator("[data-source-line] strong").filter({ hasText: "fake disk" }).first().waitFor();
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const prefix = "desktop-" + page.viewportSize().width + (mac ? "-mac" : "");
    const header = page.locator(".app-titlebar");
    const title = await bounds(header.getByText("Welcome.md", { exact: true }), { hit: false });
    assert.ok(title.width >= 32 && (!mac || title.left >= 86), "Filename must clear the window controls");
    const names = ["Find", "New file", "Open file", "Save", "Export document", "Options", "AI assistant", "Settings"];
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

    if (!mac) await checkCloseFeedback(button(header, "Close"), prefix + "-window-close");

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

    // Fill more than one screen in either compact window. These names live
    // only in this scenario's isolated preferences. Never open a fixture row.
    await page.evaluate(() => {
        const items = Array.from({ length: 12 }, (_, index) => {
            const name = "Recent " + (index + 1) + ".md";
            return { name, path: "C:/Notes/" + name, openedAt: Date.now() - index };
        });
        localStorage.setItem("paperling:recentFiles", JSON.stringify(items));
    });
    const options = button(header, "Options");
    await options.click();
    const menu = page.getByRole("menu", { name: "Options", exact: true });
    const recent = menu.getByRole("menuitem", { name: "Recent", exact: true });
    const files = menu.getByRole("menu", { name: "Recent files", exact: true });
    const entries = files.getByRole("menuitem");
    await menu.locator(":focus").waitFor();
    await recent.hover();
    await bounds(recent, { parent: await bounds(menu) });
    assert.equal(await recent.getAttribute("aria-expanded"), "false", "Hover must not move the commands");
    assert.equal(await files.count(), 0);

    for (const closeKey of ["ArrowLeft", "Escape"]) {
        await recent.press("ArrowRight");
        await focused(entries.first());
        assert.equal(await recent.getAttribute("aria-expanded"), "true");
        assert.equal(await files.evaluate((el) => el.classList.contains("recent-inline")), true);
        assert.equal(await entries.count(), 12);
        // Recent grows inside Options. Only its focused row must fit the
        // scrollport. Read the parent's new geometry after each layout change.
        const expanded = await bounds(menu);
        const first = await bounds(entries.first(), { parent: expanded, minimum: 24 });
        if (closeKey === "ArrowLeft") {
            await page.keyboard.press("End");
            await focused(entries.last());
            const last = await bounds(entries.last(), { parent: await bounds(menu), minimum: 24 });
            const scrollTop = await menu.evaluate((el) => el.scrollTop);
            assert.ok(scrollTop > 0, "End should scroll Options to the last recent file");
            await capture(page, prefix + "-recent", { expanded, first, last, scrollTop });
        }
        await page.keyboard.press(closeKey);
        await files.waitFor({ state: "hidden" });
        await focused(recent);
        assert.equal(await recent.getAttribute("aria-expanded"), "false");
        await bounds(recent, { parent: await bounds(menu) });
    }
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await focused(options);

    // Keep both entry points usable after the inline list has scrolled.
    // Shortcut text is a separate child of each menu item.
    const command = (label) => menu.getByRole("menuitem").filter({ has: page.getByText(label, { exact: true }) });
    await options.press("ArrowDown");
    await menu.locator(":focus").waitFor();
    assert.equal(await command("All commands…").count(), 1);
    const find = command("Find");
    const count = await menu.getByRole("menuitem").count();
    for (let index = 0; index < count; index++) {
        if (await find.evaluate((el) => el === document.activeElement)) break;
        await page.keyboard.press("ArrowDown");
    }
    await focused(find);
    await bounds(find, { parent: await bounds(menu), minimum: 24 });
    await page.keyboard.press("Enter");
    await menu.waitFor({ state: "hidden" });
    const field = page.getByRole("textbox", { name: "Find text", exact: true });
    async function checkFind() {
        await focused(field);
        await bounds(field, { minimum: 24 });
        await page.keyboard.press("Escape");
        await field.waitFor({ state: "hidden" });
    }
    await checkFind();
    await button(header, "Find").click();
    await checkFind();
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
    await bounds(button(page.locator(".mobile-titlebar"), "Find"), { minimum: 44 });
    for (const name of ["title", "Add a value to tags"]) {
        await bounds(page.getByRole("textbox", { name, exact: true }), { minimum: 44 });
    }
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
    // Check the entire cycle. A loop between two buttons used to pass
    // even if every file row and its menu were unreachable.
    const stops = await panel.evaluate((el) => [...el.querySelectorAll("*")]
        .flatMap((item, i) => item.tabIndex >= 0 && item.getClientRects().length &&
            !item.matches(":disabled, input[type=hidden]") && !item.closest("[inert], [hidden]") &&
            getComputedStyle(item).visibility === "visible" ? [i] : []));
    assert.ok(stops.length > 1);
    for (const key of ["Tab", "Shift+Tab"]) {
        await panel.focus();
        const order = key === "Tab" ? stops : [...stops].reverse();
        for (const expected of [...order, order[0]]) {
            await page.keyboard.press(key);
            const index = await panel.evaluate((el) => [...el.querySelectorAll("*")].indexOf(document.activeElement));
            assert.equal(index, expected, key + " missed a Files control or failed to wrap");
        }
    }
    assert.equal(await page.evaluate(() => window.__paperlingBack()), true);
    await closeExplorer.waitFor({ state: "hidden" });
    await edit.waitFor();
    assert.equal(await files.getAttribute("aria-pressed"), "false");
}

// Exercise the React Back entry point. The virtual keyboard and safe
// insets here are geometry fixtures, not a substitute for an Android IME.
async function phoneLayers(page) {
    await page.goto(base + phoneQuery);
    const bar = page.locator(".mobile-titlebar");
    const menu = button(bar, "Menu");
    const popup = page.locator("#mobile-app-menu");
    const sheet = page.locator('[data-panel="left"]');
    const back = async () => assert.equal(await page.evaluate(() => window.__paperlingBack(true)), true);
    const command = async (name) => {
        await menu.tap();
        await popup.getByRole("menuitem", { name, exact: true }).tap();
        await popup.waitFor({ state: "hidden" });
    };
    const absent = (locator) => locator.waitFor({ state: "hidden" });
    const text = (name) => page.getByRole("textbox", { name, exact: true });
    await button(bar, "Search commands and notes").waitFor();
    await page.waitForFunction(() => typeof window.__paperlingBack === "function" &&
        typeof window.__paperlingOnOpenFile === "function");
    const name = "A long reading list for the next meeting — 東京.md";
    await page.evaluate((file) => {
        const root = "C:\\Notes\\";
        const sections = Array.from({ length: 12 }, (_, i) => "## Section " + (i + 1) + "\n\nParagraph.\n\n");
        window.__fakefs.write(root + file, "# Meeting\n\n[[Ideas]]\n\n" + sections.join(""));
        for (let i = 0; i < 8; i++) window.__fakefs.write(root + "Projects\\Report-" + i + ".md", "# Report\n");
    }, name);

    await command("Find in Files…");
    await text("Search in files").waitFor();
    await back();
    await absent(text("Search in files"));
    const behind = [await menu.elementHandle(), await button(page, "New").elementHandle()];
    await command("Settings");
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    const field = settings.getByRole("searchbox", { name: "Search settings" });
    await bounds(field, { minimum: 44 });
    await checkCovered(page, behind);
    await button(settings, "Editor").tap();
    // This scenario starts with empty storage. The other fixtures pin
    // manual save and Reader before loading the app.
    for (const name of ["Autosave", "Open files in reader mode"]) {
        const toggle = settings.getByRole("switch", { name, exact: true });
        assert.equal(await toggle.getAttribute("aria-checked"), "true", name);
    }
    await field.fill("Clear file history");
    await button(settings, "Clear file history").tap();
    const confirm = button(settings, "Confirm: Clear file history");
    await confirm.waitFor();
    await back();
    await absent(confirm);
    assert.equal(await field.inputValue(), "Clear file history");
    await back();
    await focused(button(settings, "Editor"));
    assert.equal(await field.inputValue(), "");
    await button(settings, "About").tap();
    const licences = button(settings, "Open-source licences");
    await licences.tap();
    await settings.getByRole("region", { name: "Open-source licences", exact: true }).focus();
    await back();
    await focused(licences);
    assert.equal(await licences.getAttribute("aria-expanded"), "false");
    await capture(page, "phone-settings-back");
    await back();
    await absent(settings);
    await focused(menu);

    await command("Open notes");
    await button(sheet, "Projects").tap();
    const filter = text("Filter files in this folder");
    await filter.fill("Report-2");
    const reportActions = button(sheet, "More actions for Report-2.md");
    await reportActions.tap();
    const rename = page.getByRole("menuitem", { name: "Rename", exact: true });
    await rename.waitFor();
    await back();
    await absent(rename);
    await focused(reportActions);
    await reportActions.tap();
    await rename.tap();
    const edit = text("New name");
    await edit.fill("Do not commit.md");
    await back();
    await absent(edit);
    await focused(button(sheet, "Report-2.md"));
    assert.equal(await filter.inputValue(), "Report-2");
    await back();
    await button(sheet, "Report-3.md").waitFor();
    assert.equal(await filter.inputValue(), "");
    assert.equal(await page.evaluate(() => window.__fakefs.log.some(({ cmd }) => cmd === "rename_path")), false);
    await back();
    await focused(button(sheet, "Projects"));
    await capture(page, "phone-notes-root");
    await button(sheet, name).tap();
    await absent(sheet);
    const linked = page.locator('[data-wikilink="Ideas"]:visible').first();
    await linked.waitFor();
    await linked.tap();
    await page.getByText("Build a better markdown app", { exact: true }).first().waitFor();
    await back();
    await linked.waitFor();
    await bounds(button(bar, "More actions for " + name), { minimum: 44 });
    await capture(page, "phone-link-return");

    await button(bar, "Find").tap();
    const readerFind = page.getByRole("dialog", { name: "Find in document", exact: true });
    await readerFind.getByRole("textbox", { name: "Find text" }).fill("Meeting");
    await readerFind.getByRole("status").filter({ hasText: /^1 of 1$/ }).waitFor();
    await back();
    await absent(readerFind);
    assert.equal(await page.locator(".cm-content").count(), 0, "Reader Find must keep the editor cold");

    await page.setViewportSize({ width: 640, height: 360 });
    await button(page, "Outline").tap();
    const headings = text("Filter headings");
    await headings.fill("Section 12");
    const overlay = (height) => page.evaluate((pixels) => {
        const root = document.documentElement;
        root.style.setProperty("--safe-area-top", "12px");
        root.style.setProperty("--safe-area-left", "22px");
        root.style.setProperty("--safe-area-right", "10px");
        root.style.setProperty("--keyboard-inset", pixels + "px");
        root.classList.toggle("kb-open", pixels > 0);
    }, height);
    // IME-06. Scrolling to one result hid the focused field. Measure
    // every target together with an overlay IME and a resized WebView.
    const landscape = async (kind, field, controls, status) => {
        const { width } = page.viewportSize();
        const parent = { left: 22, top: 12, right: width - 10, bottom: 140 };
        const actions = [menu, button(bar, "More actions for " + name), button(bar, "File saved"), button(bar, "Find")];
        const check = async (suffix) => {
            await focused(field);
            for (const control of controls) assert.ok(await control.isEnabled(), control.toString());
            const boxes = await Promise.all([...actions, field, ...controls].map((node) =>
                bounds(node, { parent, minimum: 44 })));
            if (status) await bounds(status, { parent });
            await capture(page, "phone-landscape-" + kind + suffix, { boxes });
        };
        await overlay(220);
        await check("");
        await overlay(0);
        await page.setViewportSize({ width, height: 140 });
        await page.waitForFunction(() => document.documentElement.classList.contains("kb-open") &&
            getComputedStyle(document.documentElement).getPropertyValue("--keyboard-inset").trim() === "0px");
        await check("-resized");
        await page.setViewportSize({ width, height: 360 });
        await page.waitForFunction(() => !document.documentElement.classList.contains("kb-open"));
        const normal = await bounds(bar, { hit: false });
        for (const action of actions) await bounds(action, { parent: normal, minimum: 44 });
    };
    await landscape("outline", headings, [button(sheet, "Close outline"), button(sheet, "Section 12")]);
    await back();
    await button(sheet, "Section 4").waitFor();
    assert.equal(await headings.inputValue(), "");
    await back();
    await absent(sheet);

    // With both side insets this leaves 534px for the second row.
    await page.setViewportSize({ width: 600, height: 360 });
    await command("Find and Replace");
    // CodeMirror renders a viewport. Find must reveal the far heading
    // before checking its text after Back closes the entire dialog.
    const sourceFind = page.getByRole("dialog", { name: "Find and replace", exact: true });
    const queryField = sourceFind.getByRole("textbox", { name: "Find text" });
    await queryField.fill("Section 12");
    const count = sourceFind.getByRole("status").filter({ hasText: /^1 of 1$/ });
    await count.waitFor();
    const replacement = text("Replace with");
    await replacement.fill("Updated");
    await landscape("replace", replacement, [
        queryField, ...["Hide replace", "Close find", "Previous match", "Next match", "Match case (Aa)",
            "Regex", "Replace", "Replace All"].map((label) => button(sourceFind, label)),
    ], count);
    await back();
    await absent(sourceFind);
    await button(bar, "File saved").waitFor();
    await editorText(page, "Section 12");
    assert.equal(await page.evaluate(() => window.__fakefs.log.some(({ cmd }) => cmd === "save_file")), false);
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
  // Clear only this isolated fakefs page's recovery fixture. A slow
  // screenshot can already have allowed the 800ms backup timer to run.
  const handoff = await page.evaluate(() => {
    if (!window.__fakefs) throw Error("Expected an isolated mobile fixture");
    const key = "paperling.buffer-backup.v1";
    localStorage.removeItem(key);
    const handled = window.__paperlingBack(true);
    return { handled, restored: localStorage.getItem(key) !== null };
  });
  assert.deepEqual(handoff, { handled: false, restored: true });
    assert.equal(await page.evaluate(recoveryIncludes, draft), true);
    await editorText(page, draft);
    assert.equal(await page.getByRole("alertdialog").count(), 0);
    // First fail immediately, then let the native dispatch return without
    // a reply. The second request must retain recovery throughout the wait.
    await page.evaluate(() => {
        window.finishAttempts = 0;
        window.PaperlingAndroid = {
            finishApp(token) {
                if (++window.finishAttempts === 1) throw Error("Detached");
                const confirm = window.__paperlingConfirmFinish;
                window.confirmTooLate = () => confirm(token);
            },
        };
    });
    assert.equal(await page.evaluate(() => window.__paperlingBack(true)), true);
    const question = page.getByRole("alertdialog", { name: "Unsaved Changes", exact: true });
    await button(question, "Don't Save").tap();
    await page.waitForFunction(() => window.finishAttempts === 1 && !window.__paperlingConfirmFinish);
    await question.waitFor();
    assert.equal(await page.evaluate(recoveryIncludes, draft), true);
    await button(question, "Don't Save").tap();
    await page.waitForFunction(() => window.finishAttempts === 2 && !!window.__paperlingConfirmFinish);
    await question.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(recoveryIncludes, draft), true, "Keep the draft during native confirmation");
    await page.waitForFunction(() => !window.__paperlingConfirmFinish);
    await question.waitFor();
    assert.equal(await page.evaluate(() => {
        const accepted = window.confirmTooLate();
        delete window.confirmTooLate;
        delete window.PaperlingAndroid;
        return accepted;
    }), false);
    assert.equal(await page.evaluate(recoveryIncludes, draft), true);
    await cancelClose(page, draft, "Choose where to save this note");
    await editor.press("ControlOrMeta+End");
    await page.keyboard.insertText("!");
    await editorText(page, draft + "!");
    await editor.press("Backspace");
    // DLG-09. Back cancels the filename prompt and returns to the same
    // trigger. Neither the editor nor the top bar may take focus meanwhile.
    const covered = [await firstSave.elementHandle(), await editor.elementHandle(),
        await button(page, "Menu").elementHandle()];
    await firstSave.press("Enter");
    const name = page.getByRole("textbox", { name: "Note name" });
    await focused(name);
    await checkCovered(page, covered);
    assert.equal(await page.evaluate(() => window.__paperlingBack(true)), true);
    await name.waitFor({ state: "hidden" });
    await focused(firstSave);
    await editorText(page, draft);
    await firstSave.tap();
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
    // Keep the first confirmation alive through the screenshot and axe audit
    // so a slow runner can still catch two rows for consecutive saves.
    const stack = page.locator("[data-toast-stack]");
    const confirmations = stack.getByRole("status");
    await confirmations.filter({ hasText: /^File saved$/ }).hover();
    await capture(page, "phone-first-saved", { bytes });

    await editor.press("ControlOrMeta+End");
    await page.keyboard.insertText("!");
    await button(page, phoneSaveNow).press("Enter");
    await saved.waitFor();
    await focused(saved);
    assert.deepEqual(await confirmations.allTextContents(), ["File saved"], "A second save should refresh one confirmation");
    await capture(page, "phone-keyboard-saved", { bytes: await verifyDisk(page, path, draft + "!") });

    // The last command must still scroll into view by keyboard when the
    // phone is in landscape and a full menu won't fit above the toast.
    await page.setViewportSize({ width: 440, height: 375 });
    await editor.press("ControlOrMeta+End");
    await page.keyboard.insertText("?");
    await button(page, phoneSaveNow).press("Enter");
    await saved.waitFor();
    await confirmations.hover();
    await button(page, "More actions for Phone draft.md").press("Enter");
    const copy = page.getByRole("menuitem", { name: "Copy path", exact: true });
    await copy.waitFor();
    await page.keyboard.press("End");
    await focused(copy);
    const panel = await bounds(page.locator("section.context-menu"), { hit: false });
    await bounds(copy, { parent: panel, minimum: 44 });
    const toast = await bounds(stack, { hit: false });
    assert.ok(panel.right <= toast.left || panel.left >= toast.right ||
        panel.bottom <= toast.top || panel.top >= toast.bottom, "Keep tab actions clear of notifications");
    await capture(page, "phone-short-actions");
    // Use the real keyboard command without touching the host clipboard.
    const actions = button(page, "More actions for Phone draft.md");
    const clipboard = await page.evaluateHandle(() => {
        const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
        const writes = [];
        const stub = { async writeText(text) { writes.push(text); } };
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: stub });
        return {
            writes,
            deny() { stub.writeText = async () => { throw new DOMException("Denied", "NotAllowedError"); }; },
            disable() { Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }); },
            restore() {
                if (original) Object.defineProperty(navigator, "clipboard", original);
                else Reflect.deleteProperty(navigator, "clipboard");
            },
        };
    });
    try {
        await Promise.all([
            stack.getByRole("status").filter({ hasText: /^File path copied$/ }).waitFor(),
            page.keyboard.press("Enter"),
        ]);
        await focused(actions);
        assert.deepEqual(await clipboard.evaluate((fixture) => fixture.writes), [path]);
        const failed = stack.getByRole("alert").filter({ hasText: /^Could not copy path$/ });
        for (const mode of ["deny", "disable"]) {
            await clipboard.evaluate((fixture, key) => fixture[key](), mode);
            await actions.press("Enter");
            await copy.waitFor();
            await page.keyboard.press("End");
            await focused(copy);
            await Promise.all([failed.waitFor(), page.keyboard.press("Enter")]);
            await focused(actions);
            if (mode === "deny") {
                // A stale message must not satisfy the unavailable-API check.
                await failed.locator("..").getByRole("button", { name: "Dismiss", exact: true }).tap();
                await failed.waitFor({ state: "detached" });
            }
        }
        assert.deepEqual(await clipboard.evaluate((fixture) => fixture.writes), [path]);
    } finally {
        await clipboard.evaluate((fixture) => fixture.restore());
        await clipboard.dispose();
    }
    await verifyDisk(page, path, draft + "!?");

    // The successful handoff leaves the page inert until its context closes.
    // Approve only the fake bridge's exact request, without a native exit.
    await copy.waitFor({ state: "hidden" });
    const writes = () => page.evaluate(() => window.__fakefs.log.filter(({ cmd }) => cmd === "save_file").length);
    const beforeDiscard = await writes();
    await editor.press("ControlOrMeta+End");
    await page.keyboard.insertText(" discard");
    await editorText(page, draft + "!? discard");
    await button(page, phoneSaveNow).waitFor();
    assert.equal(await page.evaluate(() => {
        if (!window.__fakefs || window.PaperlingAndroid) throw Error("Expected an isolated mobile fixture");
        window.PaperlingAndroid = {
            finishApp(token) {
                const confirm = window.__paperlingConfirmFinish;
                window.confirmDiscard = () => confirm(token);
            },
        };
        return window.__paperlingBack(true);
    }), true);
    await button(question, "Don't Save").press("Enter");
    await page.waitForFunction(() => typeof window.confirmDiscard === "function");
    assert.equal(await page.evaluate(recoveryIncludes, draft + "!? discard"), true);
    assert.deepEqual(await page.evaluate(() => {
        const accepted = window.confirmDiscard();
        return { accepted, recovery: localStorage.getItem("paperling.buffer-backup.v1") };
    }), { accepted: true, recovery: null });
    assert.deepEqual(await page.evaluate(() => {
        window.dispatchEvent(new Event("pagehide"));
        const replay = window.confirmDiscard();
        delete window.confirmDiscard;
        delete window.PaperlingAndroid;
        return { replay, recovery: localStorage.getItem("paperling.buffer-backup.v1") };
    }), { replay: false, recovery: null });
    await verifyDisk(page, path, draft + "!?");
    assert.equal(await writes(), beforeDiscard, "Discard must not save the edit");
}

// The AI panel is desktop-only. At a phone-sized desktop viewport it must
// close on proposal so both review commands are visible without scrolling.
async function reviewAI(page, split = false) {
    const prefix = split ? "split-ai" : "compact-ai";
    if (split) await page.addInitScript(() => {
        localStorage.setItem("paperling:splitRatio", "0.16");
        localStorage.setItem("paperling:aiPanelWidth", "400");
    });
    await page.goto(base + "?mobile=0&fakefs=1&store=1&fixtures=1&cli=" + encodeURIComponent(ideas));
    const fixtures = page.getByText("Browser test fixtures", { exact: true });
    await fixtures.click();
    await page.getByLabel("AI fixture response").selectOption("edit");
    await fixtures.click();
    // The developer-only launcher would otherwise cover the note.
    await fixtures.evaluate((el) => { el.closest("details").hidden = true; });
    if (split) {
        await button(page, "Split view").click();
        const divider = page.locator('main [role="separator"]');
        await divider.waitFor();
        assert.equal(await divider.getAttribute("aria-valuenow"), "20");
        await divider.press("ArrowRight");
        assert.equal(await divider.getAttribute("aria-valuenow"), "22");
        await divider.press("Home");
        assert.equal(await divider.getAttribute("aria-valuenow"), "20");
    }
    await button(page, "AI assistant").click();
    const panel = page.getByRole("complementary", { name: "AI assistant" });
    await panel.getByRole("button", { name: /^agent$/i }).click();
    const prompt = "Add a sentence at the end.";
    await panel.getByRole("textbox", { name: "Describe the change…" }).fill(prompt);
    const original = await disk(page, ideas);
    const assistant = await bounds(panel);
    const documentArea = await bounds(page.locator("main"), { hit: false });
    await bounds(button(panel, "Send"), { parent: assistant, minimum: 24 });
    if (!split) assert.ok(documentArea.width >= 320 && documentArea.height >= 155 &&
        documentArea.bottom <= assistant.top + 1, "The document should stay readable above AI");
    await bounds(button(page, "Close Ideas.md"), { minimum: 24 });
    if (split) {
        // RLL-16. At 20% beside the AI panel the formatting strip used
        // ten rows. Check the real Tab order all the way across one row.
        const strip = page.locator("main [data-split-left] .format-toolbar");
        const tools = strip.getByRole("button");
        const frame = await bounds(strip, { hit: false });
        assert.ok(frame.height <= 56 && frame.width < 120, "Leave room below the narrow toolbar to edit");
        assert.equal(await tools.count(), 16);
        await tools.first().focus();
        for (const [i, tool] of (await tools.all()).entries()) {
            if (i) await page.keyboard.press("Tab");
            await focused(tool);
            await bounds(tool, { parent: frame, minimum: 24 });
        }
        assert.ok(await strip.evaluate((el) => el.scrollLeft > 0));
        await tools.first().focus();
        await panel.getByRole("textbox", { name: "Describe the change…" }).focus();
    }
    await capture(page, prefix + "-compose", { assistant, documentArea });
    await button(panel, "Send").click();
    const reject = button(page, "Reject remaining");
    const accept = button(page, "Accept remaining");
    await reject.waitFor();
    if (split) {
        await page.locator("[data-review-host] .review-actions").waitFor();
        const pane = await bounds(page.locator("main [data-split-left]"), { hit: false });
        assert.ok(pane.width > 0 && pane.width < 120, "Exercise the smallest split with AI open");
    } else await panel.waitFor({ state: "hidden" });
    const proposal = "Improved by the browser AI fixture.";
    await editorText(page, proposal);
    assert.equal(await page.locator(".cm-content:visible").first().getAttribute("aria-readonly"), "true");
    assert.equal(await button(page, split ? "Split view" : "Edit mode").getAttribute("aria-pressed"), "true");
    assert.equal(await button(page, "AI assistant").getAttribute("aria-pressed"), String(split));
    const rejectBox = await bounds(reject, { minimum: 24 });
    const acceptBox = await bounds(accept, { minimum: 24 });
    assert.ok(acceptBox.left >= rejectBox.right || acceptBox.top >= rejectBox.bottom);
    // AI-43. The bulk actions fit even when the individual controls were
    // clipped behind the gutter. This fixture always produces one change.
    const pane = page.locator("main [data-split-left]");
    const group = pane.locator(".cm-deletedChunk .cm-chunkButtons");
    const acceptOne = button(group, "Accept");
    const rejectOne = button(group, "Reject");
    const paneBox = await bounds(pane, { hit: false });
    const lineNumbers = pane.locator(".cm-gutters .cm-lineNumbers");
    assert.equal(await lineNumbers.count(), 1);
    assert.equal(await lineNumbers.isVisible(), !split, "Only collapse numbers in a very narrow pane");
    const acceptChange = await bounds(acceptOne, { minimum: 24, parent: paneBox });
    const rejectChange = await bounds(rejectOne, { minimum: 24, parent: paneBox });
    assert.ok(rejectChange.left >= acceptChange.right || rejectChange.top >= acceptChange.bottom,
        "Per-change controls must not overlap");
    assert.equal(await group.getByRole("button").count(), 2);
    const trace = await page.evaluate(() => window.__fakefs.log);
    assert.ok(trace.some(({ cmd }) => cmd === "ai_request"));
    assert.ok(!JSON.stringify(trace).includes(prompt));
    await verifyDisk(page, ideas, original);
    if (split) {
        const currentPanel = await bounds(panel, { hit: false });
        assert.ok(Math.max(acceptBox.right, rejectBox.right) <= currentPanel.left + 1,
            "Keep both review actions clear of the AI panel");
    }
    await capture(page, prefix + "-review", { rejectBox, acceptBox, acceptChange, rejectChange });
    await reject.click();
    await reject.waitFor({ state: "hidden" });
    await page.waitForFunction((proposal) => [...document.querySelectorAll(".cm-content")].some((editor) =>
        editor.getClientRects().length && editor.innerText.includes("Build a better") &&
        !editor.innerText.includes(proposal)), proposal);
    await button(page, "Saved").waitFor();
    const editor = pane.locator(".cm-content:visible");
    await focused(editor);
    await capture(page, prefix + "-rejected", { bytes: await verifyDisk(page, ideas, original) });

    if (!split) return;
    // Keep the full-panel rejection above and exercise native keyboard
    // activation separately. Each review must leave the file untouched.
    for (const action of ["reject", "accept"]) {
        await panel.getByRole("textbox", { name: "Describe the change…" }).fill(prompt);
        await button(panel, "Send").click();
        await acceptOne.waitFor();
        await editorText(page, proposal);
        await acceptOne.focus();
        if (action === "reject") {
            await page.keyboard.press("Tab");
            await focused(rejectOne);
            await page.keyboard.press("Enter");
        } else {
            await page.keyboard.press("Space");
        }
        await reject.waitFor({ state: "hidden" });
        await focused(editor);
        if (action === "accept") {
            await button(page, saveNow).waitFor();
            await editorText(page, proposal);
            await page.keyboard.press("ControlOrMeta+z");
        }
        await button(page, "Saved").waitFor();
        await editorText(page, "Build a better");
        assert.ok(!(await editor.innerText()).includes(proposal));
        await verifyDisk(page, ideas, original);
    }
    const divider = page.locator('main [role="separator"]');
    assert.equal(await divider.getAttribute("aria-valuenow"), "20");
    await divider.press("End");
    await lineNumbers.waitFor();
    await divider.press("Home");
    await lineNumbers.waitFor({ state: "hidden" });
}

async function center(locator) {
    await locator.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
}

async function reducedMotion(page) {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => !document.documentElement.classList.contains("motion"));
    await page.locator("#features:not([data-animated])").waitFor({ state: "attached" });
    const visible = await page.evaluate(() => {
        const selectors = [".hero .say", ".hero .buddy", ".release .shot img", ".release dl > div", ".end .buddy"];
        return selectors.every((selector) => {
            const elements = document.querySelectorAll(selector);
            return elements.length > 0 && [...elements].every((el) => {
                const style = getComputedStyle(el);
                return style.visibility === "visible" && style.opacity === "1" && style.transform === "none";
            });
        }) && parseFloat(getComputedStyle(document.querySelector(".hero h1")).getPropertyValue("--raw")) === 0;
    });
    assert.ok(visible, "Motion preference must not leave faded or hidden sections behind");
    assert.ok(await page.locator("#download .buddy").evaluate((el) => {
        const box = el.getBoundingClientRect();
        const section = el.closest("section").getBoundingClientRect();
        return box.top < section.bottom && box.bottom > section.top;
    }), "Reduced motion left the mascot outside its section");
}

// WEB-55. Step the live intro to inspect its short wind-up and release,
// independent of the runner's screenshot speed or font cache.
async function heroBurst(page) {
    const start = Date.now();
    await page.clock.install({ time: start });
    await page.clock.pauseAt(start + 1000);
    // Let the dynamic physics import finish before advancing its timeout.
    await page.goto(base, { waitUntil: "networkidle" });
    await page.locator("html.motion.live").waitFor({ state: "attached" });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    // WEB-57. On a cold visit, scripts can load well before Chrome draws
    // its first frame. Skip that time in one tick, without playing the intro.
    await page.clock.fastForward(2000);
    const hero = page.locator("#top");
    const read = () => hero.evaluate((section) => {
        const links = [...section.querySelectorAll(".hero-actions a")];
        const text = [section.querySelector("h1"), section.querySelector("p"),
            ...links.map((link) => link.querySelector(".label"))];
        const pieces = [...section.querySelectorAll(".piece")];
        return {
            sources: [text[0], text[1], ...links].map((el) => el.querySelectorAll(".mark").length),
            shake: text.map((el) => new DOMMatrix(getComputedStyle(el).transform).m41),
            links: links.flatMap((link) => {
                const { x, y, width, height } = link.getBoundingClientRect();
                if (!link.contains(document.elementFromPoint(x + width / 2, y + height / 2)))
                    throw new Error("A flying mark intercepted " + link.innerText);
                return [x, y, width, height];
            }),
            pieces: pieces.map((piece) => {
                const { x, y, width, height } = piece.getBoundingClientRect();
                return { x: x + width / 2, y: y + height / 2, mark: piece.dataset.mark };
            }),
        };
    });
    const initial = await read();
    assert.equal(initial.pieces.length, 0, "Delayed first paint skipped the wind-up");
    assert.ok(initial.sources.every((count) => count >= 2), "Missing Markdown in a hero line or action");
    const moved = initial.shake.map(() => false);
    let frame = initial;
    for (let i = 0; !frame.pieces.length && i < 80; i++) {
        await page.clock.runFor(40);
        frame = await read();
        assert.deepEqual(frame.links, initial.links, "Intro moved an action");
        frame.shake.forEach((x, j) => { if (Math.abs(x) > 1) moved[j] = true; });
    }
    assert.ok(moved.every(Boolean), "Every line and label should wind up");
    assert.ok(frame.pieces.length >= initial.sources.reduce((a, b) => a + b, 0));
    assert.equal(frame.pieces.filter(({ mark }) => mark.endsWith("Bracket")).length, 4);
    assert.ok(await hero.locator(".word, .phrase, .label").evaluateAll((words) =>
        words.every((word) => Number(getComputedStyle(word).opacity) < 1)),
        "Text skipped the reveal at launch");
    await page.clock.runFor(320);
    const peak = await read();
    assert.deepEqual(peak.links, initial.links);
    assert.ok(Math.min(...peak.pieces.map((p) => p.y)) < Math.min(...frame.pieces.map((p) => p.y)) - 30,
        "Marks dropped without an upward impulse");
    const width = page.viewportSize().width;
    assert.ok(peak.pieces.some((p) => p.x < width * 0.1) && peak.pieces.some((p) => p.x > width * 0.9),
        "Burst did not reach both sides of the hero");
    await capture(page, "website-hero-burst", {}, false);
    // WEB-55. Media changes arrive on the browser's own clock. Let the
    // layout update on the next frame even if that event arrives late.
    await page.clock.resume();
    await reducedMotion(page);
    assert.ok(await hero.evaluate((section) =>
        getComputedStyle(section.querySelector(".floor")).visibility === "hidden" &&
        [...section.querySelectorAll(".word, .phrase, .label, h1, p")].every((el) => {
            const style = getComputedStyle(el);
            return style.opacity === "1" && style.transform === "none";
        })), "Interrupted reveal left faded or displaced text");
}

// WEB-46. On touch the marks fly just once, without downloading Matter
// or leaving draggable objects in the way of a tap or scroll.
async function touchHome(page) {
    await page.goto(base, { waitUntil: "domcontentloaded" });
    const flying = page.locator(".hero .piece").first();
    await flying.waitFor({ state: "attached" });
    assert.equal(await flying.evaluate((el) => getComputedStyle(el).pointerEvents), "none");
    await page.locator("html.motion.live.clean").waitFor({ state: "attached" });
    await flying.waitFor({ state: "detached" });
    assert.ok(await page.evaluate(() =>
        matchMedia("(pointer: coarse)").matches &&
        !document.querySelector(".hero .piece") &&
        !performance.getEntriesByType("resource").some(({ name }) => /\/matter[.-]/.test(name)) &&
        parseFloat(getComputedStyle(document.querySelector(".hero h1")).getPropertyValue("--raw")) === 0
    ), "Touch opening should skip the desktop physics simulation");
    await bounds(page.locator(".hero-actions .button"));
    await capture(page, "website-touch-home");
    // WEB-54. At 390px the longer platform label used to push the demo
    // down a row. Compare the hit targets in one frame, then tap the real link.
    const positions = await page.locator(".hero-actions").evaluate((actions) => {
        const label = actions.querySelector("#get");
        const original = label.textContent;
        const links = [...actions.querySelectorAll("a")];
        try {
            return ["See", "Windows", "Android", "macOS", "Linux"].map((name) => {
                label.textContent = name + " downloads";
                return links.flatMap((link) => {
                    const { x, y, width, height } = link.getBoundingClientRect();
                    return [x, y, width, height];
                });
            });
        } finally {
            label.textContent = original;
        }
    });
    assert.equal(positions[0].length, 8, "Expected two links with four bounds each");
    assert.ok(positions.every((row) => row.every((v, i) => Math.abs(v - positions[0][i]) <= 1)),
        "Platform detection moved the hero links: " + JSON.stringify(positions));
    await page.locator(".hero-actions .text-link").tap();
    await page.waitForURL("**/#editor");
    await page.locator("#preview h2").filter({ hasText: "Paper plane club" }).waitFor();
    const title = page.locator("#editor-title");
    await page.waitForFunction(() => {
        const rect = document.getElementById("editor-title").getBoundingClientRect();
        return rect.top >= document.querySelector(".site-header").getBoundingClientRect().bottom && rect.bottom <= innerHeight;
    });
    await bounds(title);

    // WEB-47. Touch input alone still identifies the Linux runner. Android
    // must win over Linux in the user agent and open the correct instructions.
    await page.goto(base);
    const download = page.getByRole("link", { name: "Android downloads", exact: true });
    await download.tap();
    await page.waitForURL(base + "download/#android");
    const card = page.locator("#android[open]");
    await card.waitFor();
    const summary = card.locator("summary");
    // The entry transition can still cover the newly expanded section.
    // Wait for an actionable target without actually collapsing the card.
    await summary.tap({ trial: true });
    await bounds(summary);
    const instructions = await card.innerText();
    assert.match(instructions, /aarch64\.apk/);
    // WEB-49. Switching signers needs a verified external backup. Put the
    // warning ahead of installation on both routes into the Android guide.
    assert.match(instructions, /1\.5\.0[\s\S]+over the existing app/i);
    assert.match(instructions, /1\.0\.50[\s\S]+verify every backup[\s\S]+download the APK/i);
    await capture(page, "website-android-download");

    // WEB-53. Ordinary backups are useful on every version. Keep them
    // reachable independently of the older signing-key migration.
    const general = card.getByRole("link", { name: /Back up your notes/ });
    await center(general);
    await general.tap();
    await page.waitForURL(base + "markdown-viewer-android/#backup");
    const guide = page.locator("article");
    const backupHeading = guide.locator("#backup");
    await page.waitForFunction(() => {
        const box = document.getElementById("backup")?.getBoundingClientRect();
        return box && box.top >= document.querySelector(".site-header").getBoundingClientRect().bottom &&
            box.bottom <= innerHeight;
    });
    await bounds(backupHeading, { hit: false });
    await capture(page, "website-android-backup");
    const backup = guide.getByRole("link", { name: "Android backup steps" });
    assert.match(await guide.innerText(), /1\.0\.50[\s\S]+before uninstalling[\s\S]+latest release/i);
    await center(backup);
    await backup.tap({ trial: true });
    await capture(page, "website-android-upgrade");
    await backup.tap();
    await page.waitForURL(base + "download/#android");
    await card.waitFor();

    await page.goto(base + "changelog/");
    const notes = page.locator("article").getByRole("link", { name: /notes and upgrade instructions/ });
    await center(notes);
    await notes.tap({ trial: true });
    await capture(page, "website-phone-changelog");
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
        assert.ok(await page.locator(".hero .floor").evaluate((floor) => {
            const hero = floor.closest(".hero");
            const layer = getComputedStyle(floor);
            return floor.querySelector(".piece") && layer.pointerEvents === "none" &&
                Number(layer.zIndex) > Number(getComputedStyle(hero.querySelector(".say")).zIndex) &&
                floor.offsetTop === 0 && floor.clientHeight === hero.clientHeight && floor.clientWidth === hero.clientWidth;
        }), "Falling marks must cover the full hero above the copy while links remain clickable");
        await capture(page, "website-keyboard-focus");
        await links.last().blur();
        await center(demo);
        await page.waitForFunction(() => Number(getComputedStyle(document.querySelector(".hero .say")).opacity) < 0.1);
        await reducedMotion(page);
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    }
    await capture(page, prefix);
    const themes = page.locator("#themes button");
    // Keep the phone swatches below the sticky header in the same
    // viewport as the mode buttons, including in the screenshot.
    const positionDemo = () => phone
        ? page.locator("#themes").evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }))
        : center(demo);
    await positionDemo();
    assert.equal(await themes.count(), 7);
    const swatches = [];
    for (const swatch of await themes.all()) swatches.push(await bounds(swatch, { minimum: 44 }));
    const container = await bounds(demo);
    const modes = {};
    for (const mode of ["Reader", "Split", "Edit"]) {
        modes[mode] = await bounds(button(demo, mode), { parent: container, minimum: 44 });
    }
    async function chooseMode(mode) {
        await button(demo, mode).click();
        const state = await demo.evaluate((node) => ({
            mode: node.dataset.mode,
            pressed: [...node.querySelectorAll("button[aria-pressed=true]")].map((b) => b.dataset.mode),
            sourceInert: node.querySelector("#note").inert,
            previewInert: node.querySelector("#preview").inert,
            sourceTabIndex: node.querySelector("#note").tabIndex,
            previewTabIndex: node.querySelector("#preview").tabIndex,
        }));
        assert.deepEqual(state, {
            mode, pressed: [mode], sourceInert: mode === "Reader", previewInert: mode === "Edit",
            sourceTabIndex: mode === "Reader" ? -1 : 0, previewTabIndex: mode === "Edit" ? -1 : 0,
        });
    }
    // Split is already selected on first paint. Return from Reader so
    // a dead Split control or a still-inert textarea cannot pass.
    await chooseMode("Reader");
    await chooseMode("Split");
    await input.waitFor();
    await page.locator("#preview").waitFor();
    await capture(page, prefix + "-split", { swatches, container, modes });
    await chooseMode("Reader");
    await chooseMode("Edit");
    await focused(input);
    const sample = await input.inputValue();
    const draft = "# A browser-only note\n\nA **small** change.";
    await input.fill(draft);
    if (!phone) {
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.locator("html.motion #features[data-animated]").waitFor({ state: "attached" });
        // Observe both states during the same click. Waiting only for
        // the final class also passes when the animation runs to the end.
        const light = page.locator('#themes [data-theme="Light"]');
        await light.evaluate((button) => {
            button.addEventListener("click", () => {
                const root = document.documentElement;
                const field = document.querySelector("#note");
                const started = root.classList.contains("repaint");
                field.focus({ preventScroll: true });
                window.themeInterrupt = [started, document.activeElement === field,
                    !root.classList.contains("repaint")];
            }, { once: true });
        });
        await light.click();
        assert.deepEqual(await page.evaluate(() => window.themeInterrupt), [true, true, true]);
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
    await positionDemo();
    await capture(page, prefix + "-edit");
    await page.locator("#reset").click();
    assert.equal(await input.inputValue(), sample);
    assert.match(await page.locator("#demo-warning").textContent(), /until you edit/);
    await page.locator("#reset").click();
    assert.equal(await input.inputValue(), draft);
    await chooseMode("Reader");
    await page.locator("#preview strong").filter({ hasText: "small" }).waitFor();
    await center(page.locator("#themes"));
    const background = () => demo.evaluate((node) => getComputedStyle(node).backgroundColor);
    const paper = await background();
    await page.locator('#themes [data-theme="Dark"]').click();
    await page.locator('#themes [data-theme="Dark"][aria-pressed=true]').waitFor();
    assert.equal(await page.locator("#themes [aria-pressed=true]").count(), 1);
    assert.notEqual(await background(), paper, "The selected theme must repaint the demo");
    await positionDemo();
    await capture(page, prefix + "-reader");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

// WEB-42. Block only scripts requested after the initial page has loaded,
// independent of the parser bundle's filename. Focusing the demo link
// should start loading the preview before it scrolls into view.
async function demoFallback(page) {
    // Keep the editor outside the preload margin for this focus test,
    // regardless of the initial layout. Other observers still run.
    await page.addInitScript(() => {
        window.IntersectionObserver = class extends IntersectionObserver {
            observe(target) {
                if (target.id !== "editor") super.observe(target);
            }
        };
    });
    await page.goto(base);
    await page.locator("#editor[data-ready]").waitFor({ state: "attached" });
    const plain = page.locator("#preview[data-plain]:not([aria-busy])");
    assert.equal(await plain.count(), 1);
    let blocked = false;
    await page.route("**/*", (route) => {
        if (route.request().resourceType() !== "script") return route.fallback();
        blocked = true;
        return route.abort();
    });
    const jump = page.locator('.hero-actions a[href="#editor"]');
    await jump.focus();
    await page.locator("#local").filter({ hasText: "formatted preview couldn't load" }).waitFor();
    assert.ok(blocked, "The demo should request the preview script on focus");
    assert.equal(await plain.count(), 1, "The failed preview must settle in plain text mode");
    await jump.press("Enter");
    const note = page.locator("#note");
    const draft = "**Keep this**\n<img src='private.png'>";
    await note.fill(draft);
    await button(page.locator("#demo"), "Reader").click();
    assert.equal(await page.locator("#preview").textContent(), draft);
    assert.equal(await page.locator("#preview *").count(), 0);
    await page.locator("#reset").click();
    assert.notEqual(await note.inputValue(), draft);
    await page.locator("#reset").click();
    assert.equal(await note.inputValue(), draft);
}

async function siteGuides(page) {
    const titles = {
        features: "Writing tools for Markdown",
        guide: "Your first note in Paperling",
        compare: "Which editor fits the way you write?",
        faq: "Paperling FAQ",
        privacy: "Privacy policy. Your notes stay yours.",
        "open-source": "Small app. Open notebook.",
    };
    for (const [slug, title] of Object.entries(titles)) {
        const destination = base + slug + "/";
        const response = await page.goto(destination);
        assert.equal(response?.status(), 200, slug);
        assert.equal(page.url(), destination, slug);
        const heading = page.locator("main#content h1");
        await heading.waitFor();
        assert.equal((await heading.innerText()).replace(/\s+/g, " ").trim(), title, slug);
        await page.evaluate(() => document.fonts.ready.then(() => true));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
            slug + " overflows the viewport");
        await capture(page, "website-" + slug + "-" + page.viewportSize().width);
        if (slug === "features") {
            const filter = page.locator("[data-palette-input]");
            const firstTitle = (await page.locator("#toolkit-list [data-name]").first().textContent()).trim();
            const total = await page.locator("#toolkit-list [data-name]").count();
            await filter.fill(firstTitle);
            const active = page.locator("#toolkit-list .active [data-name]");
            await active.waitFor();
            assert.equal((await active.textContent()).trim(), firstTitle);
            const shown = await page.locator("#toolkit-list li:not([hidden])").count();
            assert.ok(shown > 0 && shown < total, "Filtering should narrow the toolkit");
            assert.equal((await page.locator("[data-count]").innerText()).trim(), shown + " of " + total);
            for (const key of ["Enter", "Escape"]) {
                for (const isComposing of [true, false]) {
                    const handled = await filter.evaluate((field, { key, isComposing }) => {
                        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing });
                        if (!isComposing) Object.defineProperty(event, "keyCode", { value: 229 });
                        return !field.dispatchEvent(event);
                    }, { key, isComposing });
                    assert.equal(handled, false, "Leave the candidate list to the input method");
                    assert.equal(await filter.inputValue(), firstTitle);
                }
            }
            // A search input can clear by itself. Also verify the list, its
            // selection and the counter were reset by the site's handler.
            await filter.press("Escape");
            assert.equal(await filter.inputValue(), "");
            assert.equal(await page.locator("#toolkit-list .active, #toolkit-list li[hidden]").count(), 0);
            assert.equal(await page.locator("#toolkit-list [data-name]").count(), total);
            assert.equal((await page.locator("[data-count]").innerText()).trim(), total + " features");
            await filter.fill("zzzzz");
            const empty = page.locator("[data-empty]");
            await empty.waitFor();
            assert.match(await empty.innerText(), /shorter search or suggest a feature/i);
            await filter.press("Escape");
            await empty.waitFor({ state: "hidden" });
        }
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
    assert.equal(links.length, 2, "Both Download and Try the demo must be accessible");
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
    const heading = page.locator(".page-heading h1");
    await heading.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
    await bounds(heading);
    await bounds(release);
    await capture(page, "website-download-" + suffix);
    await page.locator("#android summary").click();
    await page.locator("#android[open]").getByRole("link", { name: /Find Android downloads/ }).waitFor();
    await center(page.locator("#android summary"));
    assert.ok(await fits(), "Installer instructions overflow");
    await capture(page, "website-install-" + suffix);
}

await mkdir(dir, { recursive: true });
try {
    if (app) {
        const probe = spawnSync(python, ["-I", "-c", "import sys, zipfile; sys.exit(sys.version_info < (3, 6))"], { timeout: 5000 });
        assert.equal(probe.status, 0, "The Word export check needs Python 3.6 or newer. Make sure " + python + " is on your path.");
    }
    const { chromium, devices } = await import("playwright-core");
    axe = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
    await waitForServer();
    browser = await chromium.launch({ channel: "chrome" });
    if (app) {
        await scenario("desktop", 1280, 800, desktop);
        await scenario("updater", 1024, 768, updater);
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
        await scenario("mobile-back", 320, 568, phoneLayers, { touch: true, fresh: true });
        await scenario("compact-ai", 400, 760, reviewAI, { ai: true });
        await scenario("split-ai", 880, 640, (page) => reviewAI(page, true), { ai: true });
    } else {
        await scenario("hero-burst", 1280, 800, heroBurst, { motion: "no-preference" });
        await scenario("public-site", 1280, 800, (page) => site(page, false), { motion: "no-preference" });
        await scenario("public-site-mobile", 375, 760, (page) => site(page, true), { touch: true });
        await scenario("touch-home", 390, 844, touchHome, {
            touch: true, motion: "no-preference", userAgent: devices["Pixel 5"].userAgent,
        });
        await scenario("website-demo-fallback", 375, 760, demoFallback, { touch: true });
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
