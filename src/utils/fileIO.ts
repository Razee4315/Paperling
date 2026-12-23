import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { errMessage } from "./errors";
import { pathKey } from "./tabsModel";
import { fileHistory } from "./fileHistory";
import { IS_MOBILE } from "./platform";
import { isAndroidCachePath, syncToSource, syncToSourceAvailable } from "./nativePicker";
import { t } from "../i18n";
import { ReadyMadeError } from "./fileErrors";

/**
 * Text-file I/O for documents, layered on the Rust read_file / save_file
 * commands. Every read and write of a USER DOCUMENT goes through here so
 * encoding details are handled in one place.
 *
 * UTF-8 BOM (ENC-01): Notepad, older Office tools and many Windows exporters
 * start files with U+FEFF. Rust's read_to_string keeps it, so the editor got
 * an invisible first character: frontmatter (`^---`) stopped being
 * recognised and rendered as an <hr> plus a giant setext heading, and a
 * leading `# Title` was no longer a heading. The BOM is stripped on read and
 * remembered per path, then restored on save, so the file round-trips
 * byte-identically and a BOM file never looks "changed" to other tools.
 *
 * Other encodings (ENC-02/03): read_file decodes UTF-16 and legacy files and
 * reports how the file is stored. That is remembered per path here and handed
 * back on every save, so editing a file never changes its encoding behind the
 * user's back. ENC-04 covers the text an encoding cannot hold.
 */

const BOM = "﻿";
const MAX_TRACKED_PATHS = 500;
const bomPaths = new Set<string>();

/** How a document is stored. Keep in step with TextEncoding in text_encoding.rs. */
export type FileEncoding = "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "windows-1252";

const ENCODING_NAMES: Record<FileEncoding, string> = {
    "utf-8": "UTF-8",
    "utf-8-bom": "UTF-8 BOM",
    "utf-16le": "UTF-16 LE",
    "utf-16be": "UTF-16 BE",
    "windows-1252": "Windows-1252",
};

const encodings = new Map<string, FileEncoding>();
const encodingListeners = new Set<() => void>();

function notifyEncodingChange(): void {
    for (const listener of encodingListeners) listener();
}

function rememberEncoding(key: string, encoding: FileEncoding | undefined): void {
    if (encodings.get(key) === encoding) return;
    if (encoding) {
        encodings.delete(key);
        encodings.set(key, encoding);
        while (encodings.size > MAX_TRACKED_PATHS) {
            const oldest = encodings.keys().next().value;
            if (oldest !== undefined) encodings.delete(oldest);
            else break;
        }
    } else {
        encodings.delete(key);
    }
    notifyEncodingChange();
}

function trackBom(key: string, hasBom: boolean): void {
    bomPaths.delete(key);
    if (!hasBom) return;
    bomPaths.add(key);
    while (bomPaths.size > MAX_TRACKED_PATHS) {
        const oldest = bomPaths.values().next().value;
        if (oldest !== undefined) bomPaths.delete(oldest);
        else break;
    }
}

/** Run `listener` whenever a remembered encoding changes. ENC-05. */
export function subscribeEncodings(listener: () => void): () => void {
    encodingListeners.add(listener);
    return () => {
        encodingListeners.delete(listener);
    };
}

/** The status bar's name for `path`'s encoding; null for plain UTF-8. ENC-05. */
export function encodingLabel(path: string | null): string | null {
    const encoding = path ? encodings.get(pathKey(path)) : undefined;
    return encoding && encoding !== "utf-8" ? ENCODING_NAMES[encoding] : null;
}

/**
 * Keep remembered encodings with their files when a file or a whole folder is
 * renamed; a null `newPath` (moved to the trash) forgets them. ENC-03.
 */
export function retargetEncodings(oldPath: string, newPath: string | null): void {
    const oldKey = pathKey(oldPath);
    const newKey = newPath === null ? null : pathKey(newPath);
    let changed = false;
    for (const [key, encoding] of [...encodings]) {
        if (key !== oldKey && !key.startsWith(`${oldKey}/`)) continue;
        encodings.delete(key);
        if (newKey !== null) encodings.set(newKey + key.slice(oldKey.length), encoding);
        changed = true;
    }
    for (const key of [...bomPaths]) {
        if (key !== oldKey && !key.startsWith(`${oldKey}/`)) continue;
        bomPaths.delete(key);
        if (newKey !== null) bomPaths.add(newKey + key.slice(oldKey.length));
    }
    if (changed) notifyEncodingChange();
}

/** Did the last read of `path` carry a BOM? (exported for tests) */
export function hadBom(path: string): boolean {
    return bomPaths.has(pathKey(path));
}

export interface ReadOptions {
    /** Record initial snapshot into local File History (disable for internal fallback probes). */
    recordHistory?: boolean;
}

