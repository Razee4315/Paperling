/**
 * DEV-ONLY in-memory Tauri backend for browser testing (`?fakefs=1`).
 *
 * Browser mode has no Rust, so every open/save/tab/conflict flow — the flows
 * users touch 90% of the time — was untestable outside a Test Build. This shim
 * installs a fake `window.__TAURI_INTERNALS__` that answers the app's commands
 * (read_file, save_file, get_file_info, list_directory_files, search_files, …)
 * from a small virtual disk persisted in localStorage (so a reload behaves like
 * an app restart), plus the dialog/event/window plugin calls.
 *
 * Loaded from main.tsx behind `import.meta.env.DEV`, so production bundles
 * never contain it. Test hooks live on `window.__fakefs`:
 *   __fakefs.write(path, text, enc?, options?)
 *       External edits advance mtime by default and keep the current encoding
 *       when omitted. Set options.preserveMtime to simulate a coarse clock.
 *   __fakefs.read(path)              what's on "disk"
 *   __fakefs.encodingOf(path)        the encoding it is stored in
 *   __fakefs.nextOpen = [paths]      answer for the next Open dialog
 *   __fakefs.nextSave = path         answer for the next Save dialog
 *   __fakefs.nextAsk = true|false    answer for the next ask()/confirm()
 *   __fakefs.emit(event, payload)    fire a backend event (drag-drop, …)
 *   __fakefs.openFromOs(...paths)    double-click files in the file manager
 *   __fakefs.failSave = text | null  make every save fail with this message
 *   __fakefs.updateFails = true      make the next update installation fail
 *   __fakefs.reset()                 restore the seed disk
 *
 * `?update=1` announces an update four seconds after the start (`?update=portable`
 * as the portable copy sees it), `?store=1` is a copy installed by an app store,
 * which never looks for one, `?cli=path` launches with a file (repeatable).
 */

import { searchBuffer } from "../utils/folderSearch";
import { loadBufferBackups, saveBufferBackups } from "../utils/bufferBackup";
import { setReopenSession, setSession } from "../utils/persistence";
import { isDocumentPath as isNote } from "../utils/documentPaths";

type Disk = Record<string, { content: string; modified: number; encoding?: string }>;
const KEY = "paperling.fakefs.v1";
const ROOT = "C:\\Notes";

const SEED: Record<string, string> = {
    [`${ROOT}\\Welcome.md`]: [
        "---",
        "title: Welcome",
        "tags: [demo]",
        "---",
        "",
        "# Welcome to the notes folder",
        "",
        "This is a **fake disk** used for browser testing. Link to [[Ideas]] or [[Journal#Monday]].",
        "",
        "## Lists",
        "",
        "- first item",
        "- second item",
        "  - nested",
        "- [ ] a task",
        "- [x] done task",
        "",
        "1. one",
        "2. two",
        "",
        "## Code",
        "",
        "```ts",
        "const answer: number = 42;",
        "console.log(answer);",
        "```",
        "",
        "## Table",
        "",
        "| Name | Value |",
        "| ---- | ----- |",
        "| a    | 1     |",
        "| b    | 2     |",
        "",
        "> [!tip] Callout",
        "> Callouts render as boxes.",
        "",
        "Inline math $E = mc^2$ and a [link](https://example.com).",
        "",
    ].join("\n"),
    [`${ROOT}\\Ideas.md`]: "# Ideas\n\n- Build a better markdown app\n- Back to [[Welcome]]\n",
    [`${ROOT}\\Journal.md`]: "# Journal\n\n## Monday\n\nWrote code.\n\n## Tuesday\n\nWrote more code.\n",
    [`${ROOT}\\Projects\\Roadmap.md`]: "# Roadmap\n\n1. Ship\n2. Iterate\n",
    [`${ROOT}\\notes.txt`]: "plain text note\nsecond line\n",
};

