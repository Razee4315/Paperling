import { memo, useCallback, useEffect, useState } from "react";
import type { MouseEvent } from "react";
import { Window } from "@tauri-apps/api/window";
// Touch devices have no hover, and phones have no window manager to talk to:
// there the bar renders IN FLOW (always visible, exit chip only, padded below
// the system status bar). Desktop keeps the hover-reveal overlay with the
// window controls and the frameless-window drag handle. ZEN-02 / MOBILE-ZEN.
import { IS_MOBILE, IS_TOUCH, MAC_LIGHTS_INSET, MAC_WINDOW } from "../utils/platform";
import { formatShortcut } from "../config/keybindings";
import { useI18n } from "../i18n";
import { useWindowMaximized } from "../hooks/useFullscreen";

interface ZenTopBarProps {
    isFullscreen?: boolean;
    onToggleFullscreen?: () => void;
    /** Leave Zen mode and restore the normal chrome. */
    onExitZen: () => void;
    /** Toggle the outline (table of contents) overlay. ZEN-03. */
    outlineOpen?: boolean;
    onToggleOutline?: () => void;
    /** Start a new markdown file without leaving Zen. ZEN-03. */
    onNewFile?: () => void;
    /** Open an existing markdown file without leaving Zen. ZEN-03. */
    onOpenFile?: () => void;
}

/** How long the bar stays revealed after it appears. ZEN-04. */
export const ZEN_PEEK_MS = 4000;

