import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo, lazy, Suspense } from "react";
import { useI18n, useSystemLocaleSync, type TKey } from "./i18n";
import { saveTextFile } from "./utils/fileIO";
import { invoke } from "@tauri-apps/api/core";
import { save, ask, open } from "@tauri-apps/plugin-dialog";
import { listen, TauriEvent } from "@tauri-apps/api/event";

import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import type { EditorLink } from "./utils/editorLinks";

import { ThemeProvider, useTheme, type Theme } from "./context/ThemeContext";
import { TitleBar } from "./components/TitleBar";
import { MobileTopBar, MobileMenu } from "./components/MobileTopBar";
import { MobileBottomNav } from "./components/MobileBottomNav";
import { SaveAsNameModal, type SaveAsChoice } from "./components/SaveAsNameModal";
import { ZenTopBar } from "./components/ZenTopBar";
import { WelcomeScreen } from "./components/WelcomeScreen";
import { StatusBar } from "./components/StatusBar";
import { ModeToggle, type ViewMode } from "./components/ModeToggle";
import { ToastStack } from "./components/Toast";
import { SplitDivider } from "./components/SplitDivider";
import { type PaletteCommand } from "./components/CommandPalette";
import { useToast } from "./hooks/useToast";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { formatShortcut } from "./config/keybindings";
import { useDebouncedValue } from "./hooks/useDebouncedValue";
import { usePersistedState } from "./hooks/usePersistedState";
import { useFullscreen } from "./hooks/useFullscreen";
import { useScrollSync } from "./hooks/useScrollSync";
import { useFileSession } from "./hooks/useFileSession";
import { useEncodingLabel } from "./hooks/useEncodingLabel";
import { useKeyboardInset } from "./hooks/useKeyboardInset";
import { IS_MOBILE, isTauri } from "./utils/platform";
import { isDocumentPath, isHtmlPath, isUnsafeRelativePath } from "./utils/documentPaths";
import { EDITOR_COMMAND_EVENT, type FoldCommandId, type TextCommandId } from "./utils/textCommands";
import { writeRichClipboard } from "./utils/richClipboard";
import { fileHistory, MAX_SNAPSHOT_CHARS } from "./utils/fileHistory";
import { useCustomCss } from "./hooks/useCustomCss";
import { getWorkspaceDirectory, setWorkspaceDirectory } from "./utils/persistence";
import { isTextDirection, type TextDirection } from "./utils/textDirection";
import { joinNotesPath } from "./utils/mobileFiles";
import { openSystemFilePicker, saveToDownloads, makeDownloadsSentinel, parseDownloadsSentinel } from "./utils/nativePicker";
import { normalizeMarkdownFileName } from "./utils/mobileFiles";

// === Lazy-loaded screens / dialogs ===
//
// Cold-start budget: the welcome screen is what the user sees first, and it
// doesn't need react-markdown, the export module, the settings modal, the
// command palette, or any sidebar panel to render. Importing them eagerly meant
// 300 kB+ of JS had to parse before the welcome screen could paint. Each of
// these is now its own chunk, fetched only when its surface is mounted.
//
// React.lazy expects a default export; our components are named exports, so
// we adapt with the `.then(m => ({ default: m.X }))` shim.
const CodeEditor = lazy(() =>
    import("./components/CodeEditor").then((m) => ({ default: m.CodeEditor }))
);
const Tour = lazy(() =>
    import("./components/Tour").then((m) => ({ default: m.Tour }))
);
const MarkdownPreview = lazy(() =>
    import("./components/MarkdownPreview").then((m) => ({ default: m.MarkdownPreview }))
);
const HtmlPreview = lazy(() =>
  import("./components/HtmlPreview").then((m) => ({ default: m.HtmlPreview }))
);
const FileHistoryDialog = lazy(() =>
  import("./components/FileHistoryDialog").then((m) => ({ default: m.FileHistoryDialog }))
);
const FileExplorer = lazy(() =>
    import("./components/FileExplorer").then((m) => ({ default: m.FileExplorer }))
);
const TableOfContents = lazy(() =>
    import("./components/TableOfContents").then((m) => ({ default: m.TableOfContents }))
);
const BacklinksPanel = lazy(() =>
    import("./components/BacklinksPanel").then((m) => ({ default: m.BacklinksPanel }))
);
const SettingsModal = lazy(() =>
    import("./components/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const StatsDialog = lazy(() =>
    import("./components/StatsDialog").then((m) => ({ default: m.StatsDialog }))
);
const CommandPalette = lazy(() =>
    import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette }))
);
const GlobalSearch = lazy(() =>
    import("./components/GlobalSearch").then((m) => ({ default: m.GlobalSearch }))
);
const ShortcutCheatsheet = lazy(() =>
    import("./components/ShortcutCheatsheet").then((m) => ({ default: m.ShortcutCheatsheet }))
);
const UnsavedChangesDialog = lazy(() =>
    import("./components/UnsavedChangesDialog").then((m) => ({ default: m.UnsavedChangesDialog }))
);
const ConflictDialog = lazy(() =>
    import("./components/ConflictDialog").then((m) => ({ default: m.ConflictDialog }))
);
const AIPanel = lazy(() =>
    import("./components/AIPanel").then((m) => ({ default: m.AIPanel }))
);
// Update popup — mounts on every launch, renders nothing unless a newer
// signed release is found on GitHub (and the user hasn't skipped it).
const UpdateDialog = lazy(() =>
    import("./components/UpdateDialog").then((m) => ({ default: m.UpdateDialog }))
);
import { getRecentFiles } from "./utils/persistence";
import {
  getAIConfig,
  getFileHistory,
  getAIEnabled,
  getAIPanelWidth,
  initAIKey,
  getSavedViewMode,
  getSpellCheck,
  getLivePreview,
  setLivePreview,
  getVimMode,
  setVimMode,
  getSplitRatio,
  getToolbarEnabled,
  getTourDone,
  getTypewriterMode,
  getRecentFolders,
  addRecentFolder,
  removeRecentFolder,
  getWordWrap,
  getCodeFolding,
  getAutoCloseBrackets,
  setAIEnabled,
  setSavedViewMode,
  setSpellCheck,
  setSplitRatio,
  setToolbarEnabled,
  setTourDone,
  setTypewriterMode,
  setWordWrap,
  setCodeFolding,
  setAutoCloseBrackets,
  getZenMode,
  setZenMode,
  getReadableLineLength,
  setReadableLineLength,
  getReadingWidthMode,
  getReadingWidthPx,
  applyReadingWidth,
  getSkippedUpdateVersion,
  getTextDirection,
  setTextDirection,
  getDirectionChordEnabled,
  setDirectionChordEnabled,
} from "./utils/persistence";
import type { Update } from "@tauri-apps/plugin-updater";
import { getAutoSave, getOpenInReader } from "./utils/persistence";
import { formatZoom } from "./utils/zoom";
import { findAnchorLine, matchOpenTabForWikilink, splitWikilinkTarget } from "./utils/wikilinkAnchor";
import { resolveRelativePath } from "./utils/resolveRelativePath";
import { dirOf, joinPath, lastUsedDirectory, suggestFileName } from "./utils/saveName";
import { extractHeadings } from "./utils/outline";
import { errMessage } from "./utils/errors";
import { describeFileError } from "./utils/fileErrors";
import { revealMainWindow, desktopWindow } from "./utils/appWindow";
import { TabBar, type TabBarItem } from "./components/TabBar";
import { TabContextMenu } from "./components/TabContextMenu";
import {
  computeTabLabels,
  samePath,
} from "./utils/tabsModel";
import { emptyNavHistory, navigateBack, navigateForward, recordNavigation, type NavEntry } from "./utils/navHistory";
import { countSourceWords, countWords } from "./utils/documentStats";
import { FindBar, findSeedFromSelection } from "./components/FindBar";
import { createPreviewFindController } from "./utils/previewFind";

// Platform-aware AI shortcut hint. Windows uses Alt+J because WebView2 reserves
// Ctrl+J for its Downloads UI before the page sees it; macOS shows ⌘J. (AI-02.)
const IS_MAC = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent || "");
const AI_SHORTCUT = IS_MAC ? "⌘J" : "Alt+J";

// The AI panel's width is a persisted user setting, dragged from its left edge
// (#111). App owns it because three things must agree on one number: the panel
// itself, the padding-right the editor/preview reserves so content reflows
// beside it (not under it), and the floating mode toggle that sits clear of it.

// Width of the left-side drawers (FileExplorer / TableOfContents); they are
// `fixed left-0 w-72` (18rem = 288px), so the editor reserves this much
// padding-left when one is open so content reflows beside it (not under it).
const SIDEBAR_WIDTH = "var(--sidebar-width)";

// Shared empty selection reference so collapsed caret movement never mints a
// fresh `{ start, end }` object and triggers AppContent re-renders (PERF-APP).
const EMPTY_SELECTION = Object.freeze({ start: 0, end: 0 });

function countLinesFast(text: string): number {
  let count = 1;
  let pos = -1;
  while ((pos = text.indexOf("\n", pos + 1)) !== -1) count++;
  return count;
}

// Theme options for the command palette, in the same order as Settings.
const THEME_CHOICES: { id: Theme; label: string }[] = [
  { id: "dark", label: "Dark" },
  { id: "graphite", label: "Graphite" },
  { id: "nord", label: "Nord" },
  { id: "midnight", label: "Midnight" },
  { id: "light", label: "Light" },
  { id: "paper", label: "Paper" },
  { id: "dracula", label: "Dracula" },
];

