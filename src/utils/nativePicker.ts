/**
 * One-call handles to the Android native bridges (patched MainActivity).
 *
 * openSystemFilePicker: the in-app file browser can only see folders the Rust
 * file commands can read — on Android that's effectively the app-private
 * notes root. Opening a .md from anywhere (Downloads, Drive, SD card) needs
 * ACTION_OPEN_DOCUMENT, which lives on the native side: the bridge launches
 * the picker, copies the picked content:// file into the app cache, and hands
 * the real path to the webview through window.__paperlingOpenFile (the same
 * bridge "Open with" intents use).
 *
 * saveToDownloads: writes a note into the user-visible Downloads folder via
 * MediaStore (no storage permission needed for the app's own inserts) and
 * mirrors saved notes into the app cache. Exports skip the mirror.
 *
 * Both report failure when the native bridge isn't there (old build /
 * browser dev / ?mobile=1 on desktop), so callers can show a guiding message
 * instead of no-op'ing silently.
 */

import { t } from "../i18n";
import { describeDeviceError } from "./fileErrors";

export interface PaperlingBridge {
    openDocument?: () => void;
    finishApp?: (token: string) => void;
    canSaveToDownloads?: () => boolean;
    acknowledgeOpen?: (token: string, path: string) => void;
    updateOpenMirrors?: (paths: string) => void;
    /** The wrapper supplies text/markdown by default. HTML export uses
        text/html and mirror=false so Downloads opens it in a browser. */
    saveToDownloads?: (name: string, content: string, mime: string, requestId: string, mirror: boolean) => void;
    /** Writes edits from a cache working copy back to its original content:// URI (ANDR-02). */
    syncToSource?: (cachePath: string, content: string, requestId: string, expected: string) => void;
    /** The same for text that is not plain UTF-8: the exact bytes, as base64. ENC-05. */
    syncBytesToSource?: (cachePath: string, base64: string, requestId: string, expected: string) => void;
}

function getBridge(...methods: (keyof PaperlingBridge)[]): PaperlingBridge | undefined {
    // A stale Java object can throw during property lookup as well as
    // invocation. Treat a detached Activity like an unavailable bridge.
    if (typeof window === "undefined") return;
    try {
        const bridge = (window as unknown as { PaperlingAndroid?: PaperlingBridge }).PaperlingAndroid;
        if (bridge && methods.every((name) => typeof bridge[name] === "function")) return bridge;
    } catch { /* detached */ }
    return undefined;
}

export function canFinishApp(): boolean {
    return !!getBridge("finishApp");
}

/** Consume only a handoff the editor finished loading. A newer marker wins. */
export function acknowledgeOpen(token?: string | null, path?: string): void {
    if (!token?.trim() && !path?.trim()) return;
    try { getBridge()?.acknowledgeOpen?.(token ?? "", path ?? ""); } catch { /* leave the fallback in place */ }
}

/**
 * ANDR-12: called after the editor's explicit save/discard decision. Android
 * exposes JavascriptInterface to every frame, so the Activity also asks its
 * top-level page to confirm this one request. A timeout revokes the token,
 * even if native code later resumes. Recheck that the user has not edited
 * while the UI thread was busy. Commit the decision synchronously, just
 * before returning true to Android. Dispatch alone cannot release drafts.
 */
