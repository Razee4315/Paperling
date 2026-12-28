/**
 * localStorage-backed persistence for app state across sessions.
 * Tauri's webview has localStorage available; values survive app restarts.
 */

import { clearChatDrafts, fitsChatHistory, makeSessionId, sanitizeSessions, retainStoredSessions, type ChatSession } from "./chatSessions";
import { normalizeAIEndpoint } from "./aiEndpoint";
// Boot-time shell decision — used only to pick sensible DEFAULTS for
// touch-first users (e.g. the formatting toolbar ships on, because a phone
// has no Ctrl+B). Explicit stored choices always win over these defaults.
import { IS_MOBILE } from "./platform";
import { isTextDirection, type TextDirection } from "./textDirection";
import { clampRatio } from "./splitRatio";

// One-time migration from the app's pre-rename key prefix. The bundle
// identifier (and therefore the WebView2 storage location) is unchanged, so
// existing users still have their old "marklite:*" entries — copy each to its
// "paperling:*" name once, then drop the original. Runs at module load,
// before any getter seeds React state. Exported for tests.
export function migrateLegacyKeys(): void {
    try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (!key || !key.startsWith("marklite:")) continue;
            const renamed = "paperling:" + key.slice("marklite:".length);
            const value = localStorage.getItem(key);
            if (value !== null && localStorage.getItem(renamed) === null) {
                localStorage.setItem(renamed, value);
            }
            localStorage.removeItem(key);
        }
    } catch { /* storage unavailable — nothing to migrate */ }
}
// Skip the full localStorage scan on normal returning launches once the profile
// has already been initialized under the current "paperling:" prefix (PERF-BOOT).
try {
    if (typeof localStorage !== "undefined" && localStorage.getItem("paperling:defaultsVersion") === null) {
        migrateLegacyKeys();
    }
} catch { /* storage unavailable */ }

const KEY_RECENT_FILES = "paperling:recentFiles";
const KEY_LAST_FILE = "paperling:lastFile";
const KEY_VIEW_MODE = "paperling:viewMode";
const KEY_SPLIT_RATIO = "paperling:splitRatio";

// Multi-file/tab workflows make 10 feel tight; 25 keeps the palette's recents
// useful without unbounded growth.
const MAX_RECENT = 25;

const safeGet = <T>(key: string, fallback: T): T => {
    try {
        const raw = localStorage.getItem(key);
        if (raw === null) return fallback;
        const value: unknown = JSON.parse(raw);
        // A JSON string "false" is truthy. Type assertions alone allowed
        // malformed settings to opt people into features they had disabled.
        if (fallback !== null && typeof fallback !== "object" && typeof value !== typeof fallback) return fallback;
        return value as T;
    } catch {
        return fallback;
    }
};

let lastStorageWarning = -Infinity;
function notifyPreferenceFailure(messageKey = "settings.saveFailed"): void {
    if (typeof window === "undefined") return;
    if (messageKey === "settings.saveFailed") {
        if (Date.now() - lastStorageWarning < 3000) return;
        lastStorageWarning = Date.now();
    }
    window.dispatchEvent(new CustomEvent("paperling:notify", { detail: { messageKey, type: "error" } }));
}

function writeValue(key: string, value: unknown): boolean {
    try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
    } catch { return false; }
}

const safeSet = (key: string, value: unknown): void => {
    if (!writeValue(key, value)) notifyPreferenceFailure();
};

// Theme and zoom are read as plain strings by the inline pre-paint script.
// Preserve that format even when other preferences are JSON encoded.
export function readRawPreference(key: string): string | null {
    try { return localStorage.getItem(key); } catch { return null; }
}
export function writeRawPreference(key: string, value: string): void {
    try { localStorage.setItem(key, value); } catch { notifyPreferenceFailure(); }
}

// Folders opened as a workspace, newest first. FILES-11.
const KEY_RECENT_FOLDERS = "paperling:recentFolders";
const MAX_RECENT_FOLDERS = 8;
// FILES-27. A missing key is an empty history. Never rewrite the list
// from an empty fallback after a transient read failure.
function readRecentFolders(): string[] | null {
    try {
        const raw = localStorage.getItem(KEY_RECENT_FOLDERS);
        const list: unknown = raw === null ? [] : JSON.parse(raw);
        return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string" && !!p).slice(0, MAX_RECENT_FOLDERS) : null;
    } catch { return null; }
}
export const getRecentFolders = (): string[] => readRecentFolders() ?? [];

const FOLDERS_CHANGED = "paperling:recent-folders-changed";
function changeRecentFolder(path: string, add: boolean): void {
    const current = readRecentFolders();
    if (current) {
        const next = current.filter((item) => item !== path);
        if (add) next.unshift(path);
        const unchanged = next.length === current.length && (!add || current[0] === path);
        if (unchanged || writeValue(KEY_RECENT_FOLDERS, next.slice(0, MAX_RECENT_FOLDERS))) {
            if (typeof window !== "undefined") window.dispatchEvent(new Event(FOLDERS_CHANGED));
            return;
        }
    }
    notifyPreferenceFailure(add ? "settings.saveFailed" : "settings.clearFailed");
}
export const addRecentFolder = (path: string): void => changeRecentFolder(path, true);
export const removeRecentFolder = (path: string): void => changeRecentFolder(path, false);

export function subscribeRecentFolders(update: (folders: string[]) => void) {
    const refresh = () => {
        const latest = readRecentFolders();
        if (latest) update(latest);
    };
    const fromStorage = (event: StorageEvent) => {
        if (event.key === KEY_RECENT_FOLDERS || event.key === null) refresh();
    };
    window.addEventListener(FOLDERS_CHANGED, refresh);
    window.addEventListener("storage", fromStorage);
    return () => {
        window.removeEventListener(FOLDERS_CHANGED, refresh);
        window.removeEventListener("storage", fromStorage);
    };
}

export interface RecentFile {
    path: string;
    name: string;
    openedAt: number;
    /** Pinned recents always float above unpinned ones and are never evicted for space. PINS-01. */
    pinned?: boolean;
}