function AppContent() {
  // Subscribes this component (and everything under it) to the UI language, and
  // re-resolves a "follow system" preference once the browser locale is readable.
  const { t } = useI18n();
  useSystemLocaleSync();
  const { theme, setTheme, followSystem, setFollowSystem, zoom, zoomBy, resetZoom, font, fontSize, customFont } = useTheme();
  useCustomCss();

  // Publishes --keyboard-inset (the on-screen keyboard's height) and keeps
  // focused fields visible. Desktop-safe: without a visualViewport the hook
  // is a no-op.
  useKeyboardInset();

  // UI state
  const [mode, setMode] = usePersistedState<ViewMode>(getSavedViewMode, setSavedViewMode);
  const [showCheatsheet, setShowCheatsheet] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  // Palette opened in a mode (":" = go to line, via Ctrl+G). NAV-10.
  const [paletteSeed, setPaletteSeed] = useState<string | undefined>(undefined);
  // Markdown files next to the open one, for the palette's quick switcher.
  const [folderFiles, setFolderFiles] = useState<{ name: string; path: string }[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsSection, setSettingsSection] = useState<"ai" | undefined>(undefined);
  const [showTour, setShowTour] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  // Query to pre-fill when search opens from a clicked #tag. SYNTAX-02.
  const [searchSeed, setSearchSeed] = useState<string | undefined>(undefined);
  const [splitRatio, setSplitRatioState] = usePersistedState<number>(getSplitRatio, setSplitRatio);
  const [aiConfig, setAiConfigState] = useState(() => getAIConfig());
  const [aiEnabled, setAiEnabledState] = usePersistedState<boolean>(getAIEnabled, setAIEnabled);
  const [typewriterModeEnabled, setTypewriterModeEnabled] = usePersistedState<boolean>(getTypewriterMode, setTypewriterMode);
  const [toolbarVisible, setToolbarVisible] = usePersistedState<boolean>(getToolbarEnabled, setToolbarEnabled);
  const [wordWrapEnabled, setWordWrapEnabled] = usePersistedState<boolean>(getWordWrap, setWordWrap);
  const [codeFoldingEnabled, setCodeFoldingEnabled] = usePersistedState<boolean>(getCodeFolding, setCodeFolding);
  const [autoCloseBracketsEnabled, setAutoCloseBracketsEnabled] = usePersistedState<boolean>(getAutoCloseBrackets, setAutoCloseBrackets);
  const [zenMode, setZenModeState] = usePersistedState<boolean>(getZenMode, setZenMode);
  // Live mirrors for the mount-once Settings event listener below, so the
  // Settings toggle routes through the same toggle (with view-mode
  // park/restore) as F9 instead of flipping the bare flag. ZEN-01.
  const zenModeRef = useRef(zenMode);
  zenModeRef.current = zenMode;
  const zenToggleRef = useRef<() => void>(() => {});
  const [spellCheckEnabled, setSpellCheckEnabled] = usePersistedState<boolean>(getSpellCheck, setSpellCheck);
  const [livePreviewEnabled, setLivePreviewEnabled] = usePersistedState<boolean>(getLivePreview, setLivePreview);
  // Readable line length / reading width (#320, RLL-01): sync CSS custom
  // properties on mount and keep legacy readableLineLength flag in sync.
  const [readableLineLength, setReadableLineLengthState] = usePersistedState<boolean>(getReadableLineLength, setReadableLineLength);
  useEffect(() => {
    applyReadingWidth(getReadingWidthMode(), getReadingWidthPx());
  }, []);
  // Lazy-mount latches for CodeEditor and MarkdownPreview (PERF-BOOT): opening
  // a note in Reader mode never downloads/mounts CodeMirror until the user
  // enters Code/Split, and opening in Code mode never parses Markdown invisibly
  // until Preview/Split or Export is needed. Once mounted, display:none preserves
  // scroll and selection across mode switches (MODE-01/02).
  const [hasMountedCode, setHasMountedCode] = useState(() => mode === "code" || mode === "split");
  const [hasMountedPreview, setHasMountedPreview] = useState(() => mode === "preview" || mode === "split");
  useEffect(() => {
    if ((mode === "code" || mode === "split") && !hasMountedCode) setHasMountedCode(true);
    if ((mode === "preview" || mode === "split") && !hasMountedPreview) setHasMountedPreview(true);
  }, [mode, hasMountedCode, hasMountedPreview]);
  // Deferred update check (PERF-BOOT): only download UpdateDialog + react-markdown
  // if a signed update is actually available after the 4s startup delay.
  const [pendingUpdate, setPendingUpdate] = useState<{ update: Update; portable: boolean } | null>(null);
  const dismissPendingUpdate = useCallback(() => setPendingUpdate(null), []);
  useEffect(() => {
    if (IS_MOBILE) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      void (async () => {
        try {
          // A store updates its own copies, and there the updater is not even
          // registered (store.rs). STORE-01.
          const { invoke } = await import("@tauri-apps/api/core");
          if (await invoke<boolean>("is_store_install")) return;
          const { check } = await import("@tauri-apps/plugin-updater");
          const upd = await check();
          if (cancelled || !upd) return;
          if (getSkippedUpdateVersion() === upd.version) return;
          // Installers stamp their kind into the program; the portable zip and
          // Scoop copies have none. Their "update" was the normal installer,
          // which left the old copy as it was and added a second one. UPD-04.
          const { getBundleType } = await import("@tauri-apps/api/app");
          const portable = (await getBundleType().catch(() => undefined)) === null;
          if (!cancelled) setPendingUpdate({ update: upd, portable });
        } catch {
          /* offline / dev build without updater config — stay silent */
        }
      })();
    }, 4000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);
  // Reading order for editor + preview (issue #216). BIDI-01.
  const [textDirection, setTextDirectionState] = usePersistedState<TextDirection>(getTextDirection, setTextDirection);
  // Windows/Linux Ctrl+Right/Left Shift reading-order chord (#293, BIDI-04).
  const [directionChordEnabled, setDirectionChordEnabledState] = usePersistedState<boolean>(getDirectionChordEnabled, setDirectionChordEnabled);
  // Rebuilds command-palette shortcut hints after a rebind/disable (SHC-10/12).
  const [keybindingsVersion, setKeybindingsVersion] = useState(0);
  // Optional vim modal editing (issue #119). Toggled in Settings → Editor.
  const [vimModeEnabled, setVimModeEnabled] = usePersistedState<boolean>(getVimMode, setVimMode);
  const [cursorPosition, setCursorPosition] = useState({ line: 1, col: 1 });
  // Editor selection range. Collapsed (start === end) means no selection;
  // when start < end we surface a "N words selected" chip in the status bar.
  const [selectionRange, setSelectionRange] = useState<{ start: number; end: number }>(EMPTY_SELECTION);

  // Unsaved-changes dialog for window close (Alt+F4, taskbar close, the title
  // bar X). The Tauri close-requested handler below intercepts ALL of them.
  const [showUnsavedBeforeClose, setShowUnsavedBeforeClose] = useState(false);
  // Find bar over the reader-mode preview (Ctrl+F when mode === "preview").
  const [previewFindOpen, setPreviewFindOpen] = useState(false);
  // Reader-mode find open requests carry the selected text as the query,
  // matching the editor's find. FIND-06/07.
  const [previewFindRequest, setPreviewFindRequest] = useState<{ nonce: number; text?: string }>({ nonce: 0 });
  const openPreviewFindBar = useCallback(() => {
    const text = typeof window !== "undefined" ? window.getSelection()?.toString() : undefined;
    setPreviewFindOpen(true);
    setPreviewFindRequest((r) => ({ nonce: r.nonce + 1, text: findSeedFromSelection(text) }));
  }, []);
  // Autosave: save a moment after the user stops typing (Settings → Editor).
  const [autoSaveEnabled, setAutoSaveEnabled] = useState<boolean>(() => getAutoSave());

  // Sidebar panel state
  const [showFileExplorer, setShowFileExplorer] = useState(false);
  const [showTOC, setShowTOC] = useState(false);
  const [workspaceDirectory, setWorkspaceDirectoryLocal] = useState(getWorkspaceDirectory);
  const [showBacklinks, setShowBacklinks] = useState(false);
  const [showAIPanel, setShowAIPanel] = useState(false);
  // Live during a drag; the panel writes the settled value to storage itself.
  const [aiPanelWidth, setAiPanelWidth] = useState(getAIPanelWidth);
  const rightPanelWidth = (showTOC || showBacklinks) ? SIDEBAR_WIDTH
    : showAIPanel ? `min(${aiPanelWidth}px, max(160px, calc(100vw - ${showFileExplorer ? SIDEBAR_WIDTH : "0px"} - 240px)))` : "0px";
  // Proposed document from Agent mode, shown as an inline diff for accept/reject.
  const [proposedDoc, setProposedDoc] = useState<string | null>(null);

  // Preview scroll position
  const [previewLine, setPreviewLine] = useState(1);

  // Toast notifications (state + show/hide helpers live in a hook).
  const { toasts, showToast, dismissToast } = useToast();

  // ===== Mobile shell state =====
  // The app-private notes root (Android scoped storage: OS-picked files are
  // SAF URIs the Rust file commands can't read, so the phone works inside this
  // one folder). Resolved once at boot; the FileExplorer falls back to it and
  // mobile Save-As writes into it.
  const [notesDir, setNotesDir] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // Pending mobile save-as: the modal fills the name, then resolves the
  // waiting promptForSavePath caller with a full notes-dir path (or null).
  const [saveAsRequest, setSaveAsRequest] = useState<{
    defaultName: string | null;
    resolve: (path: string | null) => void;
  } | null>(null);

  // Close all panels. Defined early: the Android open-file bridge (below)
  // puts the sheets away when a note arrives from outside the app.
  const closeAllPanels = useCallback(() => {
    setShowFileExplorer(false);
    setShowTOC(false);
    setShowBacklinks(false);
  }, []);

  // Settings close shared by the modal's own onClose and the back handler —
  // both must pick up AI endpoint/key edits made while it was open.
  const closeSettings = useCallback(() => {
    setSettingsSection(undefined);
    setShowSettings(false);
    setAiConfigState(getAIConfig());
  }, []);

  useEffect(() => {
    // Only meaningful inside Tauri (the command doesn't exist in a plain
    // browser, and its failure toast would just be noise on the ?mobile=1
    // testing path).
    if (!IS_MOBILE || !isTauri()) return;
    let cancelled = false;
    invoke<{ path: string }>("get_notes_dir")
      .then((dir) => {
        if (!cancelled) setNotesDir(dir.path);
      })
      .catch((err) => {
        console.error("Could not resolve the notes folder:", err);
        showToast(errMessage(err) || t("toast.couldNotOpenNotesFolder"), "error");
      });
    return () => {
      cancelled = true;
    };
    // Mount-only: the notes root never changes for the life of the app.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Split view is a desktop luxury: two panes cannot share a 360px screen.
  // A persisted "split" (e.g. from a ?mobile=1 session) collapses to code.
  useEffect(() => {
    if (IS_MOBILE && mode === "split") setMode("code");
  }, [mode, setMode]);

  // Mobile Save-As: name → notes path (with an overwrite confirm). The modal
  // below drives the resolver; see useFileSession's promptSavePath option.
  const mobilePromptSavePath = useCallback(
    (defaultName: string | null): Promise<string | null> =>
      new Promise((resolve) => setSaveAsRequest((open) => {
        open?.resolve(null); // never leave an earlier caller waiting
        return { defaultName, resolve };
      })),
    [],
  );

  const handleSaveAsConfirm = useCallback(
    async (choice: SaveAsChoice | null) => {
      const req = saveAsRequest;
      setSaveAsRequest(null);
      if (!req || !choice) {
        req?.resolve(null);
        return;
      }
      if (choice.destination === "downloads") {
        // useFileSession owns the note content and performs the native
        // MediaStore write; encode the chosen filename in the sentinel.
        req.resolve(makeDownloadsSentinel(choice.name));
        return;
      }
      if (!notesDir) {
        // null means "cancelled" to every caller, so say it here. MOB-04.
        showToast(t("toast.couldNotOpenNotesFolder"), "error");
        req.resolve(null);
        return;
      }
      const path = joinNotesPath(notesDir, choice.name);
      if (!path) {
        req.resolve(null);
        return;
      }
      // get_file_info throws when the target is free; only an existing note
      // needs the replace confirmation.
      try {
        await invoke("get_file_info", { path });
        const ok = await ask(t("dialog.replaceNoteBody", { name: choice.name }), {
          title: t("dialog.replaceNoteTitle"),
          kind: "warning",
        });
        if (!ok) {
          req.resolve(null);
          return;
        }
      } catch {
        /* doesn't exist — nothing to confirm */
      }
      req.resolve(path);
    },
    [saveAsRequest, notesDir],
  );

  // One save-location strategy for every path that needs one (manual Save As,
  // close-tab save, close-window save): OS panel on desktop, name prompt on
  // mobile. Same contract: resolve a full path, or null to cancel.
  const promptForSavePath = useCallback(
    (defaultName: string | null, defaultDir?: string | null): Promise<string | null> => {
      if (IS_MOBILE) return mobilePromptSavePath(defaultName);
      const html = isHtmlPath(defaultName);
      return save({
        filters: [html ? { name: "HTML", extensions: ["html", "htm"] } : { name: "Markdown", extensions: ["md"] }],
        // Open the dialog in the relevant folder, not wherever the OS last
        // was. SAVE-05.
        defaultPath: defaultName && defaultDir ? joinPath(defaultDir, defaultName) : defaultName ?? undefined,
      }).then((selected) => (typeof selected === "string" ? selected : null));
    },
    [mobilePromptSavePath],
  );

  // On the phone there is no OS open panel (and its SAF result would be
  // unreadable anyway) — "open" means the in-app files browser. That action
  // lives right after useFileSession below (it needs the hook's handleOpenFile).

  // Ctrl+S confirmation (SAVE-07): a brief pulse on the status bar's
  // "Saved" instead of a toast over the text; zen hides the status bar, so
  // there it stays a toast.
  const [savePulse, setSavePulse] = useState(0);
  const zenActiveRef = useRef(false);
  const handleManualSaved = useCallback(() => {
    if (zenActiveRef.current || IS_MOBILE) showToast(t("toast.saved"), "success");
    else setSavePulse((n) => n + 1);
  }, [showToast]);

  // File state and the complete open/save/new/tab lifecycle live behind one
  // typed boundary. UI-only state remains in App; switching documents clears
  // any review because a proposal belongs to the file it was created for.
  const clearReview = useCallback(() => setProposedDoc(null), []);
  const {
    retargetPaths,
    getOpenBuffer,
    setOpenBuffer,
    filePath,
    fileName,
    content,
    setContent,
    tabs,
    activeTabId,
    docSwapId,
    booting,
    isLoading,
    isDirty,
    hasFile,
    closeTabPrompt,
    cancelCloseTab,
    conflictPrompt,
    handleConflictKeepMine,
    handleConflictLoadFromDisk,
    collectDirtyTabs,
    backUpUnsaved,
    forgetBackups,
    checkTabDiskChanged,
    markTabSaved,
    isAutosaveParked,
    activateTab,
    cycleTab,
    loadFile,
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
  } = useFileSession({
    currentLine: mode === "preview" ? previewLine : cursorPosition.line,
    autoSaveEnabled,
    isReviewActive: proposedDoc != null,
    clearReview,
    setMode,
    showToast,
    promptSavePath: promptForSavePath,
    onSaved: handleManualSaved,
  });

  const encodingLabel = useEncodingLabel(filePath);
  const liveContentRef = useRef(content);
  liveContentRef.current = content;

  // On the phone there is no OS open panel (and its SAF result would be
  // unreadable anyway) — "open" means the in-app files browser, rooted at the
  // notes folder or the current file's directory.
  const handleOpenFileAction = useCallback(() => {
    if (IS_MOBILE) {
      setShowFileExplorer(true);
      setShowTOC(false);
      setShowBacklinks(false);
      return;
    }
    handleOpenFile();
  }, [handleOpenFile]);

  // An HTML page is shown rendered in a sandbox, not through the Markdown
  // pipeline, so Reader editing, export and preview find don't apply. #295.
  const isHtmlDoc = isHtmlPath(filePath ?? fileName);

  // Android "Open with Paperling": the patched MainActivity copies the picked
  // file into app-private storage and calls window.__paperlingOpenFile(path,
  // name) (defined inline in index.html). This effect is the app half of that
  // bridge: register the real opener and pick up anything that arrived before
  // mount. Re-runs are harmless — the native side fires once per intent, and
  // loadFile dedupes by tab path.
  useEffect(() => {
    if (!IS_MOBILE || !isTauri()) return;
    const bridge = window as unknown as {
      __paperlingPendingOpen?: { path: string; name?: string };
      __paperlingOnOpenFile?: (p: { path: string; name?: string }) => void;
    };
    bridge.__paperlingOnOpenFile = (p) => {
      if (!p?.path) return;
      void loadFile(p.path);
      // Both native open paths (Open-with intents and the system document
      // picker) fire while the files sheet may be covering the screen; the
      // freshly opened note must be visible, so put the sheets away.
      closeAllPanels();
    };
    const pending = bridge.__paperlingPendingOpen;
    if (pending?.path) {
      bridge.__paperlingPendingOpen = undefined;
      void loadFile(pending.path);
    }
  }, [loadFile, closeAllPanels]);

  // Export HTML content ref - captures from visible preview
  useEffect(() => {
    const onDeviceError = (e: Event) => showToast((e as CustomEvent).detail?.message || t("toast.deviceFileOpenError"), "error");
    window.addEventListener("paperling:device-file-error", onDeviceError);
    return () => window.removeEventListener("paperling:device-file-error", onDeviceError);
  }, [showToast]);

  const previewRef = useRef<HTMLDivElement>(null);
  // Reader-mode adapter for the shared FindBar. Stable identity (reads previewRef
  // at call time) so the bar's effects don't churn.
  const previewFindController = useMemo(() => createPreviewFindController(previewRef), []);
  const splitContainerRef = useRef<HTMLDivElement>(null);

  // Bidirectional scroll sync between editor and preview (split mode only).
  const { registerCodeScroller, registerPreviewScroller, onCodeScrollFraction, onPreviewScrollFraction } =
    useScrollSync(mode);

  // "Edit here" (MODE-03): the text last selected in the reader. Switching
  // Reader -> Edit/Split selects it in the source, right after the scroll
  // handoff above (layout effects run in declaration order), so a typo
  // spotted while reading is one double-click + Ctrl+E away from fixing.
  const readerSelectionRef = useRef<{ line: number; text: string } | null>(null);
  const handleReaderSelection = useCallback((sel: { line: number; text: string } | null) => {
    readerSelectionRef.current = sel;
  }, []);
  const modeForRevealRef = useRef(mode);
  useLayoutEffect(() => {
    const prev = modeForRevealRef.current;
    modeForRevealRef.current = mode;
    const sel = readerSelectionRef.current;
    if (prev !== "preview" || mode === "preview" || !sel) return;
    readerSelectionRef.current = null;
    window.dispatchEvent(new CustomEvent("paperling:reveal-text", { detail: sel }));
  }, [mode]);

  // Reader-mode find only makes sense over the preview; close it (and drop
  // its highlights) when the user switches to code or split.
  useEffect(() => {
    if (mode !== "preview") setPreviewFindOpen(false);
  }, [mode]);

  // A document swap that leaves focus nowhere (Ctrl+W closed the focused
  // tab's editor, a native Open dialog returned, a file was dropped) puts it
  // in the visible document, so typing or PageDown just works. FOCUS-01.
  useLayoutEffect(() => {
    // A reader selection belongs to the note it was made in. MODE-03.
    readerSelectionRef.current = null;
    const active = document.activeElement;
    if (!active || active === document.body) {
      window.dispatchEvent(new CustomEvent("paperling:focus-document"));
    }
  }, [docSwapId]);

  // The full-screen "Loading..." overlay only appears for a SLOW read. A
  // normal open takes a few frames, and blurring the whole window for them
  // read as a flash on every file open and tab restore. LOAD-01.
  // Printing, copying and the phone's export show the same overlay. EXPORT-09.
  const [preparing, setPreparing] = useState(false);
  const preparingRef = useRef(false);
  const whilePreparing = useCallback(async (work: () => Promise<void>) => {
    if (preparingRef.current) return;
    preparingRef.current = true;
    setPreparing(true);
    try {
      await work();
    } finally {
      preparingRef.current = false;
      setPreparing(false);
    }
  }, []);
  const [showLoadingOverlay, setShowLoadingOverlay] = useState(false);
  useEffect(() => {
    if (!isLoading && !preparing) {
      setShowLoadingOverlay(false);
      return;
    }
    const id = window.setTimeout(() => setShowLoadingOverlay(true), 300);
    return () => window.clearTimeout(id);
  }, [isLoading, preparing]);

  // The outline and backlinks describe the open note; with the last tab
  // closed they'd sit over the welcome screen showing nothing. The file
  // panel stays (it's how you pick the next note). RLL-06.
  useEffect(() => {
    if (!hasFile) {
      setShowTOC(false);
      setShowBacklinks(false);
    }
  }, [hasFile]);

  // Reveal the window once the tree has mounted and painted the themed
  // background. The window is created hidden (visible:false) so the webview's
  // white pre-load surface never reaches the screen (#98). A failsafe timeout in
  // main.tsx and a fallback in the ErrorBoundary guarantee it still shows even
  // if a crash stops this effect from running.
  useEffect(() => {
    revealMainWindow();
  }, []);

  // Keep the native window title (taskbar / Alt-Tab) in step with the active
  // file and its dirty state, so two Paperling windows are distinguishable and
  // a leading bullet flags unsaved work. Keyed on the dirty BOOLEAN (not raw
  // content) so it doesn't fire an IPC call on every keystroke. TITLE-01.
  useEffect(() => {
    const title = fileName ? `${isDirty ? "• " : ""}${fileName} - Paperling` : "Paperling";
    // desktopWindow() (not Window.getCurrent()) — the latter reads
    // __TAURI_INTERNALS__ eagerly and throws in a plain browser, which would
    // crash the whole app at boot in browser dev mode.
    desktopWindow()?.setTitle(title).catch(() => {/* browser dev mode */});
  }, [fileName, isDirty]);

  // First-run welcome tour: auto-start the first time a buffer is on screen.
  // The tour anchors to elements (mode toggle, editor panes) that only exist
  // once a file is open, so it can't run over the WelcomeScreen. Mobile skips
  // it entirely — it spotlights desktop chrome (title bar buttons, F11) that
  // doesn't exist on the phone shell, and its card overflowed narrow screens.
  useEffect(() => {
    if (hasFile && !booting && !getTourDone() && !IS_MOBILE) setShowTour(true);
  }, [hasFile, booting]);

  const handleCloseTour = useCallback(() => {
    setTourDone(true);
    setShowTour(false);
  }, []);

  // PERF: Typing in the editor calls setContent on every keystroke, which would
  // synchronously re-render every consumer of `content` — including the markdown
  // preview, which runs remark-gfm + rehype-highlight + react-markdown over the
  // entire document. On a few-hundred-line file that's 50-200ms of work and the
  // textarea feels laggy because React can't commit the new value until the tree
  // is reconciled.
  //
  // We debounce the value passed to those heavy consumers by ~80ms — short
  // enough to feel real-time during a normal pause between keystrokes, long
  // enough that fast typing skips many intermediate re-renders. The editor
  // itself still uses live `content` so the glyph you typed appears immediately.
  // (We previously used useDeferredValue here, but under React StrictMode + the
  // bursty state churn at file-open it could starve and leave the preview
  // showing the empty initial value.)
  // Scale the debounce with document size: tiny docs feel instant at 80ms, but a
  // multi-thousand-line doc benefits from coalescing more keystrokes before the
  // (still heavy) full re-parse fires. Combined with the preview's startTransition
  // render, this keeps typing responsive on large files. PREVIEW-01.
  const previewDebounceMs = content.length > 40_000 ? 250 : content.length > 12_000 ? 160 : 80;
  // The debounce carries the doc-swap id with the text, so the preview can
  // tell "typing in this note" (debounced) from "switched to another note"
  // (must show at once): after a tab switch the preview used to keep showing
  // the PREVIOUS note for up to 250ms, then pop the new one in at the old
  // scroll position before jumping to the saved place. SWITCH-01.
  const contentWithSwap = useMemo(() => ({ content, swap: docSwapId }), [content, docSwapId]);
  const [deferredWithSwap, flushDeferredPreview] = useDebouncedValue(contentWithSwap, previewDebounceMs);
  const deferredContent = deferredWithSwap.swap === docSwapId ? deferredWithSwap.content : content;

  const [previewExportSync, setPreviewExportSync] = useState(0);
  const frozenPreviewContentRef = useRef(content);
  const frozenPreviewSwapRef = useRef(docSwapId);
  const lastExportSyncRef = useRef(previewExportSync);
  if (
    mode !== "code" ||
    lastExportSyncRef.current !== previewExportSync
  ) {
    const syncForced = lastExportSyncRef.current !== previewExportSync;
    frozenPreviewContentRef.current = mode === "preview" || syncForced ? content : deferredContent;
    frozenPreviewSwapRef.current = docSwapId;
    lastExportSyncRef.current = previewExportSync;
  }
  const previewDisplayContent = frozenPreviewContentRef.current;

  // Word/char counts feed the status bar — skipped when hidden (mobile/zen).
  const showStatusStats = !IS_MOBILE && !(zenMode && hasFile);
  const wordCount = useMemo(() => (showStatusStats ? countSourceWords(deferredContent) : 0), [showStatusStats, deferredContent]);
  const charCount = showStatusStats ? deferredContent.length : 0;
  const selectionLength = selectionRange.end - selectionRange.start;
  const selectionWordCount = useMemo(
    () => (showStatusStats && selectionLength > 0 ? countWords(content.slice(selectionRange.start, selectionRange.end)) : 0),
    [showStatusStats, content, selectionRange.start, selectionRange.end, selectionLength]
  );
  const readingTimeMin = useMemo(() => wordCount / 200, [wordCount]);

  // Settings flags above persist themselves via usePersistedState; the matching
  // setters (setSavedViewMode, setSplitRatio, …) are passed into that hook.

  // Cross-component event listeners — settings menu and command palette toggle these
  useEffect(() => {
    const handlers: Array<[string, (e: Event) => void]> = [
      ["paperling:typewriter-toggle", (e) => setTypewriterModeEnabled(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:toolbar-toggle", (e) => setToolbarVisible(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:wordwrap-toggle", (e) => setWordWrapEnabled(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:folding-toggle", (e) => setCodeFoldingEnabled(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:auto-close-brackets-toggle", (e) => setAutoCloseBracketsEnabled(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:spellcheck-toggle", (e) => setSpellCheckEnabled(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:live-preview-toggle", (e) => setLivePreviewEnabled(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:vim-toggle", (e) => setVimModeEnabled(!!(e as CustomEvent).detail?.enabled)],
      // Settings → Editor toggle for Zen mode. Routed through the shared
      // toggle (a no-op when already in the desired state) so entering via
      // Settings parks/restores the view mode exactly like F9 does. ZEN-01.
      ["paperling:zen-toggle", (e) => {
        if (!!(e as CustomEvent).detail?.enabled !== zenModeRef.current) zenToggleRef.current();
      }],
      ["paperling:autosave-toggle", (e) => setAutoSaveEnabled(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:readable-toggle", (e) => setReadableLineLengthState(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:reading-width-change", (e) => {
        const d = (e as CustomEvent).detail;
        if (d && (d.mode === "default" || d.mode === "full" || d.mode === "custom")) {
          applyReadingWidth(d.mode, typeof d.px === "number" ? d.px : getReadingWidthPx());
          setReadableLineLengthState(d.mode !== "full");
        }
      }],
      // Settings → Editor, or the editor's Ctrl+Right/Left Shift chord. BIDI-02.
      ["paperling:text-direction-change", (e) => {
        const d = (e as CustomEvent).detail?.direction;
        if (isTextDirection(d)) setTextDirectionState(d);
      }],
      ["paperling:direction-chord-toggle", (e) => setDirectionChordEnabledState(!!(e as CustomEvent).detail?.enabled)],
      ["paperling:keybindings-changed", () => setKeybindingsVersion((v) => v + 1)],
      // Toasts from components without toast access (diagram export).
      ["paperling:notify", (e) => {
        const d = (e as CustomEvent).detail;
        const message = typeof d?.messageKey === "string" ? t(d.messageKey as TKey) : d?.message;
        if (typeof message === "string") showToast(message, d.type === "error" || d.type === "success" ? d.type : "info");
      }],
      // A #tag clicked in the preview searches the folder for it. SYNTAX-02.
      ["paperling:search", (e) => {
        const query = (e as CustomEvent).detail?.query;
        setSearchSeed(typeof query === "string" ? query : undefined);
        setShowSearch(true);
      }],
      // Opened from the title-bar settings dropdown's "More settings…" entry.
      // An AI error names the section that fixes it. SET-12.
      ["paperling:open-settings", (e) => {
        setSettingsSection((e as CustomEvent).detail?.section === "ai" ? "ai" : undefined);
        setShowSettings(true);
      }],
      // Alt+J with no selection opens the docked AI side panel. The editor's
      // ai-assist handler decides bubble (selection) vs panel (no selection).
      // Reads the persisted flag live (this effect mounts once) so the panel
      // can't be opened while AI is switched off in Settings.
      ["paperling:toggle-ai-panel", () => { if (getAIEnabled()) setShowAIPanel((v) => !v); }],
      // Settings master switch for all AI surfaces; closing the panel here
      // keeps it from lingering open after AI is turned off.
      ["paperling:ai-enabled-toggle", (e) => {
        const enabled = !!(e as CustomEvent).detail?.enabled;
        setAiEnabledState(enabled);
        if (!enabled) setShowAIPanel(false);
      }],
    ];
    handlers.forEach(([k, h]) => window.addEventListener(k, h));

    // Note: there used to be a `storage` event listener here that re-read the
    // AI config. It was dead code — the spec only fires `storage` events on
    // OTHER documents/tabs that mutate localStorage, never on the writing
    // document. The actual refresh path is the explicit `setAiConfigState(
    // getAIConfig())` call in SettingsModal's onClose, which works correctly.

    return () => {
      handlers.forEach(([k, h]) => window.removeEventListener(k, h));
    };
  }, []);

  // Prefetch the heaviest lazy chunks during browser idle so the first time
  // the user actually opens a file or a sidebar, the bundle is already in
  // cache. Without this we'd block the file-open click on a network fetch
  // for ~340 kB of react-markdown. The prefetch is fire-and-forget; if the
  // user never opens a file before closing the app, no harm done.
  useEffect(() => {
    type IdleApi = (cb: () => void, opts?: { timeout?: number }) => number;
    const ric: IdleApi = (typeof window !== "undefined" && (window as unknown as { requestIdleCallback?: IdleApi }).requestIdleCallback)
        ? (window as unknown as { requestIdleCallback: IdleApi }).requestIdleCallback
        : ((cb) => window.setTimeout(cb, 600) as unknown as number);
    const id = ric(() => {
      // Pull the reader pipeline once the shell settles; defer CodeEditor
      // prefetch on reader-first launches so cold start stays lean (PERF-BOOT).
      import("./components/MarkdownPreview").catch(() => {/* offline / cancelled */ });
      if (!getOpenInReader() || mode !== "preview") {
        import("./components/CodeEditor").catch(() => {/* offline / cancelled */ });
      }
    }, { timeout: 1500 });
    return () => {
      const cancel = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
      if (cancel) cancel(id);
      else window.clearTimeout(id);
    };
  }, []);

  // Hydrate the AI API key from the OS keychain lazily — skip the synchronous
  // keychain IPC at cold boot when AI is disabled (default), and hydrate on
  // demand as soon as AI is enabled or Settings is opened (PERF-BOOT / SECURITY-01).
  const aiKeyHydratedRef = useRef(false);
  useEffect(() => {
    if (aiKeyHydratedRef.current) return;
    if (!aiEnabled && !showSettings) return;
    aiKeyHydratedRef.current = true;
    initAIKey().then(() => {
      const next = getAIConfig();
      setAiConfigState((prev) =>
        prev.endpoint === next.endpoint && prev.model === next.model && prev.apiKey === next.apiKey
          ? prev
          : next
      );
    });
  }, [aiEnabled, showSettings]);

  // Intercept EVERY window-close path (Alt+F4, taskbar close, the title bar X,
  // OS shutdown) and route dirty buffers through the unsaved-changes dialog.
  // Previously only the custom X button checked isDirty, so Alt+F4 silently
  // discarded unsaved work. The title bar X calls Window.close(), which also
  // fires this event — one interception point for all of them. CLOSE-01.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let mounted = true;
    const win = desktopWindow();
    if (win) {
      win
        .onCloseRequested((event) => {
          // Guard ALL tabs, not just the active one — a dirty background tab used
          // to be discarded silently on Alt+F4 / taskbar close. TABS-04.
          if (collectDirtyTabs().length > 0) {
            event.preventDefault();
            setShowUnsavedBeforeClose(true);
            return;
          }
          // Everything is on disk, but the crash backup is only cleared 800 ms
          // after the last change. Closing sooner brought the older draft back
          // at the next start, as a conflict with the saved text. HOT-10.
          forgetBackups();
        })
        .then((fn) => {
          if (mounted) unlisten = fn;
          else fn();
        })
        .catch(() => {/* browser dev mode — no Tauri window */});
    }
    return () => {
      mounted = false;
      unlisten?.();
    };
    // Registered once; collectDirtyTabs is stable (reads refs).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Close-dialog handlers. destroy() skips the close-requested event, so we
  // don't loop back into the dialog we just answered. Mobile has no window to
  // destroy — window controls are OS chrome there and the capability is
  // intentionally absent — so the explicit save/discard outcome exits through
  // the exit_app command instead. Without it a back-press with unsaved work
  // could trap the user in the dialog forever.
  const forceCloseWindow = useCallback(() => {
    // Every caller has just resolved ALL unsaved work explicitly (saved it or
    // chose Discard). The hot-exit store is only rewritten on an 800ms
    // debounce that never runs once the window is destroyed, so without this
    // the next launch "recovered" edits the user threw away — and untitled
    // buffers "Save all" had just written to disk. HOT-03.
    forgetBackups();
    if (IS_MOBILE) {
      invoke("exit_app").catch(() => {/* nothing left to fall back to */});
      return;
    }
    desktopWindow()?.destroy().catch(() => {/* browser dev mode */});
  }, []);

  // Save EVERY dirty tab; resolves false when some text is still unsaved, so the
  // caller must not close. An untitled tab prompts for a location; cancelling
  // that (or any failed save) stops here so nothing is lost. TABS-04.
  // A tab parked by the external-change guard is refused outright: its file
  // changed on disk under unsaved edits, so auto-saving it would overwrite the
  // external version and closing would silently discard the buffer. EXT-03.
  const saveAllDirtyTabs = useCallback(async (): Promise<boolean> => {
    const dirtyTabs = collectDirtyTabs();
    // The active tab's own conflict dialog counts too: saving it would
    // overwrite the external version the dialog is asking about. CLOSE-02.
    const parked = dirtyTabs.find(
      (t) => isAutosaveParked(t.filePath) || (conflictPrompt != null && samePath(t.filePath, filePath)),
    );
    if (parked) {
      showToast(
        t("toast.conflictBeforeClose", { name: parked.fileName }),
        "error",
      );
      return false;
    }
    for (const dirty of dirtyTabs) {
      if (dirty.filePath && (await checkTabDiskChanged(dirty.id)) !== null) {
        showToast(t("toast.conflictBeforeClose", { name: dirty.fileName }), "error");
        return false;
      }
    }
    setShowUnsavedBeforeClose(false);
    // Only re-stat if a blocking Save-As prompt ran earlier in the loop, avoiding
    // duplicate 2N sequential disk stats on clean Save-All-and-Close (PERF-IO).
    let promptedSaveAs = false;
    for (const dirty of dirtyTabs) {
      let path = dirty.filePath;
      let viaDownloads = false;
      if (path) {
        if (promptedSaveAs && (await checkTabDiskChanged(dirty.id)) !== null) {
          showToast(t("toast.conflictBeforeClose", { name: dirty.fileName }), "error");
          return false;
        }
      } else {
        promptedSaveAs = true;
        const selected = await promptForSavePath(suggestFileName(dirty.content, dirty.fileName), lastUsedDirectory(getRecentFiles()));
        if (!selected) return false; // cancelled a save-as → keep the app open
        path = selected;
      }
      const dlName = parseDownloadsSentinel(path);
      if (dlName !== null) {
        const chosenName = dlName || dirty.fileName;
        const normalizedName = normalizeMarkdownFileName(chosenName);
        const cachePath = await saveToDownloads(
          normalizedName,
          dirty.content,
          isHtmlPath(normalizedName) ? "text/html" : "text/markdown",
        );
        if (!cachePath.ok || !cachePath.path) {
          showToast(cachePath.error || t("toast.couldNotSaveNameToDownloads", { name: chosenName }), "error");
          return false;
        }
        path = cachePath.path;
        viaDownloads = true;
      }
      try {
        const mtime = await saveTextFile(path, dirty.content, { skipExternalSync: viaDownloads });
        markTabSaved(dirty.id, path, dirty.content, mtime);
      } catch (err) {
        showToast(describeFileError(err, path, "save"), "error");
        return false; // don't close on a failed save — the user would lose the buffer
      }
    }
    return true;
  }, [checkTabDiskChanged, collectDirtyTabs, conflictPrompt, filePath, isAutosaveParked, markTabSaved, promptForSavePath, showToast]);

  const handleSaveAndCloseWindow = useCallback(async () => {
    if (!(await saveAllDirtyTabs())) return;
    // The dialog is gone while the files are written, so a slow disk or a
    // Save As prompt leaves time to type. Closing now would drop that text and
    // its crash backup with it; ask again instead. CLOSE-03.
    if (collectDirtyTabs().length > 0) {
      setShowUnsavedBeforeClose(true);
      return;
    }
    forceCloseWindow();
  }, [collectDirtyTabs, forceCloseWindow, saveAllDirtyTabs]);

  // Installing an update ends the app without a close request (on Windows the
  // updater calls process::exit), so the dialog above never appeared and the
  // unsaved text went with it. The update dialog asks here first, and once more
  // when the download is done. Discarded text is remembered by what it was:
  // anything typed since then is asked about again. UPD-05.
  const [updatePrompt, setUpdatePrompt] = useState<{ answer: (choice: "save" | "discard" | "cancel") => void } | null>(null);
  const discardedForUpdateRef = useRef("");
  const readyForUpdate = useCallback(async (): Promise<boolean> => {
    const fingerprint = () => JSON.stringify(collectDirtyTabs().map((tab) => [tab.id, tab.content]));
    while (collectDirtyTabs().length > 0 && fingerprint() !== discardedForUpdateRef.current) {
      const choice = await new Promise<"save" | "discard" | "cancel">((answer) => setUpdatePrompt({ answer }));
      setUpdatePrompt(null);
      if (choice === "discard") discardedForUpdateRef.current = fingerprint();
      else if (choice === "cancel" || !(await saveAllDirtyTabs())) return false;
    }
    return true;
  }, [collectDirtyTabs, saveAllDirtyTabs]);
  // Same rule as closing: what the user threw away must not come back after the
  // restart. When the update then fails, the app lives on and so do the backups.
  const handleUpdateInstalling = useCallback((installing: boolean) => {
    if (installing) forgetBackups();
    else backUpUnsaved();
  }, [backUpUnsaved, forgetBackups]);

  // "Save a copy" from the disk-conflict dialog: write the current buffer to a
  // NEW file the user picks, leaving the conflicted file and the pending choice
  // untouched. Gives "keep both" without deciding which version wins. EXT-02.
  const handleConflictSaveCopy = useCallback(async () => {
    // " (copy)" goes before the real extension: page.html used to become
    // "page.html (copy).md". EXT-22.
    const copyName = (fileName ?? "Untitled.md").replace(/(\.[^.]*)?$/, (ext) => ` (copy)${ext || ".md"}`);
    let selected = await promptForSavePath(copyName, dirOf(filePath));
    if (!selected) return;
    const text = liveContentRef.current;
    const dlCopyName = parseDownloadsSentinel(selected);
    if (dlCopyName !== null) {
      const res = await saveToDownloads(normalizeMarkdownFileName(dlCopyName || copyName), text, isHtmlPath(copyName) ? "text/html" : undefined);
      if (!res.ok || !res.path) {
        showToast(res.error || t("toast.couldNotSaveCopy"), "error");
        return;
      }
      showToast(t("toast.copySavedConflict"), "success");
      return;
    }
    try {
      await saveTextFile(selected, text);
      showToast(t("toast.copySavedConflict"), "success");
    } catch (err) {
      showToast(describeFileError(err, selected, "save"), "error");
    }
  }, [fileName, filePath, promptForSavePath, showToast]);

  const handleDiscardAndCloseWindow = useCallback(() => {
    setShowUnsavedBeforeClose(false);
    forceCloseWindow();
  }, [forceCloseWindow]);

  // Listen for Tauri drag-drop events
  const openWorkspace = useCallback((directory: string) => {
    setWorkspaceDirectoryLocal(directory);
    setWorkspaceDirectory(directory);
    addRecentFolder(directory);
    setShowFileExplorer(true);
    if (IS_MOBILE) { setShowTOC(false); setShowBacklinks(false); }
  }, []);
  // A recent folder may have been moved or deleted since. FILES-11.
  const openRecentFolder = useCallback(async (directory: string) => {
    const info = await invoke<{ is_dir: boolean }>("get_file_info", { path: directory }).catch(() => null);
    if (info?.is_dir) {
      openWorkspace(directory);
    } else {
      removeRecentFolder(directory);
      showToast(t("toast.folderMissing"), "error");
    }
  }, [openWorkspace, showToast]);
  const handleOpenFolder = useCallback(async () => {
    try {
      const directory = await open({ directory: true, multiple: false, title: t("moreMenu.openFolderTitle") });
      if (typeof directory === "string") openWorkspace(directory);
    } catch (error) { showToast(errMessage(error) || t("toast.couldNotOpenFolder"), "error"); }
  }, [openWorkspace, showToast]);
  const IMAGE_DROP_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
  const handleDroppedPath = useCallback(async (path: string) => {
    try {
      const info = await invoke<{ is_dir: boolean }>("get_file_info", { path });
      if (info.is_dir) openWorkspace(path);
      else if (isDocumentPath(path)) await loadFile(path);
      else if (IMAGE_DROP_RE.test(path)) {
        if (!filePath || isHtmlPath(filePath)) {
          showToast(t("toast.imageDropSaveFirst"), "info");
          return;
        }
        const relPath = await invoke<string>("import_dropped_image", { mdFilePath: filePath, sourcePath: path });
        const rawAlt = path.replace(/\\/g, "/").split("/").pop()?.replace(/\.[^.]+$/, "") || "image";
        const alt = rawAlt.replace(/[[\]]/g, "") || "image";
        const snippet = `![${alt}](${relPath})`;
        const detail = { text: snippet, handled: false };
        window.dispatchEvent(new CustomEvent("paperling:insert-text", { detail }));
        if (!detail.handled) {
          setContent((prev) => (prev ? (prev.endsWith("\n") ? `${prev}${snippet}\n` : `${prev}\n\n${snippet}\n`) : `${snippet}\n`));
        }
        showToast(t("toast.imageImported"), "success");
      }
      else showToast(t("toast.dropHintOpenable"), "info");
    } catch (error) {
      // An image has its own limits and messages.
      showToast(IMAGE_DROP_RE.test(path) ? errMessage(error) || t("toast.dropFailed") : describeFileError(error, path, "open"), "error");
    }
  }, [filePath, loadFile, openWorkspace, setContent, showToast]);

  const handleDroppedPathRef = useRef(handleDroppedPath);
  handleDroppedPathRef.current = handleDroppedPath;

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;

    listen<{ paths: string[] }>(TauriEvent.DRAG_DROP, async (event) => {
      // Open EVERY dropped markdown / text file in its own tab (the last one
      // wins focus), rather than only the first. TABS-11 / TXT-01.
      const paths = event.payload.paths ?? [];
      for (const p of paths) {
        await handleDroppedPathRef.current(p);
      }
    }).then((fn) => {
      if (mounted) {
        unlisten = fn;
      } else {
        fn(); // Component already unmounted, clean up immediately
      }
    });

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  // Offer to create a note that a link points at but doesn't exist yet, then
  // open it. Used by both wikilinks and relative links. NAV-07.
  const offerCreateNote = useCallback(async (path: string, displayName: string) => {
    const confirmed = await ask(t("dialog.createNoteBody", { name: displayName }), {
      title: t("dialog.createNoteTitle"),
      kind: "info",
    });
    if (!confirmed) return;
    // The link may only have looked dead: a drive that was away for a moment, or
    // a note another program made while the question was open. Writing now would
    // replace it with an empty file. NAV-14.
    try {
      await invoke("get_file_info", { path });
      await loadFile(path);
      return;
    } catch { /* still not there */ }
    try {
      await saveTextFile(path, "");
      await loadFile(path);
    } catch (err) {
      showToast(describeFileError(err, path, "save"), "error");
    }
  }, [loadFile, showToast]);

  // The text the preview DOM currently shows (reported after each commit).
  const renderedPreviewContentRef = useRef<string | null>(null);
  const handlePreviewRendered = useCallback((rendered: string) => {
    renderedPreviewContentRef.current = rendered;
  }, []);

  // Back / forward through followed links (NAV-13): wikilinks, relative
  // links, #heading links and search results record where you were.
  const navHistoryRef = useRef<ReturnType<typeof emptyNavHistory> | null>(null);
  if (!navHistoryRef.current) navHistoryRef.current = emptyNavHistory();
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const navPositionRef = useRef<NavEntry | null>(null);
  navPositionRef.current = filePath ? { path: filePath, line: mode === "preview" ? previewLine : cursorPosition.line } : null;
  const recordNav = useCallback(() => {
    const here = navPositionRef.current;
    if (here) navHistoryRef.current = recordNavigation(navHistoryRef.current!, here);
  }, []);
  useEffect(() => {
    // In-page #anchor clicks in the reader scroll the preview themselves.
    window.addEventListener("paperling:record-nav", recordNav);
    return () => window.removeEventListener("paperling:record-nav", recordNav);
  }, [recordNav]);

  // Wikilink click: resolve target relative to the current file's folder.
  // Tries `<target>.md` first, then `<target>` literal. Silently fails if neither exists.
  // SECURITY: rejects path-traversal and absolute paths so a crafted document
  // can't load arbitrary files outside the current folder.
  const handleWikilinkClick = useCallback(async (target: string) => {
    // `[[Note#Heading]]` / `[[Note#^block]]` / `[[#Heading]]`: the part after
    // `#` is an anchor inside the note, not part of its file name. NAV-09.
    const { file, anchor } = splitWikilinkTarget(target);
    recordNav();
    const jumpTo = (text: string | null) => {
      if (!anchor || text == null) return;
      const line = findAnchorLine(text, anchor);
      if (line == null) {
        showToast(t("toast.noAnchor", { anchor }), "info");
        return;
      }
      requestAnimationFrame(() =>
        window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line } })),
      );
    };
    if (!file) {
      jumpTo(liveContentRef.current);
      return;
    }
    if (!filePath) return;
    const cleaned = file.trim();
    const cleanedSlash = cleaned.replace(/\\/g, "/");
    // Block traversal (`..`), leading slashes, drive letters, and NUL bytes.
    // Safe relative subfolder paths (`Projects/Roadmap`) are allowed and
    // searched both relative to the note and across the open workspace. WIKI-02.
    if (!cleaned || isUnsafeRelativePath(cleanedSlash)) {
      showToast(t("toast.invalidWikilink", { target }), "error");
      return;
    }
    const lastSep = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
    const dir = lastSep > 0 ? filePath.slice(0, lastSep) : "";
    const sep = filePath.includes("\\") ? "\\" : "/";
    const relLocal = cleanedSlash.replace(/\//g, sep);
    const candidates = [
      `${dir}${sep}${relLocal}.md`,
      `${dir}${sep}${relLocal}.markdown`,
      `${dir}${sep}${relLocal}`,
    ];
    for (const c of candidates) {
      try {
        // get_file_info errors when the file doesn't exist; use it as a probe
        await invoke("get_file_info", { path: c });
      } catch {
        continue; // try the next candidate
      }
      await loadFile(c);
      jumpTo(getOpenBuffer(c));
      return;
    }
    // Search recursively within the active workspace (or note folder) so links
    // like `[[Roadmap]]` or `[[Projects/Roadmap]]` resolve anywhere in the vault.
    const workspaceRoot = workspaceDirectory ?? (dir || null);
    if (workspaceRoot) {
      try {
        const notes = await invoke<{ name: string; path: string; is_dir: boolean }[]>(
          "list_workspace_notes",
          { root: workspaceRoot },
        );
        const want = cleanedSlash.toLowerCase();
        const stripExt = (p: string) => p.replace(/\.(md|markdown)$/i, "");
        const exact = notes.find((n) => {
          const nl = n.name.toLowerCase();
          return nl === want || stripExt(nl) === want;
        });
        const byBasename = exact ?? (!want.includes("/")
          ? notes
              .filter((n) => {
                const base = (n.name.split("/").pop() ?? n.name).toLowerCase();
                return base === want || stripExt(base) === want;
              })
              .sort((a, b) => a.name.length - b.name.length)[0]
          : undefined);
        if (byBasename) {
          await loadFile(byBasename.path);
          jumpTo(getOpenBuffer(byBasename.path));
          return;
        }
      } catch {
        // Ignore recursive lookup errors and fall back cleanly below.
      }
    }
    const openTabPath = matchOpenTabForWikilink(tabsRef.current, cleanedSlash);
    if (openTabPath) {
      await loadFile(openTabPath);
      jumpTo(getOpenBuffer(openTabPath));
      return;
    }
    if (cleanedSlash.includes("/")) {
      showToast(t("toast.couldNotOpenFile", { name: `${cleaned}.md` }), "info");
      return;
    }
    // Nothing matched — offer to create the note next to the current file, the
    // way Obsidian turns a dangling [[link]] into a new file. NAV-07.
    offerCreateNote(`${dir}${sep}${cleaned}.md`, `${cleaned}.md`);
  }, [filePath, getOpenBuffer, loadFile, showToast, offerCreateNote, recordNav, workspaceDirectory]);

  // Standard relative markdown links — `[text](note.md)`, `[x](sub/note.md)`,
  // `[y](../other.md)` — open in-app like wikilinks (the preview only routes
  // local .md/.markdown hrefs here). Resolve against the current file's folder,
  // normalising `.`/`..` segments. A missing file surfaces via loadFile. NAV-05.
  const handleNavigateRelative = useCallback(async (href: string) => {
    if (!filePath) return;
    const resolved = resolveRelativePath(filePath, href);
    recordNav();
    if (!resolved) return;
    try {
      // Probe first so a link to a not-yet-created note offers creation rather
      // than flashing a "failed to open" error. NAV-07.
      await invoke("get_file_info", { path: resolved });
      loadFile(resolved);
    } catch {
      const name = resolved.replace(/\\/g, "/").split("/").pop() || resolved;
      offerCreateNote(resolved, name);
    }
  }, [filePath, loadFile, offerCreateNote, recordNav]);

  // Ctrl/Cmd+click on a link in the editor (NAV-11): the same destinations a
  // click in the reader reaches.
  const handleEditorOpenLink = useCallback((link: EditorLink) => {
    if (link.kind === "wikilink") {
      void handleWikilinkClick(link.target);
    } else if (link.kind === "url") {
      openUrl(link.target).catch((err) => console.error("Failed to open external URL:", err));
    } else if (link.kind === "relative") {
      if (/\.(md|markdown|txt)(#.*)?$/i.test(link.target)) void handleNavigateRelative(link.target);
      else showToast(t("toast.notesOnly"), "info");
    } else {
      const text = liveContentRef.current;
      const line = findAnchorLine(text, link.target) ?? findAnchorLine(text, link.target.replace(/-/g, " "));
      if (line == null) showToast(t("toast.noHeading", { target: link.target }), "info");
      else {
        recordNav();
        window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line } }));
      }
    }
  }, [handleWikilinkClick, handleNavigateRelative, recordNav, showToast]);

  // Open a cross-file search result: load the file (if not already open) and
  // jump to the matching line once it has rendered. The goto-line event is the
  // same one the TOC/palette use, so it lands correctly in any view mode. SEARCH-01.
  const handleOpenSearchResult = useCallback(async (path: string, line: number) => {
    // Wait for the file to actually load before jumping, instead of racing a
    // fixed timeout that a large document could lose (landing at the top). SEARCH-01.
    recordNav();
    // A file that is gone or locked leaves the current note on screen; going to
    // the line then moved the caret in that note. SEARCH-02.
    if (!samePath(path, filePath) && !(await loadFile(path))) return;
    requestAnimationFrame(() =>
      window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line } }))
    );
  }, [filePath, loadFile, recordNav]);

  // Go to a history entry: an open tab restores its exact place itself; a
  // closed one is reopened at the recorded line. NAV-13.
  const goToNavEntry = useCallback(async (entry: NavEntry) => {
    const here = navPositionRef.current;
    const gotoLine = () =>
      requestAnimationFrame(() =>
        window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line: entry.line } })),
      );
    if (here && samePath(here.path, entry.path)) {
      gotoLine();
      return;
    }
    const wasOpen = getOpenBuffer(entry.path) != null;
    if ((await loadFile(entry.path)) && !wasOpen) gotoLine();
  }, [getOpenBuffer, loadFile]);
  const handleNavBack = useCallback(() => {
    const step = navigateBack(navHistoryRef.current!, navPositionRef.current);
    if (!step) return;
    navHistoryRef.current = step.history;
    void goToNavEntry(step.target);
  }, [goToNavEntry]);
  const handleNavForward = useCallback(() => {
    const step = navigateForward(navHistoryRef.current!, navPositionRef.current);
    if (!step) return;
    navHistoryRef.current = step.history;
    void goToNavEntry(step.target);
  }, [goToNavEntry]);

  // Stable close/action callbacks so React.memo on sidebars & chrome actually holds (PERF-APP).
  const openMobileMenu = useCallback(() => setMenuOpen(true), []);
  const closeMobileMenu = useCallback(() => setMenuOpen(false), []);
  const openPaletteQuick = useCallback(() => setShowPalette(true), []);
  const closePreviewFind = useCallback(() => {
    setPreviewFindOpen(false);
    // Focus went to nothing, so Page Down and the arrows stopped working.
    window.dispatchEvent(new CustomEvent("paperling:focus-document"));
  }, []);
  const closeTOC = useCallback(() => setShowTOC(false), []);
  const closeBacklinks = useCallback(() => setShowBacklinks(false), []);
  const closeAIPanel = useCallback(() => setShowAIPanel(false), []);
  const closeFileExplorer = useCallback(() => setShowFileExplorer(false), []);
  // MODE-04: on the phone Files and Outline are full-screen sheets. Tapping
  // Edit while one was open switched the note underneath it, so the button
  // looked dead. Asking to read or edit means "show me the note".
  const setModeFromNav = useCallback((next: ViewMode) => {
    setShowTOC(false);
    setShowFileExplorer(false);
    setMode(next);
  }, []);
  const handleExplorerPathChanged = useCallback((oldPath: string, newPath: string | null) => {
    // Only when there is such text: a clean tab just closes, and the message
    // about unsaved text sent people looking for something that wasn't there.
    if (retargetPaths(oldPath, newPath) > 0) {
      showToast(t("toast.openTabDeleted"), "info");
    }
  }, [retargetPaths, showToast, t]);
  const getLiveNote = useCallback(() => liveContentRef.current, []);
  const paletteLineCount = useMemo(
    () => (showPalette && hasFile ? countLinesFast(content) : undefined),
    [showPalette, hasFile, content],
  );
  // Mouse back/forward buttons (the thumb buttons) step through the same
  // history, as in browsers. Their default is swallowed so the webview can't
  // try to navigate its own page history.
  useEffect(() => {
    const onDown = (e: MouseEvent) => { if (e.button === 3 || e.button === 4) e.preventDefault(); };
    const onUp = (e: MouseEvent) => {
      if (e.button === 3) { e.preventDefault(); handleNavBack(); }
      else if (e.button === 4) { e.preventDefault(); handleNavForward(); }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("mouseup", onUp);
    };
  }, [handleNavBack, handleNavForward]);

  // Folder the cross-file search runs in: the open file's directory.
  const currentDirectory = useMemo(() => {
    if (workspaceDirectory) return workspaceDirectory;
    if (!filePath) return null;
    const lastSep = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
    return lastSep > 0 ? filePath.slice(0, lastSep) : null;
  }, [filePath, workspaceDirectory]);

  const handleOpenTutorial = useCallback(async () => {
    try {
      const mod = await import("./assets/tutorial.md?raw");
      openTutorial(mod.default);
    } catch (err) {
      showToast(errMessage(err) || t("toast.failedToOpenFile"), "error");
    }
  }, [openTutorial, showToast]);

  // "Replay the welcome tour" from Settings → About. The tour spotlights
  // editor chrome, so make sure a buffer exists before showing it. Never on
  // mobile: every spotlight target is desktop-only chrome.
  useEffect(() => {
    const h = () => {
      if (IS_MOBILE) return;
      if (!hasFile) handleNewFile();
      setShowTour(true);
    };
    window.addEventListener("paperling:replay-tour", h);
    return () => window.removeEventListener("paperling:replay-tour", h);
  }, [hasFile, handleNewFile]);

  // Files the OS opens after the first one: a double-click while Paperling runs,
  // or the rest of several files opened together. The backend queues the paths
  // and the event only says "look again", so a file that arrives before this
  // listener exists waits in the queue. Selecting three notes and pressing Enter
  // with the app closed used to open one of them. BOOT-07.
  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;

    const openWaiting = async () => {
      for (;;) {
        const path = await invoke<string | null>("get_cli_file").catch(() => null);
        if (!path) return;
        await loadFile(path);
      }
    };
    listen("file-open-from-cli", () => void openWaiting()).then((fn) => {
      if (mounted) {
        unlisten = fn;
        void openWaiting();
      } else {
        fn();
      }
    });

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [loadFile]);

  // MODE-02: with "Open files in reader" on, the view belongs to the note, not
  // the window. The mode used to be one global value, so opening a new note
  // (Code) and going back to the one being read left that one in Code too.
  // Each tab remembers the view it was last in; switching to it restores that.
  // With the setting off the mode stays global, as before, so people who work
  // in Split everywhere are not bounced back to Reader on every tab switch.
  // Layout effect: the restore lands before paint, so there is no flash of
  // the wrong view.
  const tabModesRef = useRef<Map<string, ViewMode> | null>(null);
  if (!tabModesRef.current) tabModesRef.current = new Map<string, ViewMode>();
  const modeTabRef = useRef(activeTabId);
  useLayoutEffect(() => {
    const modes = tabModesRef.current!;
    if (modeTabRef.current !== activeTabId) {
      modeTabRef.current = activeTabId;
      const remembered = activeTabId ? modes.get(activeTabId) : undefined;
      if (remembered && remembered !== mode && getOpenInReader()) {
        setMode(remembered);
        return;
      }
    }
    if (activeTabId) modes.set(activeTabId, mode);
    // Closed tabs drop out; ids are never reused.
    if (modes.size > tabs.length) {
      const open = new Set(tabs.map((tab) => tab.id));
      for (const id of modes.keys()) if (!open.has(id)) modes.delete(id);
    }
  }, [activeTabId, mode, setMode, tabs]);

  // Toggle between preview and code (skips split — split has its own shortcut)
  const handleToggleMode = useCallback(() => {
    setMode((prev) => (prev === "code" ? "preview" : "code"));
  }, []);

  const handleToggleSplit = useCallback(() => {
    setMode((prev) => (prev === "split" ? "preview" : "split"));
  }, []);

  // Toggle file explorer (mutually exclusive with TOC)
  const handleToggleFileExplorer = useCallback(() => {
    setShowFileExplorer((prev) => !prev);
    if (IS_MOBILE) { setShowTOC(false); setShowBacklinks(false); }
  }, []);

  // Toggle table of contents (mutually exclusive with file explorer)
  const handleToggleTOC = useCallback(() => {
    setShowTOC((prev) => !prev);
    if (IS_MOBILE) setShowFileExplorer(false);
    setShowBacklinks(false);
    setShowAIPanel(false);
  }, []);

  // Toggle backlinks (mutually exclusive with the other left drawers)
  const handleToggleBacklinks = useCallback(() => {
    // A note that was never saved has no name to link to. The button used to
    // light up with nothing to show for it. BACK-02.
    if (!filePath) {
      showToast(t("toast.backlinksNeedSave"), "info");
      return;
    }
    setShowBacklinks((prev) => !prev);
    if (IS_MOBILE) setShowFileExplorer(false);
    setShowTOC(false);
    setShowAIPanel(false);
  }, [filePath, showToast]);

  // Toggle the right-side AI assistant panel.
  const handleToggleAI = useCallback(() => {
    setShowAIPanel((v) => !v);
    setShowTOC(false);
    setShowBacklinks(false);
    if (IS_MOBILE) setShowFileExplorer(false);
  }, []);

  // Agent proposed an edited document → show it as a diff to accept/reject.
  // Ensure the editor (where the diff renders) is visible.
  const handleProposeEdit = useCallback((doc: string) => {
    setProposedDoc(doc);
    setMode((m) => (m === "preview" ? "split" : m));
  }, []);

  // Review finished: commit the accepted document (or keep the original on reject).
  const handleReviewResolve = useCallback((finalDoc: string | null) => {
    if (finalDoc != null) setContent(finalDoc);
    setProposedDoc(null);
  }, []);

  // ===== Android system back (gesture / button) =====
  // The native side (patched MainActivity) asks __paperlingBack() to close the
  // topmost in-app surface; `true` = consumed, `false` = "nothing left, exit
  // like a normal app". Order mirrors z-order: transient menus and dialogs
  // first, then full modals, then docked panels, then the find bars, and —
  // only when nothing is open — an unsaved-changes guard before exiting.
  const backRef = useRef<() => boolean>(() => false);
  backRef.current = (): boolean => {
    if (tabMenu) { setTabMenu(null); return true; }
    if (saveAsRequest) {
      const req = saveAsRequest;
      setSaveAsRequest(null);
      req.resolve(null);
      return true;
    }
    if (conflictPrompt) return true;
    if (historyTarget) { setHistoryTarget(null); return true; }
    if (closeTabPrompt) { cancelCloseTab(); return true; }
    if (showUnsavedBeforeClose) { setShowUnsavedBeforeClose(false); return true; }
    if (showTour) { handleCloseTour(); return true; }
    if (menuOpen) { setMenuOpen(false); return true; }
    if (showPalette) { setShowPalette(false); return true; }
    if (showSearch) { setShowSearch(false); return true; }
    if (showSettings) { closeSettings(); return true; }
    if (showStats) { setShowStats(false); return true; }
    if (showCheatsheet) { setShowCheatsheet(false); return true; }
    if (showFileExplorer || showTOC || showBacklinks) { closeAllPanels(); return true; }
    if (showAIPanel) { setShowAIPanel(false); return true; }
    if (previewFindOpen) { setPreviewFindOpen(false); return true; }
    if ((window as { __paperlingEditorFindOpen?: boolean }).__paperlingEditorFindOpen) {
      window.dispatchEvent(new CustomEvent("paperling:close-find"));
      return true;
    }
    // Nothing open: surface unsaved work before the activity goes away.
    if (collectDirtyTabs().length > 0) {
      setShowUnsavedBeforeClose(true);
      return true;
    }
    forgetBackups(); // the app ends now, see HOT-10
    return false;
  };

  useEffect(() => {
    if (!IS_MOBILE) return;
    const bridge = window as unknown as { __paperlingBack?: () => boolean };
    bridge.__paperlingBack = () => backRef.current();
    return () => { delete bridge.__paperlingBack; };
  }, []);

  // Zen mode: hide every toolbar and panel, leaving only the canvas. Entering
  // closes the drawers and the AI panel and parks the view in Reader; the
  // pre-zen view mode is restored on exit. Ctrl+E (and the palette view
  // commands) keep working inside zen, so editing stays one keypress away —
  // only the chrome stays hidden. ZEN-01.
  const preZenModeRef = useRef<ViewMode | null>(null);
  const handleToggleZen = useCallback(() => {
    if (!zenMode) {
      preZenModeRef.current = mode;
      closeAllPanels();
      setShowAIPanel(false);
      setPreviewFindOpen(false);
      setMode("preview");
      // Touch has no keyboard to advertise: point at the visible exit chip.
      showToast(IS_MOBILE
        ? t("toast.zenMobile")
        // The window controls live in the hidden top bar; say where. ZEN-04.
        : t("toast.zenDesktop", { edit: formatShortcut("toggleMode"), exit: formatShortcut("zenMode") }), "info");
    } else {
      const prev = preZenModeRef.current;
      preZenModeRef.current = null;
      if (prev) setMode(prev);
    }
    setZenModeState(!zenMode);
  }, [zenMode, mode, closeAllPanels, showToast, setMode]);
  zenToggleRef.current = handleToggleZen;

  // Effective zen: the flag alone means nothing on the welcome screen (there
  // is no canvas to isolate), so chrome hides only once a file is open.
  const zenActive = zenMode && hasFile;
  zenActiveRef.current = zenActive;

  // Handle file drop
  const handleFileDrop = useCallback(
    (path: string) => {
      void handleDroppedPath(path);
    },
    [handleDroppedPath]
  );

