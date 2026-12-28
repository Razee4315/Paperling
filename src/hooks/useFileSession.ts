import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useDocumentNavigation } from "./useDocumentNavigation";
import { t } from "../i18n";
import {
  adoptOpenedVersion, hasPendingSave, hasPendingSaveWithin, idleWriteToken, isRevisionConflict, prepareSaveTarget, readTextFile,
  ProviderCacheError, releaseClosedVersions, retargetEncodings, saveTextFile, statBeforeWrite, type FileEncoding,
} from "../utils/fileIO";
import { invoke } from "@tauri-apps/api/core";
import { ask, open, save } from "@tauri-apps/plugin-dialog";

import type { ViewMode } from "../components/ModeToggle";
import type { ToastType } from "./useToast";
import { autosaveRetryDelay, useAutosave } from "./useAutosave";
import { SaveOwnership } from "../utils/saveOwnership";
import { useExternalChangeWatcher } from "./useExternalChangeWatcher";
import { subscribeExternalChecks, type ExternalCheckTrigger } from "../utils/externalCheck";
import { decideDiskChange } from "../utils/diskGuard";
import { IS_MOBILE, isTauri } from "../utils/platform";
import { errMessage } from "../utils/errors";
import { describeFileError, fileErrorKind, needsTheUser } from "../utils/fileErrors";
import { fileHistory } from "../utils/fileHistory";
import { acknowledgeOpen, parseDownloadsSentinel, saveToDownloads } from "../utils/nativePicker";
import { normalizeMarkdownFileName } from "../utils/mobileFiles";
import {
  addRecentFile,
  getLastFile,
  getOpenInReader,
  getReopenSession,
  getRecentFiles,
  getSession,
  setLastFile,
  setSession,
  type SessionTab,
} from "../utils/persistence";
import {
  collectBufferBackups,
  collectDirtyTabs as computeDirtyTabs,
  findReusableUntitledTab,
  findTabByPath,
  isTabDirty,
  samePath,
  pathKey,
  moveTab,
  nextActiveAfterClose,
  nextUntitledName,
  type DirtyTab,
  type TabState,
} from "../utils/tabsModel";
import { type BufferBackup, adoptBufferBackup, loadBufferBackups, matchesBackupOriginal, saveBufferBackups, separatePendingBackup } from "../utils/bufferBackup";
import { dirOf, joinPath, lastUsedDirectory, suggestFileName } from "../utils/saveName";
import { DOCUMENT_EXTENSIONS, isHtmlPath, isPathWithin } from "../utils/documentPaths";

interface FileData {
  path: string;
  name: string;
  content: string;
  size: number;
  line_count: number;
  /** Last-modified time (ms since epoch) — used to detect external edits. */
  modified: number;
  /** How the file is stored; fileIO keeps it for the save. ENC-03. */
  encoding?: FileEncoding;
  revision?: string;
  hadBom?: boolean;
}

type ShowToast = (message: string, type?: ToastType) => void;

export interface UseFileSessionOptions {
    mode?: ViewMode;
    currentLine: number;
    autoSaveEnabled: boolean;
    isReviewActive: boolean;
    clearReview: () => void;
    setMode: Dispatch<SetStateAction<ViewMode>>;
    restoreTabMode?: (id: string) => void;
    showToast: ShowToast;
    /**
     * Where an untitled buffer should be saved. The desktop default opens the
     * OS save panel; mobile injects the in-app name prompt (SAF URIs from the
     * OS panel are unreadable by the Rust file commands). Resolves null on
     * cancel.
     */
    promptSavePath?: (defaultName: string | null, defaultDir?: string | null) => Promise<string | null>;
    /**
     * Called after a successful plain Save (Ctrl+S) of an already-saved file.
     * When provided it replaces the "File saved" toast: a toast over the text
     * on every habitual Ctrl+S was noise; the shell confirms in the status
     * bar instead. SAVE-07.
     */
    onSaved?: () => void;
    /** Tests can disable launch restoration without changing production behavior. */
    restoreOnMount?: boolean;
}

// The launch-file resolution must run exactly once per webview load. React
// StrictMode double-invokes effects in dev: without this guard the second run
// would find the CLI file already consumed (the backend take()s it) and start
// a racing last-session restore that can overwrite the just-opened file.
// Module-level on purpose — StrictMode remounts share module state.
let bootResolved = false;
/** Test-only: let a test run the once-per-load boot restore again. */
export function __resetBootForTests(): void {
  bootResolved = false;
}

/** Starts in a row after which a tab on an unreachable drive is given up. BOOT-05. */
const MAX_TAB_MISSES = 5;