export async function finishApp(
    stillApproved: () => boolean = () => true,
    onConfirmed?: () => void,
): Promise<boolean> {
    if (typeof window === "undefined" || window !== window.top) return false;
    const page = window as Window & { __paperlingConfirmFinish?: (token: string) => boolean };
    let dispatch: (token: string) => void;
    let token: string;
    try {
        const bridge = getBridge();
        if (!bridge?.finishApp || page.__paperlingConfirmFinish) return false;
        dispatch = (value) => bridge.finishApp!(value);
        const bytes = window.crypto.getRandomValues(new Uint8Array(16));
        token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch { return false; }
    return new Promise<boolean>((resolve) => {
        const timeoutMs = 5000;
        const expiresAt = Date.now() + timeoutMs;
        let pending = true;
        const end = (accepted: boolean) => {
            pending = false;
            window.clearTimeout(timer);
            if (page.__paperlingConfirmFinish === confirm) delete page.__paperlingConfirmFinish;
            resolve(accepted);
        };
        const confirm = (requested: string) => {
            if (!pending || requested !== token || page.__paperlingConfirmFinish !== confirm) return false;
            pending = false;
            let accepted = false;
            try {
                // A suspended WebView may run native JS before an overdue timer.
                if (Date.now() < expiresAt && stillApproved() === true) {
                    onConfirmed?.();
                    accepted = true;
                }
            } catch { /* keep the editor open */ }
            end(accepted);
            return accepted;
        };
        const timer = window.setTimeout(() => end(false), timeoutMs);
        page.__paperlingConfirmFinish = confirm;
        try { dispatch(token); } catch { end(false); }
    });
}

export function openSystemFilePicker(): boolean {
    try {
        const bridge = getBridge();
        if (!bridge?.openDocument) return false;
        bridge.openDocument();
        return true;
    } catch {
        return false;
    }
}

/**
 * Sentinel a save-location prompt resolves with when the user picked the
 * Downloads destination in the Save-As modal. The prompt's type contract
 * (string | null) is unchanged; the save call sites check for this value and
 * perform the native write themselves (they own the note content), then treat
 * the returned cache path like any other save path.
 */
export const DOWNLOADS_SENTINEL = "__paperling:downloads";

export function makeDownloadsSentinel(name: string): string {
    return `${DOWNLOADS_SENTINEL}:${name}`;
}

export function parseDownloadsSentinel(value: string | null | undefined): string | null {
    if (!value) return null;
    if (value === DOWNLOADS_SENTINEL) return "";
    if (value.startsWith(`${DOWNLOADS_SENTINEL}:`)) return value.slice(DOWNLOADS_SENTINEL.length + 1);
    return null;
}

export interface DownloadsSaveResult {
    ok: boolean;
    /** App-cache mirror of the Downloads file; a real path the app can use. */
    path?: string;
    /** The name MediaStore actually used (duplicates get " (1)" suffixes). */
    name?: string;
    error?: string;
}

/** Resolves the Kotlin side's one-shot __paperlingOnSaveResult callback. */
let savePending = false;
let nextSaveId = 0;
function waitSaveResult(requestId: string, start: () => void): Promise<DownloadsSaveResult> {
    return new Promise((resolve) => {
        const w = window as unknown as {
            __paperlingOnSaveResult?: (ok: boolean, a: string | null, b: string | null, requestId: string) => void;
        };
        let finished = false;
        const finish = (result: DownloadsSaveResult) => {
            if (finished) return;
            finished = true;
            window.clearTimeout(timer);
            w.__paperlingOnSaveResult = undefined;
            savePending = false;
            resolve(result);
        };
        const timer = window.setTimeout(() => finish({ ok: false, error: t("fileError.downloadsTimeout") }), 15_000);
        w.__paperlingOnSaveResult = (ok, a, b, resultId) => {
            // SAF-03: a slow result after timeout must never acknowledge a
            // newer save (which would mark a different note as saved).
            if (resultId !== requestId) return;
            finish(ok ? { ok: true, path: a ?? undefined, name: b ?? undefined }
                : { ok: false, error: describeDeviceError(a, "downloads") });
        };
        // SAF-02: install the callback BEFORE invoking native code, and clean
        // it up on synchronous Java errors. A second save cannot steal it.
        try { start(); } catch {
            finish({ ok: false, error: t("fileError.downloadsStartFailed") });
        }
    });
}

export async function saveToDownloads(
    name: string,
    content: string,
    mime: string = "text/markdown",
    mirror = true,
): Promise<DownloadsSaveResult> {
    const bridge = downloadsBridge();
    if (!bridge) return { ok: false, error: t("fileError.downloadsStartFailed") };
    if (savePending) return { ok: false, error: t("fileError.downloadsBusy") };
    savePending = true;
    const requestId = `${Date.now()}-${++nextSaveId}`;
    return waitSaveResult(requestId, () => bridge.saveToDownloads!(name, content, mime, requestId, mirror));
}

function downloadsBridge(): PaperlingBridge | undefined {
    const bridge = getBridge("saveToDownloads");
    try {
        return bridge && (bridge.canSaveToDownloads?.() ?? true) ? bridge : undefined;
    } catch {
        return undefined;
    }
}

export function downloadsSaveAvailable(): boolean {
    return !!downloadsBridge();
}

// Save and export share one native callback. saveToDownloads rechecks it.
export function downloadsSaveBusy(): boolean {
  return savePending;
}

export interface SyncSourceResult {
    ok: boolean;
    /** Digest verified by the provider bridge, scoped to this request. */
    revision?: string;
    error?: string;
    /** `error` is a whole sentence for the user, to be shown as it is. */
    readyMade?: boolean;
}

/**
 * True when `path` is an Android imported/Downloads working copy inside
 * `<cacheDir>/open/<hash>/<name>` rather than a note in the app-private
 * notes folder. ANDR-02 (#305).
 */
export function isAndroidCachePath(path: string): boolean {
    // ANDR-09. The two app-private roots are siblings. A user can create
    // Notes/<anything>/cache/open/<anything>/ too. That directory has no
    // provider grant and must keep its ordinary Notes save path.
    const parts: string[] = [];
    for (const segment of path.split(/[\\/]+/)) {
        if (segment === "..") parts.pop();
        else if (segment && segment !== ".") parts.push(segment);
    }
    const cache = parts.length - 4;
    return cache >= 0 && parts[cache] === "cache" && parts[cache + 1] === "open"
        && !parts.slice(0, cache).includes("notes");
}

/**
 * A provider may rename a document without changing its URI. Tell the
 * importer which cache paths are already live so reopening focuses a tab
 * instead of replacing its saved baseline or creating a second editable tab.
 */
export function updateOpenMirrors(paths: readonly string[]): void {
    if (typeof window === "undefined") return;
    try {
        getBridge()?.updateOpenMirrors?.(JSON.stringify(
            paths.filter(isAndroidCachePath).map(path => path.replace(/\\/g, "/")),
        ));
    } catch { /* Older bridges still have the write-time revision check. */ }
}

export function syncToSourceAvailable(): boolean {
    return !!getBridge("syncToSource");
}

function toBase64(bytes: readonly number[]): string {
    let binary = "";
    // Chunked: one call with every byte as an argument overflows the stack.
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.slice(i, i + 0x8000));
    return btoa(binary);
}

