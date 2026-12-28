import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { errMessage } from "./errors";
import { pathKey } from "./tabsModel";
import { isPathWithin } from "./documentPaths";
import { fileHistory } from "./fileHistory";
import { IS_MOBILE } from "./platform";
import { isAndroidCachePath, syncToSource, syncToSourceAvailable, updateOpenMirrors } from "./nativePicker";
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
// Only a read adopted by a tab (or its own successful write) establishes
// that tab's baseline. Watching the disk, searching and probing another
// version must not authorize overwriting it. EXT-25.
const openedRevisions = new Map<string, string>();
// ANDR-18. A provider can acknowledge a save that the local mirror failed
// to publish. Keep only digests and encoding, scoped to the open document.
const providerReceipts = new Map<string, { cache: string; provider: string; encoding?: FileEncoding }>();

// ANDR-22. The device accepted the write, but the local baseline is stale.
// Even an Undo to the old cache text is now an unsaved edit.
export class ProviderCacheError extends ReadyMadeError {
    constructor() {
        super(t("fileError.unverified"), true);
    }
}

export interface OpenedVersion {
    revision?: string;
    encoding?: FileEncoding;
    hadBom?: boolean;
}

export function adoptOpenedVersion(path: string, version: OpenedVersion, keepEncoding = false): void {
    const key = pathKey(path);
    // A new baseline invalidates stamps from a previous copy of this
    // document. A later restore can reuse exactly that old mtime. EXT-25.
    ownMtimes.delete(key);
    providerReceipts.delete(key);
    if (version.revision) openedRevisions.set(key, version.revision);
    else openedRevisions.delete(key);
    if (!keepEncoding) {
        rememberEncoding(key, version.encoding);
        trackBom(key, version.hadBom ?? version.encoding === "utf-8-bom");
    }
}

export function releaseClosedVersions(paths: readonly string[]): void {
    updateOpenMirrors(paths);
    const keep = new Set(paths.map(pathKey));
    for (const key of openedRevisions.keys()) if (!keep.has(key)) openedRevisions.delete(key);
    for (const key of providerReceipts.keys()) if (!keep.has(key)) providerReceipts.delete(key);
    trimClosedEntries(encodings);
    trimClosedEntries(bomPaths);
}

const encodingListeners = new Set<() => void>();

function notifyEncodingChange(): void {
    for (const listener of encodingListeners) listener();
}

// Never evict the original encoding or BOM of a live tab. A large
// restored session can legitimately be bigger than our lookup cache.
function trimClosedEntries(cache: Set<string> | Map<string, FileEncoding>): void {
    if (cache.size <= MAX_TRACKED_PATHS) return;
    for (const key of cache.keys()) {
        if (!openedRevisions.has(key)) cache.delete(key);
        if (cache.size <= MAX_TRACKED_PATHS) return;
    }
}

function rememberEncoding(key: string, encoding: FileEncoding | undefined): void {
    if (encodings.get(key) === encoding) return;
    if (encoding) {
        encodings.delete(key);
        encodings.set(key, encoding);
        trimClosedEntries(encodings);
    } else {
        encodings.delete(key);
    }
    notifyEncodingChange();
}