export function useFileSession({
    mode = "code",
    currentLine,
    autoSaveEnabled: autosavePreferred,
    isReviewActive,
    clearReview,
    setMode,
    restoreTabMode,
    showToast,
    promptSavePath,
    onSaved,
    restoreOnMount = true,
}: UseFileSessionOptions) {
  // CLOSE-07 / UPD-07. An updater, a window close and a tab close own
  // separate decisions. A synchronous hold also catches a pending stat.
  // Starting a fresh debounce invalidates that stat even after Cancel.
  const [resumed, setResumed] = useState(0);
  const resumeGeneration = useRef(0);
  const resumeAutosave = useCallback(() => setResumed(++resumeGeneration.current), []);
  const [autosavePaused, setAutosavePaused] = useState(false);
  const autosavePausedRef = useRef(false);
  const pauseAutosave = useCallback((paused: boolean) => {
    if (autosavePausedRef.current === paused) return;
    autosavePausedRef.current = paused;
    setAutosavePaused(paused);
    if (!paused) resumeAutosave();
  }, [resumeAutosave]);
  const editGeneration = useRef(0);
  const getEditGeneration = useCallback(() => editGeneration.current, []);

  // File state
  const [filePath, setFilePath] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [content, setContentState] = useState("");
  const [originalContent, setOriginalContent] = useState("");
  const [fileSize, setFileSize] = useState(0);
  // Open-file tabs. The live state above is always the ACTIVE tab; `tabs` holds
  // the snapshots of every open file (incl. the active one). TABS-01.
  const [tabs, setTabs] = useState<TabState[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  // Bumped on every genuine document swap (tab switch, file open, new file) so
  // the editor can reset its undo history and Ctrl+Z can't reach into the
  // previously-shown document. See CodeEditor's docSwapId effect. TABS-03.
  const { docSwapId, getDocSwapId, bumpDocSwap, currentLineRef, requestLine, requestDocumentFocus } = useDocumentNavigation(
    activeTabId, mode, !isHtmlPath(filePath ?? fileName), currentLine,
  );
  // True while the launch-time file resolution (OS-opened CLI file, then
  // last-session restore) is still in flight. Shows a neutral splash instead
  // of flashing the WelcomeScreen for a frame. Whether a CLI file exists is
  // only known after asking the backend.
  const [booting, setBooting] = useState(restoreOnMount);
  const bootingRef = useRef(booting);
  bootingRef.current = booting;
  const [isLoading, setIsLoading] = useState(false);
  // Pending dirty-tab close, awaiting the Save/Discard/Cancel dialog. TABS-05.
  type ClosePrompt = { id: string; fileName: string };
  const [closeTabPrompt, showClosePrompt] = useState<ClosePrompt | null>(null);
  // A delayed save can complete after Cancel or after a new question for
  // the same tab. Only the exact question that started it may close a tab.
  const closePrompt = useRef<ClosePrompt | null>(null);
  const setCloseTabPrompt = useCallback((prompt: ClosePrompt | null) => {
    if (closePrompt.current && !prompt) resumeAutosave();
    closePrompt.current = prompt;
    showClosePrompt(prompt);
  }, [resumeAutosave]);

  // Save All can hide its question long before its picker or the native
  // shutdown finishes. Keep the hold through those phases. Only the owner
  // of the current phase may act on a late reply.
  type WindowClose = { phase: "prompt" | "saving" | "handoff"; generation: number; current: () => boolean };
  const [windowClose, commitWindowClose] = useState<WindowClose | null>(null);
  const windowCloseRef = useRef<WindowClose | null>(null);
  const setWindowClose = useCallback((phase: WindowClose["phase"] | null) => {
    const next: WindowClose | null = phase === null ? null : {
      phase, generation: editGeneration.current, current: () => windowCloseRef.current === next,
    };
    if (windowCloseRef.current && !next) resumeAutosave();
    windowCloseRef.current = next;
    commitWindowClose(next);
    return next;
  }, [resumeAutosave]);
  const hasPendingClose = useCallback(() => !!windowCloseRef.current || !!closePrompt.current, []);
  const isHandingOff = useCallback(() => windowCloseRef.current?.phase === "handoff", []);
  const sessionMounted = useRef(true);
  const isAutosaveHeld = useCallback((id: string | null) =>
    !sessionMounted.current || autosavePausedRef.current || !!windowCloseRef.current || closePrompt.current?.id === id, []);
  const autoSaveEnabled = autosavePreferred && !autosavePaused && !windowClose;
  useLayoutEffect(() => {
    sessionMounted.current = true;
    return () => {
      sessionMounted.current = false;
      windowCloseRef.current = null;
      closePrompt.current = null;
    };
  }, []);
  const reorderedDuringBoot = useRef(false);
  // Pending disk-conflict choice: the open file changed on disk while the buffer
  // had unsaved edits, and we're awaiting Keep-mine / Load-from-disk. EXT-02.
  // `diskMtime` is the on-disk mtime that raised the conflict, when the
  // conflict came from a parked tab / pre-write check that did NOT absorb it
  // into knownMtime — "Keep mine" absorbs it so the same change can't re-raise
  // the dialog forever. EXT-04.
  const [conflictPrompt, setConflictPromptState] = useState<{ fileName: string; diskMtime?: number } | null>(null);
  // Synchronous mirror: snapshotActiveTab (called while leaving a tab, before
  // any re-render) must know whether the tab being left has an open conflict.
  const conflictPromptRef = useRef(conflictPrompt);
  const conflictPendingRef = useRef(conflictPrompt != null);
  const setConflictPrompt = useCallback((next: { fileName: string; diskMtime?: number } | null) => {
    conflictPromptRef.current = next;
    conflictPendingRef.current = next != null;
    setConflictPromptState(next);
  }, []);

  // === Tabs (snapshot-swap) ===
  // The live state (filePath/content/…) IS the active tab. `tabsRef`/`liveRef`
  // mirror state synchronously so the open/switch/close helpers can read and
  // commit without waiting for a re-render. We snapshot the active tab before
  // leaving it and restore the target's snapshot into the live state — so every
  // single-file system (autosave, AI review, external-change) is untouched. TABS-01.
  const tabSeqRef = useRef(0);
  const tabsRef = useRef<TabState[]>([]);
  // A folder replacement belongs to the loaded document, not just its
  // path or tab id. Allocate tokens only for open search hits. Switching
  // tabs, editing and saving in place preserve them. Replacing the
  // document, closing it or moving it to another path retires them.
  const bufferOwners = useRef(new Map<string, symbol>());
  // Saving As reserves the destination across prompts, writes, and the
  // final tab update. A delayed open must never replace that draft. TABS-26.
  const pendingTargets = useRef(new Set<string>());
  const downloads = useRef(new Set<string>());
  const manualSaves = useRef(new SaveOwnership());
  // Save As must protect its source too. Saving a copy should not silently
  // change the original during a long picker, confirmation or native write.
  // Multiple copies can overlap after the picker closes. SAVE-18.
  const retargets = useRef(new Map<symbol, {
    id: string; source: string | null; stillWanted?: () => boolean;
  }>());
  const isReserved = useCallback((id: string, path: string | null) => {
    for (const ticket of retargets.current.values()) {
      if (ticket.id === id && (ticket.source === path || samePath(ticket.source, path)) &&
          (!ticket.stillWanted || ticket.stillWanted())) return true;
    }
    return false;
  }, []);
  const isWriting = useCallback((id: string, path: string | null) =>
    manualSaves.current.has(id) || hasPendingSave(path), []);
  const isSaving = useCallback((id?: string) => {
    if (id === undefined) return retargets.current.size !== 0 || manualSaves.current.has() || hasPendingSave();
    const path = tabsRef.current.find((entry) => entry.id === id)?.filePath ?? null;
    return isWriting(id, path) || isReserved(id, path);
  }, [isReserved, isWriting]);
  const canReuseTab = useCallback((tab: TabState) =>
    !tab.filePath && closePrompt.current?.id !== tab.id &&
    !isReserved(tab.id, null) && !manualSaves.current.has(tab.id), [isReserved]);
  const resolvingConflict = useRef<typeof conflictPrompt>(null);
  useEffect(() => {
    // Keep the verified revision while a published copy waits for a
    // newer receipt. A tab switch can run this cleanup in that window.
    if (!booting) releaseClosedVersions([
      ...tabs.flatMap((tab) => tab.filePath ? [tab.filePath] : []), ...pendingTargets.current,
    ]);
  }, [tabs, booting]);
  const readsInProgress = useRef(new Map<symbol, readonly string[]>());
  // Reserve paths while asynchronous reads are waiting, including entries
  // already read but not yet published by the session restore pool. FILES-16.
  const reserveReads = useCallback((paths: readonly string[]) => {
    const token = Symbol();
    readsInProgress.current.set(token, paths);
    return () => { readsInProgress.current.delete(token); };
  }, []);
  const isPathInUse = useCallback((path: string, includeOpen: boolean): boolean => {
    const within = (candidate: string) => isPathWithin(candidate, path);
    for (const pending of readsInProgress.current.values()) if (pending.some(within)) return true;
    for (const target of pendingTargets.current) if (within(target)) return true;
    return hasPendingSaveWithin(path) || tabsRef.current.some((tab) =>
      !!tab.filePath && within(tab.filePath) && (includeOpen || isSaving(tab.id)));
  }, [isSaving]);

  // Avoid an IndexedDB transaction per background file at startup. Promote
  // each restored baseline once, on activation or the first background edit.
  const deferredHistory = useRef(new Set<string>());
  const protectHistory = useCallback((tab: TabState) => {
    if (deferredHistory.current.delete(tab.id) && tab.filePath) {
      void fileHistory.record(tab.filePath, tab.originalContent, "opened");
    }
  }, []);
  // HOT-08: records not yet published as tabs must survive interim backup
  // writes while the active-first launch is still reading background notes.
  const pendingBootBackupsRef = useRef<ReturnType<typeof loadBufferBackups>>([]);
  const detachedDuringBoot = useRef(false);
  // True when the launch found a saved session but could read none of it, so
  // the empty tab strip is not the user's doing. BOOT-05.
  const sessionUnreadableRef = useRef(false);
  // Saved tabs whose folder can't be reached right now. They stay in the saved
  // session, so they come back once the drive does. BOOT-05.
  const awayTabsRef = useRef<SessionTab[]>([]);
  // The ones that were already away last time: read once the start is over.
  const lateTabsRef = useRef<SessionTab[]>([]);
  // TABS-27. A second open can publish, save and close one file while an
  // older batch still waits for another. Only that path loses its place.
  // Register outstanding intentions separately from disk reservations:
  // a queued drive retry or a drop may not have started reading yet.
  const pendingOpens = useRef(new Set<Set<string>>());
  const watchOpens = useCallback((paths: readonly string[]) => {
    const wanted = new Set(paths.map(pathKey));
    pendingOpens.current.add(wanted);
    return {
      current: (path: string) => sessionMounted.current && wanted.has(pathKey(path)),
      release: () => { pendingOpens.current.delete(wanted); wanted.clear(); },
    };
  }, []);
  const dismissOpens = useCallback((path: string) => {
    const key = pathKey(path);
    for (const wanted of pendingOpens.current) wanted.delete(key);
    if (bootingRef.current) {
      // TABS-29. The app may quit before a slow sibling answers. Keep
      // unseen text, but never let it write to the dismissed path on restart.
      const pending = pendingBootBackupsRef.current;
      for (const [index, draft] of pending.entries()) {
        if (!samePath(draft.filePath, path)) continue;
        pending[index] = separatePendingBackup(draft);
        detachedDuringBoot.current = true;
      }
      // Normal session persistence waits for the pool. Remove just this
      // path now, preserving any siblings that have yet to appear.
      const previous = getSession();
      if (previous) {
        const retained = previous.tabs.filter((tab) => !samePath(tab.path, path));
        if (retained.length !== previous.tabs.length) {
          const index = retained.indexOf(previous.tabs[previous.activeIndex]);
          const activeIndex = index >= 0 ? index : Math.min(previous.activeIndex, retained.length - 1);
          setSession(retained.length ? { tabs: retained, activeIndex } : null);
        }
      }
    }
    // An open and a close can share one render. Forget the previous
    // session's retry even if persistSession never saw the tab open.
    sessionUnreadableRef.current = false;
    lateTabsRef.current = lateTabsRef.current.filter((tab) => !samePath(tab.path, path));
    awayTabsRef.current = awayTabsRef.current.filter((tab) => !samePath(tab.path, path));
  }, []);
  const activeTabIdRef = useRef<string | null>(null);
  // Stack of recently-closed tabs (path + caret line) for Ctrl+Shift+T. Only
  // saved files are recoverable; untitled buffers aren't pushed. TABS-15.
  const closedTabsRef = useRef<{ path: string; cursorLine?: number }[]>([]);
  const liveRef = useRef({ filePath, fileName, content, originalContent, fileSize });
  // Known on-disk modified time (ms). Compared against a fresh stat on window
  // focus to detect the file changing under us (sync tools, other editors).
  const knownMtimeRef = useRef(0);
  // Paths whose background autosave is parked because the file changed on disk
  // under a dirty buffer (keyed by pathKey(path) for Windows case-folding). EXT-03.
  const parkedAutosavePathsRef = useRef<Map<string, number>>(null!);
  if (parkedAutosavePathsRef.current === null) parkedAutosavePathsRef.current = new Map();
  // Monotonic sequence for active-tab navigation / file loads so a slow read
  // that finishes after the user switched tabs appends in the background
  // instead of clobbering live edits.
  const loadSeqRef = useRef(0);
  // A same-page jump or even a link lookup supersedes any pending open.
  // Cancel at intent time, before a stat or picker can yield to a slower read.
  const beginLink = useCallback(() => {
    const sequence = ++loadSeqRef.current;
    const origin = activeTabIdRef.current;
    const path = liveRef.current.filePath;
    return () => sequence === loadSeqRef.current && activeTabIdRef.current === origin &&
      liveRef.current.filePath === path;
  }, []);
  const loadingCountRef = useRef(0);
  // The file whose external reload last failed, so a file that stays locked is
  // reported once instead of on every 1.5 s check. EXT-19.
  const failedReloadRef = useRef<string | null>(null);
  // The last Ctrl+S that failed, so autosave does not repeat its message. SAVE-10.
  const toldSaveFailedRef = useRef({ key: "", at: 0 });
  // Tracks whether localStorage currently holds a buffer backup so clean tab
  // switches skip redundant saveBufferBackups / localStorage.removeItem work.
  const hadBackupsRef = useRef(false);
  // Latest content + originalContent + filePath are kept synchronously in refs
  // via `commitLive` and `setContent` so rapid same-tick actions never read
  // pre-render values (TABS-21).
  const contentRef = useRef(content);
  const originalContentRef = useRef(originalContent);
  const getLiveNote = useCallback(() => contentRef.current, []);
  // The history buttons can be pressed again before React renders the
  // destination. Read the same synchronous location that tab restore uses.
  const getNavPosition = useCallback(() => {
    const path = liveRef.current.filePath;
    return path ? { path, line: currentLineRef.current } : null;
  }, [currentLineRef]);
  const revealNoteLine = useCallback((path: string | null, line: number, focus = false, keepSplit = false) => {
    if (!activeTabIdRef.current || (path === null ? filePathRef.current !== null : !samePath(filePathRef.current, path))) return;
    if (!keepSplit && isHtmlPath(path ?? liveRef.current.fileName)) setMode("code");
    requestLine(line, false, focus);
  }, [requestLine, setMode]);
  const filePathRef = useRef(filePath);
  // Whether an AI review is pending, mirrored into a ref for the focus-time
  // external-change watcher (registered once, so it can't read state directly).
  // AI-01.
  const reviewActiveRef = useRef(isReviewActive);
  reviewActiveRef.current = isReviewActive;

  // Synchronous setter + batch commit for live buffer fields (TABS-21).
  const setContent: Dispatch<SetStateAction<string>> = useCallback((action) => {
    const prev = contentRef.current;
    const next = typeof action === "function" ? action(prev) : action;
    if (next !== prev) editGeneration.current++;
    liveRef.current = { ...liveRef.current, content: next };
    contentRef.current = next;
    setContentState(next);
  }, []);

  const commitLive = useCallback((patch: Partial<{
    filePath: string | null;
    fileName: string | null;
    content: string;
    originalContent: string;
    fileSize: number;
    knownMtime: number;
  }>) => {
    const prev = liveRef.current;
    const next = {
      filePath: patch.filePath !== undefined ? patch.filePath : prev.filePath,
      fileName: patch.fileName !== undefined ? patch.fileName : prev.fileName,
      content: patch.content !== undefined ? patch.content : prev.content,
      originalContent: patch.originalContent !== undefined ? patch.originalContent : prev.originalContent,
      fileSize: patch.fileSize !== undefined ? patch.fileSize : prev.fileSize,
    };
    if (next.content !== prev.content || next.filePath !== prev.filePath) editGeneration.current++;
    liveRef.current = next;
    filePathRef.current = next.filePath;
    contentRef.current = next.content;
    originalContentRef.current = next.originalContent;
    if (patch.knownMtime !== undefined) knownMtimeRef.current = patch.knownMtime;
    if (patch.filePath !== undefined) setFilePath(patch.filePath);
    if (patch.fileName !== undefined) setFileName(patch.fileName);
    if (patch.content !== undefined) setContentState(patch.content);
    if (patch.originalContent !== undefined) setOriginalContent(patch.originalContent);
    if (patch.fileSize !== undefined) setFileSize(patch.fileSize);
  }, []);

  // Derived state
  const providerPending = useMemo(() => tabs.some((tab) => tab.id === activeTabId && tab.providerPending), [tabs, activeTabId]);
  const isDirty = providerPending || content !== originalContent;
  // "Has a buffer" — true once a file is opened OR a blank Untitled buffer is started.
  const hasFile = filePath !== null || fileName !== null;

  const commitTabs = useCallback((next: TabState[]) => {
    if (next.length !== tabsRef.current.length || next.some((tab, index) => {
      const previous = tabsRef.current[index];
      return tab.id !== previous.id || tab.filePath !== previous.filePath || tab.content !== previous.content ||
        !!tab.providerPending !== !!previous.providerPending;
    })) editGeneration.current++;
    tabsRef.current = next;
    setTabs(next);
  }, []);
  // ANDR-22. Only the originating tab may own a provider-only save.
  // The cache text and timestamp remain the real baseline for the next
  // manual revision check, even when the user undid the edit mid-write.
  const reportProviderFailure = useCallback((id: string | null, path: string, error: ProviderCacheError) => {
    if (!sessionMounted.current || !id) return;
    const owner = tabsRef.current.find((tab) => tab.id === id);
    if (!owner || !samePath(owner.filePath, path)) return;
    if (!owner.providerPending) {
      commitTabs(tabsRef.current.map((tab) => tab === owner ? { ...tab, providerPending: true } : tab));
    }
    showToast(error.message, "error");
  }, [commitTabs, showToast]);
  const setActiveTab = useCallback((id: string | null) => {
    activeTabIdRef.current = id;
    setActiveTabId(id);
  }, []);
  const newTabId = useCallback(() => `tab-${++tabSeqRef.current}`, []);

  const getOpenPaths = useCallback(() =>
    tabsRef.current.flatMap((tab) => tab.filePath ? [tab.filePath] : []), []);
  // Every open tab that has unsaved changes, reading the ACTIVE tab from live
  // state (its stored snapshot lags until the next switch) and the rest from
  // their snapshots. Used by the window-close guard so background tabs can't be
  // discarded silently. The dirty-collection logic itself is a pure helper so it
  // stays unit-testable; this wrapper just feeds it the current refs. TABS-04.
  const collectDirtyTabs = useCallback(
    (): DirtyTab[] => computeDirtyTabs(tabsRef.current, activeTabIdRef.current, liveRef.current),
    [],
  );

  // True while the background-autosave guard has parked this path because the
  // file changed on disk under a dirty buffer. The window-close "Save all"
  // consults this so it can't write (or silently discard) a conflicted buffer.
  // EXT-03.
  const isAutosaveParked = useCallback(
    (path: string | null | undefined): boolean => !!path && parkedAutosavePathsRef.current.has(pathKey(path)),
    [],
  );

  // Write the live editor state back into the active tab's entry.
  const snapshotActiveTab = useCallback(() => {
    const id = activeTabIdRef.current;
    if (!id) return;
    const live = liveRef.current;
    // Leaving a tab while its disk-conflict dialog is open must NOT count as
    // "keep mine": park it under pathKey instead so switching back re-raises it. EXT-04.
    const pending = conflictPromptRef.current;
    if (pending && live.filePath && live.content !== live.originalContent) {
      parkedAutosavePathsRef.current.set(pathKey(live.filePath), pending.diskMtime ?? knownMtimeRef.current);
    }
    commitTabs(
      tabsRef.current.map((tab) =>
        tab.id === id
          ? {
              ...tab,
              filePath: live.filePath,
              fileName: live.fileName ?? "Untitled.md",
              content: live.content,
              originalContent: live.originalContent,
              fileSize: live.fileSize,
              knownMtime: knownMtimeRef.current,
              cursorLine: currentLineRef.current,
            }
          : tab,
      ),
    );
  }, [commitTabs]);

  // Load a tab's stored snapshot into the live editor state.
  const applyTabToLive = useCallback(
    (tab: TabState) => {
      protectHistory(tab);
      restoreTabMode?.(tab.id);
      clearReview();
      setConflictPrompt(null);
      bumpDocSwap();
      commitLive({
        filePath: tab.filePath,
        fileName: tab.fileName,
        content: tab.content,
        originalContent: tab.originalContent,
        fileSize: tab.fileSize,
        knownMtime: tab.knownMtime,
      });
      // A tab parked by the background-autosave guard has external changes the
      // user hasn't reviewed. Raising the conflict dialog here parks the
      // ACTIVE autosave (conflictPending) until Keep-mine / Load-from-disk. EXT-03.
      const parkedKey = tab.filePath ? pathKey(tab.filePath) : null;
      if (parkedKey && parkedAutosavePathsRef.current.has(parkedKey)) {
        setConflictPrompt({ fileName: tab.fileName, diskMtime: parkedAutosavePathsRef.current.get(parkedKey) });
      }
      if (tab.filePath) setLastFile(tab.filePath);
      requestLine(tab.cursorLine ?? 1, true);
    },
    [bumpDocSwap, clearReview, commitLive, protectHistory, requestLine, restoreTabMode, setConflictPrompt],
  );

  // Switch to an already-open tab, snapshotting the current one first.
  const activateTab = useCallback(
    (id: string) => {
      if (id === activeTabIdRef.current) {
        loadSeqRef.current++;
        return;
      }
      snapshotActiveTab();
      const target = tabsRef.current.find((tab) => tab.id === id);
      if (!target) return;
      loadSeqRef.current += 1;
      setActiveTab(id);
      applyTabToLive(target);
    },
    [applyTabToLive, setActiveTab, snapshotActiveTab],
  );

  // Switch to the previous / next tab (Alt+Left / Alt+Right), wrapping around.
  const cycleTab = useCallback(
    (delta: number) => {
      const list = tabsRef.current;
      if (list.length < 2) return;
      const index = list.findIndex((tab) => tab.id === activeTabIdRef.current);
      if (index === -1) return;
      activateTab(list[(index + delta + list.length) % list.length].id);
    },
    [activateTab],
  );

  // Load a file directly from disk into the tab model. Resolves false only
  // when `keepEdits` declined the load (see below), true otherwise. A
  // `keepEdits` load that can't read the file rejects; see the catch.
  const loadFileDirect = useCallback(
    async (
      path: string,
      { keepEdits = false, prefetched, resolving = false, dropSequence, onShown }: {
        keepEdits?: boolean; prefetched?: FileData; resolving?: boolean; dropSequence?: number;
        onShown?: () => void;
      } = {},
    ): Promise<boolean> => {
      const outgoing = filePathRef.current;
      const startMtime = knownMtimeRef.current;
      const startId = activeTabIdRef.current;
      const token = idleWriteToken();
      const mySeq = keepEdits ? loadSeqRef.current : (dropSequence ?? ++loadSeqRef.current);
      // Preserve the file we're leaving in its tab before overwriting live state.
      snapshotActiveTab();
      const release = reserveReads([path]);
      const opening = watchOpens([path]);
      loadingCountRef.current += 1;
      setIsLoading(true);
      try {
        if (pendingTargets.current.has(pathKey(path))) return false;
        const fileData = prefetched ?? (await readTextFile<FileData>(path, { probe: true }));
        if (!opening.current(path)) {
          if (keepEdits) throw new Error("Reload superseded");
          return false;
        }
        if (pendingTargets.current.has(pathKey(fileData.path))) return false;
        if (failedReloadRef.current === pathKey(path)) failedReloadRef.current = null;
        // The user left this file while the watcher's reload was reading it.
        // Applying the read would pull them back and overwrite the tab's
        // unsaved text. The tab refreshes through the background check. EXT-11.
        if (keepEdits && (!samePath(filePathRef.current, path) || startId !== activeTabIdRef.current ||
          mySeq !== loadSeqRef.current || startMtime !== knownMtimeRef.current ||
          token === null || token !== idleWriteToken() || conflictPromptRef.current || reviewActiveRef.current)) {
          throw new Error("Reload superseded");
        }
        // An external-change reload only starts on a clean buffer, but the
        // user can type while the file is being read; applying it would drop
        // those keystrokes. With the 1.5 s interval check (EXT-07) that is a
        // live race while someone types next to an agent editing the same
        // note. Decline, and let the caller raise the conflict dialog. EXT-09.
        if (keepEdits && samePath(filePathRef.current, path) && contentRef.current !== originalContentRef.current) {
          return false;
        }
        const loaded = {
          filePath: fileData.path,
          fileName: fileData.name,
          content: fileData.content,
          originalContent: fileData.content,
          fileSize: fileData.size,
          knownMtime: fileData.modified ?? 0,
        };
        // A newer navigation/open/new-file/tutorial landed while this read was
        // in flight: append cleanly as a background tab instead of stealing
        // focus or clobbering the active tab's live edits.
        // TABS-29. The newer tab may already have closed. An undismissed
        // read needs a visible owner when there is no foreground tab left.
        if (!keepEdits && mySeq !== loadSeqRef.current && activeTabIdRef.current !== null) {
          addRecentFile(fileData.path, fileData.name);
          const existing = findTabByPath(tabsRef.current, fileData.path);
          if (!existing) {
            commitTabs([...tabsRef.current, { id: newTabId(), ...loaded }]);
            adoptOpenedVersion(fileData.path, fileData);
          }
          return true;
        }
        // A delayed open can overlap another open or Save As. Even a
        // clean tab may already hold a newer, successfully saved version.
        const opened = findTabByPath(tabsRef.current, fileData.path);
        if (!keepEdits && !resolving && opened) {
          activateTab(opened.id);
          onShown?.();
          return false;
        }
        adoptOpenedVersion(fileData.path, fileData);
        // Snapshot again in case the user typed into the outgoing tab while the
        // disk read was in flight.
        if (!samePath(filePathRef.current, fileData.path)) {
          snapshotActiveTab();
        }
        // A fresh load is a clean slate for every overlay: a review pending from
        // the PREVIOUS file must not survive into this one (its merge view would
        // diff old-file content against the new document, and its chunk buttons
        // would write the old file's proposed text here), a stale conflict
        // prompt must not keep this file's saves parked, and any background
        // parking for this path is moot — we just read the disk version.
        // EXT-02 / AI-02.
        clearReview();
        setConflictPrompt(null);
        parkedAutosavePathsRef.current.delete(pathKey(fileData.path));
        const prevLive = liveRef.current;
        bumpDocSwap();
        commitLive({
          filePath: fileData.path,
          fileName: fileData.name,
          content: fileData.content,
          originalContent: fileData.content,
          fileSize: fileData.size,
          knownMtime: fileData.modified ?? 0,
        });
        // Track recents + last-opened for restore-on-launch.
        addRecentFile(fileData.path, fileData.name);
        setLastFile(fileData.path);
        // Upsert the tab: reuse an existing tab for this path (e.g. a reload),
        // otherwise open a new one. Either way it becomes active. TABS-01.
        const existing = findTabByPath(tabsRef.current, fileData.path);
        if (existing) {
          bufferOwners.current.delete(existing.id);
          commitTabs(tabsRef.current.map((tab) => (tab.id === existing.id ? { ...tab, ...loaded } : tab)));
          setActiveTab(existing.id);
        } else {
          const id = newTabId();
          const activeIdx = tabsRef.current.findIndex((tab) => tab.id === activeTabIdRef.current);
          const active = activeIdx >= 0 ? tabsRef.current[activeIdx] : undefined;
          const pristine =
            active && !active.filePath && !prevLive.filePath && prevLive.content === "" && prevLive.originalContent === "" && canReuseTab(active);
          if (pristine) {
            const next = [...tabsRef.current];
            next[activeIdx] = { id, ...loaded };
            commitTabs(next);
          } else {
            commitTabs([...tabsRef.current, { id, ...loaded }]);
          }
          setActiveTab(id);
        }
        // Snap the new file to the top — but not on a same-path external reload,
        // which should keep the reader where they were. NAV-04.
        if (!samePath(outgoing, fileData.path)) {
          requestLine(1, true);
        }
        if (!samePath(outgoing, fileData.path) && getOpenInReader()) setMode("preview");
        onShown?.();
      } catch (error) {
        // The watcher must hear that nothing was reloaded. It used to record
        // the new mtime anyway (and toast "reloaded"), so a file another
        // program still held open kept its OLD text here, marked clean and up
        // to date, and the next save overwrote the external edit without
        // asking. Rejecting keeps the old mtime: the next check retries, and a
        // save before then raises the conflict. EXT-19.
        if (!opening.current(path)) {
          // A false reload result requests a conflict. The old tab is gone
          // even if the user reopened its path with the same timestamp.
          if (keepEdits) throw error;
          return false;
        }
        if (keepEdits) {
          if (error instanceof Error && error.message === "Reload superseded") throw error;
          if (samePath(filePathRef.current, path) && failedReloadRef.current !== pathKey(path)) {
            failedReloadRef.current = pathKey(path);
            console.error("Failed to reload file:", error);
            showToast(describeFileError(error, path, "open"), "error");
          }
          throw error;
        }
        console.error("Failed to load file:", error);
        showToast(describeFileError(error, path, "open"), "error");
      } finally {
        opening.release();
        release();
        loadingCountRef.current = Math.max(0, loadingCountRef.current - 1);
        if (loadingCountRef.current === 0) setIsLoading(false);
      }
      return true;
    },
    [activateTab, bumpDocSwap, canReuseTab, clearReview, commitLive, commitTabs, newTabId, requestLine, reserveReads, setActiveTab, setConflictPrompt, setMode, showToast, snapshotActiveTab, watchOpens],
  );

  // Open a file: if it's already in a tab, just switch to it (preserving any
  // unsaved edits there); otherwise load it into a new tab. With tabs there's no
  // need to prompt before opening — the current file stays open in its own tab.
  // Resolves whether this file is now the one on screen: it is not when it could
  // not be read, or when the user moved on meanwhile, and a caller that goes to a
  // line next would move the caret in the wrong note. SEARCH-02.
  const loadFile = useCallback(
    async (path: string): Promise<boolean> => {
      const existing = findTabByPath(tabsRef.current, path);
      if (existing) activateTab(existing.id);
      else {
        // TABS-29. An older open can legitimately fill an empty window.
        // Acknowledge only its actual activation, never a background result
        // or a different request that happened to open the same path.
        let shownAt: number | undefined;
        await loadFileDirect(path, { onShown: () => { shownAt = loadSeqRef.current; } });
        if (shownAt !== loadSeqRef.current) return false;
      }
      return samePath(filePathRef.current, path);
    },
    [activateTab, loadFileDirect],
  );

  // Keep the order of a multi-file drop, but take its navigation position
  // before the first get_file_info. A later link or tab switch keeps focus.
  const beginDocumentDrop = useCallback((paths: readonly string[]) => {
    const opening = watchOpens(paths);
    let sequence = paths.length ? ++loadSeqRef.current : loadSeqRef.current;
    // TABS-28. All images belong to the note under the original drop.
    // A tab switch (even away and back) or a document earlier in this
    // batch can swap the live buffer before React renders the new tab.
    const imageOrigin = {
      activeTabId: activeTabIdRef.current, filePath: liveRef.current.filePath,
      docSwapId: getDocSwapId(), reviewing: reviewActiveRef.current,
    };
    return {
      imageOrigin,
      canInsertImage: () => sessionMounted.current && !isHandingOff() && !imageOrigin.reviewing && !reviewActiveRef.current &&
        activeTabIdRef.current === imageOrigin.activeTabId && getDocSwapId() === imageOrigin.docSwapId &&
        liveRef.current.filePath === imageOrigin.filePath,
      release: opening.release,
      open: async (path: string) => {
        if (!opening.current(path) || isHandingOff()) return;
        const tab = findTabByPath(tabsRef.current, path);
        if (!tab) {
          await loadFileDirect(path, { dropSequence: sequence });
        } else if (sequence === loadSeqRef.current) {
          activateTab(tab.id);
          sequence = loadSeqRef.current;
        }
      },
    };
  }, [activateTab, getDocSwapId, isHandingOff, loadFileDirect, watchOpens]);

  // Reopen the most recently closed (saved) tab, restoring its caret line. TABS-15.
  const reopenClosedTab = useCallback(async () => {
    const entry = closedTabsRef.current.pop();
    if (!entry) return;
    // Wait for the (async) read before jumping: a fixed 150ms timer lost the
    // race on slow disks and moved the caret in the PREVIOUS document. TABS-19.
    // The file may be gone, or the user may have moved on during the read:
    // the line belongs to this file, not to whatever is on screen. TABS-25.
    if (!(await loadFile(entry.path))) return;
    if (entry.cursorLine && entry.cursorLine > 1) revealNoteLine(entry.path, entry.cursorLine);
  }, [loadFile, revealNoteLine]);

  // Jump to a tab by position (Ctrl+1..8); index -1 means the last tab (Ctrl+9,
  // browser convention). TABS-16.
  const gotoTabByIndex = useCallback(
    (index: number) => {
      const list = tabsRef.current;
      if (list.length === 0) return;
      const target = index === -1 ? list[list.length - 1] : list[index];
      if (target) activateTab(target.id);
    },
    [activateTab],
  );

  // Remove a tab and refocus a neighbour (or fall back to the welcome screen).
  // No dirty check here — callers decide whether to prompt first. TABS-01.
  const finalizeCloseTab = useCallback(
    (id: string) => {
      // Remember saved tabs so Ctrl+Shift+T can reopen them. TABS-15.
      const closing = tabsRef.current.find((tab) => tab.id === id);
      bufferOwners.current.delete(id);
      if (closing?.filePath) {
        dismissOpens(closing.filePath);
        const isActiveClosing = id === activeTabIdRef.current;
        closedTabsRef.current.push({
          path: closing.filePath,
          cursorLine: isActiveClosing ? currentLineRef.current : closing.cursorLine,
        });
        if (closedTabsRef.current.length > 25) closedTabsRef.current.shift();
      }
      const isActive = id === activeTabIdRef.current;
      const nextId = nextActiveAfterClose(tabsRef.current, id);
      const remaining = tabsRef.current.filter((tab) => tab.id !== id);
      commitTabs(remaining);
      // Reopened, it gets a new id: its undo history can never be reached again.
      window.dispatchEvent(new CustomEvent("paperling:tab-closed", { detail: { id } }));
      if (!isActive) return;
      const target = nextId ? remaining.find((tab) => tab.id === nextId) : undefined;
      if (target) {
        loadSeqRef.current++;
        setActiveTab(target.id);
        applyTabToLive(target);
      } else {
        // Last tab closed — return to the clean welcome state.
        setActiveTab(null);
        clearReview();
        setConflictPrompt(null);
        bumpDocSwap();
        commitLive({
          filePath: null,
          fileName: null,
          content: "",
          originalContent: "",
          fileSize: 0,
          knownMtime: 0,
        });
        setLastFile(null);
      }
    },
    [applyTabToLive, bumpDocSwap, clearReview, commitLive, commitTabs, dismissOpens, setActiveTab, setConflictPrompt],
  );

  // Close a tab. A clean tab closes immediately; a dirty one opens the
  // Save / Discard / Cancel dialog (TABS-05).
  const closeTab = useCallback(
    (id: string) => {
      if (hasPendingClose()) return;
      const tab = tabsRef.current.find((entry) => entry.id === id);
      if (!tab) return;
      // CLOSE-06. Undo may currently match the old baseline while a
      // write is about to replace it. Re-check after that write finishes.
      if (isSaving(id)) {
        showToast(t("toast.saveInProgress"), "info");
        return;
      }
      const isActive = id === activeTabIdRef.current;
      const dirty = isTabDirty(tab, isActive ? liveRef.current : tab);
      if (dirty) {
        setCloseTabPrompt({
          id,
          fileName: isActive ? (liveRef.current.fileName ?? "Untitled.md") : tab.fileName,
        });
        return;
      }
      finalizeCloseTab(id);
    },
    [finalizeCloseTab, hasPendingClose, isSaving, setCloseTabPrompt, showToast],
  );

  // Shared pre-write disk guard: returns null when safe to write, or the
  // on-disk mtime (0 when unavailable) that differs from what the tab read/wrote.
  // EXT-06 / EXT-10 / EXT-13.
  const diskChangedSince = useCallback(async (
    path: string,
    known = knownMtimeRef.current,
    original = originalContentRef.current,
    isCurrent?: () => boolean,
  ): Promise<number | null> => {
    if (isCurrent && !isCurrent()) return 0;
    const info = await statBeforeWrite(path);
    if (isCurrent && !isCurrent()) return 0;
    // Our own newer write; an OLDER one of ours means the file was rolled
    // back, which the content comparison below still has to judge. EXT-17.
    if (info.ours && info.modified >= known) return null;
    const decision = decideDiskChange(known, info.modified);
    if (decision.kind === "unchanged") return null;
    if (decision.kind === "changed") return decision.diskMtime;
    if (typeof original !== "string") return null;
    // EXT-10 / CLOSE-07. Keep mine already adopted the reviewed disk
    // content as the baseline. Compare it again without a timestamp.
    // A cancelled stat cannot consume approval, and a subsequent change
    // gets its own question even when the shell provides no revision.
    const disk = await readTextFile<{ content: string }>(path, { recordHistory: false }).catch(() => null);
    // Not readable is not the same as unchanged: ask before writing over it. EXT-24.
    if (disk === null || typeof disk.content !== "string") return info.modified;
    return disk.content === original ? null : info.modified;
  }, []);

  // The effective save target for a tab, reading the active tab from live state.
  const getTabSaveData = useCallback((id: string) => {
    const tab = tabsRef.current.find((entry) => entry.id === id);
    if (!tab) return null;
    const isActive = id === activeTabIdRef.current;
    const live = liveRef.current;
    return {
      filePath: isActive ? live.filePath : tab.filePath,
      fileName: isActive ? (live.fileName ?? "Untitled.md") : tab.fileName,
      content: isActive ? live.content : tab.content,
      originalContent: isActive ? live.originalContent : tab.originalContent,
      knownMtime: isActive ? knownMtimeRef.current : tab.knownMtime,
    };
  }, []);

  const checkTabDiskChanged = useCallback(async (tabId: string, isCurrent?: () => boolean): Promise<number | null> => {
    // The preceding autosave may finish during the stat. A still-current
    // Ctrl+S should check its new baseline rather than quietly disappearing.
    for (;;) {
      const data = getTabSaveData(tabId);
      if (!data?.filePath) return null;
      let newer: number | null;
      try {
        newer = await diskChangedSince(data.filePath, data.knownMtime, data.originalContent, isCurrent);
      } catch (error) {
        if (isCurrent && !isCurrent()) return 0;
        showToast(describeFileError(error, data.filePath, "save"), "error");
        return 0;
      }
      const latest = getTabSaveData(tabId);
      if ((isCurrent && !isCurrent()) || !latest || !samePath(latest.filePath, data.filePath)) return 0;
      if (latest.knownMtime !== data.knownMtime || latest.originalContent !== data.originalContent) continue;
      if (newer === null) return null;
      parkedAutosavePathsRef.current.set(pathKey(data.filePath), newer);
      if (tabId === activeTabIdRef.current) {
        setConflictPrompt({ fileName: data.fileName, diskMtime: newer });
      }
      return newer;
    }
  }, [diskChangedSince, getTabSaveData, setConflictPrompt, showToast]);

  const markTabSaved = useCallback((tabId: string, savedPath: string, savedContent: string, mtime: number) => {
    const name = savedPath.replace(/\\/g, "/").split("/").pop() || "Untitled";
    const previous = tabsRef.current.find((tab) => tab.id === tabId)?.filePath;
    if (previous && !samePath(previous, savedPath)) {
      bufferOwners.current.delete(tabId);
      dismissOpens(previous);
      parkedAutosavePathsRef.current.delete(pathKey(previous));
    }
    parkedAutosavePathsRef.current.delete(pathKey(savedPath));
    commitTabs(
      tabsRef.current.map((tab) =>
        tab.id === tabId
          ? {
              ...tab,
              filePath: savedPath,
              fileName: name,
              providerPending: false,
              content: tabId === activeTabIdRef.current ? liveRef.current.content : tab.content,
              originalContent: savedContent,
              knownMtime: mtime,
            }
          : tab,
      ),
    );
    if (tabId === activeTabIdRef.current) {
      if (!samePath(savedPath, liveRef.current.filePath)) {
        // Retargeting ends a deferred conflict on the OLD path. Release
        // the monitor even when there was no visible prompt.
        setConflictPrompt(null);
        loadSeqRef.current += 1;
      }
      commitLive({
        filePath: savedPath,
        fileName: name,
        originalContent: savedContent,
        knownMtime: mtime,
      });
      setLastFile(savedPath);
    }
    addRecentFile(savedPath, name);
  }, [commitLive, commitTabs, dismissOpens, setConflictPrompt]);

  // One path for ordinary saves, Save As, Save All and Save-and-close.
  // Validate both ends after every prompt. In particular, NEVER remove a tab
  // just because its old snapshot looked clean. TABS-26 / SAVE-13.
  const parkRejectedWrite = useCallback((path: string) => {
    const tab = findTabByPath(tabsRef.current, path);
    if (!tab) return;
    parkedAutosavePathsRef.current.set(pathKey(path), 0);
    if (tab.id === activeTabIdRef.current) setConflictPrompt({ fileName: tab.fileName });
    else showToast(t("toast.conflictBackground", { name: tab.fileName }), "error");
  }, [setConflictPrompt, showToast]);

  const saveTabToPath = useCallback(async (
    tabId: string, originalPath: string | null, path: string, text: string, viaDownloads = false,
    stillWanted?: () => boolean,
  ): Promise<boolean> => {
    const key = pathKey(path);
    const same = samePath(path, originalPath);
    const name = path.replace(/\\/g, "/").split("/").pop() || path;
    const stillOurs = () => {
      const tab = getTabSaveData(tabId);
      return !!tab && (tab.filePath === originalPath || samePath(tab.filePath, originalPath));
    };
    const inUse = () => tabsRef.current.some((tab) => tab.id !== tabId && samePath(tab.filePath, path));
    const approved = () => !stillWanted || stillWanted();
    if (!approved() || !stillOurs()) return false;
    // A second Ctrl+S must not write to the source or disown a successful
    // Save As while the picker, confirmation or receipt is pending.
    if (!viaDownloads && (downloads.current.has(tabId) || (same && isReserved(tabId, originalPath)))) {
      showToast(t("toast.saveInProgress"), "info");
      return false;
    }
    if (inUse() || pendingTargets.current.has(key)) {
      showToast(t("toast.targetOpen", { name }), "error");
      return false;
    }
    const sourceKey = originalPath === null ? null : pathKey(originalPath);
    const request = manualSaves.current.prepare(tabId, sourceKey, !same);
    let committed = false;
    if (same) request.claim();
    else pendingTargets.current.add(key);
    try {
      const guarded = () => same && (parkedAutosavePathsRef.current.has(key) ||
        (tabId === activeTabIdRef.current && conflictPromptRef.current));
      // CLOSE-07. Revocation remains effective up to native dispatch.
      // A completed write must still update the baseline after Cancel.
      const ownsRequest = () => request.isCurrent() && approved();
      if (guarded() || (same && await checkTabDiskChanged(tabId, ownsRequest) !== null)) return false;
      const target = same || viaDownloads ? {} : await prepareSaveTarget(path, false, stillWanted);
      if (!target || !approved()) return false;
      // Declining a later overwrite must not disown a successful earlier
      // copy. Only supersede that copy after the new target is approved.
      const eligible = () => stillOurs() && !inUse() && !guarded() &&
        (viaDownloads || getTabSaveData(tabId)?.content === text);
      if (!same) {
        if (!eligible()) {
          showToast(t("toast.editedDuringSave"), "info");
          return false;
        }
        if (!request.claim()) return false;
      }
      // Validate again when our turn to write arrives. SAVE-14.
      const isCurrent = () => ownsRequest() && eligible();
      if (!isCurrent()) {
        if (ownsRequest()) showToast(t("toast.editedDuringSave"), "info");
        return false;
      }
      const mtime = await saveTextFile(path, text, {
        ...target, skipExternalSync: viaDownloads, openDocument: true, isCurrent,
      });
      // Only the latest Save As can retarget a tab. An older same-file
      // write still establishes the baseline for that file.
      if (!same) {
        for (let waiting = request.newerCopy(); waiting; waiting = request.newerCopy()) await waiting;
      }
      if ((!same && !request.isCurrent()) || !stillOurs() || inUse()) {
        // The picked copy was written. Keep all current drafts and their
        // baselines in place, even if a restore/rename landed mid-write.
        if (!same && !inUse()) adoptOpenedVersion(path, {}, true);
        showToast(t("toast.editedDuringSave"), "info");
        return false;
      }
      markTabSaved(tabId, path, text, mtime);
      committed = true;
      return true;
    } catch (error) {
      if (same && error instanceof ProviderCacheError) {
        reportProviderFailure(tabId, path, error);
      } else if (same && isRevisionConflict(error)) {
        parkRejectedWrite(path);
      } else {
        toldSaveFailedRef.current = { key, at: Date.now() };
        showToast(describeFileError(error, path, "save"), "error");
      }
      return false;
    } finally {
      request.release(committed);
      if (!same) pendingTargets.current.delete(key);
    }
  }, [checkTabDiskChanged, getTabSaveData, isReserved, markTabSaved, parkRejectedWrite, reportProviderFailure, showToast]);

  // Ask where an untitled buffer should live: the injected strategy when the
  // shell provides one (mobile name prompt), otherwise the OS save panel.
  const promptOpenRef = useRef(false);
  const promptForPath = useCallback(
    async (defaultName: string | null, defaultDir?: string | null): Promise<string | null> => {
      // One at a time: Ctrl+S pressed twice opened two Save dialogs. SAVE-10.
      if (promptOpenRef.current) return null;
      promptOpenRef.current = true;
      try {
        const answer = promptSavePath ? promptSavePath(defaultName, defaultDir) : save({
          // An HTML page keeps its type: a Markdown-only filter made Save As of
          // page.html offer page.html.md. #295.
          filters: isHtmlPath(defaultName)
            ? [{ name: "HTML", extensions: ["html", "htm"] }]
            : /\.txt$/i.test(defaultName ?? "")
              ? [{ name: "Text", extensions: ["txt"] }]
              : [{ name: "Markdown", extensions: ["md"] }],
          defaultPath: defaultName && defaultDir ? joinPath(defaultDir, defaultName) : defaultName ?? undefined,
        }).then((selected) => (typeof selected === "string" ? selected : null));
        return await answer;
      } catch (error) {
        showToast(describeFileError(error, defaultName ?? "Untitled.md", "save"), "error");
        return null;
      } finally {
        promptOpenRef.current = false;
      }
    },
    [promptSavePath, showToast],
  );

  // Downloads publishes the bytes BEFORE returning the cache path. Reserve
  // the tab and verify its snapshot at the last instant before that call.
  // Keep edits made during the write dirty against the published version.
  const writeSelection = useCallback(async (
    tabId: string, originalPath: string | null, selected: string, text: string, defaultName: string,
    stillWanted?: () => boolean,
  ): Promise<string | null> => {
    if (stillWanted && !stillWanted()) return null;
    const download = parseDownloadsSentinel(selected);
    if (download === null) return await saveTabToPath(tabId, originalPath, selected, text, false, stillWanted) ? selected : null;
    if (isWriting(tabId, originalPath)) {
      showToast(t("toast.saveInProgress"), "info");
      return null;
    }
    const tab = getTabSaveData(tabId);
    if (!tab || tab.filePath !== originalPath || tab.content !== text) {
      showToast(t("toast.editedDuringSave"), "info");
      return null;
    }
    const request = manualSaves.current.prepare(tabId, originalPath, false);
    request.claim();
    downloads.current.add(tabId);
    try {
      const name = normalizeMarkdownFileName(download || defaultName);
      const mime = isHtmlPath(name) ? "text/html" : "text/markdown";
      const result = await saveToDownloads(name, text, mime);
      if (!result.ok || !result.path) {
        showToast(result.error || t("toast.couldNotSaveToDownloads"), "error");
        return null;
      }
      // Downloads already published the bytes. Always adopt its receipt.
      return await saveTabToPath(tabId, originalPath, result.path, text, true) ? result.path : null;
    } finally {
      downloads.current.delete(tabId);
      request.release(false);
    }
  }, [getTabSaveData, isWriting, saveTabToPath, showToast]);

  // Passing a null selection opens the picker. Reserve the source before
  // the first await, including Save All and Save-and-close on untitled tabs.
  const saveSelection = useCallback(async (
    tabId: string, originalPath: string | null, selected: string | null, text: string, defaultName: string,
    options: { stillWanted?: () => boolean; announce?: boolean } = {},
  ): Promise<string | null> => {
    const reservation = !selected || !samePath(selected, originalPath) ? Symbol() : null;
    if (reservation) retargets.current.set(reservation, { id: tabId, source: originalPath, stillWanted: options.stillWanted });
    try {
      const choice = selected ?? await promptForPath(
        originalPath ? defaultName : suggestFileName(text, defaultName),
        originalPath ? dirOf(originalPath) : lastUsedDirectory(getRecentFiles()),
      );
      if (!choice || (options.stillWanted && !options.stillWanted())) return null;
      // The picker may resolve to the current file. Release only its own
      // reservation so a concurrent copy still protects the source.
      if (reservation && samePath(choice, originalPath)) retargets.current.delete(reservation);
      const path = await writeSelection(tabId, originalPath, choice, text, defaultName, options.stillWanted);
      if (path && options.announce) {
        const name = path.replace(/\\/g, "/").split("/").pop() || path;
        showToast(parseDownloadsSentinel(choice) !== null ? t("toast.savedToDownloadsAs", { name }) : t("toast.fileSaved"), "success");
      }
      return path;
    } finally {
      if (reservation) {
        retargets.current.delete(reservation);
        // Even cancellation must reschedule a debounce that expired.
        if (!isReserved(tabId, originalPath)) resumeAutosave();
      }
    }
  }, [isReserved, promptForPath, resumeAutosave, showToast, writeSelection]);

  // "Save" in the close-tab dialog: persist the tab (prompting a location for an
  // untitled buffer), then close it. Cancel/failure keeps the tab open. TABS-05.
  const handleSaveCloseTab = useCallback(async () => {
    const prompt = closeTabPrompt;
    if (!prompt || closePrompt.current !== prompt) return;
    const data = getTabSaveData(prompt.id);
    if (!data) {
      setCloseTabPrompt(null);
      return;
    }
    // A conflicted buffer (parked background tab, or the active tab with the
    // conflict dialog up) must not be written from here either: "Save" would
    // silently overwrite the external version the user hasn't reviewed.
    // CLOSE-02.
    // Asked again after every await: the user may be on another tab by then. A
    // conflict was shown over that one, and answering it changed the wrong note.
    // CLOSE-05.
    const isActive = () => prompt.id === activeTabIdRef.current;
    if (
      data.filePath &&
      (parkedAutosavePathsRef.current.has(pathKey(data.filePath)) || (isActive() && conflictPromptRef.current))
    ) {
      setCloseTabPrompt(null);
      showToast(
        t("toast.conflictBeforeSave", { name: data.fileName }),
        "error",
      );
      return;
    }
    const path = await saveSelection(prompt.id, data.filePath, data.filePath, data.content, data.fileName, {
      stillWanted: () => closePrompt.current === prompt,
    });
    if (closePrompt.current !== prompt) return;
    if (!path) {
      if (isActive() && conflictPromptRef.current) setCloseTabPrompt(null);
      return;
    }
    const current = getTabSaveData(prompt.id);
    if (!current || !samePath(current.filePath, path) || current.content !== data.content) {
      showToast(t("toast.editedDuringSave"), "info");
      return;
    }
    setCloseTabPrompt(null);
    finalizeCloseTab(prompt.id);
  }, [closeTabPrompt, finalizeCloseTab, getTabSaveData, saveSelection, setCloseTabPrompt, showToast]);

  const cancelCloseTab = useCallback(() => {
    if (closePrompt.current === closeTabPrompt) setCloseTabPrompt(null);
  }, [closeTabPrompt, setCloseTabPrompt]);

  // New file: opens a fresh Untitled buffer in its own tab (the current file
  // stays open in its tab, so nothing is discarded). Reuses a pristine empty
  // untitled tab if one exists, and numbers new ones Untitled-N.md. TABS-01/08.
  const handleNewFile = useCallback(() => {
    loadSeqRef.current += 1;
    // Snapshot FIRST: the active tab's stored entry lags the live buffer until
    // the next switch, so a freshly-typed Untitled tab still looked "pristine
    // and empty" and New File silently did nothing. TABS-17.
    snapshotActiveTab();
    const reusable = findReusableUntitledTab(tabsRef.current.filter(canReuseTab));
    if (reusable) {
      if (reusable.id !== activeTabIdRef.current) activateTab(reusable.id);
      setMode("code");
      return;
    }
    // Fresh Untitled buffer → editor resets undo history. TABS-03.
    bumpDocSwap();
    const id = newTabId();
    const name = nextUntitledName(tabsRef.current);
    commitTabs([
      ...tabsRef.current,
      { id, filePath: null, fileName: name, content: "", originalContent: "", fileSize: 0, knownMtime: 0 },
    ]);
    setActiveTab(id);
    clearReview();
    setConflictPrompt(null);
    commitLive({
      filePath: null,
      fileName: name,
      content: "",
      originalContent: "",
      fileSize: 0,
      knownMtime: 0,
    });
    requestLine(1, true);
    setLastFile(null);
    setMode("code");
  }, [activateTab, bumpDocSwap, canReuseTab, clearReview, commitLive, commitTabs, newTabId, requestLine, setActiveTab, setConflictPrompt, setMode, snapshotActiveTab]);

  // Open the interactive feature guide as a real, editable document. Reuse a
  // pristine empty untitled buffer when one exists; otherwise open a new tab so
  // the current file is left untouched. Split view shows source and result.
  const openTutorial = useCallback(
    (tutorialContent: string) => {
      loadSeqRef.current += 1;
      const name = "Welcome to Paperling.md";
      // Normalize line endings ONCE, up front: the editor's doc normalizes
      // \r\n to \n on insert, so a CRLF tutorial.md (Windows checkout) made
      // the editor's onChange fire with text that differs from
      // originalContent — the freshly opened guide showed up pre-marked
      // "unsaved changes". TABS-09.
      const normalized = tutorialContent.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const bytes = new TextEncoder().encode(normalized).length;
      // Snapshot first so the active tab's latest edits are preserved even when
      // switching to (or reusing) another tab.
      snapshotActiveTab();
      // Fresh document → reset the editor's undo history. TABS-03.
      bumpDocSwap();
      const reusable = findReusableUntitledTab(tabsRef.current.filter(canReuseTab));
      const id = reusable ? reusable.id : newTabId();
      const entry: TabState = {
        id,
        filePath: null,
        fileName: name,
        content: normalized,
        originalContent: normalized,
        fileSize: bytes,
        knownMtime: 0,
      };
      commitTabs(
        reusable ? tabsRef.current.map((tab) => (tab.id === id ? entry : tab)) : [...tabsRef.current, entry],
      );
      setActiveTab(id);
      clearReview();
      setConflictPrompt(null);
      commitLive({
        filePath: null,
        fileName: name,
        content: normalized,
        originalContent: normalized,
        fileSize: bytes,
        knownMtime: 0,
      });
      requestLine(1, true);
      setLastFile(null);
      setMode("split");
    },
    [bumpDocSwap, canReuseTab, clearReview, commitLive, commitTabs, newTabId, requestLine, setActiveTab, setConflictPrompt, setMode, snapshotActiveTab],
  );

  // Open file dialog.
  const handleOpenFile = useCallback(async () => {
    try {
      // Allow selecting several files at once — each opens in its own tab.
      // Plain-text files open too (rendered as markdown). TABS-11 / TXT-01.
      const selected = await open({
        multiple: true,
        filters: [{ name: t("titleBar.documentFilter"), extensions: [...DOCUMENT_EXTENSIONS] }],
        // Start next to the open note (or the last one used), not wherever
        // the OS dialog was last. SAVE-05.
        defaultPath: dirOf(filePathRef.current) ?? lastUsedDirectory(getRecentFiles()) ?? undefined,
      });
      if (!sessionMounted.current || isHandingOff()) return;
      if (typeof selected === "string") {
        await loadFile(selected);
      } else if (Array.isArray(selected) && selected.length > 0) {
        if (selected.length === 1) {
          await loadFile(selected[0]);
          return;
        }
        const seen = new Set<string>();
        const uniquePaths = selected.filter((p) => {
          const key = pathKey(p);
          if (seen.has(key) || pendingTargets.current.has(key)) return false;
          seen.add(key);
          return true;
        });
        const mySeq = ++loadSeqRef.current;
        const toRead = uniquePaths.filter((p) => !findTabByPath(tabsRef.current, p));
        if (toRead.length > 0) {
          snapshotActiveTab();
          const release = reserveReads(toRead);
          const opening = watchOpens(toRead);
          loadingCountRef.current += 1;
          setIsLoading(true);
          try {
            const results: PromiseSettledResult<FileData>[] = [];
            const requested: string[] = [];
            // Bound disk reads on large selections just as on startup.
            for (let i = 0; i < toRead.length; i += 6) {
              if (!sessionMounted.current || isHandingOff()) return;
              const batch = toRead.slice(i, i + 6).filter(opening.current);
              requested.push(...batch);
              results.push(...await Promise.allSettled(batch.map((p) => readTextFile<FileData>(p, { probe: true }))));
            }
            if (!sessionMounted.current || isHandingOff()) return;
            const newTabs: TabState[] = [];
            for (const [index, res] of results.entries()) {
              if (!opening.current(requested[index])) continue;
              if (res.status === "fulfilled") {
                const fileData = res.value;
                if (findTabByPath(tabsRef.current, fileData.path) || findTabByPath(newTabs, fileData.path)) continue;
                if (pendingTargets.current.has(pathKey(fileData.path))) continue;
                adoptOpenedVersion(fileData.path, fileData);
                addRecentFile(fileData.path, fileData.name);
                newTabs.push({
                  id: newTabId(),
                  filePath: fileData.path,
                  fileName: fileData.name,
                  content: fileData.content,
                  originalContent: fileData.content,
                  fileSize: fileData.size,
                  knownMtime: fileData.modified ?? 0,
                });
              } else {
                console.error("Failed to load file:", res.reason);
                showToast(describeFileError(res.reason, requested[index], "open"), "error");
              }
            }
            if (newTabs.length > 0) {
              if (mySeq === loadSeqRef.current) {
                snapshotActiveTab();
                const prevLive = liveRef.current;
                const activeIdx = tabsRef.current.findIndex((tab) => tab.id === activeTabIdRef.current);
                const active = activeIdx >= 0 ? tabsRef.current[activeIdx] : undefined;
                const pristine =
                  active && !active.filePath && !prevLive.filePath && prevLive.content === "" && prevLive.originalContent === "" && canReuseTab(active);
                if (pristine) {
                  const next = [...tabsRef.current];
                  next.splice(activeIdx, 1, ...newTabs);
                  commitTabs(next);
                } else {
                  commitTabs([...tabsRef.current, ...newTabs]);
                }
              } else {
                commitTabs([...tabsRef.current, ...newTabs]);
              }
            }
          } finally {
            opening.release();
            release();
            loadingCountRef.current = Math.max(0, loadingCountRef.current - 1);
            if (loadingCountRef.current === 0) setIsLoading(false);
          }
        }
        if (mySeq === loadSeqRef.current || !activeTabIdRef.current) {
          for (let i = uniquePaths.length - 1; i >= 0; i--) {
            const target = findTabByPath(tabsRef.current, uniquePaths[i]);
            if (target) {
              if (target.id !== activeTabIdRef.current) {
                if (mySeq === loadSeqRef.current) activateTab(target.id);
                else {
                  // Filling an empty window must not cancel a newer read.
                  setActiveTab(target.id);
                  applyTabToLive(target);
                }
                if (getOpenInReader()) setMode("preview");
              }
              break;
            }
          }
        }
      }
    } catch (error) {
      console.error("Failed to open file dialog:", error);
    }
  }, [activateTab, applyTabToLive, canReuseTab, commitTabs, isHandingOff, loadFile, newTabId, reserveReads, setActiveTab, setMode, showToast, snapshotActiveTab, watchOpens]);

  // Save As — always prompts for a new path, even if a path is already set.
  const handleSaveAs = useCallback(async () => {
    // Capture origin tab BEFORE prompting so switching tabs mid-dialog never
    // writes under or stamps the wrong document.
    const originTabId = activeTabIdRef.current;
    if (!originTabId) return;
    const originPath = liveRef.current.filePath;
    const originName = liveRef.current.fileName;
    const originContent = liveRef.current.content;

    const path = await saveSelection(originTabId, originPath, null, originContent, originName || "Untitled.md", {
      announce: true,
    });
    if (path && activeTabIdRef.current === originTabId) setConflictPrompt(null);
  }, [saveSelection, setConflictPrompt]);

  // Save file (Save As if no path yet).
  const handleSaveFile = useCallback(async () => {
    const targetPath = liveRef.current.filePath;
    const targetName = liveRef.current.fileName;
    const targetContent = liveRef.current.content;
    const originTabId = activeTabIdRef.current;

    if (!targetPath) {
      await handleSaveAs();
      return;
    }
    if (conflictPromptRef.current) {
      showToast(t("toast.conflictReviewFirst"), "info");
      return;
    }
    if (!originTabId) return;
    const key = pathKey(targetPath);
    if (parkedAutosavePathsRef.current.has(key)) {
      setConflictPrompt({ fileName: targetName ?? "Untitled.md", diskMtime: parkedAutosavePathsRef.current.get(key) });
      return;
    }
    if (await saveTabToPath(originTabId, targetPath, targetPath, targetContent)) {
      if (onSaved) onSaved();
      else showToast(t("toast.fileSaved"), "success");
    }
  }, [handleSaveAs, onSaved, saveTabToPath, setConflictPrompt, showToast]);

  const handleExternalReloaded = useCallback(
    (trigger: ExternalCheckTrigger) => {
      if (trigger === "focus") showToast(t("toast.reloadedLatest"), "info");
    },
    [showToast],
  );
  const handleExternalConflict = useCallback(
    (diskMtime?: number) => setConflictPrompt({ fileName: liveRef.current.fileName ?? "Untitled.md", diskMtime }),
    [setConflictPrompt],
  );
  // Either answer to the conflict dialog replaces a version somebody wrote, and
  // neither could be taken back: the next save covered the one on disk, and
  // loading that one dropped the text on screen together with its undo history.
  // Read and preserve the losing version BEFORE releasing either the
  // conflict or autosave guard. A failed read always leaves the choice open.
  const resolveConflict = useCallback(async (load: boolean) => {
    const path = filePathRef.current;
    const prompt = conflictPromptRef.current;
    if (!path || !prompt || resolvingConflict.current === prompt) return;
    resolvingConflict.current = prompt;
    const tabId = activeTabIdRef.current;
    const swap = getDocSwapId();
    const mine = contentRef.current;
    const unchanged = () => sessionMounted.current && getDocSwapId() === swap && activeTabIdRef.current === tabId &&
      samePath(filePathRef.current, path) && contentRef.current === mine && conflictPromptRef.current === prompt;
    const changedAgain = (modified?: number) => {
      if (modified !== undefined && modified !== prompt.diskMtime) {
        setConflictPrompt({ fileName: prompt.fileName, diskMtime: modified });
      }
      showToast(t("toast.changedAgain"), "info");
    };
    try {
      const disk = await readTextFile<FileData>(path, { recordHistory: false });
      if (!unchanged()) return;
      if ((load && !samePath(disk.path, path)) ||
          (prompt.diskMtime && disk.modified && prompt.diskMtime !== disk.modified)) {
        changedAgain(disk.modified);
        return;
      }
      const stored = await fileHistory.record(path, load ? mine : disk.content, "before-restore");
      if (!unchanged()) return;
      if (!stored && mine !== disk.content) {
        const discard = await ask(t("conflict.historyUnavailable"), { title: t("conflict.title"), kind: "warning" });
        if (!discard || !unchanged()) return;
      }
      if (load) {
        // EXT-31. History and its fallback question can outlive the disk
        // version we read. Verify the bytes once more before replacing the
        // draft, even when the timestamp hasn't moved. Older shells have
        // no revision, so compare a second read without adopting it.
        const latest = disk.revision
          ? await invoke<Partial<FileData>>("get_file_info", { path, withRevision: true })
          : await readTextFile<FileData>(path, { recordHistory: false });
        if (!unchanged()) return;
        const legacyChanged = !disk.revision && (latest.content !== disk.content ||
          latest.encoding !== disk.encoding || latest.hadBom !== disk.hadBom);
        if (latest.modified !== disk.modified || latest.revision !== disk.revision ||
            (latest.path !== undefined && !samePath(latest.path, path)) || legacyChanged) {
          changedAgain(latest.modified);
          return;
        }
        await loadFileDirect(path, { prefetched: disk, resolving: true });
      } else {
        // Keep the editor's encoding. Only the reviewed bytes may be replaced.
        adoptOpenedVersion(path, disk, true);
        parkedAutosavePathsRef.current.delete(pathKey(path));
        // The editor still contains mine. Undoing to the OLD baseline is now a dirty edit.
        commitLive({ originalContent: disk.content, knownMtime: disk.modified ?? 0 });
        setConflictPrompt(null);
      }
    } catch (error) {
      if (unchanged()) showToast(describeFileError(error, path, "open"), "error");
    } finally {
      if (resolvingConflict.current === prompt) resolvingConflict.current = null;
    }
  }, [commitLive, getDocSwapId, loadFileDirect, setConflictPrompt, showToast]);
  const handleConflictKeepMine = useCallback(() => resolveConflict(false), [resolveConflict]);
  const handleConflictLoadFromDisk = useCallback(() => resolveConflict(true), [resolveConflict]);
  const deferConflict = useCallback(() => {
    const path = filePathRef.current;
    if (!path || !conflictPromptRef.current || resolvingConflict.current === conflictPromptRef.current) return;
    parkedAutosavePathsRef.current.set(pathKey(path), conflictPromptRef.current.diskMtime ?? 0);
    setConflictPrompt(null);
    conflictPendingRef.current = true;
    showToast(t("toast.savePaused"), "info");
  }, [setConflictPrompt, showToast]);
  const reloadKeepingEdits = useCallback(
    (path: string, prefetched?: FileData) => loadFileDirect(path, { keepEdits: true, prefetched }),
    [loadFileDirect],
  );
  // A cache probe must not adopt a stale revision or release the provider
  // receipt while a manual retry is pending. Check synchronously on switch.
  const watchPaused = useMemo(() => ({
    get current() {
      return conflictPendingRef.current || tabsRef.current.some(
        (tab) => tab.id === activeTabIdRef.current && tab.providerPending,
      );
    },
  }), []);
  useExternalChangeWatcher({
    filePathRef,
    contentRef,
    originalContentRef,
    knownMtimeRef,
    isReviewActiveRef: reviewActiveRef,
    conflictPendingRef: watchPaused,
    reload: reloadKeepingEdits,
    onReloaded: handleExternalReloaded,
    onConflict: handleExternalConflict,
  });

  const handleAutosaved = useCallback((mtime: number, saved: string, savedPath: string) => {
    parkedAutosavePathsRef.current.delete(pathKey(savedPath));
    if (samePath(savedPath, filePathRef.current)) {
      commitLive({ originalContent: saved, knownMtime: mtime });
    } else {
      commitTabs(
        // Whatever the tab holds by now, this is what the disk holds. Skipping
        // a tab that was typed in after the write started left it on the old
        // mtime, and our own autosave was then reported as a change on disk
        // and paused. EXT-18.
        tabsRef.current.map((tab) =>
          samePath(tab.filePath, savedPath)
            ? { ...tab, originalContent: saved, knownMtime: mtime }
            : tab,
        ),
      );
    }
  }, [commitLive, commitTabs]);
  const canRetrySave = useCallback((error: unknown) => !isRevisionConflict(error) && !needsTheUser(error), []);
  const handleAutosaveError = useCallback(
    (error: unknown, path: string) => {
      if (error instanceof ProviderCacheError) {
        reportProviderFailure(activeTabId, path, error);
        return;
      }
      if (isRevisionConflict(error)) {
        parkRejectedWrite(path);
        return;
      }
      // The save the user asked for has just said why. SAVE-10.
      if (toldSaveFailedRef.current.key === pathKey(path) && Date.now() - toldSaveFailedRef.current.at < 10_000) return;
      const message = describeFileError(error, path, "save");
      showToast(canRetrySave(error) ? t("toast.autosaveRetry", { message }) : message, "error");
    },
    [activeTabId, canRetrySave, parkRejectedWrite, reportProviderFailure, showToast],
  );
  const activePause = useMemo(() => ({
    get current() {
      return resumed !== resumeGeneration.current || isAutosaveHeld(activeTabId) ||
        watchPaused.current || reviewActiveRef.current ||
        activeTabIdRef.current !== activeTabId || filePathRef.current !== filePath || contentRef.current !== content ||
        (!!activeTabId && isReserved(activeTabId, filePath));
    },
  }), [activeTabId, content, filePath, isAutosaveHeld, isReserved, resumed, watchPaused]);
  const autosaveBeforeWrite = useCallback(
    async (path: string, isCurrent: () => boolean): Promise<boolean> => {
      if (!isCurrent() || parkedAutosavePathsRef.current.has(pathKey(path)) || conflictPromptRef.current) return false;
      // Snapshot before waiting in case the active tab switches mid-stat.
      const known = knownMtimeRef.current;
      const original = originalContentRef.current;
      const newer = await diskChangedSince(path, known, original, isCurrent);
      if (!isCurrent() || known !== knownMtimeRef.current || !samePath(path, filePathRef.current)
        || original !== originalContentRef.current || conflictPromptRef.current || reviewActiveRef.current) return false;
      if (newer === null) return true;
      parkedAutosavePathsRef.current.set(pathKey(path), newer);
      if (samePath(path, filePathRef.current)) {
        setConflictPrompt({ fileName: liveRef.current.fileName ?? "Untitled.md", diskMtime: newer });
      }
      return false;
    },
    [diskChangedSince, setConflictPrompt],
  );
  useAutosave({
    enabled: autoSaveEnabled && !providerPending && closeTabPrompt?.id !== activeTabId,
    paused: activePause,
    filePath,
    content,
    originalContent,
    isReviewActive,
    conflictPending: conflictPrompt != null,
    onSaved: handleAutosaved,
    onError: handleAutosaveError,
    canRetry: canRetrySave,
    beforeWrite: autosaveBeforeWrite,
  });

  // Autosave dirty BACKGROUND tabs too (useAutosave above covers the active
  // buffer). Background snapshots change only when switching away, so this
  // effect keys on `tabs` and settles after saved snapshots are updated. TABS-06.
  // Each write is guarded by a stat: if the file changed on disk since we last
  // saw it, saving would silently overwrite the external version — the exact
  // question the active-tab conflict dialog exists to ask. Park the path
  // instead and surface it once; the parking ends when the tab is resolved
  // (Keep-mine / Load-from-disk), reloaded, or closed. EXT-03.
  // SAVE-10/19. Null marks a transient failure. Keep the last refusal
  // shown for a terminal one so a different reason still reaches the user.
  const failedBackgroundRef = useRef<Map<string, string | null>>(null!);
  if (failedBackgroundRef.current === null) failedBackgroundRef.current = new Map();
  const backgroundFailuresRef = useRef(0);
  const [backgroundRetry, setBackgroundRetry] = useState(0);
  useEffect(() => {
    if (!autoSaveEnabled) return;
    const activeId = activeTabIdRef.current;
    const dirtyBackgroundTabs = tabs.filter(
      (tab) => tab.id !== activeId && tab.filePath && isTabDirty(tab),
    );
    // A path is only parked while a dirty tab still holds it: closing the tab
    // or reverting the buffer ends the parking.
    for (const key of [...parkedAutosavePathsRef.current.keys()]) {
      if (liveRef.current.filePath && pathKey(liveRef.current.filePath) === key) continue;
      if (!dirtyBackgroundTabs.some((tab) => pathKey(tab.filePath!) === key)) {
        parkedAutosavePathsRef.current.delete(key);
      }
    }
    for (const key of failedBackgroundRef.current.keys()) {
      if (!dirtyBackgroundTabs.some((tab) => pathKey(tab.filePath!) === key)) failedBackgroundRef.current.delete(key);
    }
    if (dirtyBackgroundTabs.length === 0) return;
    let cancelled = false;
    let retryId = 0;
    const timer = window.setTimeout(async () => {
      // SAVE-17. One blocked share should not strand the next local note.
      // Keep preflights bounded, and schedule retries as failures arrive
      // rather than waiting for every other stat to settle.
      let next = 0;
      const saveNext = async () => {
        while (!cancelled && next < dirtyBackgroundTabs.length) {
          const tab = dirtyBackgroundTabs[next++];
          const path = tab.filePath!;
          const key = pathKey(path);
          if (isAutosaveHeld(tab.id) || isReserved(tab.id, path) || parkedAutosavePathsRef.current.has(key)) continue;
          const currentBefore = tabsRef.current.find((t) => t.id === tab.id);
          if (!currentBefore || currentBefore.providerPending || currentBefore.id === activeTabIdRef.current || currentBefore.content !== tab.content) {
            continue;
          }
          // ANDR-22. The active save may have reached the provider while this
          // batch was waiting on its stat. Stop before React retires the batch.
          const providerPaused = () => tabsRef.current.some((entry) => entry.id === tab.id && entry.providerPending);
          const currentBatch = () => !cancelled && resumed === resumeGeneration.current &&
            !isAutosaveHeld(tab.id) && !isReserved(tab.id, path) && !providerPaused();
          let passedGuard = false;
          try {
            const newer = await diskChangedSince(path, tab.knownMtime, tab.originalContent, currentBatch);
            if (cancelled || resumed !== resumeGeneration.current) return;
            if (isAutosaveHeld(tab.id) || isReserved(tab.id, path) || parkedAutosavePathsRef.current.has(key)) continue;
            const current = tabsRef.current.find((candidate) => candidate.id === tab.id);
            if (!current || current.providerPending || current.id === activeTabIdRef.current || !samePath(current.filePath, path)
              || current.content !== tab.content || current.knownMtime !== tab.knownMtime) continue;
            if (newer !== null) {
              parkedAutosavePathsRef.current.set(key, newer);
              showToast(t("toast.conflictBackground", { name: tab.fileName }), "error");
              continue;
            }
            // Recheck the same batch after queuing and Android encoding.
            // A dispatched write still owns its final receipt. CLOSE-07.
            const mtime = await saveTextFile(path, tab.content, {
              background: true, openDocument: true,
              isCurrent: () => {
                const latest = getTabSaveData(tab.id);
                passedGuard = currentBatch();
                return passedGuard &&
                  !!latest && samePath(latest.filePath, path) && latest.content === tab.content &&
                  !parkedAutosavePathsRef.current.has(key) &&
                  !(tab.id === activeTabIdRef.current && (conflictPendingRef.current || reviewActiveRef.current));
              },
            });
            failedBackgroundRef.current.delete(key);
            // The user may have come back to this tab while it was being
            // written. Recording the save only in its snapshot left the live
            // buffer on the old mtime: it showed as unsaved, and the next check
            // raised a conflict over our own write. EXT-18.
            if (tab.id === activeTabIdRef.current && samePath(filePathRef.current, path)) {
              commitLive({ originalContent: tab.content, knownMtime: mtime });
            }
            commitTabs(
              tabsRef.current.map((current) =>
                current.id === tab.id && samePath(current.filePath, path)
                  ? { ...current, originalContent: tab.content, knownMtime: mtime }
                  : current,
              ),
            );
          } catch (error) {
            if (error instanceof ProviderCacheError) {
              reportProviderFailure(tab.id, path, error);
              continue;
            }
            if (providerPaused() || (!passedGuard && !currentBatch())) continue;
            const latest = getTabSaveData(tab.id);
            if (!latest || !samePath(latest.filePath, path) || latest.content !== tab.content) continue;
            // SAVE-19. Another tab's retry can revisit a read-only note.
            // Dedupe only the notice. Always let a revision conflict park it.
            if (isRevisionConflict(error)) {
              handleAutosaveError(error, path);
              continue;
            }
            const terminal = !canRetrySave(error);
            const notice = terminal ? describeFileError(error, path, "save") : null;
            if (failedBackgroundRef.current.get(key) !== notice) {
              failedBackgroundRef.current.set(key, notice);
              handleAutosaveError(error, path);
            }
            if (!terminal && !cancelled && !retryId) {
              backgroundFailuresRef.current += 1;
              retryId = window.setTimeout(() => setBackgroundRetry((n) => n + 1), autosaveRetryDelay(backgroundFailuresRef.current));
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, dirtyBackgroundTabs.length) }, saveNext));
      if (!retryId && !cancelled) backgroundFailuresRef.current = 0;
    }, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.clearTimeout(retryId);
    };
  }, [autoSaveEnabled, backgroundRetry, isAutosaveHeld, isReserved, resumed, canRetrySave, commitLive, commitTabs, diskChangedSince, getTabSaveData, handleAutosaveError, reportProviderFailure, showToast, tabs]);

  // External-change detection for BACKGROUND tabs. The active tab is handled by
  // useExternalChangeWatcher; clean background tabs refresh silently, while a
  // dirty one parks its path and shows a one-time warning. TABS-06. Runs on
  // focus and on a 5 s visible-window interval (batching all changed background
  // tabs into a single commitTabs update per tick); `checking` keeps a slow
  // pass from overlapping the next tick. EXT-07.
  useEffect(() => {
    const BACKGROUND_EXTERNAL_CHECK_MS = 5000;
    let checking = false;
    const checkBackgroundTabs = async () => {
      const activeId = activeTabIdRef.current;
      const backgroundTabs = tabsRef.current.filter((tab) => tab.id !== activeId && tab.filePath);
      const pendingUpdates = new Map<string, (current: TabState) => TabState>();
      for (const tab of backgroundTabs) {
        // EXT-29. Unsubscribing stops future checks. A pending probe
        // must also stop before it adopts a revision shared with a new session.
        if (!sessionMounted.current) return;
        // A background autosave of this tab overlapping the stat would read
        // as an external change (EXT-08); leave it to the next tick.
        const writeToken = idleWriteToken();
        if (writeToken === null) continue;
        try {
          const info = await invoke<{ modified: number }>("get_file_info", { path: tab.filePath! });
          if (!sessionMounted.current) return;
          if (idleWriteToken() !== writeToken) continue;
          // Re-read the tab: it may have been edited, reloaded or closed while
          // an earlier stat in this pass was in flight.
          const latest = tabsRef.current.find((current) => current.id === tab.id);
          if (!latest || latest.providerPending || latest.id === activeTabIdRef.current || !samePath(latest.filePath, tab.filePath)) continue;
          const decision = decideDiskChange(latest.knownMtime, info.modified);
          if (decision.kind === "unchanged") continue;
          if (decision.kind === "compare" && !(info.modified > 0)) continue;
          if (latest.content === latest.originalContent) {
            let fileData: FileData | null = null;
            if (decision.kind === "compare" && latest.knownMtime > 0) {
              const probe = await readTextFile<FileData>(tab.filePath!, { recordHistory: false }).catch(() => null);
              if (!sessionMounted.current) return;
              if (probe !== null && typeof probe.content === "string") {
                if (probe.content === latest.originalContent) {
                  pendingUpdates.set(tab.id, (current) => {
                    if (current !== latest || current.id === activeTabIdRef.current ||
                      idleWriteToken() !== writeToken || !samePath(current.filePath, tab.filePath)) return current;
                    adoptOpenedVersion(tab.filePath!, probe);
                    return { ...current, knownMtime: info.modified };
                  });
                  continue;
                }
                // Content changed on an mtime rollback: reuse the already-read FileData.
                fileData = probe;
              }
            }
            const loaded = fileData ?? (await readTextFile<FileData>(tab.filePath!, { probe: true }));
            pendingUpdates.set(tab.id, (current) => {
              if (current !== latest || !samePath(current.filePath, tab.filePath) ||
                current.id === activeTabIdRef.current || current.content !== current.originalContent ||
                idleWriteToken() !== writeToken) return current;
              adoptOpenedVersion(tab.filePath!, loaded);
              bufferOwners.current.delete(current.id);
              return { ...current, content: loaded.content, originalContent: loaded.content,
                fileSize: loaded.size, knownMtime: loaded.modified ?? 0 };
            });
          } else {
            let changed = decision.kind === "changed";
            if (!changed) {
              const disk = await readTextFile<{ content: string }>(tab.filePath!, { recordHistory: false }).catch(() => null);
              if (!sessionMounted.current) return;
              changed = disk !== null && typeof disk.content === "string" && disk.content !== latest.originalContent;
            }
            if (!changed || idleWriteToken() !== writeToken || latest.id === activeTabIdRef.current ||
              tabsRef.current.find((current) => current.id === latest.id) !== latest) continue;
            const key = pathKey(tab.filePath!);
            if (!parkedAutosavePathsRef.current.has(key)) {
              parkedAutosavePathsRef.current.set(key, info.modified);
              showToast(
                t("toast.conflictBackground", { name: tab.fileName }),
                "error",
              );
            }
          }
        } catch {
          // Missing files and stat failures are surfaced when the tab is saved.
        }
      }
      if (sessionMounted.current && pendingUpdates.size > 0) {
        let changed = false;
        const nextTabs = tabsRef.current.map((current) => {
          const apply = pendingUpdates.get(current.id);
          if (!apply) return current;
          const updated = apply(current);
          if (updated !== current) changed = true;
          return updated;
        });
        if (changed) commitTabs(nextTabs);
      }
    };
    return subscribeExternalChecks(() => {
      if (checking) return;
      checking = true;
      void checkBackgroundTabs().finally(() => {
        checking = false;
      });
    }, BACKGROUND_EXTERNAL_CHECK_MS);
  }, [commitTabs, showToast]);

  // Persist the whole open-tab session so a relaunch reopens every saved tab,
  // not just one file. Untitled buffers are omitted; the active tab's caret line
  // comes from currentLineRef because its stored snapshot can lag. TABS-07.
  const persistSession = useCallback(() => {
    const activeId = activeTabIdRef.current;
    const persistable = tabsRef.current.filter((tab) => tab.filePath);
    // Notes on a drive that isn't there yet (network share, USB stick) made
    // one launch forget every tab: keep the saved list until the user opens
    // something, so the next launch can try again. BOOT-05.
    if (tabsRef.current.length === 0 && sessionUnreadableRef.current) return;
    sessionUnreadableRef.current = false;
    // Open again: from here on it is a normal tab, and closing it forgets it.
    awayTabsRef.current = awayTabsRef.current.filter((away) => !persistable.some((tab) => samePath(tab.filePath, away.path)));
    const away = awayTabsRef.current;
    if (persistable.length === 0 && away.length === 0) {
      setSession(null);
      // Or the next launch falls back to it and asks for a deleted note again.
      setLastFile(null);
      return;
    }
    const sessionTabs: SessionTab[] = persistable.map((tab) => ({
      path: tab.filePath!,
      cursorLine: tab.id === activeId ? currentLineRef.current : tab.cursorLine,
    }));
    const activeIndex = persistable.findIndex((tab) => tab.id === activeId);
    setSession({ tabs: [...sessionTabs, ...away], activeIndex: activeIndex < 0 ? 0 : activeIndex });
  }, []);
  /** Stop asking for a tab whose folder is there while its file is not. */
  const forgetIfDeleted = useCallback((path: string) => {
    const folder = path.replace(/[\\/][^\\/]*$/, "") || "/";
    invoke("get_file_info", { path: /^[a-z]:$/i.test(folder) ? `${folder}\\` : folder }).then(
      () => {
        if (!sessionMounted.current) return;
        awayTabsRef.current = awayTabsRef.current.filter((tab) => !samePath(tab.path, path));
        // While still restoring, the session is written once that is done.
        if (!bootingRef.current) persistSession();
      },
      () => { /* the folder is away too: keep the tab */ },
    );
  }, [persistSession]);
  // Tabs that were on an unreachable drive last time, now that everything else
  // is on screen. Quietly: the user was told when it first happened. BOOT-05.
  useEffect(() => {
    if (booting) return;
    const late = lateTabsRef.current;
    lateTabsRef.current = [];
    if (!late.length) return;
    const opening = watchOpens(late.map((tab) => tab.path));
    // One after another: each read of a dead share holds a backend thread for up
    // to half a minute, and a dozen at once left none for opening or saving.
    void (async () => {
      for (const saved of late) {
        if (!opening.current(saved.path) || findTabByPath(tabsRef.current, saved.path)) continue;
        let fileData: FileData;
        const release = reserveReads([saved.path]);
        try {
          fileData = await readTextFile<FileData>(saved.path, { recordHistory: false });
        } catch (error) {
          if (opening.current(saved.path) && fileErrorKind(errMessage(error)) === "missing") forgetIfDeleted(saved.path);
          continue;
        } finally {
          release();
        }
        if (!opening.current(saved.path) || findTabByPath(tabsRef.current, fileData.path)) continue;
        if (pendingTargets.current.has(pathKey(fileData.path))) continue;
        adoptOpenedVersion(fileData.path, fileData);
        const tab: TabState = {
          id: newTabId(),
          filePath: fileData.path,
          fileName: fileData.name,
          content: fileData.content,
          originalContent: fileData.content,
          fileSize: fileData.size,
          knownMtime: fileData.modified ?? 0,
          cursorLine: saved.cursorLine,
        };
        deferredHistory.current.add(tab.id);
        const first = tabsRef.current.length === 0;
        commitTabs([...tabsRef.current, tab]);
        if (!first) continue;
        setActiveTab(tab.id);
        applyTabToLive(tab);
        if (getOpenInReader()) setMode("preview");
      }
    })().finally(opening.release);
  }, [applyTabToLive, booting, commitTabs, forgetIfDeleted, reserveReads, setActiveTab, setMode, watchOpens]);
  useEffect(() => {
    // The boot effect reads the saved session later in this same effect phase.
    // Do not clear it from the initial empty tab state before restore runs.
    if (!booting) persistSession();
  }, [activeTabId, booting, persistSession, tabs]);

  // Reading on without switching tabs changed nothing above, so the last note
  // reopened where the previous one had been left. TABS-12.
  useEffect(() => {
    if (booting) return;
    const id = window.setTimeout(persistSession, 1000);
    return () => window.clearTimeout(id);
  }, [booting, currentLine, persistSession]);

  const lastBackupWarning = useRef(false);
  const backupDueSince = useRef<number | null>(null);
  const discardInProgress = useRef(false);
  /** Write every unsaved buffer to the crash-recovery store right now. */
  const backUpUnsaved = useCallback((booting = bootingRef.current) => {
    detachedDuringBoot.current = false;
    discardInProgress.current = false;
    backupDueSince.current = null;
    const liveBackups = collectBufferBackups(tabsRef.current, activeTabIdRef.current, liveRef.current, currentLineRef.current)
      .map<BufferBackup>((backup) => {
        // The open note's question is the prompt itself, that of others is parked.
        const asked = !!backup.filePath && (parkedAutosavePathsRef.current.has(pathKey(backup.filePath))
          || (!!conflictPromptRef.current && samePath(backup.filePath, liveRef.current.filePath)));
        return asked ? { ...backup, conflict: true } : backup;
      });
    // HOT-08 (#228): the first note is editable before every disk read
    // finishes. Back it up immediately while retaining unread recovery
    // records. Distinct versions of a same-path note need separate targets
    // in storage too: the next launch indexes saved-file backups by path.
    const pending = booting ? pendingBootBackupsRef.current.flatMap((backup) => {
      const live = backup.filePath ? liveBackups.find((candidate) => samePath(candidate.filePath, backup.filePath)) : undefined;
      if (!live) return [backup];
      if (live.content === backup.content) {
        if (!matchesBackupOriginal(backup, live.originalContent ?? "")) live.conflict = true;
        return [];
      }
      return [separatePendingBackup(backup)];
    }) : [];
    const combined = [...pending, ...liveBackups];
    if (combined.length === 0 && !hadBackupsRef.current) return;
    const complete = saveBufferBackups(combined, {
      pendingCount: pending.length,
      liveIds: collectDirtyTabs().map(({ id }) => id),
    });
    if (!complete && !lastBackupWarning.current) showToast(t("toast.backupLimited"), "error");
    lastBackupWarning.current = !complete;
    hadBackupsRef.current = combined.length > 0 || !complete;
  }, [collectDirtyTabs, showToast]);

  const handleDiscardCloseTab = useCallback(() => {
    const prompt = closeTabPrompt;
    if (prompt !== closePrompt.current) return;
    if (prompt && isSaving(prompt.id)) {
      showToast(t("toast.saveInProgress"), "info");
      return;
    }
    setCloseTabPrompt(null);
    if (prompt) {
      finalizeCloseTab(prompt.id);
      // A draft backed up while the question was open must not come
      // back on immediate relaunch. Retain other tabs and unread drafts.
      backUpUnsaved();
    }
  }, [backUpUnsaved, closeTabPrompt, finalizeCloseTab, isSaving, setCloseTabPrompt, showToast]);

  /** The user saved or threw away everything unsaved, and the app is about to
   *  end. Recovered text that is still waiting for a slow drive has not been on
   *  screen yet, so nobody was asked about it: that stays for the next start.
   *  HOT-09. */
  const forgetBackups = useCallback(() => {
    discardInProgress.current = true;
    const unseen = bootingRef.current ? pendingBootBackupsRef.current : [];
    const complete = saveBufferBackups(unseen, { pendingCount: unseen.length });
    if (!complete) showToast(t("toast.backupLimited"), "error");
    hadBackupsRef.current = unseen.length > 0 || !complete;
  }, [showToast]);

  // Save after 800 ms idle or at most 5 seconds of continuous typing.
  // A pause used to be required, even on a phone being backgrounded.
  useEffect(() => {
    const flush = () => {
      if (!discardInProgress.current) backUpUnsaved();
    };
    const hidden = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [backUpUnsaved]);
  useEffect(() => {
    // Fast path: 0 dirty tabs, 0 pending boot backups, and nothing stored in
    // localStorage — clean tab switches skip timers and storage churn entirely.
    if (
      !booting &&
      !hadBackupsRef.current &&
      !isDirty &&
      !tabs.some((tab) => tab.id !== activeTabIdRef.current && isTabDirty(tab))
    ) {
      backupDueSince.current = null;
      return;
    }
    if (discardInProgress.current) return;
    // Flush a clean close after the tab list changes. A dirty discard
    // already flushed synchronously, and a window handoff keeps only unseen drafts.
    if (detachedDuringBoot.current) {
      backUpUnsaved(booting);
      return;
    }
    const now = Date.now();
    backupDueSince.current ??= now;
    const id = window.setTimeout(() => {
      if (!discardInProgress.current) backUpUnsaved(booting);
    }, Math.max(0, Math.min(800, 5000 - (now - backupDueSince.current))));
    return () => window.clearTimeout(id);
    // An answered conflict changes the backup too, or it is asked again. EXT-23.
  }, [backUpUnsaved, booting, tabs, content, originalContent, conflictPrompt, isDirty]);

  // Resolve the launch file once on app start. PULL model: ask the backend for
  // an OS-opened file when the UI is ready instead of racing a pushed event
  // against webview startup and session restoration.
  useEffect(() => {
    if (!restoreOnMount) {
      setBooting(false);
      return;
    }
    if (bootResolved) return;
    bootResolved = true;
    const backups = loadBufferBackups(() => showToast(t("toast.backupLimited"), "error"));
    hadBackupsRef.current = backups.length > 0;
    pendingBootBackupsRef.current = backups;
    void (async () => {
      let cliFile: string | null = null;
      if (!IS_MOBILE) {
        try {
          cliFile = await invoke<string | null>("get_cli_file");
        } catch {
          // Browser development mode or an older backend: restore only.
        }
      }
      // Android "Open with": the Kotlin side copies the picked file into the
      // app cache and leaves a marker; pull it once. On the phone it wins the
      // same priority the double-clicked file has on desktop (there is no CLI
      // there), beating the last-session restore.
      type IncomingFile = { path: string; name: string; token?: string | null };
      let incoming: IncomingFile | null = null;
      if (IS_MOBILE && isTauri()) {
        try {
          incoming = await invoke<IncomingFile | null>("get_incoming_file");
        } catch {
          showToast(t("toast.deviceFileOpenError"), "error");
        }
      }
      if (!sessionMounted.current) return;
      // Prefer the full saved session (TABS-07); fall back to lastFile for
      // sessions saved before multi-tab restore existed.
      const reopenSession = getReopenSession();
      const session = reopenSession ? getSession() : null;
      const cursorByPath = new Map<string, number | undefined>();
      let paths: string[] = [];
      let activePath: string | null = null;
      if (session) {
        paths = Array.from(new Map(session.tabs.map((tab) => [pathKey(tab.path), tab.path])).values());
        session.tabs.forEach((tab) => cursorByPath.set(pathKey(tab.path), tab.cursorLine));
        activePath = session.tabs[session.activeIndex]?.path ?? paths[0] ?? null;
      } else {
        const lastFile = reopenSession ? getLastFile() : null;
        if (lastFile) {
          paths = [lastFile];
          activePath = lastFile;
        }
      }
      // A CLI / double-clicked file (desktop) or an intent-opened file
      // (Android) is always the active tab, appended if new.
      const forcedFile = cliFile ?? incoming?.path ?? null;
      if (forcedFile) {
        if (!paths.some((p) => samePath(p, forcedFile))) paths.push(forcedFile);
        activePath = forcedFile;
      }
      // Hot exit (HOT-01): unsaved buffers from the previous run overlay the
      // restored session (and can seed one when nothing else restores).
      const backupByPath = new Map<string, typeof backups[number]>();
      const untitledBackups = backups.filter((b) => !b.filePath);
      // Older sessions could contain two dirty tabs for a single path.
      // Preserve the second draft independently, never collapse it into a Map.
      for (const b of backups) {
        if (!b.filePath) continue;
        const key = pathKey(b.filePath);
        const previous = backupByPath.get(key);
        if (!previous) backupByPath.set(key, b);
        else if (previous.content !== b.content) {
          untitledBackups.push(b);
        } else if (b.conflict || b.originalHash !== previous.originalHash ||
            b.originalLength !== previous.originalLength || b.originalContent !== previous.originalContent) {
          // Different baselines are an unresolved choice, even for identical drafts.
          previous.conflict = true;
        }
      }
      pendingBootBackupsRef.current = [...backupByPath.values(), ...untitledBackups];
      // A share that does not answer can take half a minute to say so, and all
      // other tabs wait for it. One that was away last time is read afterwards.
      const late = (session?.tabs ?? []).filter(
        (tab) => (tab.misses ?? 0) > 0 && !backupByPath.has(pathKey(tab.path)) && !(forcedFile && samePath(tab.path, forcedFile)),
      );
      if (late.length > 0) {
        const isLate = (path: string | null) => late.some((tab) => samePath(tab.path, path));
        paths = paths.filter((path) => !isLate(path));
        if (isLate(activePath)) activePath = paths[0] ?? null;
        lateTabsRef.current = late;
        awayTabsRef.current = late
          .map((tab) => ({ ...tab, misses: (tab.misses ?? 0) + 1 }))
          .filter((tab) => tab.misses <= MAX_TAB_MISSES);
      }
      const hadNoSessionPaths = paths.length === 0 && late.length === 0;
      // Saved-file backups also pull their file back into the restore set.
      for (const b of backups) {
        if (b.filePath && !paths.some((p) => samePath(p, b.filePath))) paths.push(b.filePath);
      }
      if (paths.length === 0 && backups.length === 0) {
        setBooting(false);
        return;
      }
      let loaded: TabState[] = [];
      const publishedIds = new Set<string>();
      let activeId: string | null = null;
      let recoveredCount = 0;
      const failedPaths: string[] = [];
      const missing = new Set<string>();
      let incomingRead = false;
      const readOrder = activePath ? [activePath, ...paths.filter((p) => !samePath(p, activePath))] : paths;
      const release = reserveReads(readOrder);
      // TABS-29. A user can open and close a restoring note before its
      // background read arrives. A hidden recovery draft was never part
      // of that decision. Give it its own unsaved tab, without a disk target.
      const restoring = watchOpens(readOrder);
      let dismissed = false;
      const skipRestore = (path: string) => {
        if (restoring.current(path)) return false;
        dismissed = true;
        const backup = backupByPath.get(pathKey(path));
        if (backup) untitledBackups.push(backup);
        return true;
      };

      const handleReadSuccess = (path: string, fileData: FileData) => {
        if (incoming && samePath(incoming.path, path) && samePath(path, fileData.path)) incomingRead = true;
        const existing = findTabByPath(tabsRef.current, fileData.path);
        if (!existing && !pendingTargets.current.has(pathKey(fileData.path))) {
          adoptOpenedVersion(fileData.path, fileData);
        }
        const pKey = pathKey(path);
        const id = newTabId();
        const backup = backupByPath.get(pKey) ?? backupByPath.get(pathKey(fileData.path));
        const hasBackup = backup !== undefined && backup.content !== fileData.content;
        if (hasBackup) recoveredCount += 1;
        if (!existing && hasBackup && backup && !matchesBackupOriginal(backup, fileData.content)) {
          parkedAutosavePathsRef.current.set(pathKey(fileData.path), fileData.modified ?? 0);
        }
        const entry: TabState = {
          id,
          filePath: fileData.path,
          fileName: fileData.name,
          content: hasBackup && backup ? backup.content : fileData.content,
          originalContent: fileData.content,
          fileSize: fileData.size,
          knownMtime: fileData.modified ?? 0,
          cursorLine: backup?.cursorLine ?? cursorByPath.get(pKey),
        };
        if (hasBackup && backup) adoptBufferBackup(id, backup);
        loaded.push(entry);
        if (samePath(path, activePath)) activeId = id;
        return { entry, backup };
      };

      const handleReadFailure = (path: string, error: unknown) => {
        const pKey = pathKey(path);
        const backup = backupByPath.get(pKey);
        if (backup) {
          recoveredCount += 1;
          const id = newTabId();
          adoptBufferBackup(id, backup);
          loaded.push({
            id,
            filePath: null,
            fileName: backup.fileName,
            content: backup.content,
            originalContent: backup.content ? "" : "\0",
            fileSize: new TextEncoder().encode(backup.content).length,
            knownMtime: 0,
            cursorLine: backup.cursorLine,
          });
          if (samePath(path, activePath)) activeId = id;
        }
        if (fileErrorKind(errMessage(error)) === "missing") missing.add(path);
        if (forcedFile && samePath(path, forcedFile)) showToast(describeFileError(error, path, "open"), "error");
        else if (/too large/i.test(errMessage(error))) showToast(describeFileError(error, path, "open"), "error");
        if (!backup && !/too large/i.test(errMessage(error)) &&
            (!forcedFile || !samePath(path, forcedFile) || session?.tabs.some((tab) => samePath(tab.path, path)))) {
          failedPaths.push(path);
        }
        return backup;
      };

      // A user-created foreground tab can delay publishing even the first
      // result. In that case check for a later close when the pool finishes,
      // before adopting a disk revision or attaching a recovered draft.
      let finishFirst: (() => void) | undefined;
      // Paint the active tab first, then yield a frame before reading remaining
      // background session tabs concurrently in a bounded pool of 6 (BOOT-03).
      if (readOrder.length > 0) {
        const firstPath = readOrder[0];
        try {
          const fileData = await readTextFile<FileData>(firstPath, { probe: true });
          const finish = () => skipRestore(firstPath) ? null : handleReadSuccess(firstPath, fileData);
          if (tabsRef.current.length && readOrder.length > 1) finishFirst = finish;
          const opened = finishFirst ? null : finish();
          if (opened && (!activePath || samePath(firstPath, activePath)) && tabsRef.current.length === 0) {
            const { entry: first, backup } = opened;
            pendingBootBackupsRef.current = pendingBootBackupsRef.current.filter((candidate) => candidate !== backup);
            publishedIds.add(first.id);
            commitTabs([first]);
            setActiveTab(first.id);
            applyTabToLive(first);
            if (incomingRead && incoming && samePath(incoming.path, firstPath)) {
              acknowledgeOpen(incoming.token, incoming.path);
              incoming = null;
            }
            if (getOpenInReader()) setMode("preview");
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          }
        } catch (error) {
          const finish = () => skipRestore(firstPath) ? null : handleReadFailure(firstPath, error);
          if (tabsRef.current.length && readOrder.length > 1) finishFirst = finish;
          const backup = finishFirst ? null : finish();
          // Even with a disconnected drive the recovered text is ready now.
          const first = loaded[loaded.length - 1];
          if (backup && first && !tabsRef.current.length) {
            pendingBootBackupsRef.current = pendingBootBackupsRef.current.filter((candidate) => candidate !== backup);
            publishedIds.add(first.id);
            commitTabs([first]);
            setActiveTab(first.id);
            applyTabToLive(first);
          }
        }
      }

      const bgPaths = readOrder.slice(1);
      if (bgPaths.length > 0) {
        const BOOT_CONCURRENCY = 6;
        type BgOutcome = { ok: true; path: string; fileData: FileData } | { ok: false; path: string; error: unknown };
        const bgResults = new Array<BgOutcome>(bgPaths.length);
        let nextIdx = 0;
        const workerCount = Math.min(BOOT_CONCURRENCY, bgPaths.length);
        await Promise.allSettled(
          Array.from({ length: workerCount }, async () => {
            while (nextIdx < bgPaths.length) {
              const idx = nextIdx++;
              const path = bgPaths[idx];
              if (!restoring.current(path)) continue;
              try {
                // Skip IndexedDB fileHistory writes for restored background tabs
                // so cold boot doesn't queue N history transactions.
                const fileData = await readTextFile<FileData>(path, { recordHistory: false });
                bgResults[idx] = { ok: true, path, fileData };
              } catch (error) {
                bgResults[idx] = { ok: false, path, error };
              }
            }
          }),
        );
        finishFirst?.();
        for (const [index, outcome] of bgResults.entries()) {
          if (skipRestore(bgPaths[index]) || !outcome) continue;
          if (outcome.ok) {
            const { entry, backup } = handleReadSuccess(outcome.path, outcome.fileData);
            deferredHistory.current.add(entry.id);
            if (backup) protectHistory(entry);
          } else handleReadFailure(outcome.path, outcome.error);
        }
      }
      // An initial failure can precede the rest of the pool by seconds.
      // A successful retry or a close supersedes its warning and retry entry.
      const unreachable = failedPaths.filter((path) => !skipRestore(path) && !findTabByPath(tabsRef.current, path));
      restoring.release();
      release();
      if (!sessionMounted.current) return;

      // A tab whose file could not be read used to be gone without a word. Say
      // which, and keep it for Ctrl+Shift+T: the drive may come back. BOOT-06.
      if (unreachable.length > 0) {
        const names = unreachable.map((path) => path.replace(/\\/g, "/").split("/").pop() || path);
        showToast(
          names.length === 1
            ? t("toast.tabUnreachable", { name: names[0] })
            : t("toast.tabsUnreachable", {
                count: names.length,
                names: names.length > 3 ? `${names.slice(0, 3).join(", ")}, …` : names.join(", "),
              }),
          "error",
        );
        for (const path of unreachable) closedTabsRef.current.push({ path, cursorLine: cursorByPath.get(pathKey(path)) });
        // Keep them for the next launches too, unless the folder is there and
        // the file is not: then it was deleted, and asking for it on every
        // start would only nag. The check may wait on a dead network share, so
        // the launch does not wait for it.
        awayTabsRef.current = [
          ...awayTabsRef.current,
          ...unreachable.map((path) => ({ path, cursorLine: cursorByPath.get(pathKey(path)), misses: 1 })),
        ];
        unreachable.filter((path) => missing.has(path)).forEach(forgetIfDeleted);
      }

      // Untitled dirty buffers become tabs of their own.
      for (const b of untitledBackups) {
        recoveredCount += 1;
        const id = newTabId();
        adoptBufferBackup(id, b);
        loaded.push({
          id,
          filePath: null,
          fileName: b.filePath ? `Recovered ${b.fileName}` : b.fileName,
          content: b.content,
          originalContent: b.filePath || b.originalContent === b.content
            ? (b.content ? "" : "\0") : (b.originalContent ?? (b.content ? "" : "\0")),
          fileSize: new TextEncoder().encode(b.content).length,
          knownMtime: 0,
          cursorLine: b.cursorLine,
        });
        if (activeId === null) activeId = id;
      }
      // HOT-08: once published, a tab belongs entirely to live state. A
      // Save As or explicit Close/Discard while a background read is held
      // must not resurrect its stale launch snapshot at the final merge.
      loaded = loaded.filter((tab) => !publishedIds.has(tab.id));
      const pathOrderIndex = (tab: TabState) => {
        if (!tab.filePath) return paths.length;
        const idx = paths.findIndex((p) => samePath(p, tab.filePath));
        return idx === -1 ? paths.length : idx;
      };
      if (recoveredCount > 0) {
        showToast(
          recoveredCount === 1
            ? t("toast.recoveredOne")
            : t("toast.recoveredMany", { count: recoveredCount }),
          "info",
        );
      }
      if (loaded.length === 0) {
        if (hadNoSessionPaths) {
          // Nothing restored at all — no session, no readable backups.
          setSession(null);
          setLastFile(null);
        } else if (!dismissed && publishedIds.size === 0 && tabsRef.current.length === 0) {
          sessionUnreadableRef.current = true;
          if (session && getReopenSession()) {
            const retained = session.tabs.map((tab) => ({ ...tab, misses: (tab.misses ?? 0) + 1 }))
              .filter((tab) => tab.misses <= MAX_TAB_MISSES);
            const wanted = session.tabs[session.activeIndex]?.path;
            const restoredIndex = wanted ? retained.findIndex((tab) => samePath(tab.path, wanted)) : -1;
            const activeIndex = restoredIndex >= 0 ? restoredIndex : Math.min(session.activeIndex, retained.length - 1);
            setSession(retained.length ? { tabs: retained, activeIndex } : null);
            if (!retained.length) setLastFile(null);
          }
        }
        setBooting(false);
        return;
      }
      // The user already opened or started something while the restore was
      // reading files (Ctrl+N, a drag-drop, a double-clicked .md forwarded by
      // the single-instance plugin). Replacing the tab list here silently
      // discarded that buffer, including anything typed into it. Merge the
      // restored tabs in instead and leave the user's tab on screen. BOOT-01.
      if (tabsRef.current.length > 0) {
        snapshotActiveTab();
        // HOT-07 (#228): active-first restore lets Files open a background
        // note before its backup read finishes. A same-path live tab must win
        // focus, but cannot discard a distinct recovered draft: the next
        // backup mirror would erase its only surviving copy. Keep that draft
        // as an unsaved recovery tab with no disk overwrite target. The
        // already-published active tab shares its id and needs no extra copy.
        const fresh = loaded.flatMap((tab) => {
          const existing = tab.filePath ? findTabByPath(tabsRef.current, tab.filePath) : undefined;
          if (!existing) return [tab];
          if (existing.id === tab.id) return [];
          const recovered = isTabDirty(tab);
          if (tab.content === existing.content) {
            const backup = tab.filePath && backupByPath.get(pathKey(tab.filePath));
            // ANDR-22. Even an identical cache read can belong to a pending
            // Undo. Keep its quota fallback, but never use that stale mirror
            // to raise a conflict or supersede the device's save receipt.
            if (backup && (recovered || existing.providerPending) && isTabDirty(existing)) {
              adoptBufferBackup(existing.id, backup);
              if (!existing.providerPending && existing.filePath && !matchesBackupOriginal(backup, existing.originalContent)) {
                parkedAutosavePathsRef.current.set(pathKey(existing.filePath), tab.knownMtime);
                if (existing.id === activeTabIdRef.current) {
                  setConflictPrompt({ fileName: existing.fileName, diskMtime: tab.knownMtime });
                }
              }
            }
            return [];
          }
          if (!recovered) return [];
          return [{ ...tab, filePath: null, fileName: `Recovered ${tab.fileName}`,
            originalContent: tab.content ? "" : "\0", knownMtime: 0 }];
        });
        const merged = [...tabsRef.current];
        if (reorderedDuringBoot.current) {
          // Insert the late reads near surviving session neighbours, keeping
          // the relative order of every tab the user could already move.
          for (const tab of fresh.sort((a, b) => pathOrderIndex(a) - pathOrderIndex(b))) {
            const rank = pathOrderIndex(tab);
            const next = merged.findIndex((other) => {
              const n = pathOrderIndex(other);
              return n > rank && n < paths.length;
            });
            merged.splice(next < 0 ? merged.length : next, 0, tab);
          }
        } else {
          merged.unshift(...fresh);
          merged.sort((a, b) => pathOrderIndex(a) - pathOrderIndex(b));
        }
        commitTabs(merged);
        if (incomingRead && incoming && findTabByPath(merged, incoming.path)) acknowledgeOpen(incoming.token, incoming.path);
        setBooting(false);
        return;
      }
      loaded.sort((a, b) => pathOrderIndex(a) - pathOrderIndex(b));
      if (!activeId || !loaded.some((tab) => tab.id === activeId)) activeId = loaded[0].id;
      const activeTab = loaded.find((tab) => tab.id === activeId)!;
      protectHistory(activeTab);
      bumpDocSwap();
      commitTabs(loaded);
      if (incomingRead && incoming && findTabByPath(loaded, incoming.path)) acknowledgeOpen(incoming.token, incoming.path);
      setActiveTab(activeId);
      setConflictPrompt(null);
      commitLive({
        filePath: activeTab.filePath,
        fileName: activeTab.fileName,
        content: activeTab.content,
        originalContent: activeTab.originalContent,
        fileSize: activeTab.fileSize,
        knownMtime: activeTab.knownMtime,
      });
      if (activeTab.filePath) {
        addRecentFile(activeTab.filePath, activeTab.fileName);
        const parkedKey = pathKey(activeTab.filePath);
        if (parkedAutosavePathsRef.current.has(parkedKey)) {
          setConflictPrompt({
            fileName: activeTab.fileName,
            diskMtime: parkedAutosavePathsRef.current.get(parkedKey),
          });
        }
      }
      setLastFile(activeTab.filePath);
      requestLine(activeTab.cursorLine ?? 1, true);
      // Applied once for the whole restored session, not per tab. READ-01.
      if (getOpenInReader()) setMode("preview");
      setBooting(false);
    })();
    // Launch resolution deliberately runs once per webview load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Drag-reorder: move a tab to a new index. TABS-10.
  const handleReorderTab = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (bootingRef.current && fromIndex !== toIndex) reorderedDuringBoot.current = true;
      commitTabs(moveTab(tabsRef.current, fromIndex, toIndex));
    },
    [commitTabs],
  );

  // Close a set of tabs, but only the CLEAN ones — dirty tabs are kept open
  // and reported. Used by "Close others / Close to the right". TABS-12.
  const closeManyClean = useCallback(
    (ids: string[]) => {
      let keptDirty = 0;
      for (const id of ids) {
        const tab = tabsRef.current.find((entry) => entry.id === id);
        if (!tab) continue;
        const dirty = isTabDirty(tab, id === activeTabIdRef.current ? liveRef.current : tab);
        if (dirty || isSaving(id)) {
          keptDirty++;
          continue;
        }
        finalizeCloseTab(id);
      }
      if (keptDirty > 0) {
        showToast(t("toast.keptDirtyTabs", { count: keptDirty }), "info");
      }
    },
    [finalizeCloseTab, isSaving, showToast],
  );

  const handleTabMenuAction = useCallback(
    (action: "closeOthers" | "closeRight", id: string) => {
      const list = tabsRef.current;
      if (!list.some((tab) => tab.id === id)) return;
      if (action === "closeOthers") closeManyClean(list.filter((tab) => tab.id !== id).map((tab) => tab.id));
      else {
        const index = list.findIndex((tab) => tab.id === id);
        if (index >= 0) closeManyClean(list.slice(index + 1).map((tab) => tab.id));
      }
      // Keep the anchor tab focused if it survived.
      if (tabsRef.current.some((tab) => tab.id === id) && id !== activeTabIdRef.current) activateTab(id);
    },
    [activateTab, closeManyClean],
  );

  // Buffer access by path for cross-file operations (replace in files). A file
  // open in a tab is edited IN ITS BUFFER — writing the disk behind the tab's
  // back was silently reverted by that tab's next autosave. The edit then
  // saves through the normal (guarded) save paths. GS-04.
  const getOpenBuffer = useCallback((path: string): string | null => {
    const tab = findTabByPath(tabsRef.current, path);
    if (!tab) return null;
    // During a tab switch, mode restoration can run after the active id
    // changes but before commitLive. Read the incoming snapshot then.
    // Never return the previous document for [[Note#Heading]]. NAV-12.
    return tab.id === activeTabIdRef.current && samePath(liveRef.current.filePath, tab.filePath)
      ? liveRef.current.content
      : tab.content;
  }, []);
  // A snapshot is enough to navigate. A write needs the live document
  // to agree too, including a disk Undo whose target is now open. GS-22.
  const writableTab = useCallback((path: string) => {
    const tab = findTabByPath(tabsRef.current, path);
    if (!sessionMounted.current || !tab ||
      (tab.id === activeTabIdRef.current && !samePath(liveRef.current.filePath, path))) return null;
    return tab;
  }, []);
  const getOpenBufferOwner = useCallback((path: string): symbol | null => {
    const tab = writableTab(path);
    if (!tab) return null;
    let owner = bufferOwners.current.get(tab.id);
    if (!owner) {
      owner = Symbol();
      bufferOwners.current.set(tab.id, owner);
    }
    return owner;
  }, [writableTab]);
  const setOpenBuffer = useCallback(
    (path: string, text: string): boolean => {
      const tab = writableTab(path);
      if (!tab) return false;
      protectHistory(tab);
      if (tab.id === activeTabIdRef.current) {
        setContent(text);
      } else {
        commitTabs(tabsRef.current.map((t) => (t.id === tab.id ? { ...t, content: text } : t)));
      }
      return true;
    },
    [commitTabs, protectHistory, setContent, writableTab],
  );

  // The explorer renamed or trashed `oldPath` (a file, or a folder and
  // everything under it). Open tabs follow a rename. For a trash, a clean
  // tab closes and a dirty one keeps its text but loses its path — its
  // autosave would otherwise silently re-create the file the user just
  // deleted; saving it now asks where. FILES-01. Returns how many open tabs now
  // hold unsaved text without a file.
  const retargetPaths = useCallback(
    (oldPath: string, newPath: string | null): number => {
      retargetEncodings(oldPath, newPath);
      const oldKey = pathKey(oldPath);
      const mapPath = (p: string | null): string | null | undefined => {
        if (!p) return undefined;
        const key = pathKey(p);
        if (key === oldKey) return newPath;
        if (key.startsWith(`${oldKey}/`)) return newPath ? newPath + p.slice(oldPath.length) : null;
        return undefined;
      };
      const baseName = (p: string) => p.replace(/\\/g, "/").split("/").pop() || p;
      const activeId = activeTabIdRef.current;
      let orphaned = 0;
      const toClose: string[] = [];
      const next = tabsRef.current.map((tab) => {
        const isActive = tab.id === activeId;
        const currentPath = isActive ? liveRef.current.filePath : tab.filePath;
        const mapped = mapPath(currentPath);
        if (mapped === undefined) return tab;
        if (mapped !== currentPath) bufferOwners.current.delete(tab.id);
        if (currentPath) {
          const key = pathKey(currentPath);
          const parked = parkedAutosavePathsRef.current.get(key);
          parkedAutosavePathsRef.current.delete(key);
          if (mapped && pathKey(mapped) !== key) {
            parkedAutosavePathsRef.current.delete(pathKey(mapped));
          }
          if (parked !== undefined && mapped) parkedAutosavePathsRef.current.set(pathKey(mapped), parked);
        }
        const dirty = isTabDirty(tab, isActive ? liveRef.current : tab);
        if (mapped === null && !dirty) {
          toClose.push(tab.id);
          return tab;
        }
        if (mapped === null) orphaned += 1;
        const draft = isActive ? liveRef.current.content : tab.content;
        const detached = mapped === null ? { content: draft, originalContent: draft ? "" : "\0", knownMtime: 0, providerPending: false } : {};
        const updated = { ...tab, filePath: mapped, fileName: mapped ? baseName(mapped) : tab.fileName, ...detached };
        if (isActive) {
          if (!mapped) setConflictPrompt(null);
          commitLive({
            filePath: mapped,
            ...(mapped ? { fileName: baseName(mapped) } : detached),
          });
          setLastFile(mapped ?? null);
        }
        return updated;
      });
      commitTabs(next);
      for (const id of toClose) finalizeCloseTab(id);
      return orphaned;
    },
    [commitLive, commitTabs, finalizeCloseTab, setConflictPrompt],
  );

  return {
    getLiveNote,
    getNavPosition,
    beginLink,
    revealNoteLine,
    retargetPaths,
    getOpenBuffer,
    getOpenBufferOwner,
    setOpenBuffer,
    filePath,
    fileName,
    content,
    setContent,
    originalContent,
    fileSize,
    tabs,
    activeTabId,
    docSwapId,
    requestDocumentFocus,
    booting,
    isLoading,
    isDirty,
    hasFile,
    closeTabPrompt,
    cancelCloseTab,
    windowClose,
    setWindowClose,
    hasPendingClose,
    isHandingOff,
    conflictPrompt,
    handleConflictKeepMine,
    deferConflict,
    handleConflictLoadFromDisk,
    getOpenPaths,
    collectDirtyTabs,
    backUpUnsaved,
    forgetBackups,
    checkTabDiskChanged,
    markTabSaved,
    isSaving,
    saveSelection,
    pauseAutosave,
    getEditGeneration,
    isPathInUse,
    isAutosaveParked,
    loadFileDirect,
    activateTab,
    cycleTab,
    loadFile,
    beginDocumentDrop,
    reopenClosedTab,
    gotoTabByIndex,
    closeTab,
    handleSaveCloseTab,
    handleDiscardCloseTab,
    handleNewFile,
    openTutorial,
    handleOpenFile,
    handleSaveAs,
    handleSaveFile,
    handleReorderTab,
    handleTabMenuAction,
  };
}