/** Read a document, BOM stripped (and remembered for the save side). */
export async function readTextFile<T extends { content: string; path?: string; encoding?: FileEncoding }>(
    path: string,
    opts?: ReadOptions,
): Promise<T> {
    const recordHistory = opts?.recordHistory !== false;
    const data = await invoke<T>("read_file", { path });
    const key = pathKey(data?.path ?? path);
    if (data) rememberEncoding(key, data.encoding);
    if (data && typeof data.content === "string" && data.content.startsWith(BOM)) {
        trackBom(key, true);
        const stripped = data.content.slice(BOM.length);
        if (recordHistory) void fileHistory.record(path, stripped, "opened");
        return { ...data, content: stripped };
    }
    trackBom(pathKey(path), false);
    if (key !== pathKey(path)) trackBom(key, false);
    if (recordHistory && data && typeof data.content === "string") void fileHistory.record(path, data.content, "opened");
    return data;
}

/**
 * Our own writes, as seen by the external-change checks (EXT-08). Those checks
 * stat open files every 1.5 s (EXT-07). A stat that lands while one of our
 * saves is in flight sees the new mtime before the save path has recorded it,
 * so Paperling's own autosave was reported as a change "on disk": a false
 * conflict dialog on the active tab, and on a background tab an error toast
 * plus parked autosave. A check takes a token before its stat and drops the
 * result when the token has changed by the time the stat returns.
 *
 * The counter moves when a write starts and again when it ends, and every
 * caller records the returned mtime synchronously after its await, so by the
 * time a later check can run, the new mtime is already known.
 */
let writesInFlight = 0;
let writeEpoch = 0;

/** A token for "none of our writes is running"; null while one is. EXT-08. */
export function idleWriteToken(): number | null {
    return writesInFlight > 0 ? null : writeEpoch;
}

/**
 * Per document: the write that is running, and the mtime our last write left.
 * The pre-write check compares the disk with what a TAB last recorded, and a
 * tab only hears about a write once its reply is back. Ctrl+S while autosave
 * was still writing therefore saw autosave's new mtime and asked the user to
 * resolve a conflict with themselves; on a network drive that gap lasts
 * seconds. The check waits for the running write, and knows our own mtime when
 * it sees it. Writes to one document also queue here, so an older text can't
 * reach the disk after a newer one. EXT-17.
 *
 * Only a save of the open document itself counts as "ours". Save As over a file
 * that has unsaved edits in another tab, or undoing a folder-wide replace, also
 * writes through here, but that tab has never seen the new text: its next save
 * must still ask instead of silently putting the old text back.
 */
const runningWrites = new Map<string, Promise<number>>();
const ownMtimes = new Map<string, number>();

function rememberOwnMtime(key: string, mtime: number): void {
    ownMtimes.delete(key);
    ownMtimes.set(key, mtime);
    if (ownMtimes.size > MAX_TRACKED_PATHS) {
        const oldest = ownMtimes.keys().next().value;
        if (oldest !== undefined) ownMtimes.delete(oldest);
    }
}

/**
 * Stat a document before writing it. `ours` is true when the file on disk is
 * exactly what Paperling last wrote, so nothing external can be lost. Rejects
 * like get_file_info when the file can't be statted. EXT-17.
 */
export async function statBeforeWrite(path: string): Promise<{ modified: number; ours: boolean }> {
    const key = pathKey(path);
    for (;;) {
        await runningWrites.get(key)?.catch(() => {});
        const info = await invoke<{ modified: number }>("get_file_info", { path });
        // A write that started during the stat may have been seen half-done.
        if (runningWrites.has(key)) continue;
        const modified = info?.modified ?? 0;
        return { modified, ours: modified > 0 && modified === ownMtimes.get(key) };
    }
}

async function writeDocument(
    args: { path: string; content: string; encoding?: FileEncoding },
    { skipExternalSync = false, openDocument = false }: Pick<SaveOptions, "skipExternalSync" | "openDocument"> = {},
): Promise<number> {
    const key = pathKey(args.path);
    writesInFlight++;
    writeEpoch++;
    const run = performWrite(args, skipExternalSync, openDocument, runningWrites.get(key));
    runningWrites.set(key, run);
    try {
        return await run;
    } finally {
        if (runningWrites.get(key) === run) runningWrites.delete(key);
        writesInFlight--;
        writeEpoch++;
    }
}

