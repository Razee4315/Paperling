/**
 * localStorage-backed persistence for app state across sessions.
 * Tauri's webview has localStorage available; values survive app restarts.
 */

import { sanitizeSessions, pruneSessions, type ChatSession } from "./chatSessions";
// Boot-time shell decision — used only to pick sensible DEFAULTS for
// touch-first users (e.g. the formatting toolbar ships on, because a phone
// has no Ctrl+B). Explicit stored choices always win over these defaults.
import { IS_MOBILE } from "./platform";
import { isTextDirection, type TextDirection } from "./textDirection";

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
        return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
        return fallback;
    }
};

const safeSet = (key: string, value: unknown): void => {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {/* storage may be full / disabled */}
};

// Folders opened as a workspace, newest first. FILES-11.
const KEY_RECENT_FOLDERS = "paperling:recentFolders";
const MAX_RECENT_FOLDERS = 8;
export const getRecentFolders = (): string[] => {
    const list = safeGet<unknown>(KEY_RECENT_FOLDERS, []);
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string") : [];
};
export const addRecentFolder = (path: string): void =>
    safeSet(KEY_RECENT_FOLDERS, [path, ...getRecentFolders().filter((p) => p !== path)].slice(0, MAX_RECENT_FOLDERS));
export const removeRecentFolder = (path: string): void =>
    safeSet(KEY_RECENT_FOLDERS, getRecentFolders().filter((p) => p !== path));

export interface RecentFile {
    path: string;
    name: string;
    openedAt: number;
    /** Pinned recents always float above unpinned ones and are never evicted for space. PINS-01. */
    pinned?: boolean;
}

// Raw stored order is "most-recently-opened first". Separate from getRecentFiles
// so pinning logic operates on the persisted array, not the sorted view.
const readRecentFiles = (): RecentFile[] => {
    const list = safeGet<unknown>(KEY_RECENT_FILES, []);
    if (!Array.isArray(list)) return [];
    // Defend against a malformed/hand-edited value (the sorted view below
    // would otherwise throw mid-`.filter` if an entry were null).
    return list.filter((f): f is RecentFile => !!f && typeof (f as RecentFile).path === "string");
};

export const getRecentFiles = (): RecentFile[] => {
    const list = readRecentFiles();
    // Pinned entries always appear at the top; each group keeps its stored
    // most-recent-first order. Unpinned files are untouched. PINS-01.
    return [...list.filter((f) => f.pinned), ...list.filter((f) => !f.pinned)];
};

export const addRecentFile = (path: string, name: string): RecentFile[] => {
    const list = readRecentFiles();
    const existing = list.find((f) => f.path === path);
    const rest = list.filter((f) => f.path !== path);
    rest.unshift({ path, name, openedAt: Date.now(), pinned: existing?.pinned === true });
    // Re-opening a pinned file must never drop it: only unpinned recents count
    // toward the cap, so a pin survives however many other files get opened.
    const pinned = rest.filter((f) => f.pinned);
    const unpinned = rest.filter((f) => !f.pinned);
    const trimmed = [...pinned, ...unpinned.slice(0, Math.max(0, MAX_RECENT - pinned.length))];
    safeSet(KEY_RECENT_FILES, trimmed);
    return trimmed;
};

const setRecentPin = (path: string, pinned: boolean): RecentFile[] => {
    const list = readRecentFiles().map((f) => (f.path === path ? { ...f, pinned } : f));
    safeSet(KEY_RECENT_FILES, list);
    return [...list.filter((f) => f.pinned), ...list.filter((f) => !f.pinned)];
};

export const pinRecentFile = (path: string): RecentFile[] => setRecentPin(path, true);
export const unpinRecentFile = (path: string): RecentFile[] => setRecentPin(path, false);

export const removeRecentFile = (path: string): RecentFile[] => {
    const list = getRecentFiles().filter((f) => f.path !== path);
    safeSet(KEY_RECENT_FILES, list);
    return list;
};

export const clearRecentFiles = (): void => safeSet(KEY_RECENT_FILES, []);

export const getLastFile = (): string | null => safeGet<string | null>(KEY_LAST_FILE, null);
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
    const tabs = s.tabs.filter((t): t is SessionTab => !!t && typeof t.path === "string");
    if (tabs.length === 0) return null;
    const activeIndex = Number.isInteger(s.activeIndex) ? Math.min(Math.max(0, s.activeIndex), tabs.length - 1) : 0;
    return { tabs, activeIndex };
};
export const setSession = (s: SessionState | null): void => safeSet(KEY_SESSION, s);

export const getSavedViewMode = (): "preview" | "code" | "split" =>
    safeGet<"preview" | "code" | "split">(KEY_VIEW_MODE, "preview");
export const setSavedViewMode = (m: "preview" | "code" | "split"): void => safeSet(KEY_VIEW_MODE, m);