// Raw stored order is "most-recently-opened first". Separate from getRecentFiles
// so pinning logic operates on the persisted array, not the sorted view.
const readRecentFiles = (): RecentFile[] | null => {
    // Missing storage means an empty list (for example, cleared in another
    // window). An unavailable or malformed list cannot safely be rewritten.
    let list: unknown;
    try {
        const raw = localStorage.getItem(KEY_RECENT_FILES);
        list = raw === null ? [] : JSON.parse(raw);
    } catch { return null; }
    if (!Array.isArray(list)) return null;
    // Defend against a malformed/hand-edited value (the sorted view below
    // would otherwise throw mid-`.filter` if an entry were null).
    return list.filter((entry): entry is RecentFile => !!entry && typeof entry.path === "string" && !!entry.path)
        .map(({ path, name, openedAt, pinned }) => ({
            // Preserve useful older path-only records and pinned notes, even
            // when their display metadata is missing or malformed.
            path,
            name: typeof name === "string" && name ? name : path.split(/[\\/]/).pop() || path,
            openedAt: typeof openedAt === "number" && Number.isFinite(openedAt) ? openedAt : 0,
            pinned: pinned === true,
        }));
};

// Only the display order groups pins. Persisting that order moves older
// files to the front permanently when a user later unpins them. PINS-01.
const displayRecentFiles = (list: RecentFile[]): RecentFile[] =>
    [...list.filter((f) => f.pinned), ...list.filter((f) => !f.pinned)];

export const getRecentFiles = (fallback: RecentFile[] = []): RecentFile[] => {
    const list = readRecentFiles();
    return list ? displayRecentFiles(list) : fallback;
};

// Returning the original list means another window already made this change.
// A failed mutation returns null so the current UI stays intact for retry.
function changeRecentFiles(change: (list: RecentFile[]) => RecentFile[], failureKey = "settings.saveFailed"): RecentFile[] | null {
    const list = readRecentFiles();
    if (list) {
        const next = change(list);
        if (next === list || writeValue(KEY_RECENT_FILES, next)) return displayRecentFiles(next);
    }
    notifyPreferenceFailure(failureKey);
    return null;
}

export const addRecentFile = (path: string, name: string): RecentFile[] => changeRecentFiles((list) => {
    const existing = list.find((f) => f.path === path);
    const rest = list.filter((f) => f.path !== path);
    rest.unshift({ path, name, openedAt: Date.now(), pinned: existing?.pinned === true });
    // Reserve every pin's place before trimming the oldest unpinned files.
    let remaining = MAX_RECENT - rest.filter((f) => f.pinned).length;
    return rest.filter((file) => file.pinned || remaining-- > 0);
}) ?? [];

const setRecentPin = (path: string, pinned: boolean) => changeRecentFiles((list) => {
    if (!list.some((f) => f.path === path && f.pinned !== pinned)) return list;
    return list.map((f) => f.path === path ? { ...f, pinned } : f);
});

export const pinRecentFile = (path: string) => setRecentPin(path, true);
export const unpinRecentFile = (path: string) => setRecentPin(path, false);

export const removeRecentFile = (path: string) => changeRecentFiles((list) =>
    list.some((f) => f.path === path) ? list.filter((f) => f.path !== path) : list, "settings.clearFailed");

export const clearRecentFiles = (): boolean => {
    if (writeValue(KEY_RECENT_FILES, [])) return true;
    notifyPreferenceFailure("settings.clearFailed");
    return false;
};

export const getLastFile = (): string | null => safeGet<string>(KEY_LAST_FILE, "") || null;
export const setLastFile = (path: string | null): void => safeSet(KEY_LAST_FILE, path);

// Full multi-tab session, so a relaunch reopens every tab the user had — not
// just the single last file. Only files with a path are stored (untitled
// buffers have no content persisted here); `activeIndex` points into `tabs`.
// getLastFile stays as a migration fallback for sessions saved before this. TABS-07.
const KEY_SESSION = "paperling:session";
export interface SessionTab {
    path: string;
    /** 1-based caret/scroll line to restore. */
    cursorLine?: number;
    /** Launches in a row on which its folder could not be reached. BOOT-05. */
    misses?: number;
}
export interface SessionState {
    tabs: SessionTab[];
    activeIndex: number;
}
export const getSession = (): SessionState | null => {
    const s = safeGet<SessionState | null>(KEY_SESSION, null);
    if (!s || !Array.isArray(s.tabs)) return null;
    // Defend against a malformed/hand-edited value.
    const tabs: SessionTab[] = [];
    const selected = Number.isInteger(s.activeIndex) ? Math.max(0, s.activeIndex) : 0;
    let activeIndex = 0;
    for (const [index, tab] of s.tabs.entries()) {
        if (!tab || typeof tab.path !== "string" || !tab.path) continue;
        // Keep the selected file active even when an earlier malformed row
        // has to be discarded during recovery.
        if (index <= selected) activeIndex = tabs.length;
        const { path, cursorLine, misses } = tab;
        tabs.push({
            path,
            ...(cursorLine && Number.isSafeInteger(cursorLine) && cursorLine > 0 ? { cursorLine } : {}),
            ...(misses && Number.isSafeInteger(misses) && misses > 0 ? { misses } : {}),
        });
    }
    if (tabs.length === 0) return null;
    return { tabs, activeIndex };
};
export const setSession = (s: SessionState | null): void => safeSet(KEY_SESSION, s);

export const getSavedViewMode = (): "preview" | "code" | "split" => {
    const mode = safeGet<string>(KEY_VIEW_MODE, "preview");
    return mode === "split" || mode === "code" ? mode : "preview";
};
export const setSavedViewMode = (m: "preview" | "code" | "split"): void => safeSet(KEY_VIEW_MODE, m);

export const getSplitRatio = (): number => {
    const r = safeGet<number>(KEY_SPLIT_RATIO, 0.5);
    // Keep rejecting corrupt values. Bring valid legacy preferences into
    // the current keyboard and pointer range before laying the panes out.
    return Number.isFinite(r) && r > 0.15 && r < 0.85 ? clampRatio(r) : 0.5;
};
export const setSplitRatio = (r: number): void => safeSet(KEY_SPLIT_RATIO, r);