const pendingSyncs = new Map<string, (result: SyncSourceResult) => void>();
let nextSyncId = 0;

// A cloud write can finish after JS stops waiting. Keep the recovery notice
// reachable without retaining a pending save or settling another request.
function reportLateSyncFailure(error: string): void {
    // The event can wait in the boot queue. Translate it when consumed.
    const code = typeof error === "string" && /^[a-z:0-9.-]{1,120}$/i.test(error) ? error : "device-failed";
    const message = "sync:" + code;
    window.dispatchEvent(new CustomEvent("paperling:device-file-error", { detail: { message } }));
}

/**
 * Write `content` back to the original Android content:// URI associated with
 * `cachePath`. Keyed by `requestId` in a map so concurrent active + background
 * tab autosaves can settle out of order safely. ANDR-02 (#305).
 * `bytes` are what the file has to hold when that differs from `content` as UTF-8.
 */
export async function syncToSource(
    cachePath: string, content: string, bytes: readonly number[] | null = null, expected = "",
): Promise<SyncSourceResult> {
    const bridge = bytes ? getBridge("syncToSource", "syncBytesToSource") : getBridge("syncToSource");
    if (!bridge) return { ok: false, error: "not-available" };
    const requestId = `${Date.now()}-${++nextSyncId}`;
    return new Promise((resolve) => {
        const w = window as unknown as {
            __paperlingOnSyncResult?: (ok: boolean, error: string | null, requestId: string, revision?: string) => boolean;
            __paperlingOnLateSyncFailure?: (error: string) => void;
        };
        const finish = (result: SyncSourceResult) => {
            const waiter = pendingSyncs.get(requestId);
            if (!waiter) return;
            pendingSyncs.delete(requestId);
            window.clearTimeout(timer);
            if (pendingSyncs.size === 0) w.__paperlingOnSyncResult = undefined;
            resolve(result);
        };
        const timer = window.setTimeout(
            () => finish({ ok: false, error: t("fileError.writeBackTimeout"), readyMade: true }),
            15_000,
        );
        pendingSyncs.set(requestId, finish);
        w.__paperlingOnLateSyncFailure = reportLateSyncFailure;
        w.__paperlingOnSyncResult = (ok, error, resultId, revision) => {
            const target = pendingSyncs.get(resultId);
            if (!target) return false;
            if (ok) {
                target(revision && /^[0-9a-f]{64}$/.test(revision) ? { ok: true, revision } : { ok: true });
            } else {
                // The provider may have committed despite returning an
                // unexpected exception. A retry must be a user decision.
                target({ ok: false, error: describeDeviceError(error, "sync"), readyMade: true });
            }
            return true;
        };
        try {
            if (bytes) bridge.syncBytesToSource!(cachePath, toBase64(bytes), requestId, expected);
            else bridge.syncToSource!(cachePath, content, requestId, expected);
        } catch {
            finish({ ok: false, error: t("fileError.writeBackStartFailed"), readyMade: true });
        }
    });
}