function trackBom(key: string, hasBom: boolean): void {
    bomPaths.delete(key);
    if (!hasBom) return;
    bomPaths.add(key);
    trimClosedEntries(bomPaths);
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
    // A name vacated by a deleted note may retain positive BOM/encoding
    // entries. Absence on the source is meaningful too. Clear the destination
    // subtree first, except for a case-only rename with the same path key.
    if (newKey !== null && newKey !== oldKey) {
        for (const table of [openedRevisions, ownMtimes, encodings, bomPaths, providerReceipts]) {
            for (const key of [...table.keys()]) {
                if (key !== newKey && !key.startsWith(`${newKey}/`)) continue;
                table.delete(key);
                if (table === encodings) changed = true;
            }
        }
    }
    // A receipt acknowledges a particular provider URI and mirror.
    // A moved path alone does not establish that identity.
    if (oldKey !== newKey) {
        for (const key of providerReceipts.keys()) {
            if (key === oldKey || key.startsWith(`${oldKey}/`)) providerReceipts.delete(key);
        }
    }
    for (const table of [openedRevisions, ownMtimes] as const) {
        for (const key of [...table.keys()]) {
            if (key !== oldKey && !key.startsWith(`${oldKey}/`)) continue;
            const mapped = newKey === null ? null : newKey + key.slice(oldKey.length);
            // Move each map without weakening its value type.
            if (mapped !== null) {
                if (table === ownMtimes) ownMtimes.set(mapped, ownMtimes.get(key)!);
                else openedRevisions.set(mapped, openedRevisions.get(key)!);
            }
            if (mapped !== key) table.delete(key);
        }
    }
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
    /** The tab will adopt the result separately, only if it is still current. */
    probe?: boolean;
}