function load(): Disk {
    try {
        const raw = localStorage.getItem(KEY);
        if (raw) return JSON.parse(raw) as Disk;
    } catch { /* fall through to seed */ }
    return seed();
}
function seed(): Disk {
    const d: Disk = {};
    const now = Date.now();
    for (const [p, c] of Object.entries(SEED)) d[p] = { content: c, modified: now - 60_000 };
    return d;
}
let disk: Disk = load();
function persist() {
    try { localStorage.setItem(KEY, JSON.stringify(disk)); } catch { /* quota */ }
}

const norm = (p: string) => p.replace(/\//g, "\\");
const baseName = (p: string) => norm(p).split("\\").pop() ?? p;
const dirName = (p: string) => { const n = norm(p); return n.slice(0, n.lastIndexOf("\\")); };
function byteLength({ content, encoding }: Disk[string]) {
    switch (encoding) {
        case "utf-16le":
        case "utf-16be": return content.length * 2 + 2;
        case "windows-1252": return content.length;
        default: return new TextEncoder().encode(content).byteLength + (encoding === "utf-8-bom" ? 3 : 0);
    }
}
// Disk revisions track content even when the timestamp and size stay
// unchanged. This synchronous fingerprint keeps the fake check and write
// together. Only the native backend computes a digest of the encoded bytes.
function revision({ content, encoding = "utf-8" }: Disk[string]): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < content.length; i++) {
        hash = Math.imul(hash ^ content.charCodeAt(i), 0x01000193);
    }
    return `fake-${encoding}-${content.length}-${(hash >>> 0).toString(16)}`;
}
const find = (p: string) => {
    const k = Object.keys(disk).find((x) => x.toLowerCase() === norm(p).toLowerCase());
    return k;
};
function dirs(): Set<string> {
    const s = new Set<string>([ROOT]);
    for (const p of Object.keys(disk)) {
        let d = dirName(p);
        while (d.length >= ROOT.length) { s.add(d); d = dirName(d); }
    }
    for (const d of extraDirs) s.add(d);
    return s;
}
const extraDirs = new Set<string>();

function err(msg: string): never {
    throw msg;
}

const WINDOWS_1252_EXTRAS = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
const isWindows1252 = (char: string) => char.codePointAt(0)! < 0x100 || WINDOWS_1252_EXTRAS.includes(char);

const callbacks = new Map<number, (v: unknown) => void>();
let nextCb = 1;
const listeners = new Map<string, Set<number>>();

interface Hooks {
    nextOpen: string[] | string | null;
    nextSave: string | null | Promise<string | null>;
    holdStat?: Promise<void>;
    holdSaveReceipt?: Promise<void>;
    observeSaveRevision?: (path: string, expected: string | undefined) => void;
    holdDestroy?: Promise<void>;
    captureExport?: (path: string, bytes: Uint8Array) => void;
    nextAsk: boolean | null;
    latencyMs: number;
    log: { cmd: string; args: unknown }[];
    write(path: string, text: string, encoding?: string, options?: { preserveMtime?: boolean }): void;
    read(path: string): string | undefined;
    encodingOf(path: string): string | undefined;
    emit(event: string, payload: unknown): void;
    openFromOs(...paths: string[]): void;
    failSave: string | null;
    updateFails: boolean;
    reset(): void;
}