const KEY_TOUR_DONE = "paperling:tourDone";
export const getTourDone = (): boolean => safeGet<boolean>(KEY_TOUR_DONE, false);
export const setTourDone = (v: boolean): void => safeSet(KEY_TOUR_DONE, v);

// UI language (I18N-01). "system" follows the OS locale, which is the default:
// a first launch on a Chinese Windows shows a Chinese UI without the user
// having to find the setting, and an English one is unaffected. Values that are
// not one of the known preferences are discarded rather than trusted, so a
// hand-edited localStorage entry can't leave the app rendering nothing.
const KEY_LOCALE = "paperling:locale";
const LOCALE_PREFERENCES = ["system", "en", "zh-CN", "zh-TW", "es", "fr", "de", "ja", "ko", "pt-BR"] as const;
export type StoredLocalePreference = (typeof LOCALE_PREFERENCES)[number];
export const getLocalePreference = (): StoredLocalePreference => {
    const v = safeGet<string>(KEY_LOCALE, "system");
    return (LOCALE_PREFERENCES as readonly string[]).includes(v)
        ? (v as StoredLocalePreference)
        : "system";
};
export const setLocalePreference = (p: StoredLocalePreference): void => safeSet(KEY_LOCALE, p);

const KEY_TYPEWRITER_MODE = "paperling:typewriterMode";
const KEY_TOOLBAR = "paperling:toolbar";
const KEY_WORD_WRAP = "paperling:wordWrap";
const KEY_SPELL_CHECK = "paperling:spellCheck";
export const getTypewriterMode = (): boolean => safeGet<boolean>(KEY_TYPEWRITER_MODE, false);
export const setTypewriterMode = (v: boolean): void => safeSet(KEY_TYPEWRITER_MODE, v);
// Default ON everywhere: on a phone the toolbar is the only formatting entry
// point (no Ctrl+B/I/K), and on desktop a new note used to be an empty
// monospace page with nothing to click for someone who doesn't know Markdown
// syntax. DEFAULTS-01.
export const getToolbarEnabled = (): boolean => safeGet<boolean>(KEY_TOOLBAR, true);
export const setToolbarEnabled = (v: boolean): void => safeSet(KEY_TOOLBAR, v);
export const getWordWrap = (): boolean => safeGet<boolean>(KEY_WORD_WRAP, true);
export const setWordWrap = (v: boolean): void => safeSet(KEY_WORD_WRAP, v);
export const getSpellCheck = (): boolean => safeGet<boolean>(KEY_SPELL_CHECK, true);
export const setSpellCheck = (v: boolean): void => safeSet(KEY_SPELL_CHECK, v);

// Fold arrows in the editor's gutter. Off on the phone, where the gutter is
// narrow and the arrows are too small to tap. EDIT-03.
const KEY_CODE_FOLDING = "paperling:codeFolding";
export const getCodeFolding = (): boolean => safeGet<boolean>(KEY_CODE_FOLDING, true);
export const setCodeFolding = (v: boolean): void => safeSet(KEY_CODE_FOLDING, v);

// Auto-close brackets and quotes in the editor (issue #313, EDIT-04). On by
// default; disabling stops CodeMirror's closeBrackets from inserting matching
// closing characters on typing.
const KEY_AUTO_CLOSE_BRACKETS = "paperling:autoCloseBrackets";
export const getAutoCloseBrackets = (): boolean => safeGet<boolean>(KEY_AUTO_CLOSE_BRACKETS, true);
export const setAutoCloseBrackets = (v: boolean): void => safeSet(KEY_AUTO_CLOSE_BRACKETS, v);

// Keep earlier versions of files on this computer (HIST-01). On by default:
// it exists for the day you didn't think you'd need it.
const KEY_FILE_HISTORY = "paperling:fileHistory";
export const getFileHistory = (): boolean => {
    // HIST-09: only a genuinely absent preference gets the new-profile
    // default. IndexedDB can still accept full notes when localStorage
    // cannot tell us whether the user disabled history.
    try {
        const raw = localStorage.getItem(KEY_FILE_HISTORY);
        return raw === null || JSON.parse(raw) === true;
    } catch { return false; }
};
export const setFileHistory = (v: boolean): void => safeSet(KEY_FILE_HISTORY, v);

// Settings → Appearance → Custom CSS. Bounded: it lives in localStorage beside
// everything else, and a paste of a whole framework must not push that out.
const KEY_CUSTOM_CSS = "paperling:customCss";
export const MAX_CUSTOM_CSS_CHARS = 100_000;
export const getCustomCss = (): string => safeGet<string>(KEY_CUSTOM_CSS, "").slice(0, MAX_CUSTOM_CSS_CHARS);
export const setCustomCss = (v: string): void => safeSet(KEY_CUSTOM_CSS, v.slice(0, MAX_CUSTOM_CSS_CHARS));

// LIVE-01: hide Markdown symbols in the editor except on the line being
// edited. Opt-in: it changes how every line of the editor looks.
const KEY_LIVE_PREVIEW = "paperling:livePreview";
export const getLivePreview = (): boolean => safeGet<boolean>(KEY_LIVE_PREVIEW, false);
export const setLivePreview = (v: boolean): void => safeSet(KEY_LIVE_PREVIEW, v);

// Optional vim modal editing (issue #119). Off by default: the app must stay
// fully usable by people who have never touched vim.
const KEY_VIM_MODE = "paperling:vimMode";
export const getVimMode = (): boolean => safeGet<boolean>(KEY_VIM_MODE, false);
export const setVimMode = (v: boolean): void => safeSet(KEY_VIM_MODE, v);

const KEY_AUTO_SAVE = "paperling:autoSave";
// Default ON (DEFAULTS-01): the desktop shell had no visible Save control, so
// a user who doesn't think in shortcuts typed, saw "Unsaved" and had nothing
// to click. Autosave only ever writes files that already have a path, stats
// the file first (EXT-06) and parks itself during conflicts and AI reviews,
// so it cannot overwrite an external change or create a file on its own.
export const getAutoSave = (): boolean => safeGet<boolean>(KEY_AUTO_SAVE, true);
export const setAutoSave = (v: boolean): void => safeSet(KEY_AUTO_SAVE, v);