export const getSplitRatio = (): number => {
    const r = safeGet<number>(KEY_SPLIT_RATIO, 0.5);
    return Number.isFinite(r) && r > 0.15 && r < 0.85 ? r : 0.5;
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
export const getFileHistory = (): boolean => safeGet<boolean>(KEY_FILE_HISTORY, true);
export const setFileHistory = (v: boolean): void => safeSet(KEY_FILE_HISTORY, v);

// Settings → Appearance → Custom CSS. Bounded: it lives in localStorage beside
// everything else, and a paste of a whole framework must not push that out.
const KEY_CUSTOM_CSS = "paperling:customCss";
const MAX_CUSTOM_CSS_CHARS = 100_000;
export const getCustomCss = (): string => safeGet<string>(KEY_CUSTOM_CSS, "");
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

export const getRemoteImages = (): boolean => safeGet<boolean>("paperling:remoteImages", true);
export const setRemoteImages = (v: boolean): void => safeSet("paperling:remoteImages", v);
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
// sparkle, Alt+J, command palette entry). OFF by default — AI needs an
// endpoint the user has to configure anyway, and an enabled-by-default
// feature that can't work yet is just noise in the UI (owner request).
const KEY_AI_ENABLED = "paperling:aiEnabled";
export const getAIEnabled = (): boolean => safeGet<boolean>(KEY_AI_ENABLED, false);
export const setAIEnabled = (v: boolean): void => safeSet(KEY_AI_ENABLED, v);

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

// The title-bar AI button's shimmering icon. On by default (unchanged look);
// off renders it as plain text, which some users simply prefer. Issue #111.
const KEY_AI_ICON_ANIMATION = "paperling:aiIconAnimation";
export const getAIIconAnimation = (): boolean => safeGet<boolean>(KEY_AI_ICON_ANIMATION, true);
export const setAIIconAnimation = (v: boolean): void => safeSet(KEY_AI_ICON_ANIMATION, v);

// Stored AI chat sessions, so closing the panel or starting a new chat no longer
// throws the conversation away. Reads go through sanitizeSessions so a corrupted
// entry degrades to "no history" instead of breaking the panel; writes prune to
// the count and size caps. Issue #111.
const KEY_AI_CHAT_SESSIONS = "paperling:aiChatSessions";
export const getChatSessions = (): ChatSession[] =>
    sanitizeSessions(safeGet<unknown>(KEY_AI_CHAT_SESSIONS, []));
/** Throws when they are still there afterwards: a deletion must not claim more
 *  than it did. */
export const deleteChatSessions = (): void => {
    localStorage.removeItem(KEY_AI_CHAT_SESSIONS);
    if (localStorage.getItem(KEY_AI_CHAT_SESSIONS) !== null) throw new Error("not deleted");
};
export const setChatSessions = (sessions: readonly ChatSession[]): void =>
    safeSet(KEY_AI_CHAT_SESSIONS, pruneSessions(sessions));

// Version the user chose to skip in the update popup, so we don't nag about
// it on every launch. A newer release has a different version string and
// prompts again.
const KEY_SKIPPED_UPDATE = "paperling:skippedUpdateVersion";
export const getSkippedUpdateVersion = (): string | null =>
    safeGet<string | null>(KEY_SKIPPED_UPDATE, null);
export const setSkippedUpdateVersion = (v: string): void => safeSet(KEY_SKIPPED_UPDATE, v);

const KEY_AI_ENDPOINT = "paperling:aiEndpoint";
const KEY_AI_MODEL = "paperling:aiModel";
const KEY_AI_API_KEY = "paperling:aiApiKey";

// AI API key now lives in the OS keychain (SECURITY-01), accessed via the
// get_ai_key / set_ai_key Tauri commands. To keep getAIConfig() synchronous (it
// seeds React useState initializers), the key is mirrored into a module cache
// that initAIKey() hydrates once. Where there is no keychain (a Linux box
// without a Secret Service) a key works until the app closes, and the user is
// told so; it is never put into localStorage in plain text.
let cachedAIKey = "";
let aiKeyLoad: Promise<void> | null = null;

/** What the keychain holds, null when a failed write leaves that unknown. */
let lastPersistedAIKey: string | null = "";
let aiKeySaveChain: Promise<void> = Promise.resolve();
let aiKeyDebounceTimer: number | null = null;
let pendingAIKeyWrite: string | null = null;

function dispatchSetAIKey(key: string): Promise<void> {
    lastPersistedAIKey = key;
    aiKeySaveChain = aiKeySaveChain
        .then(() => import("@tauri-apps/api/core"))
        .then(({ invoke }) => invoke("set_ai_key", { key }))
        .then(() => { try { localStorage.removeItem(KEY_AI_API_KEY); } catch {/* ignore */} })
        .catch((err) => {
            console.error("Could not securely persist the AI API key:", err);
            // Never stored, so entering the same key again must try again. And an
            // older key may still be there, so clearing the field must delete it.
            if (lastPersistedAIKey === key) lastPersistedAIKey = null;
            // It is never written anywhere else in plain text; say that it is gone
            // after a restart (Linux without a Secret Service). AI-19.
            const messageKey = key ? "settings.aiKeyNotStored" : "settings.aiKeyNotDeleted";
            window.dispatchEvent(new CustomEvent("paperling:notify", { detail: { messageKey, type: "error" } }));
        });
    return aiKeySaveChain;
}

export function flushPendingAIKey(): void {
    if (aiKeyDebounceTimer !== null) {
        window.clearTimeout(aiKeyDebounceTimer);
        aiKeyDebounceTimer = null;
    }
    if (pendingAIKeyWrite !== null) {
        const key = pendingAIKeyWrite;
        pendingAIKeyWrite = null;
        if (key !== lastPersistedAIKey) void dispatchSetAIKey(key);
    }
}

/** Resolves once the key is here, for every caller: Settings waits for it too,
 *  or its empty field would be saved over the key on close. AI-20. */
export function initAIKey(): Promise<void> {
    return (aiKeyLoad ??= loadAIKey());
}

async function loadAIKey(): Promise<void> {
    try {
        const { invoke } = await import("@tauri-apps/api/core");
        cachedAIKey = await invoke<string>("get_ai_key");
        lastPersistedAIKey = cachedAIKey;
        // One-time migration: move any legacy plaintext key into the keychain.
        if (!cachedAIKey) {
            const legacy = safeGet<string>(KEY_AI_API_KEY, "");
            if (legacy) {
                cachedAIKey = legacy;
                lastPersistedAIKey = legacy;
                try {
                    await invoke("set_ai_key", { key: legacy });
                    localStorage.removeItem(KEY_AI_API_KEY);
                } catch {/* keychain unavailable — leave the localStorage copy */}
            }
        }
    } catch {
        // No keychain available — fall back to the legacy localStorage value.
        cachedAIKey = safeGet<string>(KEY_AI_API_KEY, "");
    }
}

/** Which service the stored key is for. Without it, switching the provider sent
 *  the key of one company to another. Not there for keys from before 1.6; those
 *  belong to the address that is set. AI-21. */
const KEY_AI_KEY_ORIGIN = "paperling:aiKeyOrigin";
const originOf = (endpoint: string): string | null => {
    try { return new URL(endpoint).origin; } catch { return null; }
};

export const getAIConfig = (): { endpoint: string; model: string; apiKey: string } => {
    const endpoint = safeGet<string>(KEY_AI_ENDPOINT, "");
    const owner = safeGet<string | null>(KEY_AI_KEY_ORIGIN, null);
    const origin = originOf(endpoint);
    return {
        endpoint,
        model: safeGet<string>(KEY_AI_MODEL, ""),
        // Prefer the hydrated keychain value; fall back to a (legacy) localStorage
        // key before initAIKey() has resolved or when no keychain is present.
        apiKey: owner && origin && owner !== origin ? "" : cachedAIKey || safeGet<string>(KEY_AI_API_KEY, ""),
    };
};

/** Without `apiKey` the stored key stays as it is, for the service it was for. */
export const setAIConfig = (cfg: { endpoint: string; model: string; apiKey?: string }, immediateKey = false): void => {
    if (cfg.apiKey === undefined && !safeGet<string | null>(KEY_AI_KEY_ORIGIN, null)) {
        const owner = originOf(safeGet<string>(KEY_AI_ENDPOINT, ""));
        if (owner) safeSet(KEY_AI_KEY_ORIGIN, owner);
    }
    safeSet(KEY_AI_ENDPOINT, cfg.endpoint);
    safeSet(KEY_AI_MODEL, cfg.model);
    if (cfg.apiKey === undefined) return;
    const owner = cfg.apiKey ? originOf(cfg.endpoint) : null;
    if (owner) safeSet(KEY_AI_KEY_ORIGIN, owner);
    else try { localStorage.removeItem(KEY_AI_KEY_ORIGIN); } catch {/* ignore */}
    if (cfg.apiKey === "") {
        try { localStorage.removeItem(KEY_AI_API_KEY); } catch {/* ignore */}
    }
    cachedAIKey = cfg.apiKey;
    if (cfg.apiKey === lastPersistedAIKey) {
        // Typed and taken back: the change still waiting must not be stored.
        pendingAIKeyWrite = null;
        return;
    }
    pendingAIKeyWrite = cfg.apiKey;
    if (immediateKey || typeof window === "undefined") {
        flushPendingAIKey();
        return;
    }
    if (aiKeyDebounceTimer !== null) window.clearTimeout(aiKeyDebounceTimer);
    aiKeyDebounceTimer = window.setTimeout(() => {
        aiKeyDebounceTimer = null;
        flushPendingAIKey();
    }, 350);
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