/** Read a document, BOM stripped (and remembered for the save side). */
export async function readTextFile<T extends { content: string; path?: string; encoding?: FileEncoding }>(
    path: string,
    opts?: ReadOptions,
): Promise<T> {
    const recordHistory = opts?.recordHistory !== false;
    const data = await invoke<T>("read_file", { path });
    const key = pathKey(data?.path ?? path);
    if (!data || typeof data.content !== "string") throw new Error("Invalid file response");
    const hadBom = data.content.startsWith(BOM);
    const content = hadBom ? data.content.slice(BOM.length) : data.content;
    if (!opts?.probe && recordHistory && !openedRevisions.has(key)) {
        rememberEncoding(key, data.encoding);
        trackBom(key, hadBom);
    }
    if (recordHistory) void fileHistory.record(path, content, "opened");
    return hadBom ? { ...data, hadBom, content } : data;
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

const inspecting = new Map<string, { readers: number }>();

/**
 * Stat a document before writing it. `ours` is true when the file on disk is
 * exactly what Paperling last wrote, so nothing external can be lost. Rejects
 * like get_file_info when the file can't be statted. EXT-17.
 */
export async function statBeforeWrite(path: string): Promise<{ modified: number; ours: boolean }> {
    const key = pathKey(path);
    for (;;) {
        const writing = runningWrites.get(key);
        if (writing) {
            await writing.catch(() => {});
            continue;
        }
        // A write may start AND finish before the stat returns. Invalidate
        // all concurrent readers of this path, even for identical mtimes.
        const token = inspecting.get(key) ?? { readers: 0 };
        token.readers++;
        inspecting.set(key, token);
        try {
            const info = await invoke<{ modified: number }>("get_file_info", { path });
            if (token !== inspecting.get(key)) continue;
            const modified = info?.modified ?? 0;
            return { modified, ours: modified > 0 && modified === ownMtimes.get(key) };
        } finally {
            if (--token.readers === 0 && inspecting.get(key) === token) inspecting.delete(key);
        }
    }
}

type WriteArgs = {
    path: string;
    content: string;
    encoding?: FileEncoding;
    createOnly?: boolean;
    expectedRevision?: string;
};

type SaveReceipt = { modified: number; revision: string; encoding: FileEncoding };

async function writeDocument(
    args: WriteArgs,
    { skipExternalSync = false, openDocument = false, background = false, isCurrent, onSavedRevision }: SaveOptions = {},
    useTabEncoding = false,
): Promise<number> {
    const key = pathKey(args.path);
    writesInFlight++;
    writeEpoch++;
    inspecting.delete(key);
    const run = performWrite(args, skipExternalSync, openDocument, runningWrites.get(key), useTabEncoding, background, isCurrent, onSavedRevision);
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
    args: WriteArgs,
    skipExternalSync: boolean,
    openDocument: boolean,
    previous: Promise<number> | undefined,
    useTabEncoding: boolean,
    background: boolean,
    isCurrent?: () => boolean,
    onSavedRevision?: (revision: string) => void,
): Promise<number> {
    // Only wait when there is something to wait for: a lone save starts at once.
    if (previous) await previous.catch(() => {});
    if (isCurrent && !isCurrent()) throw new ReadyMadeError(t("toast.editedDuringSave"), true);
    const key = pathKey(args.path);
    // A previous write may have converted the document while we waited.
    // Decide encoding, BOM and revision together, after its receipt. A retry
    // explicitly converted by the user skips this step. ENC-06.
    if (useTabEncoding) {
        const encoding = encodings.get(key);
        if (encoding) args.encoding = encoding;
        if (hadBom(args.path) && !args.content.startsWith(BOM)) args.content = BOM + args.content;
    }
    if (openDocument && !args.createOnly && !args.expectedRevision) {
        const revision = openedRevisions.get(key);
        // Keep the first attempt's revision on this private request object.
        // A conversion retry may wait behind a newer write. SAVE-14.
        if (revision) args.expectedRevision = revision;
    }
    // ANDR-02 (#305): imported SAF / Open-With / Downloads notes edit a
    // cache copy because std::fs cannot write content:// URIs. Sync back to
    // the original URI BEFORE updating the cache copy so a write failure or
    // read-only source never clears isDirty or leaves cache ahead of disk.
    let providerWritten = false;
    if (!skipExternalSync && (IS_MOBILE || syncToSourceAvailable()) && isAndroidCachePath(args.path)) {
        if (args.createOnly) throw new ReadyMadeError(t("fileError.writeBackUnavailable"), true);
        const receipt = providerReceipts.get(key);
        if (receipt && (background || !openDocument || receipt.cache !== args.expectedRevision)) {
            throw new ReadyMadeError(t("fileError.unverified"), true);
        }
        // A verified provider write may have included an approved conversion.
        if (receipt?.encoding && useTabEncoding) args.encoding = receipt.encoding;
        const expected = receipt ? `${receipt.cache}:${receipt.provider}` : args.expectedRevision;
        // Refused here (a letter its encoding can't hold, too large), the original
        // is still whole. It used to be emptied and rewritten first. ENC-05.
        const bytes = await invoke<number[] | null>("encode_document", args);
        if (isCurrent && !isCurrent()) throw new ReadyMadeError(t("toast.editedDuringSave"), true);
        const synced = await syncToSource(args.path, args.content, Array.isArray(bytes) ? bytes : null, expected);
        if (!synced.ok) {
            if (!synced.error || synced.error === "not-available") throw new ReadyMadeError(t("fileError.writeBackUnavailable"), true);
            throw synced.readyMade ? new ReadyMadeError(synced.error, true) : new Error(synced.error);
        }
        providerWritten = true;
        if (openDocument && args.expectedRevision && synced.revision) {
            providerReceipts.set(key, { cache: args.expectedRevision, provider: synced.revision, encoding: args.encoding });
        }
    }
    // Test doubles and older native shells return just the stamp.
    let result: SaveReceipt | number;
    try {
        result = await invoke<SaveReceipt | number>("save_file", args);
    } catch (error) {
        // The provider may already hold the new bytes. Never autosave
        // blindly or describe a stale cache as the authoritative original.
        // An explicit retry checks the provider digest and can just publish
        // the cache when the provider already matches.
        if (providerWritten) throw new ProviderCacheError();
        throw error;
    }
    if (providerWritten) providerReceipts.delete(key);
    const mtime = typeof result === "number" ? result : result.modified;
    if (openDocument) {
        if (typeof result !== "number") adoptOpenedVersion(args.path, result);
        rememberOwnMtime(key, mtime);
    } else ownMtimes.delete(key);
    if (typeof result !== "number" && result.revision) onSavedRevision?.(result.revision);
    return mtime;
}

export interface SaveOptions {
    /** A save nobody asked for (autosave): it must never open a dialog. */
    background?: boolean;
    /** Skip Android URI write-back when the native Downloads bridge already wrote the target. */
    skipExternalSync?: boolean;
    /** The open tab's own text goes to the tab's own file (Save, autosave). EXT-17. */
    openDocument?: boolean;
    /** Never replace an existing file, even if it appeared during the save. */
    createOnly?: boolean;
    /** Exact bytes the user reviewed before approving this write. */
    expectedRevision?: string;
    /** Save As may target a path whose previously remembered encoding is stale. */
    newTarget?: boolean;
    /** Revalidate the originating buffer after time in the queue and any encoding prompt. */
    isCurrent?: () => boolean;
    /** Raw bytes actually published, including any approved conversion, for guarded Undo. */
    onSavedRevision?: (revision: string) => void;
}

export function checkExportTarget(path: string): void {
    if (openedRevisions.has(pathKey(path)) || hasPendingSave(path)) {
        const name = path.replace(/\\/g, "/").split("/").pop() || path;
        throw new ReadyMadeError(t("toast.targetOpen", { name }), true);
    }
}

/** Only a definite missing-file response permits a create. A cancelled or
 * failed overwrite question never falls into that branch. SAVE-13. */
export async function prepareSaveTarget(
    path: string, forExport = false, stillWanted?: () => boolean,
): Promise<SaveOptions | null> {
    if (stillWanted && !stillWanted()) return null;
    const name = path.replace(/\\/g, "/").split("/").pop() || path;
    const ensureAvailable = () => { if (forExport) checkExportTarget(path); };
    ensureAvailable();
    let info: { revision?: string };
    try {
        info = await invoke("get_file_info", { path, withRevision: true, ...(forExport ? { forExport } : {}) });
    } catch (error) {
        if (stillWanted && !stillWanted()) return null;
        if (!/^File not found\b/i.test(errMessage(error))) throw error;
        ensureAvailable();
        return { createOnly: true, newTarget: true };
    }
    if (stillWanted && !stillWanted()) return null;
    ensureAvailable();
    // A legacy shell with no revision may only try an exclusive create.
    if (!info?.revision) {
        if (forExport) throw new Error("Missing export destination revision");
        return { createOnly: true, newTarget: true };
    }
    // The OS picker can confirm an earlier version, before the stat. Bind
    // the user's decision to the bytes we actually checked on every OS.
    if (!(await ask(t("dialog.replaceNoteBody", { name }), {
        title: forExport ? name : t("dialog.replaceNoteTitle"), kind: "warning",
    }))) return null;
    if (stillWanted && !stillWanted()) return null;
    ensureAvailable();
    return { expectedRevision: info.revision, newTarget: true };
}

export function isRevisionConflict(error: unknown): boolean {
    return /^File changed:/i.test(errMessage(error));
}

/** save_file's refusals, pinned by a Rust test. ENC-04/06. */
const UNREPRESENTABLE = /^Unrepresentable text: (\S+) cannot store U\+([0-9A-F]+)$/;
const AMBIGUOUS = /^Ambiguous encoding: (\S+)$/;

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
async function convertToUtf8(args: WriteArgs, refusal: RegExpExecArray, options: SaveOptions): Promise<number> {
    const { path } = args;
    const { background } = options;
    const name = path.replace(/\\/g, "/").split("/").pop() || path;
    const stored = ENCODING_NAMES[refusal[1] as FileEncoding] ?? refusal[1];
    const character = refusal[2] ? `"${String.fromCodePoint(parseInt(refusal[2], 16))}" (U+${refusal[2]})` : null;
    const problem = character
        ? t("encoding.notSaved", { name, stored, character })
        : t("toast.encodingAmbiguous", { encoding: stored });
    if (background) throw new ReadyMadeError(character ? t("encoding.saveYourself", { problem }) : problem, true);

    const seenMtime = await diskMtime(path);
    if (options.isCurrent && !options.isCurrent()) throw new ReadyMadeError(t("toast.editedDuringSave"), true);
    const convert = await ask(character ? t("encoding.question", { name, stored, character }) : problem, {
        title: t("encoding.title"),
        kind: "warning",
        okLabel: t("encoding.convert"),
        cancelLabel: t("encoding.dontSave"),
    });
    if (!convert) throw new ReadyMadeError(character ? t("encoding.refused", { problem }) : problem, true);
    if (seenMtime === undefined || (await diskMtime(path)) !== seenMtime) {
        throw new ReadyMadeError(t("encoding.changedWhileAsking", { name }), true);
    }
    const mtime = await writeDocument({ ...args, encoding: "utf-8" }, options);
    if (options.openDocument || !openedRevisions.has(pathKey(path))) rememberEncoding(pathKey(path), "utf-8");
    return mtime;
}

const pendingSaves = new Map<string, number>();
export function hasPendingSave(path?: string | null): boolean {
    return path === undefined ? pendingSaves.size !== 0 : !!path && pendingSaves.has(pathKey(path));
}

export function hasPendingSaveWithin(root: string): boolean {
    for (const key of pendingSaves.keys()) if (isPathWithin(key, root)) return true;
    return false;
}

/**
 * Save a document in the encoding it was read with, re-adding its BOM. Resolves
 * the new mtime. A path never read here sends no encoding: save_file then keeps
 * whatever the file on disk uses.
 */
export async function saveTextFile(
    path: string,
    content: string,
    options: SaveOptions = {},
): Promise<number> {
    // CLOSE-06. An undo can make this tab appear clean while a previous
    // save is still replacing its baseline. Count until the whole save,
    // including any conversion question, has finished.
    const key = pathKey(path);
    pendingSaves.set(key, (pendingSaves.get(key) ?? 0) + 1);
    try {
        return await saveTextFileInner(path, content, options);
    } finally {
        const count = (pendingSaves.get(key) ?? 1) - 1;
        if (count) pendingSaves.set(key, count);
        else pendingSaves.delete(key);
    }
}

async function saveTextFileInner(path: string, content: string, options: SaveOptions): Promise<number> {
    // ANDR-08: Downloads already created the URI and its private mirror from
    // these bytes. Adopt that copy after verifying it, without another write.
    if (options.openDocument && options.skipExternalSync && isAndroidCachePath(path)) {
        const saved = await readTextFile<OpenedVersion & { content: string; modified: number }>(path, {
            recordHistory: false, probe: true,
        });
        if (!saved.revision || saved.content !== content.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "")) {
            throw new ReadyMadeError(t("fileError.unverified"), true);
        }
        adoptOpenedVersion(path, saved);
        options.onSavedRevision?.(saved.revision);
        rememberOwnMtime(pathKey(path), saved.modified);
        void fileHistory.record(path, content, "saved");
        return saved.modified;
    }
    const { newTarget, createOnly, expectedRevision } = options;
    // Folder operations use the verified file's on-disk encoding. A stale
    // cache entry from a closed tab must never change another document.
    const preserve = !newTarget && !createOnly && (!expectedRevision || !!options.openDocument);
    const args: WriteArgs = {
        path, content,
        ...(createOnly ? { createOnly } : {}),
        ...(expectedRevision ? { expectedRevision } : {}),
    };
    let mtime: number;
    try {
        mtime = await writeDocument(args, options, preserve);
    } catch (error) {
        const refusal = UNREPRESENTABLE.exec(errMessage(error)) ?? AMBIGUOUS.exec(errMessage(error));
        if (!refusal) throw error;
        mtime = await convertToUtf8(args, refusal, options);
    }
    // Only after a write landed: a refused attempt saved nothing to remember.
    void fileHistory.record(path, content, "saved");
    return mtime;
}