// "Always open files in reader": every file open switches to preview mode,
// for the read-mostly audience. New files still open in code mode, and the
// flag is read live at each open (no cached state to keep in sync). READ-01.
// Default ON (DEFAULTS-01): the view mode is remembered globally, so after one
// trip into Code every double-clicked file opened as raw Markdown — the exact
// thing the app exists to avoid.
const KEY_OPEN_IN_READER = "paperling:openInReader";
export const getOpenInReader = (): boolean => safeGet<boolean>(KEY_OPEN_IN_READER, true);
export const setOpenInReader = (v: boolean): void => safeSet(KEY_OPEN_IN_READER, v);

// BOOT-03 (#228): controls clean session tabs only; hot-exit recovery is
// unconditional so turning this off can never discard unsaved work.
export const getReopenSession = (): boolean => safeGet<boolean>("paperling:reopenSession", true);
export const setReopenSession = (v: boolean): void => safeSet("paperling:reopenSession", v);

const KEY_REMOTE_IMAGES = "paperling:remoteImages";
// Keep the first-run default distinct from a malformed or inaccessible setting.
function readRemoteImagePreference(): boolean | null | undefined {
    try {
        const raw = localStorage.getItem(KEY_REMOTE_IMAGES);
        if (raw === null) return null;
        const value: unknown = JSON.parse(raw);
        return typeof value === "boolean" ? value : undefined;
    } catch { return undefined; }
}

// A local failure can leave a stale opt-in on disk. Keep that window
// blocked until its own user makes a verified choice. A cleared setting
// in another window can be superseded by a fresh, verified opt-in there.
let remoteImageBlock: "local" | "storage" | null = null;
export const getRemoteImages = (): boolean => {
    if (remoteImageBlock) return false;
    const stored = readRemoteImagePreference();
    return stored === null || stored === true;
};
export const setRemoteImages = (v: boolean): void => {
    remoteImageBlock = writeValue(KEY_REMOTE_IMAGES, v) && readRemoteImagePreference() === v ? null : "local";
    if (remoteImageBlock) notifyPreferenceFailure(v ? "settings.saveFailed" : "settings.remoteImagesSession");
};

