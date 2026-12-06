import { useEffect, useRef } from "react";
import { matchesBinding, isPlainModCombo, isMac, isWindows } from "../config/keybindings";

/** Everything the global keyboard handler needs. Kept in a ref so the window
 *  listener is attached once and never re-bound on a handler/state change. */
export interface ShortcutHandlers {
    handleOpenFile: () => void;
    handleSaveFile: () => void;
    handleSaveAs: () => void;
    handleNewFile: () => void;
    handleToggleMode: () => void;
    handleToggleSplit: () => void;
    /** Toggle Zen mode (F9). Works with or without a file open. */
    toggleZen: () => void;
    /** Step the text zoom up or down / back to 100%. ZOOM-01. */
    zoomBy: (direction: 1 | -1) => void;
    resetZoom: () => void;
    /** Toggle word wrap (Alt+Z). EDIT-02. */
    toggleWordWrap?: () => void;
    /** Cycle document text direction (Auto -> RTL -> LTR -> Auto). BIDI-04 (#293). */
    cycleTextDirection?: () => void;
    /** Toggle OS fullscreen (F11). Cross-platform via the Tauri window API. */
    toggleFullscreen: () => void;
    handleToggleFileExplorer: () => void;
    handleToggleTOC: () => void;
    openCheatsheet: () => void;
    openPalette: () => void;
    /** Open the palette in ":" go-to-line mode (mod+G). NAV-10. */
    openGotoLine?: () => void;
    openSettings: () => void;
    /** Open the reader-mode find bar. Only invoked when mode === "preview". */
    openPreviewFind?: () => void;
    /** Open find-and-replace from outside the editor (Reader / chrome). SHC-13. */
    openReplace?: () => void;
    /** Open cross-file search (mod+Shift+F). */
    openSearch?: () => void;
    /** Close the active tab (mod+W). */
    closeActiveTab?: () => void;
    /** Switch to the previous/next tab (Alt+Left/Right, Ctrl+Shift+Tab / Ctrl+Tab). */
    prevTab?: () => void;
    nextTab?: () => void;
    /** Reopen the most recently closed tab (mod+Shift+T). */
    reopenClosedTab?: () => void;
    /** Back / forward through followed links (Ctrl+Alt+Left/Right). NAV-13. */
    navBack?: () => void;
    navForward?: () => void;
    /** Jump to a tab by index; -1 means the last tab (mod+1..9). */
    gotoTab?: (index: number) => void;
    hasFile: boolean;
    content: string;
    /** Current view mode — the find shortcut routes to the preview find bar in
     *  reader mode (the CodeMirror keymap owns find when the editor has focus). */
    mode?: "preview" | "code" | "split";
}

/**
 * App-wide keyboard shortcuts, mounted once on the window. Reads the latest
 * handlers/state through a ref so the listener never has to be torn down and
 * re-added on a keystroke (which an effect dep-array on `content` would force).
 *
 * All combos are matched through the central platform config
 * (src/config/keybindings.ts): the primary modifier resolves to Cmd on macOS
 * and Ctrl on Windows/Linux, so these shortcuts are Mac-native. Tab cycling is
 * the deliberate exception — it stays a literal Ctrl everywhere because ⌘Tab is
 * the macOS app-switcher.
 */