async function performWrite(
    args: { path: string; content: string; encoding?: FileEncoding },
    skipExternalSync: boolean,
    openDocument: boolean,
    previous: Promise<number> | undefined,
): Promise<number> {
    // Only wait when there is something to wait for: a lone save starts at once.
    if (previous) await previous.catch(() => {});
    // ANDR-02 (#305): imported SAF / Open-With / Downloads notes edit a
    // cache copy because std::fs cannot write content:// URIs. Sync back to
    // the original URI BEFORE updating the cache copy so a write failure or
    // read-only source never clears isDirty or leaves cache ahead of disk.
    if (!skipExternalSync && (IS_MOBILE || syncToSourceAvailable()) && isAndroidCachePath(args.path)) {
        // Refused here (a letter its encoding can't hold, too large), the original
        // is still whole. It used to be emptied and rewritten first. ENC-05.
        const bytes = await invoke<number[] | null>("encode_document", args);
        const synced = await syncToSource(args.path, args.content, Array.isArray(bytes) ? bytes : null);
        if (!synced.ok) {
            if (!synced.error || synced.error === "not-available") throw new ReadyMadeError(t("fileError.writeBackUnavailable"));
            throw synced.readyMade ? new ReadyMadeError(synced.error) : new Error(synced.error);
        }
    }
    const mtime = await invoke<number>("save_file", args);
    if (openDocument) rememberOwnMtime(pathKey(args.path), mtime);
    else ownMtimes.delete(pathKey(args.path));
    return mtime;
}

export interface SaveOptions {
    /** A save nobody asked for (autosave): it must never open a dialog. */
    background?: boolean;
    /** Skip Android URI write-back when the native Downloads bridge already wrote the target. */
    skipExternalSync?: boolean;
    /** The open tab's own text goes to the tab's own file (Save, autosave). EXT-17. */
    openDocument?: boolean;
}

/** save_file's refusal; pinned by a Rust test. ENC-04. */
const UNREPRESENTABLE = /^Unrepresentable text: (\S+) cannot store U\+([0-9A-F]+)$/;

const diskMtime = (path: string): Promise<number | undefined> =>
    invoke<{ modified: number }>("get_file_info", { path }).then(
        (info) => info?.modified,
        () => undefined,
    );

/**
 * The document holds a character its file's encoding cannot store, and nothing
 * has been written. Converting is the user's call, so it is asked for here,
 * where every save path passes. ENC-04.
 *
 * Autosave only reports: a dialog appearing mid-sentence could be answered by
 * the next Enter or Space. The text stays safe and unsaved in the editor, and
 * the next deliberate save asks.
 *
 * The question can stay open for minutes, so the write counter is not held
 * while it is, and another program's write in that time cancels the save: the
 * conflict check ran before the dialog opened and cannot see it.
 */
async function convertToUtf8(path: string, content: string, refusal: RegExpExecArray, background: boolean, openDocument: boolean): Promise<number> {
    const name = path.replace(/\\/g, "/").split("/").pop() || path;
    const stored = ENCODING_NAMES[refusal[1] as FileEncoding] ?? refusal[1];
    const character = `"${String.fromCodePoint(parseInt(refusal[2], 16))}" (U+${refusal[2]})`;
    const problem = t("encoding.notSaved", { name, stored, character });
    if (background) throw new ReadyMadeError(t("encoding.saveYourself", { problem }), true);

    const seenMtime = await diskMtime(path);
    const convert = await ask(t("encoding.question", { name, stored, character }), {
        title: t("encoding.title"),
        kind: "warning",
        okLabel: t("encoding.convert"),
        cancelLabel: t("encoding.dontSave"),
    });
    if (!convert) throw new ReadyMadeError(t("encoding.refused", { problem }), true);
    if ((await diskMtime(path)) !== seenMtime) {
        throw new ReadyMadeError(t("encoding.changedWhileAsking", { name }), true);
    }
    const mtime = await writeDocument({ path, content, encoding: "utf-8" }, { openDocument });
    rememberEncoding(pathKey(path), "utf-8");
    return mtime;
}

/**
 * Save a document in the encoding it was read with, re-adding its BOM. Resolves
 * the new mtime. A path never read here sends no encoding: save_file then keeps
 * whatever the file on disk uses.
 */
export async function saveTextFile(
    path: string,
    content: string,
    { background = false, skipExternalSync = false, openDocument = false }: SaveOptions = {},
): Promise<number> {
    const out = hadBom(path) && !content.startsWith(BOM) ? BOM + content : content;
    const encoding = encodings.get(pathKey(path));
    let mtime: number;
    try {
        mtime = await writeDocument({ path, content: out, ...(encoding ? { encoding } : {}) }, { skipExternalSync, openDocument });
    } catch (error) {
        const refusal = UNREPRESENTABLE.exec(errMessage(error));
        if (!refusal) throw error;
        mtime = await convertToUtf8(path, out, refusal, background, openDocument);
    }
    // Only after a write landed: a refused attempt saved nothing to remember.
    void fileHistory.record(path, content, "saved");
    return mtime;
}