// One listener per window keeps already-open documents and Settings in sync
// with a change elsewhere. Clearing storage is not an explicit opt-in.
export function syncRemoteImageStorage() {
    const refresh = (event: StorageEvent) => {
        if (event.key !== null && event.key !== KEY_REMOTE_IMAGES) return;
        let allowed = false;
        try {
            if (event.storageArea && event.storageArea !== localStorage) return;
            // A delayed event, a removed key or an unreadable value
            // must never restore the first-run default in a live window.
            allowed = event.key === KEY_REMOTE_IMAGES && event.newValue === "true" && readRemoteImagePreference() === true;
        } catch { /* keep blocked */ }
        if (remoteImageBlock !== "local") remoteImageBlock = allowed ? null : "storage";
        window.dispatchEvent(new CustomEvent("paperling:remote-images-toggle", {
            detail: { enabled: getRemoteImages() },
        }));
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
}
// READ-06: whether double-clicking rendered text edits it in place. On by
// default: with it off the gesture did nothing at all, and the only way in was
// a permanent "Edit Reader" strip across the top of every note.
export const getReaderEditing = (): boolean => safeGet<boolean>("paperling:readerEditing", true);
export const setReaderEditing = (v: boolean): void => safeSet("paperling:readerEditing", v);

export const getWorkspaceDirectory = (): string | null => {
    const v = safeGet<unknown>("paperling:workspaceDirectory", null);
    return typeof v === "string" && v.length > 0 ? v : null;
};
export const setWorkspaceDirectory = (v: string | null): void => safeSet("paperling:workspaceDirectory", v);

// Reading width (RLL-01 / #320): controls the preview column width (and
// matching readable editor column). Replaces the binary toggle with Default
// (800px), Full (unbounded), and Custom (480–1600px), while keeping full
// backwards compatibility with the legacy `paperling:readableLineLength` key.
const KEY_READABLE_LINE_LENGTH = "paperling:readableLineLength";
const KEY_READING_WIDTH_MODE = "paperling:readingWidthMode";
const KEY_READING_WIDTH_PX = "paperling:readingWidthPx";
export type ReadingWidthMode = "default" | "full" | "custom";
export const READING_WIDTH_DEFAULT_PX = 800;
export const READING_WIDTH_MIN_PX = 480;
export const READING_WIDTH_MAX_PX = 1600;
export const READING_WIDTH_STEP_PX = 20;

export function clampReadingWidthPx(value: number): number {
    if (!Number.isFinite(value)) return READING_WIDTH_DEFAULT_PX;
    const rounded = Math.round(value / 10) * 10;
    return Math.min(READING_WIDTH_MAX_PX, Math.max(READING_WIDTH_MIN_PX, rounded));
}

export const getReadingWidthMode = (): ReadingWidthMode => {
    const stored = safeGet<unknown>(KEY_READING_WIDTH_MODE, null);
    if (stored === "default" || stored === "full" || stored === "custom") return stored;
    // Legacy migration: existing users who turned off Readable line length stay on Full width.
    return safeGet<boolean>(KEY_READABLE_LINE_LENGTH, true) ? "default" : "full";
};
export const setReadingWidthMode = (mode: ReadingWidthMode): void => {
    safeSet(KEY_READING_WIDTH_MODE, mode);
    safeSet(KEY_READABLE_LINE_LENGTH, mode !== "full");
};

export const getReadingWidthPx = (): number => {
    const stored = safeGet<unknown>(KEY_READING_WIDTH_PX, READING_WIDTH_DEFAULT_PX);
    return typeof stored === "number" ? clampReadingWidthPx(stored) : READING_WIDTH_DEFAULT_PX;
};
export const setReadingWidthPx = (px: number): void => {
    safeSet(KEY_READING_WIDTH_PX, clampReadingWidthPx(px));
};

/** Apply the reading-width CSS custom properties directly on :root for zero-re-render 60fps updates (#320). */
export function applyReadingWidth(mode: ReadingWidthMode, customPx: number): void {
    if (typeof document === "undefined") return;
    const el = document.documentElement;
    if (mode === "full") {
        el.style.setProperty("--reading-width", "none");
        el.style.setProperty("--editor-reading-width", "none");
    } else if (mode === "custom") {
        const px = clampReadingWidthPx(customPx);
        el.style.setProperty("--reading-width", `${px}px`);
        el.style.setProperty("--editor-reading-width", `${px + 20}px`);
    } else {
        el.style.setProperty("--reading-width", `${READING_WIDTH_DEFAULT_PX}px`);
        el.style.setProperty("--editor-reading-width", `${READING_WIDTH_DEFAULT_PX + 20}px`);
    }
}

export const getReadableLineLength = (): boolean => getReadingWidthMode() !== "full";
export const setReadableLineLength = (v: boolean): void => setReadingWidthMode(v ? "default" : "full");

// Text direction (issue #216, BIDI-01): "auto" gives each line/block the
// direction of its first strong character; "rtl"/"ltr" force one direction
// for the whole document. Set from Settings → Editor or the Windows
// Ctrl+Right/Left Shift chord in the editor; broadcast via
// paperling:text-direction-change. A malformed stored value falls back to auto.
const KEY_TEXT_DIRECTION = "paperling:textDirection";
export const getTextDirection = (): TextDirection => {
    const v = safeGet<unknown>(KEY_TEXT_DIRECTION, "auto");
    return isTextDirection(v) ? v : "auto";
};
export const setTextDirection = (v: TextDirection): void => safeSet(KEY_TEXT_DIRECTION, v);

// Windows/Linux Ctrl+Right/Left Shift reading-order chord (issue #293, BIDI-04).
// On by default to keep existing behavior; users whose keyboard-layout switch
// uses Ctrl+Shift or who want it off can disable it from Settings.
const KEY_DIRECTION_CHORD = "paperling:directionChord";
export const getDirectionChordEnabled = (): boolean => safeGet<boolean>(KEY_DIRECTION_CHORD, true);
export const setDirectionChordEnabled = (v: boolean): void => safeSet(KEY_DIRECTION_CHORD, v);

// Zen mode: distraction-free reading canvas. Hides the title bar, tab bar,
// mode toggle, status bar, and all side panels, leaving only the rendered
// markdown. Toggled via F9, the command palette, or Settings → Editor; the
// flag persists so read-mostly users stay in zen across restarts. ZEN-01.
const KEY_ZEN_MODE = "paperling:zenMode";
export const getZenMode = (): boolean => safeGet<boolean>(KEY_ZEN_MODE, false);
export const setZenMode = (v: boolean): void => safeSet(KEY_ZEN_MODE, v);

// Master switch for every AI surface (title-bar button, side panel, toolbar
// button, Alt+J, command palette entry). OFF by default — AI needs an
// endpoint the user has to configure anyway, and an enabled-by-default
// feature that can't work yet is just noise in the UI (owner request).
const KEY_AI_ENABLED = "paperling:aiEnabled";
export const getAIEnabled = (): boolean => !IS_MOBILE && safeGet<boolean>(KEY_AI_ENABLED, false);
export const setAIEnabled = (v: boolean): void => {
    if (IS_MOBILE || writeValue(KEY_AI_ENABLED, v)) return;
    // Removing the previous opt-in can still work when a full store refuses
    // to replace "true" with the slightly longer "false".
    if (!v) {
        try { localStorage.removeItem(KEY_AI_ENABLED); return; } catch { /* warn below */ }
    }
    notifyPreferenceFailure();
};

// How many previous chat turns (user + assistant pairs) accompany each AI
// panel request. Read live per send; clamped so a hand-edited value can't
// balloon requests. 0 = every message starts fresh. Issue #111.
const KEY_AI_HISTORY_TURNS = "paperling:aiHistoryTurns";
export const AI_HISTORY_TURNS_DEFAULT = 8;
export const AI_HISTORY_TURNS_MAX = 50;
export const getAIHistoryTurns = (): number => {
    const v = safeGet<number>(KEY_AI_HISTORY_TURNS, AI_HISTORY_TURNS_DEFAULT);
    if (typeof v !== "number" || !Number.isFinite(v)) return AI_HISTORY_TURNS_DEFAULT;
    return Math.min(AI_HISTORY_TURNS_MAX, Math.max(0, Math.round(v)));
};
export const setAIHistoryTurns = (v: number): void =>
    safeSet(KEY_AI_HISTORY_TURNS, Math.min(AI_HISTORY_TURNS_MAX, Math.max(0, Math.round(v))));

// Width of the AI side panel in px, set by dragging its left edge. Issue #111.
// Clamped on both read and write: the editor reserves this much padding, so a
// hand-edited or stale value must never be able to squeeze the document to
// nothing or push the panel off screen. The upper bound is also capped against
// the viewport at render time (the panel keeps a max-w of 90vw).
const KEY_AI_PANEL_WIDTH = "paperling:aiPanelWidth";
export const AI_PANEL_WIDTH_DEFAULT = 400;
export const AI_PANEL_WIDTH_MIN = 280;
export const AI_PANEL_WIDTH_MAX = 900;
const clampPanelWidth = (v: number): number =>
    Math.min(AI_PANEL_WIDTH_MAX, Math.max(AI_PANEL_WIDTH_MIN, Math.round(v)));
export const getAIPanelWidth = (): number => {
    const v = safeGet<number>(KEY_AI_PANEL_WIDTH, AI_PANEL_WIDTH_DEFAULT);
    if (typeof v !== "number" || !Number.isFinite(v)) return AI_PANEL_WIDTH_DEFAULT;
    return clampPanelWidth(v);
};
export const setAIPanelWidth = (v: number): void => safeSet(KEY_AI_PANEL_WIDTH, clampPanelWidth(v));

// A single emphasis on opening the AI panel. Preserve explicitly stored
// choices, and keep the title bar still until a user opts in. Issue #111.
const KEY_AI_ICON_ANIMATION = "paperling:aiIconAnimation";
export const getAIIconAnimation = (): boolean => safeGet<boolean>(KEY_AI_ICON_ANIMATION, false);
export const setAIIconAnimation = (v: boolean): void => safeSet(KEY_AI_ICON_ANIMATION, v);

// AI-40: an empty display after a failed read cannot authorize replacing
// the archive. Only a successful read of an absent key proves it is empty.
const KEY_AI_CHAT_SESSIONS = "paperling:aiChatSessions";
export function readChatSessions(): ChatSession[] | null {
    try {
        const raw = localStorage.getItem(KEY_AI_CHAT_SESSIONS);
        if (raw === null) return [];
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return null;
        const sessions = sanitizeSessions(parsed);
        return parsed.length && !sessions.length ? null : sessions;
    } catch { return null; }
}

export const getChatSessions = (): ChatSession[] => readChatSessions() ?? [];
/** Throws when they are still there afterwards: a deletion must not claim more
 *  than it did. */
export const deleteChatSessions = (): void => {
    localStorage.removeItem(KEY_AI_CHAT_SESSIONS);
    if (localStorage.getItem(KEY_AI_CHAT_SESSIONS) !== null) throw new Error("not deleted");
    clearChatDrafts();
};
export function setChatSessions(sessions: readonly ChatSession[], previous?: readonly ChatSession[], deletedId?: string): boolean {
    const stored = readChatSessions();
    if (!stored || (previous && JSON.stringify(stored) !== JSON.stringify(previous))) return false;
    const archive = stored.filter((row) => !fitsChatHistory(row) && row.id !== deletedId);
    const next: ChatSession[] = [];
    for (const row of sessions) {
        const saved = archive.find((old) => old.id === row.id);
        if (saved) {
            if (JSON.stringify(saved) !== JSON.stringify(row)) return false;
        } else {
            if (!fitsChatHistory(row)) return false;
            next.push(row);
        }
    }
    return writeValue(KEY_AI_CHAT_SESSIONS, retainStoredSessions([...next, ...archive]));
}

// Version the user chose to skip in the update popup, so we don't nag about
// it on every launch. A newer release has a different version string and
// prompts again.
const KEY_SKIPPED_UPDATE = "paperling:skippedUpdateVersion";
export const getSkippedUpdateVersion = (): string | null =>
    safeGet<string>(KEY_SKIPPED_UPDATE, "") || null;
export const setSkippedUpdateVersion = (v: string): void => safeSet(KEY_SKIPPED_UPDATE, v);

const KEY_AI_ENDPOINT = "paperling:aiEndpoint";
const KEY_AI_MODEL = "paperling:aiModel";
const KEY_AI_API_KEY = "paperling:aiApiKey";

// AI-22: The provider and key are one keychain record. A revision in
// preferences is a revocation guard, never a credential. It changes BEFORE a
// queued write, so a shutdown, failed delete or stale keychain reply cannot
// revive the previous key or attach it to a newly selected service.
const KEY_AI_KEY_ORIGIN = "paperling:aiKeyOrigin";
const ORIGIN_REVISION_PREFIX = "paperling-key-v2:";
const KEY_REVISION_PREFIX = "paperling-key-v3:";
const MIGRATION_PREFIX = KEY_REVISION_PREFIX + "migrating:";

// Absence can mean a pre-1.6 profile. A corrupt record or a denied read
// cannot establish that, so never infer an owner from the current endpoint.
function keyMarker(): string | null | undefined {
    // Undefined indicates temporary storage failure. A durable tombstone
    // ("!") is deliberately different so old secrets remain revoked.
    let raw: string | null;
    try { raw = localStorage.getItem(KEY_AI_KEY_ORIGIN); }
    catch { return undefined; }
    if (raw === null) return null;
    try {
        const value: unknown = JSON.parse(raw);
        return typeof value === "string" ? value : "!";
    } catch { return "!"; }
}
interface Credential {
    endpoint: string;
    key: string;
    /** A migrated key needs confirmation of the entire URL before first use. */
    pending?: true;
}
// AI-39: migrating an existing key doesn't revoke it. Keep a durable,
// non-secret checkpoint for both sides of the native write. A plain v3
// revision, by contrast, may be an explicit deletion and is never retried.
interface Migration {
    revision: string;
    endpoint: string;
    previous: string | null;
    native: boolean;
}

function readMigration(marker: string): Migration | null {
    try {
        const m = JSON.parse(marker.slice(MIGRATION_PREFIX.length)) as Migration;
        if (typeof m.endpoint !== "string" || !m.endpoint || normalizeAIEndpoint(m.endpoint) !== m.endpoint ||
            typeof m.revision !== "string" || !m.revision.startsWith(KEY_REVISION_PREFIX) ||
            m.revision.startsWith(MIGRATION_PREFIX) || typeof m.native !== "boolean") return null;
        if (m.previous !== null && m.previous !== new URL(m.endpoint).origin &&
            !(m.native && typeof m.previous === "string" && m.previous.startsWith(ORIGIN_REVISION_PREFIX))) return null;
        return m;
    } catch { return null; }
}

let credential: (Credential & { revision?: string }) | null = null;
let keyGeneration = 0;
let failedGeneration = -1;
let aiKeyLoad: Promise<void> | null = null;
let aiKeySaveChain: Promise<void> = Promise.resolve();
let aiKeyDebounceTimer: number | null = null;
let pendingAIKeyWrite: { payload: string; generation: number } | null = null;

function keyStorageError(deleting: boolean) {
    const messageKey = deleting ? "settings.aiKeyNotDeleted" : "settings.aiKeyNotStored";
    notifyPreferenceFailure(messageKey);
}

function queueCredential(next: Credential | null, immediate: boolean, confirming?: string): void {
    credential = next;
    const generation = ++keyGeneration;
    // On confirmation, a failed write must leave the same pending
    // credential available for another explicit decision after restart.
    const revision = confirming ?? KEY_REVISION_PREFIX + makeSessionId();
    pendingAIKeyWrite = null;
    if (!confirming && !writeValue(KEY_AI_KEY_ORIGIN, revision)) {
        // Even a nearly full profile should have room to replace a previous
        // revision with this smaller tombstone. Never reuse a stale key.
        const revoked = writeValue(KEY_AI_KEY_ORIGIN, "!");
        if (next) { keyStorageError(false); return; }
        if (!revoked) keyStorageError(true);
    }
    const payload = next ? JSON.stringify({ revision, ...next }) : "";
    pendingAIKeyWrite = { payload, generation };
    if (immediate || typeof window === "undefined") {
        flushPendingAIKey();
        return;
    }
    if (aiKeyDebounceTimer !== null) window.clearTimeout(aiKeyDebounceTimer);
    aiKeyDebounceTimer = window.setTimeout(flushPendingAIKey, 350);
}

export function flushPendingAIKey(): void {
    if (aiKeyDebounceTimer !== null) {
        window.clearTimeout(aiKeyDebounceTimer);
        aiKeyDebounceTimer = null;
    }
    const pending = pendingAIKeyWrite;
    if (!pending) return;
    pendingAIKeyWrite = null;
    aiKeySaveChain = aiKeySaveChain.then(async () => {
        if (pending.generation !== keyGeneration) return;
        try {
            const { invoke } = await import("@tauri-apps/api/core");
            await invoke("set_ai_key", { key: pending.payload });
            if (pending.generation === keyGeneration) localStorage.removeItem(KEY_AI_API_KEY);
        } catch {
            // Errors can include backend details. Never log credential data.
            if (pending.generation === keyGeneration) {
                failedGeneration = pending.generation;
                keyStorageError(!pending.payload);
            }
        }
    });
}

/** Also works when the selected service has changed or a previous keychain
 * deletion failed. Never show a success message before the OS confirms. */
export async function clearAIKey(): Promise<void> {
    if (IS_MOBILE) return;
    queueCredential(null, true);
    const generation = keyGeneration;
    try { localStorage.removeItem(KEY_AI_API_KEY); } catch { /* retried after native deletion */ }
    await aiKeySaveChain;
    if (generation !== keyGeneration || failedGeneration === generation) {
        throw new Error("API key deletion not confirmed");
    }
}

export function initAIKey(): Promise<void> {
    if (aiKeyLoad) return aiKeyLoad;
    if (IS_MOBILE || keyGeneration > 0) return Promise.resolve();
    const marker = keyMarker();
    // Reopening Settings can retry a blocked read. Do not start a keychain
    // operation until the binding (or its absence) is known. AI-40.
    if (marker === undefined) return Promise.resolve();
    return (aiKeyLoad = loadAIKey(marker));
}

function boundCredential(stored: string, revision: string): Credential | null {
    try {
        const record = JSON.parse(stored) as Partial<Credential> & { revision?: string };
        if (record.revision === revision && typeof record.endpoint === "string" && record.endpoint &&
            normalizeAIEndpoint(record.endpoint) === record.endpoint && typeof record.key === "string" && record.key.trim() &&
            (record.pending === undefined || record.pending === true)) {
            return { endpoint: record.endpoint, key: record.key, pending: record.pending };
        }
    } catch { /* A legacy raw key or a broken record has no v3 binding. */ }
    return null;
}

async function loadAIKey(marker: string | null): Promise<void> {
    if (marker === "!") return;
    const retry = marker?.startsWith(MIGRATION_PREFIX) ? readMigration(marker) : null;
    if (marker?.startsWith(MIGRATION_PREFIX) && !retry) return;
    const endpoint = retry?.endpoint ?? normalizeAIEndpoint(safeGet<string>(KEY_AI_ENDPOINT, ""));
    const generation = keyGeneration;
    let stored: string;
    let invoke: typeof import("@tauri-apps/api/core").invoke;
    try {
        ({ invoke } = await import("@tauri-apps/api/core"));
        stored = await invoke<string>("get_ai_key");
    } catch {
        // A temporarily inaccessible keychain must not be overwritten with
        // a potentially older plaintext copy. Reopening Settings can retry
        // after the keychain is unlocked without an app restart.
        if (generation === keyGeneration) aiKeyLoad = null;
        return;
    }
    if (generation !== keyGeneration) return;
    const latest = keyMarker();
    if (latest === undefined) aiKeyLoad = null;
    if (latest !== marker || typeof stored !== "string") return;
    const revision = retry?.revision ?? marker;
    if (revision?.startsWith(KEY_REVISION_PREFIX)) {
        const record = boundCredential(stored, revision);
        if (record) {
            // The native write can finish just before shutdown. Commit the
            // checkpoint only after matching both its owner and inactive key.
            if (retry) {
                if (record.endpoint !== retry.endpoint || !record.pending) return;
                if (!writeValue(KEY_AI_KEY_ORIGIN, revision)) {
                    aiKeyLoad = null;
                    keyStorageError(false);
                    return;
                }
            }
            credential = { ...record, revision };
            if (safeGet<string>(KEY_AI_API_KEY, "") === record.key) {
                try { localStorage.removeItem(KEY_AI_API_KEY); } catch { keyStorageError(true); }
            }
            return;
        }
        // No checkpoint means a clear or a rotation may have revoked the
        // native record. Never guess at legacy ownership in that case.
        if (!retry) return;
    }

    // AI-24: neither an old raw key nor a v2 origin proves ownership of a
    // particular route. Keep the key inactive until explicit confirmation.
    if (!endpoint || (retry && retry.native !== !!stored)) return;
    const previous = retry ? retry.previous : marker;
    const origin = new URL(endpoint).origin;
    const plaintext = safeGet<string>(KEY_AI_API_KEY, "");
    let key: string;
    if (previous?.startsWith(ORIGIN_REVISION_PREFIX)) {
        try {
            const old = JSON.parse(stored) as { revision?: unknown; origin?: unknown; key?: unknown };
            if (old.revision !== previous || old.origin !== origin || typeof old.key !== "string") return;
            key = old.key;
        } catch { return; }
    } else {
        if (previous !== null && previous !== origin) return;
        key = stored || plaintext;
        // A structured payload whose marker is gone is not a raw key.
        if (key.trimStart().startsWith("{")) return;
    }
    if (!key.trim()) return;

    const migration = retry ?? { revision: KEY_REVISION_PREFIX + makeSessionId(), endpoint, previous, native: !!stored };
    const checkpoint = retry ? marker : MIGRATION_PREFIX + JSON.stringify(migration);
    if (!retry && !writeValue(KEY_AI_KEY_ORIGIN, checkpoint)) {
        // Leave the source marker intact, including a pre-v3 origin.
        aiKeyLoad = null;
        keyStorageError(false);
        return;
    }
    const active = () => {
        if (generation !== keyGeneration) return false;
        const current = keyMarker();
        if (current === undefined) aiKeyLoad = null;
        return current === checkpoint;
    };
    const pending = { revision: migration.revision, endpoint, key, pending: true as const };
    const payload = JSON.stringify(pending);
    aiKeySaveChain = aiKeySaveChain.then(async () => {
        if (!active()) return;
        try {
            await invoke("set_ai_key", { key: payload });
            if (!active()) return;
            const verified = await invoke<string>("get_ai_key");
            if (!active()) return;
            if (verified !== payload || !writeValue(KEY_AI_KEY_ORIGIN, migration.revision)) {
                aiKeyLoad = null;
                keyStorageError(false);
                return;
            }
            credential = pending;
            // An authoritative native key may have superseded an older
            // plaintext copy. Never remove text changed during this write.
            if (plaintext && safeGet<string>(KEY_AI_API_KEY, "") === plaintext) {
                try { localStorage.removeItem(KEY_AI_API_KEY); } catch { keyStorageError(true); }
            }
        } catch {
            if (!active()) return;
            aiKeyLoad = null;
            keyStorageError(false);
        }
    });
    await aiKeySaveChain;
}

export function hasPendingAIKey(endpoint: string): boolean {
    return credential?.pending === true && credential.endpoint === normalizeAIEndpoint(endpoint);
}

export function confirmAIKey(endpoint: string): void {
    const owner = normalizeAIEndpoint(endpoint);
    if (!owner || !credential?.pending || credential.endpoint !== owner || !credential.revision ||
        credential.revision !== keyMarker() ||
        normalizeAIEndpoint(safeGet<string>(KEY_AI_ENDPOINT, "")) !== owner) return;
    queueCredential({ endpoint: owner, key: credential.key }, true, credential.revision);
}

export const getAIConfig = (): { endpoint: string; model: string; apiKey: string } => {
    const endpoint = safeGet<string>(KEY_AI_ENDPOINT, "");
    const owner = normalizeAIEndpoint(endpoint);
    return {
        endpoint: owner ? endpoint : "",
        model: safeGet<string>(KEY_AI_MODEL, ""),
        apiKey: credential && !credential.pending && credential.endpoint === owner ? credential.key : "",
    };
};

/** Omitting apiKey only changes the service. Supplying it explicitly binds
 * it to that URL, or requests deletion even during initial hydration. */
export const setAIConfig = (cfg: { endpoint: string; model: string; apiKey?: string }, immediateKey = false): void => {
    if (IS_MOBILE) return;
    const owner = normalizeAIEndpoint(cfg.endpoint);
    if (cfg.endpoint && !owner) return;
    const previous = normalizeAIEndpoint(safeGet<string>(KEY_AI_ENDPOINT, ""));
    const marker = cfg.apiKey === undefined && previous !== owner ? keyMarker() : null;
    if (marker === undefined) {
        notifyPreferenceFailure();
        return;
    }
    if (cfg.apiKey === undefined && previous !== owner && !marker?.startsWith(KEY_REVISION_PREFIX)) {
        // Changing the address before an old key could be read must not make
        // the next startup treat the new address as its last known owner.
        if (!writeValue(KEY_AI_KEY_ORIGIN, KEY_REVISION_PREFIX + "unbound")) {
            notifyPreferenceFailure();
            return;
        }
    }
    if (cfg.apiKey !== undefined) {
        if (!cfg.apiKey) {
            try { localStorage.removeItem(KEY_AI_API_KEY); } catch { keyStorageError(true); }
            queueCredential(null, true);
        } else if (owner) {
            queueCredential({ endpoint: owner, key: cfg.apiKey }, immediateKey);
        }
    }
    safeSet(KEY_AI_ENDPOINT, cfg.endpoint);
    safeSet(KEY_AI_MODEL, cfg.model);
};

// DEFAULTS-01: autosave, open-in-reader, the formatting toolbar and spell
// check became ON by default for new installs. A profile that already exists
// never stored those four unless the user toggled them, so flipping the
// fallbacks alone would silently change how saving and opening behave for
// everyone who has been using the app. Pin the previous defaults for such a
// profile once; a fresh profile only records that it started on the new set.
// Runs at module load, after the legacy-key migration and before any getter
// seeds React state. Exported for tests.
const KEY_DEFAULTS_VERSION = "paperling:defaultsVersion";
export function pinLegacyDefaults(mobile: boolean = IS_MOBILE): void {
    try {
        if (localStorage.getItem(KEY_DEFAULTS_VERSION) !== null) return;
        let existingProfile = false;
        for (let i = 0; i < localStorage.length && !existingProfile; i++) {
            existingProfile = !!localStorage.key(i)?.startsWith("paperling");
        }
        if (existingProfile) {
            const pin = (key: string, value: boolean) => {
                if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(value));
            };
            pin(KEY_AUTO_SAVE, false);
            pin(KEY_OPEN_IN_READER, false);
            pin(KEY_TOOLBAR, mobile);
            pin(KEY_SPELL_CHECK, false);
            // THEME-01: a profile that never chose a theme has been looking at
            // Paper; following the OS is for new installs only. (Raw string:
            // ThemeContext owns this key and does not JSON-encode it.)
            if (localStorage.getItem("paperling-theme") === null) localStorage.setItem("paperling-theme", "paper");
        }
        localStorage.setItem(KEY_DEFAULTS_VERSION, "2");
    } catch { /* storage unavailable — defaults simply apply */ }
}
pinLegacyDefaults();