export function useGlobalShortcuts(handlers: ShortcutHandlers) {
    const ref = useRef(handlers);
    ref.current = handlers;

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            const s = ref.current;
            // The editor, vim mode, the slash menu and dialogs preventDefault
            // the keys they handle. Honoring that here stops app shortcuts
            // from double-firing on top of editor behavior: without this,
            // macOS Alt+Arrows switched tabs WHILE moving the caret word-wise,
            // vim's Ctrl+W delete-word also closed the tab, and vim's Ctrl+E /
            // Ctrl+O scroll/jump also toggled modes / opened files. SHC-01.
            if (e.defaultPrevented) return;
            // Fast-path exit for ordinary typing keystrokes: every built-in
            // shortcut, alias, and user-recordable override requires a modifier
            // (Ctrl/Meta/Alt), F1–F12, or `?`. Skips DOM querySelector and 27+
            // shortcut checks on every plain character press.
            if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key !== "?" && !/^F([1-9]|1[0-2])$/.test(e.key)) {
                return;
            }
            // A modal dialog owns the keyboard. App shortcuts used to fire
            // BEHIND it: Alt+Arrows / Ctrl+Tab behind the disk-conflict dialog
            // switched tabs and silently resolved it, Ctrl+W behind a
            // save prompt opened a second prompt, and so on. Only F11 (a
            // window-level toggle) stays live. EXT-04.
            if (
                typeof document !== "undefined" &&
                document.querySelector('[aria-modal="true"]') &&
                !matchesBinding(e, "fullscreen")
            ) {
                return;
            }
            // F11 - Toggle fullscreen. The universal fullscreen key on Windows
            // and Linux. macOS reserves F11 for Show Desktop, so the binding
            // there is ⌃⌘F (FULLSCREEN-02), next to the green title-bar button;
            // the underlying Tauri setFullscreen drives the same window state
            // either way. No file needed — works on the welcome screen too.
            // FULLSCREEN-01.
            if (matchesBinding(e, "fullscreen")) {
                e.preventDefault();
                s.toggleFullscreen();
                return;
            }
            // mod+= / mod+- / mod+0 - text zoom. No file needed. ZOOM-01.
            if (matchesBinding(e, "zoomIn") || matchesBinding(e, "zoomOut")) {
                e.preventDefault();
                s.zoomBy(matchesBinding(e, "zoomIn") ? 1 : -1);
                return;
            }
            if (matchesBinding(e, "zoomReset")) {
                e.preventDefault();
                s.resetZoom();
                return;
            }
            // Alt+Z - Toggle word wrap
            if (matchesBinding(e, "toggleWordWrap")) {
                e.preventDefault();
                s.toggleWordWrap?.();
                return;
            }
            // Configurable RTL/LTR/Auto reading-order hotkey (#293).
            if (matchesBinding(e, "toggleTextDirection")) {
                e.preventDefault();
                s.cycleTextDirection?.();
                return;
            }
            // mod+Shift+E - Toggle file explorer
            if (matchesBinding(e, "toggleFileExplorer")) {
                e.preventDefault();
                if (s.hasFile) s.handleToggleFileExplorer();
                return;
            }
            // mod+Shift+O - Toggle TOC
            if (matchesBinding(e, "toggleTOC")) {
                e.preventDefault();
                if (s.hasFile) s.handleToggleTOC();
                return;
            }
            // mod+O - Open file
            if (matchesBinding(e, "openFile")) {
                e.preventDefault();
                s.handleOpenFile();
                return;
            }
            // mod+S - Save file
            if (matchesBinding(e, "save")) {
                e.preventDefault();
                if (s.hasFile || s.content) s.handleSaveFile();
                return;
            }
            // mod+Shift+S - Save As
            if (matchesBinding(e, "saveAs")) {
                e.preventDefault();
                if (s.hasFile || s.content) s.handleSaveAs();
                return;
            }
            // mod+N - New file
            if (matchesBinding(e, "newFile")) {
                e.preventDefault();
                s.handleNewFile();
                return;
            }
            // mod+E - Toggle preview/code mode
            if (matchesBinding(e, "toggleMode")) {
                e.preventDefault();
                if (s.hasFile) s.handleToggleMode();
                return;
            }
            // mod+\ - Toggle split view
            if (matchesBinding(e, "toggleSplit")) {
                e.preventDefault();
                if (s.hasFile) s.handleToggleSplit();
                return;
            }
            // F9 - Toggle Zen mode (distraction-free reading canvas). No
            // hasFile gate: the flag persists, so enabling it on the welcome
            // screen still takes effect when the next file opens. ZEN-01.
            if (matchesBinding(e, "zenMode")) {
                e.preventDefault();
                s.toggleZen();
                return;
            }
            // mod+W - close the active tab (falls back to the welcome screen
            // when it's the last one). The webview doesn't reserve this.
            if (matchesBinding(e, "closeTab")) {
                e.preventDefault();
                if (s.hasFile) s.closeActiveTab?.();
                return;
            }
            // mod+Shift+F - search across all files in the folder (checked
            // before the unshifted find below, which shift-exclusivity already
            // separates, but keeping it first mirrors the original intent).
            if (matchesBinding(e, "searchInFolder")) {
                e.preventDefault();
                if (s.hasFile) s.openSearch?.();
                return;
            }
            // Find in reader mode - find in preview. In code/split mode the
            // focused editor's own keymap handles Mod-f, so we do nothing here
            // (no preventDefault) and let the editor keymap take it.
            if (matchesBinding(e, "find")) {
                if (s.hasFile && s.mode === "preview" && s.openPreviewFind) {
                    e.preventDefault();
                    s.openPreviewFind();
                } else if (s.hasFile) {
                    // Focus is outside the editor (a tab, the split preview,
                    // the status bar): the editor keymap never saw the key,
                    // so Ctrl+F did nothing. Route it to the editor's find.
                    // FIND-10.
                    e.preventDefault();
                    window.dispatchEvent(new CustomEvent("paperling:open-find"));
                }
                return;
            }
            if (matchesBinding(e, "replace")) {
                if (s.hasFile && s.openReplace) {
                    e.preventDefault();
                    s.openReplace();
                }
                return;
            }
            // Alt+Left / Alt+Right - switch to the previous/next tab (Windows
            // and Linux only). Alt (not Ctrl) keeps Ctrl+Arrow free for
            // word-wise caret movement in the editor. On macOS Option+Arrows
            // IS the standard word-wise caret gesture in every text view, so
            // the combo is not bound there — use Ctrl+Tab / ⌘1-9 instead.
            // TABS-01 / SHC-02.
            if (!isMac && matchesBinding(e, "prevTabAlt")) {
                e.preventDefault();
                if (s.hasFile) s.prevTab?.();
                return;
            }
            if (!isMac && matchesBinding(e, "nextTabAlt")) {
                e.preventDefault();
                if (s.hasFile) s.nextTab?.();
                return;
            }
            // Ctrl+Tab / Ctrl+Shift+Tab - cycle tabs (literal Ctrl on all
            // platforms; ⌘Tab is the macOS app-switcher). TABS-16.
            if (matchesBinding(e, "prevTab")) {
                e.preventDefault();
                if (s.hasFile) s.prevTab?.();
                return;
            }
            if (matchesBinding(e, "nextTab")) {
                e.preventDefault();
                if (s.hasFile) s.nextTab?.();
                return;
            }
            // Ctrl+PageDown / Ctrl+PageUp - the other common tab-cycle alias.
            if (matchesBinding(e, "nextTabPage")) {
                e.preventDefault();
                if (s.hasFile) s.nextTab?.();
                return;
            }
            if (matchesBinding(e, "prevTabPage")) {
                e.preventDefault();
                if (s.hasFile) s.prevTab?.();
                return;
            }
            // mod+Alt+Left/Right - back / forward through followed links. NAV-13.
            if (matchesBinding(e, "navBack")) {
                e.preventDefault();
                if (s.hasFile) s.navBack?.();
                return;
            }
            if (matchesBinding(e, "navForward")) {
                e.preventDefault();
                if (s.hasFile) s.navForward?.();
                return;
            }
            // mod+Shift+T - reopen the most recently closed tab. TABS-15.
            if (matchesBinding(e, "reopenClosedTab")) {
                e.preventDefault();
                s.reopenClosedTab?.();
                return;
            }
            // mod+1..9 - jump to tab N (9 = last tab, like browsers). TABS-16.
            const digitFallback = !/^[0-9]$/.test(e.key) ? /^Digit([1-9])$/.exec(e.code)?.[1] : undefined;
            const tabDigit = e.key >= "1" && e.key <= "9" ? e.key : digitFallback;
            if (isPlainModCombo(e) && tabDigit) {
                e.preventDefault();
                if (s.hasFile) s.gotoTab?.(tabDigit === "9" ? -1 : Number(tabDigit) - 1);
                return;
            }
            // ? - Show cheatsheet (only when no text input or editor is focused)
            if (matchesBinding(e, "cheatsheet")) {
                const target = e.target as HTMLElement | null;
                const isTyping = target && (
                    target.tagName === "INPUT" ||
                    target.tagName === "TEXTAREA" ||
                    target.tagName === "SELECT" ||
                    target.isContentEditable ||
                    !!target.closest(".cm-editor, [contenteditable='true']")
                );
                if (!isTyping) {
                    e.preventDefault();
                    s.openCheatsheet();
                }
                return;
            }
            // mod+P - command palette
            if (matchesBinding(e, "palette")) {
                e.preventDefault();
                s.openPalette();
                return;
            }
            // mod+G - go to line (palette in ":" mode). NAV-10.
            if (matchesBinding(e, "gotoLine")) {
                e.preventDefault();
                if (s.hasFile) s.openGotoLine?.();
                return;
            }
            // mod+, - Settings
            if (matchesBinding(e, "settings")) {
                e.preventDefault();
                s.openSettings();
                return;
            }
            // AI assist - Alt+J everywhere as the universal fallback, plus the
            // platform-mod variant: ⌘J on macOS, Ctrl+J on Linux (where the
            // webview doesn't reserve it — it was previously advertised and
            // dead). Windows stays Alt+J only: WebView2 consumes Ctrl+J for
            // Downloads and the page never sees it. SHC-03.
            const isJ = e.key === "j" || e.key === "J" || e.code === "KeyJ";
            const isAltJ = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && isJ;
            const isModJ =
                (isMac
                    ? e.metaKey && !e.ctrlKey
                    : !isWindows && e.ctrlKey && !e.metaKey) &&
                !e.altKey && !e.shiftKey && isJ;
            if (isAltJ || isModJ) {
                e.preventDefault();
                window.dispatchEvent(new CustomEvent("paperling:ai-assist"));
            }
        };

        window.addEventListener("keydown", handleKeyDown);

        // Defense-in-depth for Ctrl+J on WINDOWS only: Edge/Chrome/WebView2
        // treat Ctrl+J as a browser accelerator for Downloads. On WebView2 the
        // page never sees this keydown (users have Alt+J there); this capture
        // blocker covers any Windows environment where it does reach the page.
        // Linux (Ctrl+J is the advertised AI shortcut) and macOS (⌘J) are
        // exempt — their webviews don't reserve the combo, and blocking it
        // here would preventDefault the AI handler out of the water now that
        // the main handler honors defaultPrevented. SHC-03.
        const blockCtrlJ = (e: KeyboardEvent) => {
            if (!isWindows) return;
            if (e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === "j" || e.key === "J")) {
                e.preventDefault();
            }
        };
        window.addEventListener("keydown", blockCtrlJ, { capture: true });

        return () => {
            window.removeEventListener("keydown", handleKeyDown);
            window.removeEventListener("keydown", blockCtrlJ, { capture: true } as EventListenerOptions);
        };
    }, []);
}