function searchIn(query: string, caseSensitive: boolean, wholeWord: boolean, directory: string) {
    const out: { path: string; name: string; matches: { line: number; text: string }[];
        match_count: number; revision: string; truncated: boolean }[] = [];
    if (!query.trim()) return [];
    const prefix = norm(directory).replace(/\\+$/, "").toLowerCase() + "\\";
    let scanned = 0;
    for (const [p, f] of Object.entries(disk)) {
        if (!norm(p).toLowerCase().startsWith(prefix) || !isNote(p)) continue;
        const name = norm(p).slice(prefix.length).replace(/\\/g, "/");
        if (name.split("/").some((s) => s.startsWith(".") || s === "node_modules" || s === "target")) continue;
        if (++scanned > 5000 || out.length >= 300) break;
        if (byteLength(f) > 5 * 1024 * 1024) continue;
        const { matches, match_count, truncated } = searchBuffer(f.content.replace(/\r\n?/g, "\n"), query, caseSensitive, wholeWord);
        if (matches.length) out.push({ path: p, name, matches, match_count, revision: revision(f), truncated });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

let aiFixture = "prose";
const aiRequests = new Map<number, AbortController>();
const RESTORE_RACE_KEY = "paperling.fakefs.restore-race.v1";
let heldRestorePath = localStorage.getItem(RESTORE_RACE_KEY);
let releaseRestore: (() => void) | null = null;
let restoreStatus: HTMLElement | null = null;

async function handle(cmd: string, a: Record<string, any>): Promise<unknown> {
    switch (cmd) {
        case "ai_cancel": aiRequests.get(a.id)?.abort(); return null;
        case "ai_request": {
            const fixture = aiFixture;
            const ctrl = new AbortController();
            aiRequests.set(a.id, ctrl);
            const body = JSON.parse(a.body);
            const request = body.messages.at(-1)?.content ?? "";
            const original = request.match(/<document>\n([\s\S]*?)\n<\/document>/)?.[1];
            const reply = fixture === "edit" && original
                ? `<<<<<<< SEARCH\n${original}\n=======\n${original}\n\nImproved by the browser AI fixture.\n>>>>>>> REPLACE`
                : "# Fixture reply\n\nA streamed response for the browser test.";
            a.channel.onmessage({ type: "status", status: 200 });
            try {
                if (fixture === "error") throw "Fixture endpoint unavailable.";
                if (fixture === "empty") { a.channel.onmessage({ type: "done" }); return null; }
                let first = true;
                for (const delta of reply.match(/.{1,12}/gs) ?? []) {
                    if (ctrl.signal.aborted) throw "cancelled";
                    a.channel.onmessage({ type: "chunk", data: `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n` });
                    // Mirror native task abortion even while no token arrives.
                    await new Promise<void>((resolve, reject) => {
                        const aborted = () => { clearTimeout(timer); ctrl.signal.removeEventListener("abort", aborted); reject("cancelled"); };
                        const timer = setTimeout(() => { ctrl.signal.removeEventListener("abort", aborted); resolve(); }, fixture === "pause-65s" && first ? 65_000 : fixture === "slow" ? 800 : 30);
                        ctrl.signal.addEventListener("abort", aborted, { once: true });
                        if (ctrl.signal.aborted) aborted();
                    });
                    first = false;
                    if (fixture === "partial-error") throw "Fixture connection failed after a token.";
                }
                if (ctrl.signal.aborted) throw "cancelled";
                a.channel.onmessage({ type: "chunk", data: "data: [DONE]\n\n" });
                a.channel.onmessage({ type: "done" });
                return null;
            } finally { aiRequests.delete(a.id); }
        }
        // The mobile shell asks native storage for its notes root. Mirror it
        // here so responsive verification uses the same seeded disk as desktop.
        case "get_notes_dir": return { path: ROOT };
        case "read_file": {
            if (heldRestorePath && norm(a.path).toLowerCase() === norm(heldRestorePath).toLowerCase()) {
                heldRestorePath = null;
                localStorage.removeItem(RESTORE_RACE_KEY);
                if (restoreStatus) restoreStatus.textContent = "Background restore read is waiting.";
                await new Promise<void>((resolve) => { releaseRestore = resolve; });
                if (restoreStatus) restoreStatus.textContent = "Background restore read released.";
            }
            const k = find(a.path) ?? err(`File not found: ${a.path}`);
            const f = disk[k];
            if (a.stylesheetRoot && (!k.toLowerCase().startsWith(norm(a.stylesheetRoot).replace(/\\+$/, "").toLowerCase() + "\\")
                || !/\.css$/i.test(k) || k.split("\\").includes("..") || byteLength(f) > 1024 * 1024)) {
                err("Stylesheet outside the document folder or too large");
            }
            return { path: k, name: baseName(k), content: f.content, size: byteLength(f), line_count: f.content.split("\n").length,
                modified: f.modified, revision: revision(f), encoding: f.encoding ?? "utf-8" };
        }
        case "save_file": {
            if (hooks.failSave) err(hooks.failSave);
            const k = find(a.path) ?? norm(a.path);
            hooks.observeSaveRevision?.(k, a.expectedRevision);
            if (a.createOnly && disk[k]) err(`File already exists: ${k}`);
            if (!a.createOnly && !a.expectedRevision) err(`File changed: ${k}`);
            if (a.expectedRevision && (!disk[k] || revision(disk[k]) !== a.expectedRevision)) err(`File changed: ${k}`);
            // Same refusal as save_file: unknown encoding keeps the file's own.
            const encoding = a.encoding ?? disk[k]?.encoding ?? "utf-8";
            const unmappable = encoding === "windows-1252" ? [...a.content].find((c) => !isWindows1252(c)) : undefined;
            if (unmappable) err(`Unrepresentable text: windows-1252 cannot store U+${unmappable.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`);
            const modified = Math.max(Date.now(), (disk[k]?.modified ?? 0) + 1);
            disk[k] = { content: a.content, modified, encoding };
            persist();
            const receipt = { modified, revision: revision(disk[k]), encoding };
            const wait = hooks.holdSaveReceipt;
            hooks.holdSaveReceipt = undefined;
            if (wait) await wait;
            return receipt;
        }
        case "get_file_info": {
            if (hooks.holdStat) await hooks.holdStat;
            const k = find(a.path);
            if (!k) {
                if (dirs().has(norm(a.path))) return { path: norm(a.path), name: baseName(a.path), size: 0, modified: 0, is_dir: true };
                err(`File not found: ${a.path}`);
            }
            return { path: k, name: baseName(k), size: byteLength(disk[k]), modified: disk[k].modified, is_dir: false, revision: a.withRevision ? revision(disk[k]) : undefined };
        }
        case "list_directory_files": {
            const d = norm(a.directory);
            if (!dirs().has(d)) err(`File not found: ${d}`);
            const entries: { name: string; path: string; is_dir: boolean }[] = [];
            for (const sub of dirs()) if (dirName(sub) === d && sub !== d && !baseName(sub).startsWith(".")) entries.push({ name: baseName(sub), path: sub, is_dir: true });
            for (const p of Object.keys(disk)) if (dirName(p) === d && isNote(p) && !baseName(p).startsWith(".")) entries.push({ name: baseName(p), path: p, is_dir: false });
            return entries.sort((x, y) => Number(y.is_dir) - Number(x.is_dir) || x.name.toLowerCase().localeCompare(y.name.toLowerCase()));
        }
        case "list_workspace_notes": {
            const d = norm(a.root).replace(/\\+$/, "");
            if (!dirs().has(d)) err(`File not found: ${d}`);
            const prefix = `${d}\\`.toLowerCase();
            const entries: { name: string; path: string; is_dir: boolean }[] = [];
            for (const p of Object.keys(disk)) {
                if (!isNote(p)) continue;
                const np = norm(p);
                if (!np.toLowerCase().startsWith(prefix)) continue;
                const rel = np.slice(prefix.length).replace(/\\/g, "/");
                if (rel.split("/").some((seg) => seg.startsWith(".") || seg === "node_modules" || seg === "target")) continue;
                entries.push({ name: rel, path: p, is_dir: false });
            }
            entries.sort((x, y) => x.name.toLowerCase().localeCompare(y.name.toLowerCase()));
            return a.includeCoverage ? { files: entries, partial: false } : entries;
        }
        case "create_folder": {
            const p = `${norm(a.parent)}\\${a.name}`;
            extraDirs.add(p);
            return p;
        }
        case "rename_path": {
            const k = find(a.path) ?? err("Not found");
            const np = `${dirName(k)}\\${a.newName}`;
            if (find(np)) err("A file with that name already exists");
            disk[np] = disk[k];
            delete disk[k];
            persist();
            return np;
        }
        case "trash_path": {
            const k = find(a.path) ?? err("Not found");
            const base = `${dirName(k)}\\.trash\\${baseName(k)}`;
            let np = base;
            for (let n = 1; find(np); n++) np = `${base} (${n})`;
            disk[np] = disk[k];
            delete disk[k];
            persist();
            return np;
        }
        case "restore_path": {
            const k = find(a.trashed) ?? err(`File not found: ${a.trashed}`);
            if (find(a.original)) err(`Failed to write file: "${baseName(a.original)}" already exists`);
            disk[norm(a.original)] = disk[k];
            delete disk[k];
            persist();
            return null;
        }
        case "validate_search_paths": {
            const prefix = norm(a.directory).replace(/\\+$/, "").toLowerCase() + "\\";
            return a.paths.slice(0, 5000).filter((path: string) => {
                const p = find(path);
                if (!p || !isNote(p) || !norm(p).toLowerCase().startsWith(prefix)) return false;
                const relative = norm(p).slice(prefix.length).split("\\");
                return !relative.some((segment) => segment.startsWith(".") || segment === "node_modules" || segment === "target")
                    && byteLength(disk[p]) <= (a.forUndo ? 50 : 5) * 1024 * 1024;
            });
        }
        case "search_files": {
            const files = searchIn(a.query, !!a.caseSensitive, !!a.wholeWord, a.directory);
            return a.includeCoverage ? { files, partial: false } : files;
        }
        case "find_backlinks": {
            const stem = baseName(a.targetFile).replace(/\.(md|markdown)$/i, "");
            return searchIn(`[[${stem}`, false, false, a.directory).filter((r) => norm(r.path) !== norm(a.targetFile));
        }
        case "get_cli_file":
            return osFiles.shift() ?? null;
        case "get_incoming_file":
            return null;
        case "get_ai_key":
            return "";
        case "set_ai_key":
            return null;
        case "read_image_file":
            err("Images are not available in the fake backend");
            break;
        case "write_export_file":
            hooks.captureExport?.(a.path, Uint8Array.from(a.data));
            return null;
        // ---- plugins ----
        case "plugin:window|close":
            hooks.emit("tauri://close-requested", null);
            return null;
        case "plugin:window|destroy": {
            // The browser remains open. Simulate a native refusal so the
            // app resumes recovery and editing instead of claiming success.
            const wait = hooks.holdDestroy;
            hooks.holdDestroy = undefined;
            if (wait) await wait;
            return err("Browser fixture cannot destroy a native window");
        }
        case "plugin:event|listen": {
            const set = listeners.get(a.event) ?? new Set<number>();
            set.add(a.handler);
            listeners.set(a.event, set);
            return a.handler;
        }
        case "plugin:event|unlisten":
            listeners.get(a.event)?.delete(a.eventId);
            return null;
        case "plugin:event|emit":
        case "plugin:event|emit_to":
            return null;
        case "plugin:dialog|open": {
            const next = hooks.nextOpen;
            hooks.nextOpen = null;
            if (next != null) return next;
            const typed = window.prompt("[fakefs] Open which file?", `${ROOT}\\Welcome.md`);
            if (!typed) return null;
            return a.options?.multiple ? [typed] : typed;
        }
        case "plugin:dialog|save": {
            const next = hooks.nextSave;
            hooks.nextSave = null;
            if (next != null) return next;
            const typed = window.prompt("[fakefs] Save as?", `${ROOT}\\${a.options?.defaultPath ?? "Untitled.md"}`);
            return typed || null;
        }
        case "plugin:dialog|message": {
            const next = hooks.nextAsk;
            hooks.nextAsk = null;
            const yes = next ?? window.confirm(`[fakefs] ${a.message}`);
            const b = a.buttons;
            if (b && typeof b === "object" && "OkCancelCustom" in b) return yes ? b.OkCancelCustom[0] : b.OkCancelCustom[1];
            if (b === "OkCancel") return yes ? "Ok" : "Cancel";
            return yes ? "Yes" : "No";
        }
        default:
            if (cmd.startsWith("plugin:window|") || cmd.startsWith("plugin:webview|")) {
                if (cmd.endsWith("is_fullscreen") || cmd.endsWith("is_maximized")) return false;
                return null;
            }
            if (cmd === "plugin:updater|check") {
                return updateFixture ? { rid: 1, currentVersion: "1.4.0", version: "9.9.9", body: "### Added\n- A browser test update", rawJson: {} } : null;
            }
            if (cmd === "plugin:updater|download") {
                a.onEvent.onmessage({ event: "Started", data: { contentLength: 100 } });
                a.onEvent.onmessage({ event: "Progress", data: { chunkLength: 60 } });
                await new Promise((r) => setTimeout(r, 1200));
                a.onEvent.onmessage({ event: "Finished" });
                return 2;
            }
            if (cmd === "plugin:updater|install") {
                if (hooks.updateFails) err("The installer could not be started");
                return null;
            }
            if (cmd.startsWith("plugin:updater|") || cmd.startsWith("plugin:process|")) return null;
            if (cmd === "is_store_install") return new URLSearchParams(location.search).get("store") === "1";
            if (cmd === "plugin:app|bundle_type") return updateFixture === "portable" ? null : "nsis";
            if (cmd.startsWith("plugin:opener|")) return null;
            err(`[fakefs] unhandled command ${cmd}`);
    }
}

const osFiles = new URLSearchParams(location.search).getAll("cli");
const updateFixture = new URLSearchParams(location.search).get("update");

const hooks: Hooks = {
    failSave: null,
    updateFails: false,
    openFromOs(...paths) {
        osFiles.push(...paths);
        this.emit("file-open-from-cli", null);
    },
    nextOpen: null,
    nextSave: null,
    nextAsk: null,
    latencyMs: 5,
    log: [],
    write(path, text, encoding, options) {
        const k = find(path) ?? norm(path);
        const previous = disk[k];
        const modified = options?.preserveMtime && previous
            ? previous.modified
            : Math.max(Date.now(), (previous?.modified ?? 0) + 1);
        disk[k] = { content: text, modified, encoding: encoding ?? previous?.encoding };
        persist();
    },
    read(path) {
        const k = find(path);
        return k ? disk[k].content : undefined;
    },
    encodingOf(path) {
        const k = find(path);
        return k ? disk[k].encoding ?? "utf-8" : undefined;
    },
    emit(event, payload) {
        for (const id of listeners.get(event) ?? []) callbacks.get(id)?.({ event, id, payload });
    },
    reset() {
        disk = seed();
        persist();
    },
};

export function installFakeTauri(): void {
    const w = window as unknown as Record<string, unknown>;
    // `&raf=1`: an agent-driven browser pane that isn't being painted never
    // runs requestAnimationFrame callbacks, which stalls every rAF-deferred
    // flow (tab-switch caret restore, goto-line, CodeMirror measuring). A
    // timer-backed rAF keeps those flows observable while testing.
    if (/[?&]raf=1(&|$)/.test(window.location.search)) {
        window.requestAnimationFrame = (cb: FrameRequestCallback) =>
            window.setTimeout(() => cb(performance.now()), 16) as unknown as number;
        window.cancelAnimationFrame = (id: number) => window.clearTimeout(id);
    }
    w.__fakefs = hooks;
    // Optional visible fixture controls avoid prompt() (unsupported in the
    // in-app browser). They only affect this virtual disk, never native files.
    if (new URLSearchParams(location.search).get("fixtures") === "1") {
        const panel = document.createElement("details");
        panel.style.cssText = "position:fixed;bottom:35px;left:8px;z-index:150;background:#222;color:white;padding:8px;font:12px sans-serif;max-width:320px";
        panel.innerHTML = '<summary>Browser test fixtures</summary><label>Next dialog path <input aria-label="Fixture dialog path"></label><button>Use path</button><button>Drop folder</button>';
        const input = panel.querySelector("input")!;
        input.value = `${ROOT}\\Welcome.md`;
        const [use, drop] = panel.querySelectorAll("button");
        use.onclick = () => { hooks.nextOpen = input.value; hooks.nextSave = input.value; };
        drop.onclick = () => hooks.emit("tauri://drag-drop", { paths: [input.value] });
        const label = document.createElement("label");
        label.textContent = "AI fixture ";
        const select = document.createElement("select");
        select.setAttribute("aria-label", "AI fixture response");
        for (const value of ["prose", "edit", "slow", "partial-error", "error", "empty", "pause-65s"]) {
            const option = document.createElement("option");
            option.value = value; option.textContent = value; select.append(option);
        }
        select.onchange = () => { aiFixture = select.value; };
        label.append(select); panel.append(label);
        // Visible, deterministic controls exercise launch races without letting
        // browser automation mutate hidden state. Existing dirty notes survive.
        const prepare = document.createElement("button");
        prepare.textContent = "Prepare restore race and reload";
        prepare.onclick = () => {
            const activePath = `${ROOT}\\Recovery-active.md`, backgroundPath = `${ROOT}\\Recovery-background.md`;
            const original = "# Disk background\n\nOriginal saved text.\n";
            hooks.write(activePath, "# Recovery active\n\nSafe first note.\n");
            hooks.write(backgroundPath, original);
            saveBufferBackups([...loadBufferBackups().filter((b) => b.filePath !== backgroundPath), {
                filePath: backgroundPath, fileName: "Recovery-background.md", originalContent: original,
                content: "# Recovered background\n\nDraft before crash.\n",
            }]);
            setReopenSession(true);
            setSession({ tabs: [{ path: activePath }, { path: backgroundPath }], activeIndex: 0 });
            localStorage.setItem(RESTORE_RACE_KEY, backgroundPath);
            location.reload();
        };
        const release = document.createElement("button");
        release.textContent = "Release background restore";
        release.onclick = () => { releaseRestore?.(); releaseRestore = null; };
        const inspect = document.createElement("button");
        inspect.textContent = "Inspect recovery backups";
        const backups = document.createElement("textarea");
        backups.setAttribute("aria-label", "Fixture recovery backups"); backups.readOnly = true;
        inspect.onclick = () => { backups.value = JSON.stringify(loadBufferBackups(), null, 2); };
        restoreStatus = document.createElement("span");
        restoreStatus.setAttribute("role", "status");
        panel.append(prepare, release, inspect, restoreStatus, backups);
        document.body.append(panel);
    }
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener(event: string, id: number) { listeners.get(event)?.delete(id); },
    };
    w.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
        transformCallback(cb: (v: unknown) => void, once = false) {
            const id = nextCb++;
            callbacks.set(id, (v) => { if (once) callbacks.delete(id); cb(v); });
            return id;
        },
        unregisterCallback(id: number) { callbacks.delete(id); },
        convertFileSrc(p: string) { return p; },
        async invoke(cmd: string, args: Record<string, unknown> = {}) {
            // Keep only operational metadata. AI messages, keys, note bodies,
            // search terms and exports must never enter the debug log.
            const metadata = Object.fromEntries(Object.entries(args).filter(([key]) =>
                ["path", "directory", "root", "id", "encoding", "createOnly", "event"].includes(key)));
            hooks.log.push({ cmd, args: metadata });
            if (hooks.log.length > 200) hooks.log.shift();
            await new Promise((r) => setTimeout(r, hooks.latencyMs));
            return handle(cmd, args as Record<string, any>);
        },
    };
    // Development probes only. For an external open, use __fakefs.openFromOs
    // and wait for the active tab. Never queue a dialog behind a synthetic key.
    w.__t = {
        view: () => (document.querySelector(".cm-content") as unknown as { cmTile?: { view: unknown } } | null)?.cmTile?.view,
        tabs: () =>
            [...document.querySelectorAll("[data-tab-select]")].map(
                (t) => (t.getAttribute("aria-current") === "page" ? "*" : "") + t.getAttribute("aria-label"),
            ),
        status: () => (document.querySelector("footer") as HTMLElement | null)?.innerText.replace(/\n/g, " | "),
        pos() {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const v = (w.__t as any).view();
            if (!v) return null;
            const h = v.state.selection.main.head;
            const l = v.state.doc.lineAt(h);
            return { line: l.number, col: h - l.from + 1, scroll: Math.round(v.scrollDOM.scrollTop) };
        },
        mode(m: "code" | "preview" | "split") {
            const label = { code: "Edit mode", preview: "Reader mode", split: "Split view" }[m];
            (document.querySelector(`[aria-label="${label}"]`) as HTMLElement | null)?.click();
        },
    };
    console.info("[fakefs] fake Tauri backend installed — disk root", ROOT);
}