function ZenTopBarImpl({ isFullscreen, onToggleFullscreen, onExitZen, outlineOpen, onToggleOutline, onNewFile, onOpenFile }: ZenTopBarProps) {
    const { t } = useI18n();
    const { maximized, refresh } = useWindowMaximized(!IS_MOBILE && !MAC_WINDOW && !isFullscreen);
    const sizeAction = maximized ? t("titleBar.restore") : t("titleBar.maximize");
    // ZEN-04 (#206): the bar used to appear only while the mouse touched a
    // 12px strip at the top edge. Zen persists across restarts, so a user who
    // once pressed F9 relaunched into a frameless window with no visible way
    // to move, maximize or close it ("I close it from the taskbar"). Every
    // time the bar mounts (entering zen, or launching into it) it now shows
    // itself for a few seconds, which also teaches where it lives.
    const [peeking, setPeeking] = useState(!IS_TOUCH);
    useEffect(() => {
        if (IS_TOUCH) return;
        const t = window.setTimeout(() => setPeeking(false), ZEN_PEEK_MS);
        return () => window.clearTimeout(t);
    }, []);

    const handleMinimize = useCallback(async () => {
        try {
            await Window.getCurrent().minimize();
        } catch {/* browser dev mode — no Tauri window */}
    }, []);

    const handleMaximize = useCallback(async () => {
        // Same contract as the title bar: while fullscreen this button exits
        // fullscreen instead of toggling maximize underneath it. ZEN-02.
        if (isFullscreen) {
            onToggleFullscreen?.();
            return;
        }
        try {
            await Window.getCurrent().toggleMaximize();
            refresh();
        } catch {/* browser dev mode */}
    }, [isFullscreen, onToggleFullscreen, refresh]);

    // close() fires the Tauri close-requested event, which App intercepts when
    // the buffer is dirty — the same code path as Alt+F4, so unsaved work is
    // still guarded from zen. ZEN-02.
    const handleClose = useCallback(async () => {
        try {
            await Window.getCurrent().close();
        } catch {/* browser dev mode */}
    }, []);

    // The bar (and its invisible hover strip) doubles as the drag handle for
    // the frameless window; buttons opt out so they stay clickable. ZEN-02.
    // Phones skip all of it — startDragging/maximize are desktop window-manager
    // concepts, and a stray synthetic mousedown from a tap must not reach them.
    // Gated on IS_MOBILE, NOT IS_TOUCH: a Windows 2-in-1 reports a touch
    // pointer even with a mouse attached, and there the always-visible bar is
    // the only way to move the frameless window while in zen. ZEN-05 (#206).
    const handleBarMouseDown = useCallback(async (event: MouseEvent<HTMLElement>) => {
        if (IS_MOBILE) return;
        const target = event.target;
        if (
            event.button !== 0 ||
            (target instanceof Element && target.closest("button"))
        ) {
            return;
        }
        try {
            const appWindow = Window.getCurrent();
            if (event.detail === 2) {
                await handleMaximize();
            } else {
                await appWindow.startDragging();
            }
        } catch {/* browser dev mode */}
    }, [handleMaximize]);

    const zenShortcut = formatShortcut("zenMode");
    const tocShortcut = formatShortcut("toggleTOC");

    return (
        <div
            className={IS_TOUCH
                ? "relative shrink-0 z-50"
                : "absolute top-0 inset-x-0 z-50 group/zenbar"}
            onMouseDown={IS_MOBILE ? undefined : handleBarMouseDown}
        >
            {/* Invisible hover trigger (also a drag strip while the bar is
                hidden, so the window stays movable in zen). Desktop only —
                touch has no hover to catch. */}
            {!IS_TOUCH && <div className="h-3 w-full" aria-hidden="true" />}
            {/* Desktop: reveal panel. After the ZEN-04 peek it hides until the
                mouse reaches the top edge or a keyboard user tabs into its
                controls. Keep it focusable while giving the canvas pointer
                events until focus or hover reveals it. ZEN-06.
                Touch: the same row, permanently visible and in flow, so the
                exit is reachable without a keyboard or hover; the status-bar
                safe-area inset is honoured like the mobile top bar's. */}
            <div
                role="toolbar"
                aria-label={t("zen.bar")}
                // macOS keeps its window buttons at the top left even in zen;
                // the bar's own controls start clear of them. CHROME-05.
                style={{
                    paddingTop: "var(--safe-area-top, 0px)",
                    ...(MAC_WINDOW && !isFullscreen ? { paddingLeft: MAC_LIGHTS_INSET } : {}),
                }}
                className={IS_TOUCH
                    ? "relative min-h-[calc(44px+var(--safe-area-top,0px))] flex items-center justify-between pl-3 pr-2 bg-[var(--bg-titlebar)] border-b border-[var(--border)]"
                    : `absolute top-0 inset-x-0 h-11 flex items-center justify-between pl-3 pr-2 bg-[var(--bg-titlebar)]/95 backdrop-blur-sm border-b border-[var(--border)] transition-all duration-150 delay-150 group-hover/zenbar:delay-0 ${peeking ? "visible opacity-100 translate-y-0 pointer-events-auto" : "opacity-0 -translate-y-1 pointer-events-none"} group-hover/zenbar:opacity-100 group-hover/zenbar:translate-y-0 group-hover/zenbar:pointer-events-auto group-focus-within/zenbar:transition-none group-focus-within/zenbar:delay-0 group-focus-within/zenbar:opacity-100 group-focus-within/zenbar:translate-y-0 group-focus-within/zenbar:pointer-events-auto`}
            >
                <div className="flex items-center gap-1">
                    <button
                        onClick={onExitZen}
                        aria-label={t("zen.exitZen")}
                        title={zenShortcut ? t("zen.normalTitle", { shortcut: zenShortcut }) : t("zen.exitZen")}
                        className="flex items-center gap-1 px-2 py-1 [@media(pointer:coarse)]:min-h-11 rounded-[var(--radius-md)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors text-xs"
                    >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">web_asset</span>
                        <span>{t("zen.normal")}</span>
                    </button>
                    {/* Zen still needs the everyday file actions: jump around the
                        document via the outline, and start/open a file — without
                        giving up the distraction-free canvas. ZEN-03. */}
                    {onToggleOutline && (
                        <button
                            onClick={onToggleOutline}
                            aria-label={outlineOpen ? t("zen.outlineClose") : t("zen.outlineOpen")}
                            aria-pressed={outlineOpen}
                            title={tocShortcut ? t("zen.outlineTitle", { shortcut: tocShortcut }) : t("toc.title")}
                            className={`flex items-center justify-center w-8 h-8 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:h-11 rounded-lg transition-colors ${outlineOpen
                                ? "bg-[var(--accent)] text-[var(--accent-text)]"
                                : "hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
                        >
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">format_list_bulleted</span>
                        </button>
                    )}
                    {onNewFile && (
                        <button
                            onClick={onNewFile}
                            aria-label={t("titleBar.newFile")}
                            title={formatShortcut("newFile") ? t("titleBar.newFileTitle", { shortcut: formatShortcut("newFile") }) : t("titleBar.newFile")}
                            className="flex items-center justify-center w-8 h-8 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:h-11 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                        >
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">edit_note</span>
                        </button>
                    )}
                    {onOpenFile && (
                        <button
                            onClick={onOpenFile}
                            aria-label={t("titleBar.openFile")}
                            title={formatShortcut("openFile") ? t("titleBar.openFileTitle", { shortcut: formatShortcut("openFile") }) : t("titleBar.openFile")}
                            className="flex items-center justify-center w-8 h-8 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:h-11 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                        >
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">folder_open</span>
                        </button>
                    )}
                </div>
                {/* macOS draws the window's buttons itself. CHROME-05 (#262). */}
                {!IS_MOBILE && !MAC_WINDOW && (
                    <div className="flex items-center gap-1">
                        <button
                            onClick={handleMinimize}
                            aria-label={t("titleBar.minimize")}
                            className="flex items-center justify-center w-8 h-8 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                        >
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">remove</span>
                        </button>
                        <button
                            onClick={handleMaximize}
                            aria-label={isFullscreen ? t("titleBar.exitFullscreen") : sizeAction}
                            title={isFullscreen ? (formatShortcut("fullscreen") ? t("titleBar.exitFullscreenTitle", { shortcut: formatShortcut("fullscreen") }) : t("titleBar.exitFullscreen")) : sizeAction}
                            className="flex items-center justify-center w-8 h-8 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                        >
                            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">{isFullscreen ? "fullscreen_exit" : maximized ? "filter_none" : "crop_square"}</span>
                        </button>
                        <button
                            onClick={handleClose}
                            aria-label={t("titleBar.close")}
                            className="flex items-center justify-center w-8 h-8 rounded-lg hover:bg-[var(--danger)] text-[var(--text-secondary)] hover:text-[var(--accent-text)] transition-colors"
                        >
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}

export const ZenTopBar = memo(ZenTopBarImpl);