// Handle content change
  const handleContentChange = useCallback((newContent: string) => {
    setContent(newContent);
  }, []);
  // Ticks and edits made in the preview. While an AI proposal waits for an answer
  // the editor shows that text, and writing this one over it threw the proposal
  // away without a word. AI-17.
  const reviewOpenRef = useRef(false);
  reviewOpenRef.current = proposedDoc != null;
  const handlePreviewEdit = useCallback((newContent: string): boolean => {
    if (reviewOpenRef.current) {
      showToast(t("toast.reviewAiFirst"), "info");
      return false;
    }
    setContent(newContent);
    return true;
  }, [showToast]);
  const setOpenBufferUnlessReviewing = useCallback((path: string, text: string): boolean => {
    if (reviewOpenRef.current && samePath(path, filePath)) {
      showToast(t("toast.reviewAiFirst"), "info");
      return false;
    }
    return setOpenBuffer(path, text);
  }, [filePath, setOpenBuffer, showToast]);

  // Stable cursor + preview-line setters. Critical that these are useCallback
  // (not inline arrows): CodeEditor wires `onCursorChange` into a useEffect via
  // `updateCursorPosition`, and an unstable callback ref would re-run that
  // effect on every parent render, calling `updateCursorPosition()` again,
  // which itself calls `setCursorPosition({ line, col })` with a fresh object
  // — fresh object refs bypass React's bail-out and feed the cycle.
  // The functional-update form bails out (returns the previous state) when the
  // values haven't actually changed, breaking the loop on idle re-renders.
  const handleCursorChange = useCallback((line: number, col: number) => {
    setCursorPosition((prev) => (prev.line === line && prev.col === col ? prev : { line, col }));
  }, []);
  // Bail out via functional update when the range hasn't actually changed —
  // normalize all collapsed selections to EMPTY_SELECTION so typing/arrowing
  // never mints a fresh `{ start, end }` object on every keystroke (PERF-APP).
  const handleSelectionChange = useCallback((start: number, end: number) => {
    setSelectionRange((prev) => {
      if (start === end) return prev.start === prev.end ? prev : EMPTY_SELECTION;
      return prev.start === start && prev.end === end ? prev : { start, end };
    });
  }, []);
  const handlePreviewLineChange = useCallback((line: number) => {
    setPreviewLine((prev) => (prev === line ? prev : line));
  }, []);

  // Handle image paste success
  const handleImagePaste = useCallback(() => {
    showToast(t("toast.imagePasted"), "success");
  }, [showToast]);

  // Handle error messages from child components
  const handleError = useCallback((message: string) => {
    showToast(message, 'error');
  }, [showToast]);

  // Neutral info toast (distinct from error). Used e.g. when AI assist is
  // invoked before it's configured, so the action isn't a silent no-op.
  const handleNotice = useCallback((message: string) => {
    showToast(message, 'info');
  }, [showToast]);

  // Fullscreen (F11). The hook masks the resize behind a fade and works around
  // two Windows frameless-window footguns — see useFullscreen. The "press F11 to
  // exit" hint surfaces as an info toast via handleNotice. FULLSCREEN-01.
  const { isFullscreen, fsTransition, toggleFullscreen } = useFullscreen(handleNotice);

  // Stable export-result callbacks so TitleBar's props are reference-equal
  // across renders. Inline arrows here would re-create the closures on every
  // App render and defeat any downstream memoization.
  const handleExportSuccess = useCallback(
    (fmt: string) => showToast(t("toast.exportedAs", { format: fmt }), "success"),
    [showToast]
  );
  const handleExportError = useCallback(
    (message: string) => showToast(message, "error"),
    [showToast]
  );

  // Cycle document reading order: Auto → RTL → LTR → Auto (#293, BIDI-04).
  const cycleTextDirection = useCallback(() => {
    const order: TextDirection[] = ["auto", "rtl", "ltr"];
    const next = order[(order.indexOf(textDirection) + 1) % order.length];
    setTextDirectionState(next);
    const key = next === "rtl" ? "toast.textDirectionRtl" : next === "ltr" ? "toast.textDirectionLtr" : "toast.textDirectionAuto";
    showToast(t(key), "info");
  }, [setTextDirectionState, showToast, textDirection]);

  const openReplaceRef = useRef<() => void>(() => {});

  // App-wide keyboard shortcuts (window-level, mounted once). See the hook.
  useGlobalShortcuts({
    handleOpenFile, handleSaveFile, handleSaveAs, handleNewFile,
    handleToggleMode, handleToggleSplit, handleToggleFileExplorer, handleToggleTOC,
    toggleFullscreen, toggleZen: handleToggleZen,
    zoomBy, resetZoom,
    toggleWordWrap: () => setWordWrapEnabled(!wordWrapEnabled),
    cycleTextDirection,
    openCheatsheet: () => setShowCheatsheet(true),
    openPalette: () => { setPaletteSeed(undefined); setShowPalette(true); },
    openGotoLine: () => { setPaletteSeed(":"); setShowPalette(true); },
    openSettings: () => setShowSettings(true),
    // Ctrl+F in reader mode opens the preview find bar (the editor keymap
    // handles find in code/split mode, where the editor has focus). FIND-01.
    openPreviewFind: openPreviewFindBar,
    openReplace: () => openReplaceRef.current(),
    openSearch: () => setShowSearch(true),
    closeActiveTab: () => { if (activeTabId) closeTab(activeTabId); },
    prevTab: () => cycleTab(-1),
    nextTab: () => cycleTab(1),
    reopenClosedTab,
    navBack: handleNavBack,
    navForward: handleNavForward,
    gotoTab: gotoTabByIndex,
    hasFile, content, mode,
  });

  // Get export HTML from the visible preview on demand (avoids duplicate
  // rendering). The preview renders the DEBOUNCED content, so capturing right
  // after typing used to ship the document without the last keystrokes — flush
  // the debounce first and let one frame pass so the preview catches up
  // (EXPORT-03).
  const exportTabRef = useRef(activeTabId);
  exportTabRef.current = activeTabId;
  /** Null when it was given up and the user has been told. */
  const getExportHtml = useCallback(async (): Promise<string | null> => {
    const tab = exportTabRef.current;
    setHasMountedPreview(true);
    flushDeferredPreview();
    setPreviewExportSync((n) => n + 1);
    const deadline = Date.now() + 30_000;
    const until = async (ready: () => boolean) => {
      while (!ready() && Date.now() < deadline && exportTabRef.current === tab) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 30));
      }
      return ready();
    };
    let complete = await until(() => renderedPreviewContentRef.current === liveContentRef.current);
    // Wake any off-screen lazy local images / Mermaid diagrams before snapshot,
    // and wait until each is there. Two frames were not enough to read a file or
    // draw a diagram: everything not yet scrolled to was exported as an empty
    // box, with "Exported" on top. EXPORT-10.
    window.dispatchEvent(new CustomEvent("paperling:load-all-images"));
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    complete = (await until(() => !previewRef.current?.querySelector("[data-pending]"))) && complete;
    // Another note came to the front while this one was still being drawn. Its
    // text would have been saved under the first one's name. EXPORT-11.
    if (exportTabRef.current !== tab) {
      showToast(t("toast.exportTabChanged"), "error");
      return null;
    }
    if (!complete) showToast(t("toast.exportIncomplete"), "error");
    if (previewRef.current) {
      const boxes = Array.from(previewRef.current.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      const prevAttrs = boxes.map((box) => box.getAttribute("checked"));
      for (const box of boxes) {
        if (box.checked) box.setAttribute("checked", "");
        else box.removeAttribute("checked");
      }
      try {
        const html = previewRef.current.innerHTML;
        return textDirection === "auto" ? html : `<div dir="${textDirection}">${html}</div>`;
      } finally {
        boxes.forEach((box, idx) => {
          if (prevAttrs[idx] === null) box.removeAttribute("checked");
          else box.setAttribute("checked", prevAttrs[idx]);
        });
      }
    }
    return "";
  }, [flushDeferredPreview, showToast, textDirection]);

  // Mobile "Export as HTML…": the phone's counterpart of the desktop Export
  // menu (there is no OS save panel to aim it at, so the file lands in the
  // user-visible Downloads folder via the native MediaStore bridge). The
  // pipeline is the desktop one verbatim — the preview DOM is captured (it
  // stays mounted with display:none even in code mode) and pushed through
  // prepareExportHtml / generateHTML, lazily imported so the export module
  // stays out of the mobile bundle until first use. This is what makes the
  // welcome note's "export" promise in this menu true. Defined after
  // getExportHtml so the dependency below isn't in its temporal dead zone.
  const handleExportHtml = useCallback(() => whilePreparing(async () => {
    if (!fileName) return;
    if (isHtmlDoc) {
      showToast(t("toast.alreadyHtml"), "info");
      return;
    }
    const raw = await getExportHtml();
    if (raw === null) return;
    if (!raw) {
      showToast(t("exportMenu.nothing"), "error");
      return;
    }
    try {
      const { prepareExportHtml, generateHTML } = await import("./utils/exportUtils");
      const cleaned = await prepareExportHtml(raw);
      const title = fileName.replace(/\.(md|markdown)$/i, "");
      const fullHTML = generateHTML(cleaned, title, theme, font, fontSize, true, customFont);
      const res = await saveToDownloads(`${title}.html`, fullHTML, "text/html");
      if (!res.ok) {
        showToast(res.error || t("toast.couldNotExportHtml"), "error");
        return;
      }
      showToast(t("toast.exportedHtmlToDownloads", { title }), "success");
    } catch (err) {
      showToast(errMessage(err) || t("toast.couldNotExportHtml"), "error");
    }
  }), [fileName, getExportHtml, isHtmlDoc, showToast, theme, font, fontSize, customFont, whilePreparing]);

  // Copy the rendered document, through the same pipeline as export so images
  // are inlined and the app's chrome is stripped. COPY-02.
  const handleCopyDocument = useCallback((kind: "rich" | "html") => whilePreparing(async () => {
    const raw = await getExportHtml();
    if (raw === null) return;
    if (!raw) {
      showToast(t("toast.nothingToCopy"), "error");
      return;
    }
    try {
      const { prepareExportHtml } = await import("./utils/exportUtils");
      const cleaned = await prepareExportHtml(raw);
      if (kind === "rich") await writeRichClipboard(cleaned, liveContentRef.current);
      else await navigator.clipboard.writeText(cleaned);
      showToast(t(kind === "rich" ? "toast.copiedRich" : "toast.copiedHtml"), "success");
    } catch (err) {
      showToast(errMessage(err) || t("toast.couldNotCopy"), "error");
    }
  }), [getExportHtml, showToast, whilePreparing]);

  // Print the RENDERED document (not the app window): the export pipeline's
  // standalone HTML — which already carries print CSS, KaTeX styles and
  // inlined images — goes into an off-screen iframe that prints itself.
  // Ctrl+P is the command palette, so this palette entry is the print path.
  // PRINT-01.
  const handlePrint = useCallback(() => whilePreparing(async () => {
    if (isHtmlDoc) {
      showToast(t("toast.printingHtmlUnavailable"), "info");
      return;
    }
    const raw = await getExportHtml();
    if (raw === null) return;
    if (!raw) {
      showToast(t("toast.printNeedsReader"), "info");
      return;
    }
    try {
      const { prepareExportHtml, generateHTML, printHtmlDocument } = await import("./utils/exportUtils");
      const cleaned = await prepareExportHtml(raw, { lightDiagrams: true });
      const title = (fileName ?? "Untitled").replace(/\.(md|markdown)$/i, "");
      const html = generateHTML(cleaned, title, "light", font, fontSize, false, customFont);
      await printHtmlDocument(html);
    } catch (err) {
      showToast(errMessage(err) || t("toast.couldNotPrint"), "error");
    }
  }), [customFont, fileName, font, fontSize, getExportHtml, isHtmlDoc, showToast, whilePreparing]);

  // ZOOM-01: say the level whenever it changes, since the shortcut and the
  // wheel have no other visible readout. Skips the initial mount.
  const shownZoomRef = useRef(zoom);
  useEffect(() => {
    if (shownZoomRef.current === zoom) return;
    shownZoomRef.current = zoom;
    showToast(t("toast.zoomLevel", { zoom: formatZoom(zoom) }), "info");
  }, [zoom, showToast]);

  // Stable identities for the memoised TitleBar: inline arrows here made it
  // re-render on every keystroke.
  const handlePrintAction = useCallback(() => { void handlePrint(); }, [handlePrint]);
  const handleShowSearch = useCallback(() => setShowSearch(true), []);

  // Open find / find-and-replace from the Find menu and command palette. In
  // reader mode "find" uses the preview find bar; "replace" only applies to the
  // editor, so from reader mode we switch to code mode first. The editor listens
  // for these events (CodeEditor's paperling:open-find / paperling:open-replace).
  // The first time, the editor is still being loaded at that moment and heard
  // nothing: no bar opened, and what was typed for it went into the note. It says
  // that it took the request; until then it is asked again. FIND-12.
  const askEditor = useCallback((name: string, detail?: object, triesLeft = 100) => {
    if (window.dispatchEvent(new CustomEvent(name, { detail, cancelable: true })) && triesLeft > 0)
      setTimeout(() => askEditor(name, detail, triesLeft - 1), 50);
  }, []);
  const openFind = useCallback(() => {
    // The rendered page sits in a sandbox the app can't read, so find runs on
    // the source. #295.
    if (mode === "preview" && isHtmlDoc) {
      setMode("code");
      setTimeout(() => askEditor("paperling:open-find"), 0);
    } else if (mode === "preview") openPreviewFindBar();
    else window.dispatchEvent(new CustomEvent("paperling:open-find"));
  }, [askEditor, isHtmlDoc, mode, openPreviewFindBar, setMode]);
  const openReplace = useCallback(() => {
    if (mode === "preview") {
      setMode("code");
      setTimeout(() => askEditor("paperling:open-replace"), 0);
    } else {
      window.dispatchEvent(new CustomEvent("paperling:open-replace"));
    }
  }, [askEditor, mode, setMode]);
  openReplaceRef.current = openReplace;

  // File history (HIST-01). A restore is an ordinary edit: it lands in the
  // buffer, undoable and unsaved. The text it replaces is kept first, so even
  // an unsaved draft survives the user changing their mind after closing the tab.
  const [historyTarget, setHistoryTarget] = useState<{ path: string; fileName: string } | null>(null);
  const openFileHistory = useCallback(() => {
    if (!filePath) {
      showToast(t("toast.historyNeedsSave"), "info");
      return;
    }
    if (proposedDoc != null) {
      showToast(t("toast.reviewAiFirst"), "info");
      return;
    }
    setHistoryTarget({ path: filePath, fileName: fileName ?? "Untitled.md" });
  }, [fileName, filePath, proposedDoc, showToast]);
  // Another note can come to the front while the dialog is open (a double-click in
  // the file manager). Restoring then wrote this note's old text into that one.
  // HIST-02.
  useEffect(() => {
    setHistoryTarget((target) => (target && !samePath(target.path, filePath) ? null : target));
  }, [filePath]);
  const handleRestoreVersion = useCallback((text: string) => {
    if (!samePath(historyTarget?.path ?? null, filePath)) return;
    if (filePath) void fileHistory.record(filePath, liveContentRef.current, "before-restore");
    handleContentChange(text);
    setHistoryTarget(null);
    showToast(t("toast.versionRestored"), "success");
  }, [filePath, handleContentChange, historyTarget, showToast]);

  // Run an editor command from the palette. The caret lives in the editor, so
  // the Reader switches to it first, as "replace" does above. EDIT-01.
  const runEditorCommand = useCallback((id: TextCommandId | FoldCommandId) => {
    if (mode === "preview") {
      setMode("code");
      setTimeout(() => askEditor(EDITOR_COMMAND_EVENT, { id }), 0);
    } else window.dispatchEvent(new CustomEvent(EDITOR_COMMAND_EVENT, { detail: { id } }));
  }, [askEditor, mode, setMode]);

  // Build the command palette item list. Rebuilds on relevant state changes —
  // recent files, current file, current view mode, toggles.
  const paletteItems = useMemo<PaletteCommand[]>(() => {
    if (!showPalette) return [];
    const items: PaletteCommand[] = [];

    // === File ===
    items.push({
      id: "file.new",
      label: "New file",
      hint: formatShortcut("newFile") || undefined,
      section: "File",
      icon: "edit_note",
      run: handleNewFile,
    });
    items.push({
      id: "file.open",
      label: IS_MOBILE ? "Browse notes…" : "Open file…",
      hint: formatShortcut("openFile") || undefined,
      section: "File",
      icon: "folder_open",
      run: handleOpenFileAction,
    });
    // Save / Save As only make sense when a buffer is open
    if (!IS_MOBILE) items.push({ id: "file.openFolder", label: "Open folder…", section: "File", icon: "folder_open", run: handleOpenFolder });
    if (hasFile) {
      items.push({
        id: "file.save",
        label: "Save",
        hint: formatShortcut("save") || undefined,
        section: "File",
        icon: "save",
        run: handleSaveFile,
      });
      items.push({
        id: "file.saveas",
        label: "Save As…",
        hint: formatShortcut("saveAs") || undefined,
        section: "File",
        icon: "save_as",
        run: handleSaveAs,
      });
    }
    if (filePath) {
      // "Reveal in folder" opens the OS file manager — a desktop concept.
      if (!IS_MOBILE) {
        items.push({
          id: "file.reveal",
          label: "Reveal in folder",
          section: "File",
          icon: "folder_open",
          keywords: "show finder explorer locate",
          run: () => {
            revealItemInDir(filePath).catch((err) => {
              console.error("Reveal failed:", err);
              showToast(t("toast.couldNotReveal"), "error");
            });
          },
        });
      }
      items.push({
        id: "file.copypath",
        label: "Copy file path",
        section: "File",
        icon: "content_copy",
        keywords: "clipboard absolute",
        run: () => {
          navigator.clipboard.writeText(filePath).then(
            () => showToast(t("toast.pathCopied"), "success"),
            () => showToast(t("toast.couldNotCopyPath"), "error"),
          );
        },
      });
    }
    if (hasFile) {
      items.push({
        id: "doc.stats",
        label: "Show document statistics",
        section: "File",
        icon: "analytics",
        keywords: "words count reading time",
        run: () => setShowStats(true),
      });
      if (!IS_MOBILE) {
        items.push({
          id: "file.print",
          label: "Print…",
          section: "File",
          icon: "print",
          keywords: "print paper pdf printer",
          run: () => void handlePrint(),
        });
      }
      items.push({
        id: "tab.close",
        label: "Close tab",
        hint: formatShortcut("closeTab") || undefined,
        section: "File",
        icon: "tab_close",
        keywords: "close current tab",
        run: () => { if (activeTabId) closeTab(activeTabId); },
      });
    }

    // === View === only when a buffer exists
    if (hasFile) {
      items.push({
        id: "view.preview",
        label: "Switch to Reader mode",
        hint: formatShortcut("toggleMode") || undefined,
        section: "View",
        icon: "visibility",
        run: () => setMode("preview"),
      });
      items.push({
        id: "view.code",
        label: "Switch to Code editor",
        section: "View",
        icon: "code",
        run: () => setMode("code"),
      });
      items.push(
        { id: "view.zoomIn", label: "Zoom in", hint: formatShortcut("zoomIn") || undefined, section: "View", icon: "zoom_in", keywords: "bigger larger text size", run: () => zoomBy(1) },
        { id: "view.zoomOut", label: "Zoom out", hint: formatShortcut("zoomOut") || undefined, section: "View", icon: "zoom_out", keywords: "smaller text size", run: () => zoomBy(-1) },
        { id: "view.zoomReset", label: "Reset zoom", hint: formatShortcut("zoomReset") || undefined, section: "View", icon: "search", keywords: "100% actual size text", run: resetZoom },
      );
      if (!isHtmlDoc) items.push({
        id: "edit.reader",
        label: "Edit in place (Reader)",
        section: "View",
        icon: "edit_note",
        keywords: "wysiwyg rich text edit reader in place double click",
        run: () => {
          setMode("preview");
          // The Reader has to be mounted and showing this note before a session can start.
          window.setTimeout(() => window.dispatchEvent(new CustomEvent("paperling:reader-edit-start")), 50);
        },
      });
      items.push({ id: "file.history", label: "File history", section: "File", icon: "history", keywords: "versions restore previous backup recover timeline undo", run: openFileHistory });
      if (!isHtmlDoc) items.push(
        { id: "file.copyRich", label: "Copy document as rich text", section: "File", icon: "content_copy", keywords: "word gmail docs paste formatted clipboard", run: () => void handleCopyDocument("rich") },
        { id: "file.copyHtml", label: "Copy document as HTML", section: "File", icon: "code", keywords: "source markup clipboard", run: () => void handleCopyDocument("html") },
      );
      items.push(
        { id: "edit.sortAsc", label: "Sort lines A to Z", section: "Edit", icon: "sort_by_alpha", keywords: "sort ascending order", run: () => runEditorCommand("sortAsc") },
        { id: "edit.sortDesc", label: "Sort lines Z to A", section: "Edit", icon: "sort_by_alpha", keywords: "sort descending reverse order", run: () => runEditorCommand("sortDesc") },
        { id: "edit.sortUnique", label: "Sort lines and remove duplicates", section: "Edit", icon: "filter_list", keywords: "unique dedupe", run: () => runEditorCommand("sortUnique") },
        { id: "edit.upper", label: "Change to UPPERCASE", section: "Edit", icon: "match_case", keywords: "transform case capital", run: () => runEditorCommand("upper") },
        { id: "edit.lower", label: "Change to lowercase", section: "Edit", icon: "match_case", keywords: "transform case small", run: () => runEditorCommand("lower") },
        { id: "edit.title", label: "Change to Title Case", section: "Edit", icon: "match_case", keywords: "transform case capitalize", run: () => runEditorCommand("title") },
        { id: "edit.date", label: "Insert today's date", section: "Edit", icon: "today", keywords: "date now timestamp", run: () => runEditorCommand("date") },
        { id: "edit.datetime", label: "Insert date and time", section: "Edit", icon: "schedule", keywords: "time now timestamp", run: () => runEditorCommand("datetime") },
        { id: "edit.toc", label: "Insert or update table of contents", section: "Edit", icon: "toc", keywords: "toc headings contents index", run: () => runEditorCommand("toc") },
        { id: "edit.foldAll", label: "Fold all", section: "Edit", icon: "unfold_less", keywords: "collapse sections headings", run: () => runEditorCommand("foldAll") },
        { id: "edit.unfoldAll", label: "Unfold all", section: "Edit", icon: "unfold_more", keywords: "expand sections headings", run: () => runEditorCommand("unfoldAll") },
      );
      items.push({
        id: "view.split",
        label: "Toggle Split view",
        hint: formatShortcut("toggleSplit") || undefined,
        section: "View",
        icon: "vertical_split",
        run: handleToggleSplit,
      });
      items.push({
        id: "view.zen",
        label: zenMode ? "Exit Zen mode" : "Enter Zen mode",
        hint: formatShortcut("zenMode") || undefined,
        section: "View",
        icon: "self_improvement",
        keywords: "zen distraction free focus minimal reading",
        run: handleToggleZen,
      });
      items.push({
        id: "view.textDirection",
        label: `Switch text direction (${textDirection})`,
        hint: formatShortcut("toggleTextDirection") || undefined,
        section: "View",
        icon: "format_textdirection_r_to_l",
        keywords: "rtl ltr bidi text direction reading order right to left arabic hebrew persian urdu",
        run: cycleTextDirection,
      });
      items.push({
        id: "view.explorer",
        label: "Toggle file explorer",
        hint: formatShortcut("toggleFileExplorer") || undefined,
        section: "View",
        icon: "folder",
        run: handleToggleFileExplorer,
      });
      items.push({
        id: "edit.find",
        label: "Find",
        hint: formatShortcut("find") || undefined,
        section: "View",
        icon: "search",
        keywords: "find search in document text current file",
        run: openFind,
      });
      items.push({
        id: "edit.replace",
        label: "Find and Replace",
        hint: formatShortcut("replace") || undefined,
        section: "View",
        icon: "find_replace",
        keywords: "replace substitute find and swap text",
        run: openReplace,
      });
      items.push({
        id: "search.files",
        label: "Search in files…",
        hint: formatShortcut("searchInFolder") || undefined,
        section: "View",
        icon: "search",
        keywords: "find across folder grep global content",
        run: () => setShowSearch(true),
      });
      items.push({
        id: "view.toc",
        label: "Toggle outline",
        hint: formatShortcut("toggleTOC") || undefined,
        section: "View",
        icon: "format_list_bulleted",
        run: handleToggleTOC,
      });
      items.push({
        id: "view.backlinks",
        label: "Show backlinks",
        section: "View",
        icon: "link",
        keywords: "links references notes pointing here",
        run: handleToggleBacklinks,
      });
    }

    // Fullscreen works anywhere (including the welcome screen), so unlike the
    // other View entries it isn't gated on a file being open. Mobile has no
    // fullscreen toggle — the app is always immersive.
    if (!IS_MOBILE) {
      items.push({
        id: "view.fullscreen",
        label: "Toggle fullscreen",
        hint: formatShortcut("fullscreen"),
        section: "View",
        icon: "fullscreen",
        keywords: "full screen distraction free f11 immersive",
        run: toggleFullscreen,
      });
    }

    // === AI === only when a buffer exists and AI is enabled in Settings.
    // The command palette is the always-reachable entry point for AI assist
    // (the toolbar AI button is hidden when the toolbar is off). Dispatches a
    // window event the editor listens for; if AI isn't configured the editor
    // shows a guiding notice.
    if (hasFile && aiEnabled) {
      items.push({
        id: "ai.assist",
        label: "AI assist on selection",
        hint: AI_SHORTCUT,
        section: "AI",
        icon: "auto_awesome",
        keywords: "ai rewrite shorten expand continue translate assistant gpt llm",
        run: () => window.dispatchEvent(new CustomEvent("paperling:ai-assist")),
      });
    }

    // === Toggles ===
    items.push({
      id: "toggle.typewriter",
      label: typewriterModeEnabled ? "Disable Typewriter mode" : "Enable Typewriter mode",
      section: "Toggles",
      icon: "keyboard",
      keywords: "scroll caret center",
      run: () => setTypewriterModeEnabled((v) => !v),
    });
    // Not offered on mobile: the toolbar is the phone's only formatting
    // surface and is permanently on.
    if (!IS_MOBILE) {
      items.push({
        id: "toggle.toolbar",
        label: toolbarVisible ? "Hide formatting toolbar" : "Show formatting toolbar",
        section: "Toggles",
        icon: "format_paint",
        run: () => setToolbarVisible((v) => !v),
      });
    }

    // === Theme === switch directly from the palette. The welcome tour tells
    // users themes live here, and it makes the four themes discoverable without
    // opening Settings. The active theme is marked and skipped as a no-op.
    items.push({
      id: "theme.system",
      label: followSystem ? "Theme: follow system (current)" : "Theme: follow system light / dark",
      section: "Theme",
      icon: "brightness_auto",
      keywords: "theme auto automatic system os dark light night",
      run: () => setFollowSystem(true),
    });
    for (const t of THEME_CHOICES) {
      items.push({
        id: `theme.${t.id}`,
        label: !followSystem && theme === t.id ? `Theme: ${t.label} (current)` : `Change theme to ${t.label}`,
        section: "Theme",
        icon: "palette",
        keywords: "theme color appearance dark light paper dracula graphite nord midnight",
        run: () => setTheme(t.id),
      });
    }

    items.push({
      id: "settings.open",
      label: "Open Settings…",
      hint: formatShortcut("settings") || undefined,
      section: "Toggles",
      icon: "settings",
      run: () => setShowSettings(true),
    });

    // === Help ===
    // A keyboard-shortcut sheet is meaningless on a touch shell.
    if (!IS_MOBILE) {
      items.push({
        id: "help.cheatsheet",
        label: "Show keyboard shortcuts",
        hint: "?",
        section: "Help",
        icon: "keyboard",
        run: () => setShowCheatsheet(true),
      });
    }
    if (!IS_MOBILE) {
      items.push({
        id: "help.tour",
        label: "Replay the welcome tour",
        section: "Help",
        icon: "tour",
        keywords: "onboarding intro guide help walkthrough",
        run: () => {
          // The tour spotlights editor chrome, so make sure a buffer exists first.
          if (!hasFile) handleNewFile();
          setShowTour(true);
        },
      });
    }
    items.push({
      id: "help.guide",
      label: "Open the interactive guide",
      section: "Help",
      icon: "menu_book",
      keywords: "tutorial guide features demo sample example math diagram mermaid learn",
      run: handleOpenTutorial,
    });

    // === Recent folders ===
    if (!IS_MOBILE) {
      for (const directory of getRecentFolders()) {
        items.push({
          id: `recentFolder.${directory}`,
          label: directory.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || directory,
          hint: directory,
          section: "Recent folders",
          icon: "folder",
          keywords: `open folder workspace ${directory}`,
          run: () => void openRecentFolder(directory),
        });
      }
    }

    // === Recent files ===
    const recents = getRecentFiles();
    for (const r of recents) {
      if (r.path === filePath) continue; // current file
      items.push({
        id: `recent.${r.path}`,
        label: r.name,
        hint: r.path,
        section: "Recent files",
        icon: "description",
        keywords: r.path,
        run: () => loadFile(r.path),
      });
    }

    return items;
  }, [
    showPalette,
    handleNewFile, handleOpenFileAction, handleOpenFolder, handleSaveFile, handleSaveAs, handleOpenTutorial,
    handleToggleSplit, handleToggleFileExplorer, handleToggleTOC, handleToggleBacklinks, toggleFullscreen,
    loadFile, filePath, hasFile, isHtmlDoc, showToast, closeTab, handlePrint, runEditorCommand, handleCopyDocument, openFileHistory, openRecentFolder,
    typewriterModeEnabled, toolbarVisible, aiEnabled, followSystem, setFollowSystem, zoomBy, resetZoom,
    theme, setTheme, openFind, openReplace, zenMode, handleToggleZen, textDirection, cycleTextDirection, keybindingsVersion,
  ]);

  // Heading items are recomputed only while the palette is actually open.
  // Scanning every line of the document for `#`-prefixed headings on every
  // typing pause used to be cheap on small docs and noticeable on large
  // ones — and 100 % of that work was discarded if the user wasn't looking
  // at the palette.
  const headingPaletteItems = useMemo<PaletteCommand[]>(() => {
    if (!showPalette || !deferredContent) return [];
    const items: PaletteCommand[] = [];
    // Same headings as the outline: fence/frontmatter aware, clean text,
    // setext headings too. The palette used to list `# comments` from code
    // blocks as headings. TOC-03.
    for (const h of extractHeadings(deferredContent)) {
      items.push({
        id: `head.${h.line}`,
        label: h.text,
        hint: `H${h.level}`,
        section: "Headings",
        icon: h.level === 1 ? "title" : h.level === 2 ? "format_h2" : "format_h3",
        keywords: "jump heading",
        run: () => {
          // Jump both panes to the heading's source line. The editor and the
          // preview each listen for this event and scroll themselves (hidden
          // panes scroll harmlessly), so this works in every view mode and
          // lands on the RIGHT heading even when titles repeat. NAV-01.
          window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line: h.line, focus: true } }));
        },
      });
    }
    return items;
  }, [showPalette, deferredContent]);

  // Quick switcher: list workspace (or folder) notes recursively when the palette
  // opens so nested notes across subfolders are a few keystrokes away. NAV-05.
  useEffect(() => {
    if (!showPalette || !currentDirectory) return;
    let cancelled = false;
    invoke<{ name: string; path: string; is_dir: boolean }[]>("list_workspace_notes", { root: currentDirectory })
      .catch(() => invoke<{ name: string; path: string; is_dir: boolean }[]>("list_directory_files", { directory: currentDirectory }))
      .then((entries) => {
        if (!cancelled) setFolderFiles((entries ?? []).filter((e) => !e.is_dir));
      })
      .catch(() => { if (!cancelled) setFolderFiles([]); });
    return () => { cancelled = true; };
  }, [showPalette, currentDirectory]);

  const folderPaletteItems = useMemo<PaletteCommand[]>(() => {
    if (!showPalette) return [];
    const recentPaths = new Set(getRecentFiles().map((r) => r.path));
    return folderFiles
      .filter((f) => f.path !== filePath && !recentPaths.has(f.path))
      .map((f) => ({
        id: `folder.${f.path}`,
        label: f.name,
        section: workspaceDirectory ? "Files in workspace" : "Files in this folder",
        icon: "description",
        keywords: "open file switch quick",
        run: () => loadFile(f.path),
      }));
  }, [showPalette, folderFiles, filePath, loadFile, workspaceDirectory]);

  // "Open tabs" palette section — jump to any open tab by name (only worthwhile
  // with more than one open). Uses the same folder disambiguation as the bar. TABS-11.
  const tabPaletteItems = useMemo<PaletteCommand[]>(() => {
    if (!showPalette || tabs.length < 2) return [];
    const resolved = tabs.map((t) => ({
      id: t.id,
      fileName: t.id === activeTabId ? (fileName ?? "Untitled.md") : t.fileName,
      filePath: t.id === activeTabId ? filePath : t.filePath,
    }));
    const labels = computeTabLabels(resolved);
    return tabs.map((tab) => {
      const name = labels.get(tab.id) ?? tab.fileName;
      return {
        id: `opentab.${tab.id}`,
        label: tab.id === activeTabId ? t("palette.currentTab", { name }) : name,
        section: "Open tabs",
        icon: "tab",
        keywords: "switch tab open file",
        run: () => activateTab(tab.id),
      };
    });
  }, [showPalette, tabs, activeTabId, fileName, filePath, activateTab]);

  // Concatenated list passed to the palette. Same `paletteItems` shape as
  // before so the CommandPalette component sees no API change. Reference
  // changes only when one of the sources changes — typically rare.
  const fullPaletteItems = useMemo<PaletteCommand[]>(
    () => [...paletteItems, ...tabPaletteItems, ...folderPaletteItems, ...headingPaletteItems],
    [paletteItems, tabPaletteItems, folderPaletteItems, headingPaletteItems]
  );

  // Tab-bar items. The active tab's name/dirty come from live state (its stored
  // snapshot lags until the next switch); inactive tabs read their snapshot.
  // `label` disambiguates duplicate file names by folder (TABS-09); `name` is
  // the bare file name (title/aria). Keyed on `isDirty` (a boolean) so typing
  // within an already-dirty file doesn't churn this list. TABS-01.
  const tabBarItems = useMemo<TabBarItem[]>(() => {
    const resolved = tabs.map((t) => {
      const active = t.id === activeTabId;
      return {
        id: t.id,
        fileName: active ? (fileName ?? "Untitled.md") : t.fileName,
        filePath: active ? filePath : t.filePath,
        dirty: active ? isDirty : t.content !== t.originalContent,
      };
    });
    const labels = computeTabLabels(resolved);
    return resolved.map((t) => ({
      id: t.id,
      name: t.fileName,
      label: labels.get(t.id) ?? t.fileName,
      dirty: t.dirty,
    }));
  }, [tabs, activeTabId, fileName, filePath, isDirty]);

  // Right-click menu on a tab: {id, x, y} while open. TABS-12.
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const handleTabContextMenu = useCallback((id: string, x: number, y: number) => {
    setTabMenu({ id, x, y });
  }, []);

  return (
    <div className="app-shell h-screen flex flex-col bg-[var(--bg-primary)] overflow-hidden transition-colors">
      {/* Zen mode hides the top chrome on BOTH shells: the desktop title bar
          and the phone's top bar. Above the canvas only the zen top bar
          remains (desktop hover bar / touch "Normal" chip). ZEN-01. */}
      {IS_MOBILE ? (
        !zenActive && (
          <MobileTopBar
            fileName={fileName}
            isDirty={isDirty}
            onOpenMenu={openMobileMenu}
            onOpenPalette={openPaletteQuick}
          />
        )
      ) : (
        !zenActive && (
          <TitleBar
            fileName={fileName ?? undefined}
            isDirty={isDirty}
            filePath={filePath ?? undefined}
            onOpenFile={handleOpenFile}
            onOpenFolder={handleOpenFolder}
            onOpenRecent={loadFile}
            onNewFile={handleNewFile}
            getExportHtml={getExportHtml}
            canExport={!isHtmlDoc}
            onCopyDocument={handleCopyDocument}
            onExportSuccess={handleExportSuccess}
            onExportError={handleExportError}
            onToggleAI={aiEnabled ? handleToggleAI : undefined}
            aiActive={showAIPanel}
            isFullscreen={isFullscreen}
            onToggleFullscreen={toggleFullscreen}
            onFind={openFind}
            onReplace={openReplace}
            onFindInFiles={handleShowSearch}
            onSave={handleSaveFile}
            onSaveAs={handleSaveAs}
            onPrint={handlePrintAction}
            onFileHistory={openFileHistory}
            onAllCommands={openPaletteQuick}
          />
        )
      )}

      {IS_MOBILE && menuOpen && (
        <MobileMenu
          open={menuOpen}
          onClose={closeMobileMenu}
          items={[
            { id: "new", label: t("explorer.newNoteTitle"), icon: "note_add", onSelect: handleNewFile },
            { id: "browse", label: t("explorer.openNotes"), icon: "folder_open", onSelect: handleOpenFileAction },
            { id: "open-device", label: t("explorer.openFromDevice"), icon: "drive_file_move", onSelect: () => {
                // SAF picker for any .md on the phone (Downloads, Drive…),
                // not just the notes folder the in-app browser can see.
                if (!openSystemFilePicker()) {
                  showToast(t("explorer.pickerUnavailable"), "error");
                }
              } },
            ...(hasFile
              ? [
                  { id: "save", label: t("common.save"), icon: "save", dividerBefore: true, onSelect: handleSaveFile },
                  { id: "saveas", label: t("moreMenu.saveAs"), icon: "save_as", onSelect: handleSaveAs },
                  { id: "export-html", label: t("exportMenu.exportHtml"), icon: "ios_share", onSelect: () => void handleExportHtml() },
                  { id: "find", label: t("editMenu.find"), icon: "search", dividerBefore: true, onSelect: openFind },
                  { id: "replace", label: t("editMenu.replace"), icon: "find_replace", onSelect: openReplace },
                  { id: "stats", label: t("stats.title"), icon: "analytics", onSelect: () => setShowStats(true) },
                  { id: "history", label: t("history.menuLabel"), icon: "history", onSelect: openFileHistory },
                  // The AI panel's touch entry point (there is no nav button
                  // for it; the master switch lives in Settings → AI).
                  ...(aiEnabled
                    ? [{ id: "ai", label: showAIPanel ? t("aiBubble.hideAssistant") : t("titleBar.aiAssistant"), icon: "auto_awesome", onSelect: handleToggleAI }]
                    : []),
                ]
              : []),
            ...(filePath
              ? [{ id: "search-files", label: t("editMenu.findInFiles"), icon: "manage_search", onSelect: () => setShowSearch(true) }]
              : []),
            {
              id: "settings",
              label: t("settings.title"),
              icon: "settings",
              dividerBefore: true,
              onSelect: () => setShowSettings(true),
            },
          ]}
        />
      )}

      {/* Tab bar — always shown once a file is open (even with one tab), with a
          + button, so it's clear more files can be opened in tabs. TABS-01. */}
      {hasFile && !zenActive && tabBarItems.length >= 1 && (
        // The docked side panels start at this row, so the tab strip moves
        // over beside them (like the editor below) instead of hiding its
        // first tabs underneath. RLL-03.
        <div
          className="shrink-0 bg-[var(--bg-titlebar)]"
          style={{
            paddingLeft: !IS_MOBILE && showFileExplorer ? SIDEBAR_WIDTH : 0,
            paddingRight: !IS_MOBILE ? rightPanelWidth : 0,
            transition: "padding 0.15s ease",
          }}
        >
          <TabBar
            tabs={tabBarItems}
            activeId={activeTabId}
            onSelect={activateTab}
            onClose={closeTab}
            onNewTab={handleNewFile}
            onReorder={handleReorderTab}
            onContextMenu={handleTabContextMenu}
          />
        </div>
      )}

      {/* Startup update popup; UpdateDialog + react-markdown are only fetched
          if the lightweight 4s startup check above finds a real update (PERF-BOOT). */}
      {!IS_MOBILE && pendingUpdate && (
        <Suspense fallback={null}>
          <UpdateDialog
            initialUpdate={pendingUpdate.update}
            portable={pendingUpdate.portable}
            hidden={updatePrompt !== null}
            onDismiss={dismissPendingUpdate}
            readyToInstall={readyForUpdate}
            onInstalling={handleUpdateInstalling}
          />
        </Suspense>
      )}

      {!hasFile ? (
        booting ? (
          // Neutral splash while the last-opened file is being restored — avoids
          // a one-frame WelcomeScreen flash before the editor mounts.
          <div role="status" aria-label={t("common.loading")} className="flex-1 flex items-center justify-center bg-[var(--bg-primary)]">
            <span className="material-symbols-outlined text-[28px] text-[var(--text-muted)] animate-spin" aria-hidden="true">progress_activity</span>
          </div>
        ) : (
          // The file panel stays useful with no note open (pick another
          // one), so the welcome screen moves over beside it instead of
          // sliding under it. RLL-06.
          <div
            className="flex-1 min-h-0 flex flex-col"
            style={{
              paddingLeft: !IS_MOBILE && showFileExplorer ? SIDEBAR_WIDTH : 0,
              transition: "padding 0.15s ease",
            }}
          >
            <WelcomeScreen
              onOpenFile={handleOpenFileAction}
              onOpenFolder={IS_MOBILE ? undefined : handleOpenFolder}
              onNewFile={handleNewFile}
              onOpenSettings={() => setShowSettings(true)}
              onFileDrop={handleFileDrop}
              onOpenRecent={loadFile}
              onOpenRecentFolder={IS_MOBILE ? undefined : (path) => void openRecentFolder(path)}
            />
          </div>
        )
      ) : (
        <>
          {/* Split-aware layout. Both views always mounted; CSS toggles their display
              and width so editor/preview state (scroll, selection) is preserved across
              mode switches. */}
          {/* Zen top bar: the only chrome left in zen. Desktop = hover-reveal
              panel with the Normal exit button and the window controls (the
              frameless window has no title bar in zen; its invisible hover
              strip doubles as the drag handle). Touch = slim in-flow bar with
              just the Normal chip, padded below the system status bar. */}
          {zenActive && (
            <ZenTopBar
              isFullscreen={isFullscreen}
              onToggleFullscreen={toggleFullscreen}
              onExitZen={handleToggleZen}
              outlineOpen={showTOC}
              onToggleOutline={handleToggleTOC}
              onNewFile={handleNewFile}
              onOpenFile={handleOpenFile}
            />
          )}
          <div
            ref={splitContainerRef}
            className="flex-1 overflow-hidden flex flex-row"
            // Reserve space on the right for the AI panel so editor/preview reflow
            // beside it instead of being covered. The panel itself is fixed at
            // right-0 (above the status bar), which keeps window controls at the edge.
            // min() mirrors the panel's own w-[400px] max-w-[90vw] so a narrow
            // window reserves only as much space as the panel actually takes.
            // The left drawers (FileExplorer / TableOfContents) are likewise fixed
            // at left-0, so reserve padding-left when one is open so they reflow the
            // editor beside them instead of overlaying it.
            // On mobile there is no reflow: the panels are full-screen sheets
            // (see index.css [data-panel]) and the content keeps the full width.
            style={{
                paddingLeft: !IS_MOBILE && !zenActive && showFileExplorer ? SIDEBAR_WIDTH : 0,
                paddingRight: !IS_MOBILE && !zenActive ? rightPanelWidth : 0,
                transition: "padding 0.15s ease",
            }}
          >
            <div
              data-split-left
              className="overflow-hidden flex flex-col"
              style={{
                display: mode === "code" || mode === "split" ? "flex" : "none",
                flexBasis: mode === "split" ? `${splitRatio * 100}%` : "100%",
                flexGrow: mode === "split" ? 0 : 1,
                flexShrink: 0,
                minWidth: 0,
              }}
            >
              {hasMountedCode && (
                <Suspense fallback={null}>
                  <CodeEditor
                    content={content}
                    docSwapId={docSwapId}
                    docKey={activeTabId}
                    onOpenLink={handleEditorOpenLink}
                    onChange={handleContentChange}
                    onCursorChange={handleCursorChange}
                    onSelectionChange={handleSelectionChange}
                    onImagePaste={handleImagePaste}
                    onError={handleError}
                    onNotice={handleNotice}
                    filePath={filePath}
                    onScrollFraction={onCodeScrollFraction}
                    registerScroller={registerCodeScroller}
                    typewriterMode={typewriterModeEnabled}
                    // On mobile the toolbar is the ONLY formatting surface (no
                    // Ctrl+B, no menu row) so it is always on and cannot be hidden.
                    showToolbar={IS_MOBILE || toolbarVisible}
                    wordWrap={wordWrapEnabled}
                    folding={codeFoldingEnabled && !IS_MOBILE}
                    spellCheck={spellCheckEnabled}
                    autoCloseBrackets={autoCloseBracketsEnabled}
                    livePreview={livePreviewEnabled && !isHtmlDoc}
                    vimMode={vimModeEnabled}
                    readableLineLength={readableLineLength}
                    textDirection={textDirection}
                    directionChordEnabled={directionChordEnabled}
                    aiConfig={aiConfig}
                    reviewDoc={proposedDoc}
                    onReviewResolve={handleReviewResolve}
                  />
                </Suspense>
              )}
            </div>

            {mode === "split" && (
              <SplitDivider onDrag={setSplitRatioState} containerRef={splitContainerRef} />
            )}

            <div
              className="overflow-hidden flex flex-col relative"
              style={{
                display: mode === "preview" || mode === "split" ? "flex" : "none",
                flexBasis: mode === "split" ? `${(1 - splitRatio) * 100}%` : "100%",
                flexGrow: mode === "split" ? 0 : 1,
                // The two bases already add up to 100%, so this pane gives up the
                // divider's 4px. With 0 it ran past the window edge and cut the
                // scrollbar. RLL-11.
                flexShrink: 1,
                minWidth: 0,
              }}
            >
              {hasMountedPreview && (
                <Suspense fallback={null}>
                  {isHtmlDoc ? (
                    <HtmlPreview
                      content={previewDisplayContent}
                      fileName={fileName || ""}
                      filePath={filePath}
                    />
                  ) : (
                  <MarkdownPreview
                    content={previewDisplayContent}
                    liveContent={mode === "preview" ? content : undefined}
                    allowReaderEditing={mode === "preview" && proposedDoc == null}
                    docKey={activeTabId}
                    fileName={fileName || ""}
                    readableLineLength={readableLineLength}
                    textDirection={textDirection}
                    onEditClick={handleToggleMode}
                    onLineChange={handlePreviewLineChange}
                    filePath={filePath}
                    markdownBodyRef={previewRef}
                    onContentChange={handlePreviewEdit}
                    getLiveContent={getLiveNote}
                    onScrollFraction={onPreviewScrollFraction}
                    registerScroller={registerPreviewScroller}
                    onWikilinkClick={handleWikilinkClick}
                    onNavigateRelative={handleNavigateRelative}
                    onRendered={handlePreviewRendered}
                    onReaderSelection={handleReaderSelection}
                  />
                  )}
                </Suspense>
              )}

              {/* Reader-mode find. The same FindBar as the editor, driven by a
                  preview controller that searches the rendered text and
                  highlights matches via the CSS Custom Highlight API. */}
              <FindBar
                isOpen={previewFindOpen}
                openRequest={previewFindRequest}
                controller={previewFindController}
                revision={previewFindOpen ? previewDisplayContent : ""}
                onClose={closePreviewFind}
              />
            </div>
          </div>

          {/* The floating mode pill is a desktop affordance; the phone's bottom
              nav carries the Read/Edit toggle. Zen hides it on both shells. */}
          {!IS_MOBILE && !zenActive && (
            <ModeToggle mode={mode} onSetMode={setMode} rightPanelWidth={rightPanelWidth} />
          )}

          {historyTarget && (
            <Suspense fallback={null}>
              <FileHistoryDialog
                isOpen
                path={historyTarget.path}
                fileName={historyTarget.fileName}
                current={content}
                onRestore={handleRestoreVersion}
                onClose={() => setHistoryTarget(null)}
              />
            </Suspense>
          )}

          {/* Sidebar Panels — only mount when actually open so they don't
              load their module until first use. */}
          {showTOC && (
            <Suspense fallback={null}>
              <TableOfContents
                isOpen={showTOC}
                content={deferredContent}
                onClose={closeTOC}
                activeLine={mode === "preview" ? previewLine : cursorPosition.line}
              />
            </Suspense>
          )}
          {!zenActive && showBacklinks && currentDirectory && filePath && (
            <Suspense fallback={null}>
              <BacklinksPanel
                isOpen={showBacklinks}
                directory={currentDirectory}
                currentFilePath={filePath}
                onFileSelect={handleOpenSearchResult}
                onClose={closeBacklinks}
              />
            </Suspense>
          )}

          {/* Right-side AI assistant panel. Reads the live document on send via
              `getNote` so typing in the editor doesn't re-render chat history. */}
          {!zenActive && aiEnabled && showAIPanel && (
            <Suspense fallback={null}>
              <AIPanel
                isOpen={showAIPanel}
                onClose={closeAIPanel}
                note={deferredContent}
                getNote={getLiveNote}
                fileName={fileName || ""}
                selectionText={selectionLength > 0 ? content.slice(selectionRange.start, selectionRange.end) : ""}
                aiConfig={aiConfig}
                onProposeEdit={handleProposeEdit}
                onDiscardEdit={clearReview}
                docKey={activeTabId}
                width={aiPanelWidth}
                maxWidth={rightPanelWidth}
                onWidthChange={setAiPanelWidth}
              />
            </Suspense>
          )}

          {/* Bottom navigation — the phone's status bar replacement. Hidden on
              the welcome screen (its own buttons cover Files/New), while the
              keyboard is open (html.kb-open), and in zen mode. */}
          {IS_MOBILE && hasFile && !zenActive && (
            <MobileBottomNav
              hasFile={hasFile}
              mode={mode}
              onSetMode={setModeFromNav}
              onOpenFiles={handleOpenFileAction}
              outlineOpen={showTOC}
              onToggleOutline={handleToggleTOC}
            />
          )}

          {/* Desktop status bar. The phone's bottom nav + top bar dirty dot
              carry the same information (saved state, mode); word count lives
              in the menu's statistics entry. Zen hides it on both shells. */}
          {!IS_MOBILE && !zenActive && (
            <StatusBar
              isSaved={!isDirty}
              savePulse={savePulse}
              onSave={handleSaveFile}
              lineNumber={mode === "preview" ? previewLine : cursorPosition.line}
              columnNumber={cursorPosition.col}
              mode={mode}
              showFileExplorer={showFileExplorer}
              showTOC={showTOC}
              showBacklinks={showBacklinks}
              onToggleFileExplorer={handleToggleFileExplorer}
              onToggleTOC={handleToggleTOC}
              onToggleBacklinks={handleToggleBacklinks}
              wordCount={wordCount}
              charCount={charCount}
              readingTimeMin={readingTimeMin}
              selectionLength={mode !== "preview" ? selectionLength : 0}
              selectionWordCount={selectionWordCount}
              encoding={encodingLabel}
            />
          )}
        </>
      )}

      {/* The file browser mounts OUTSIDE the hasFile conditional: on mobile it
          is the "Open" affordance (Browse notes) and must be reachable from
          the welcome screen, before any file exists. */}
      {showFileExplorer && (
        <Suspense fallback={null}>
          <FileExplorer
            isOpen={showFileExplorer}
            currentFilePath={filePath}
            fallbackDirectory={notesDir}
            rootDirectory={IS_MOBILE ? undefined : workspaceDirectory}
            onOpenFolder={handleOpenFolder}
            onFileSelect={loadFile}
            onClose={closeFileExplorer}
            onPathChanged={handleExplorerPathChanged}
            onNotify={showToast}
          />
        </Suspense>
      )}

      {/* Unsaved-changes dialog for window close — fed by the Tauri
          close-requested interception above, so it covers Alt+F4 and the
          taskbar close, not just the title bar X. */}
      {showUnsavedBeforeClose && (
        <Suspense fallback={null}>
          <UnsavedChangesDialog
            isOpen={showUnsavedBeforeClose}
            onClose={() => setShowUnsavedBeforeClose(false)}
            onDiscard={handleDiscardAndCloseWindow}
            onSave={handleSaveAndCloseWindow}
            dirtyNames={tabBarItems.filter((t) => t.dirty).map((t) => t.name)}
          />
        </Suspense>
      )}
      {updatePrompt && (
        <Suspense fallback={null}>
          <UnsavedChangesDialog
            isOpen
            beforeUpdate
            onClose={() => updatePrompt.answer("cancel")}
            onDiscard={() => updatePrompt.answer("discard")}
            onSave={() => updatePrompt.answer("save")}
            dirtyNames={tabBarItems.filter((t) => t.dirty).map((t) => t.name)}
          />
        </Suspense>
      )}

      {/* Save/Discard/Cancel when closing a single dirty tab (Ctrl+W, the tab's
          × or middle-click). TABS-05. */}
      {closeTabPrompt && (
        <Suspense fallback={null}>
          <UnsavedChangesDialog
            isOpen={!!closeTabPrompt}
            onClose={cancelCloseTab}
            onDiscard={handleDiscardCloseTab}
            onSave={handleSaveCloseTab}
            dirtyNames={[closeTabPrompt.fileName]}
          />
        </Suspense>
      )}

      {/* Disk-conflict prompt: the open file changed on disk while the buffer
          had unsaved edits. Autosave and manual save stay paused until the user
          picks a version. Escape/backdrop are intentionally inert: silently
          resolving as keep-mine armed an overwrite of the external version —
          the choice must be explicit (or deferred via "Save a copy"). EXT-02. */}
      {conflictPrompt && (
        <Suspense fallback={null}>
          <ConflictDialog
            isOpen={!!conflictPrompt}
            fileName={conflictPrompt.fileName}
            otherVersionKept={getFileHistory() && content.length <= MAX_SNAPSHOT_CHARS}
            onKeepMine={handleConflictKeepMine}
            onLoadFromDisk={handleConflictLoadFromDisk}
            onSaveCopy={handleConflictSaveCopy}
            onClose={() => {/* no-op on purpose — see comment above */}}
          />
        </Suspense>
      )}

      {/* Fullscreen transition cover. Fades in over 150ms (we wait for that
          before resizing, so the mid-resize reflow is fully masked), then fades
          out over 300ms to reveal the settled layout — a smooth dip in and out.
          The 150ms fade-in duration is mirrored by FS_FADE_IN_MS. Sits above
          everything; pointer-events-none so it never eats a click. */}
      <div
        aria-hidden="true"
        className={`fixed inset-0 z-[200] bg-[var(--bg-primary)] pointer-events-none transition-[opacity,visibility] ease-out ${fsTransition ? "opacity-100 duration-150" : "opacity-0 invisible duration-300"}`}
      />

      {/* Loading overlay */}
      {showLoadingOverlay && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-[var(--bg-primary)]/80 backdrop-blur-sm">
          <div role="status" className="flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-[32px] text-[var(--accent-ink)] animate-spin" aria-hidden="true">progress_activity</span>
            <span className="text-sm text-[var(--text-secondary)]">{t("common.loading")}</span>
          </div>
        </div>
      )}

      {/* Heavy modal surfaces — palette, settings, stats, cheatsheet — are
          off the cold-start critical path. They mount only when first
          opened so their bundles only download on demand. */}
      {showCheatsheet && (
        <Suspense fallback={null}>
          <ShortcutCheatsheet isOpen={showCheatsheet} onClose={() => setShowCheatsheet(false)} />
        </Suspense>
      )}
      {/* Stats dialog reads LIVE `content`, not the debounced version. The
          dialog opens on a discrete user action (palette command), not while
          typing, so the typing-fast-path argument doesn't apply — and a user
          who opens "Show document statistics" expects the numbers to match
          what they just typed. */}
      {showStats && (
        <Suspense fallback={null}>
          <StatsDialog isOpen={showStats} content={content} onClose={() => setShowStats(false)} />
        </Suspense>
      )}
      {showPalette && (
        <Suspense fallback={null}>
          <CommandPalette
            isOpen={showPalette}
            items={fullPaletteItems}
            initialQuery={paletteSeed}
            lineCount={paletteLineCount}
            onClose={() => { setShowPalette(false); setPaletteSeed(undefined); }}
          />
        </Suspense>
      )}
      {showSearch && (
        <Suspense fallback={null}>
          <GlobalSearch
            isOpen={showSearch}
            directory={currentDirectory ?? (IS_MOBILE ? notesDir : null)}
            onClose={() => { setShowSearch(false); setSearchSeed(undefined); }}
            initialQuery={searchSeed}
            onOpenResult={handleOpenSearchResult}
            onNotify={showToast}
            getOpenBuffer={getOpenBuffer}
            setOpenBuffer={setOpenBufferUnlessReviewing}
          />
        </Suspense>
      )}
      {showSettings && (
        <Suspense fallback={null}>
          <SettingsModal
            isOpen={showSettings}
            onClose={closeSettings}
            initialSection={settingsSection}
          />
        </Suspense>
      )}

      {/* First-run welcome tour. Gated on hasFile because every spotlight
          target (editor panes, mode toggle) only exists with an open buffer. */}
      {showTour && hasFile && !booting && !zenActive && (
        <Suspense fallback={null}>
          <Tour onClose={handleCloseTour} onOpenTutorial={handleOpenTutorial} />
        </Suspense>
      )}

      {/* Tab right-click menu. TABS-12. */}
      {tabMenu && (() => {
        const menuTab = tabs.find((t) => t.id === tabMenu.id);
        const isActiveMenu = tabMenu.id === activeTabId;
        const menuPath = isActiveMenu ? filePath : (menuTab?.filePath ?? null);
        const idx = tabs.findIndex((t) => t.id === tabMenu.id);
        const hasRight = idx >= 0 && idx < tabs.length - 1;
        const others = tabs.length > 1;
        return (
          <TabContextMenu
            x={tabMenu.x}
            y={tabMenu.y}
            onClose={() => setTabMenu(null)}
            actions={[
              // Explicit move actions: the phone's only reorder route (drag
              // never fires on touch), and a keyboard-free fallback for
              // dragging on desktop. TABS-24.
              { label: t("tabBar.moveLeft"), icon: "arrow_back", disabled: idx <= 0, onClick: () => handleReorderTab(idx, idx - 1) },
              { label: t("tabBar.moveRight"), icon: "arrow_forward", disabled: !hasRight, onClick: () => handleReorderTab(idx, idx + 1) },
              { label: t("tabBar.close"), icon: "close", onClick: () => closeTab(tabMenu.id) },
              { label: t("tabBar.closeOthers"), icon: "close_fullscreen", disabled: !others, onClick: () => handleTabMenuAction("closeOthers", tabMenu.id) },
              { label: t("tabBar.closeRight"), icon: "keyboard_tab", disabled: !hasRight, onClick: () => handleTabMenuAction("closeRight", tabMenu.id) },
              {
                label: t("explorer.copyPath"), icon: "content_copy", dividerBefore: true, disabled: !menuPath,
                onClick: () => { if (menuPath) navigator.clipboard.writeText(menuPath).then(() => showToast(t("toast.pathCopied"), "success"), () => showToast(t("toast.couldNotCopyPath"), "error")); },
              },
              // "Reveal in folder" opens the OS file manager — desktop only.
              ...(!IS_MOBILE
                ? [
                    {
                      label: t("explorer.revealInFolder"), icon: "folder_open", disabled: !menuPath,
                      onClick: () => { if (menuPath) revealItemInDir(menuPath).catch(() => showToast(t("toast.couldNotReveal"), "error")); },
                    },
                  ]
                : []),
            ]}
          />
        );
      })()}

      {/* Mobile Save-As name prompt. Mounted while a save location is pending;
          resolves with a notes-dir path, the Downloads sentinel, or null. */}
      {IS_MOBILE && saveAsRequest && (
        <SaveAsNameModal
          isOpen
          defaultName={saveAsRequest.defaultName}
          notesPath={notesDir}
          onConfirm={handleSaveAsConfirm}
        />
      )}

      {/* Toast notifications */}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

function App() {
  return (
    <ThemeProvider>
      <AppContent />
    </ThemeProvider>
  );
}

export default App;
