import { memo, useEffect, useState } from "react";
import type { MouseEvent } from "react";
import { Window } from "@tauri-apps/api/window";
import { SettingsMenu } from "./SettingsMenu";
import { ExportMenu } from "./ExportMenu";
import { MoreMenu } from "./MoreMenu";
import { useShortcutLabel } from "../hooks/useGlobalShortcuts";
import { getAIIconAnimation } from "../utils/persistence";
import { MAC_LIGHTS_INSET, MAC_WINDOW } from "../utils/platform";
import { useI18n } from "../i18n";
import { useWindowMaximized } from "../hooks/useFullscreen";

interface TitleBarProps {
    fileName?: string;
    isDirty?: boolean;
    filePath?: string;
    onOpenFile?: () => void;
    onOpenFolder?: () => void;
    onOpenRecent?: (path: string) => void;
    onNewFile?: () => void;
    getExportHtml?: () => Promise<string | null>;
    /** False hides Export: an HTML page has no Markdown render to export. */
    canExport?: boolean;
    onCopyDocument?: (kind: "rich" | "html") => void;
    onExportSuccess?: (format: string) => void;
    onExportError?: (format: string) => void;
    onToggleAI?: () => void;
    aiActive?: boolean;
    isFullscreen?: boolean;
    onToggleFullscreen?: () => void;
    /** Find-menu actions: open find / find-and-replace / cross-file search. */
    onFind?: () => void;
    onReplace?: () => void;
    onFindInFiles?: () => void;
    /** Save the active note. Rendered as a button so saving never depends on
     *  knowing Ctrl+S (CHROME-02). */
    onSave?: () => void;
    onSaveAs?: () => void;
    onPrint?: () => void;
    onFileHistory?: () => void;
    onAllCommands?: () => void;
}

function TitleBarImpl({ fileName, isDirty, filePath, onOpenFile, onOpenFolder, onOpenRecent, onNewFile, getExportHtml, canExport = true, onCopyDocument, onExportSuccess, onExportError, onToggleAI, aiActive, isFullscreen, onToggleFullscreen, onFind, onReplace, onFindInFiles, onSave, onSaveAs, onPrint, onFileHistory, onAllCommands }: TitleBarProps) {
    const { t } = useI18n();
    const { maximized, refresh } = useWindowMaximized(!MAC_WINDOW && !isFullscreen);
    const sizeAction = maximized ? t("titleBar.restore") : t("titleBar.maximize");
    // Whether the AI button's icon shimmers. Some users prefer it plain (#111).
    // Held locally and refreshed from the Settings event rather than threaded
    // down from App, since nothing else on the way needs to know about it.
    const [aiIconAnimated, setAiIconAnimated] = useState(getAIIconAnimation);
    useEffect(() => {
        const onToggle = (e: Event) => setAiIconAnimated(!!(e as CustomEvent).detail?.enabled);
        window.addEventListener("paperling:ai-icon-animation-toggle", onToggle);
        return () => window.removeEventListener("paperling:ai-icon-animation-toggle", onToggle);
    }, []);

    const handleMinimize = async () => {
        try {
            const appWindow = Window.getCurrent();
            await appWindow.minimize();
        } catch (e) {
            console.error("Minimize failed:", e);
        }
    };

    const handleMaximize = async () => {
        // While fullscreen, this button is the "exit fullscreen" control —
        // toggling maximize underneath an active fullscreen is what produced
        // the black-bar / stuck-taskbar state on Windows. Route it through the
        // same fullscreen toggle (which also restores the prior maximize).
        if (isFullscreen) {
            onToggleFullscreen?.();
            return;
        }
        try {
            const appWindow = Window.getCurrent();
            await appWindow.toggleMaximize();
            refresh();
        } catch (e) {
            console.error("Maximize failed:", e);
        }
    };

    const handleTitleBarMouseDown = async (event: MouseEvent<HTMLElement>) => {
        const target = event.target;

        // CHROME-13. Quick Settings is a dialog inside the header. A
        // press on a section label must not start a window drag (or
        // maximize on double-click). Portal events bubble in React too.
        if (
            event.button !== 0 ||
            !(target instanceof Element) ||
            !event.currentTarget.contains(target) ||
            target.closest("button, a, input, textarea, select, [role='button'], [role='menu'], [role='menuitem'], [role='dialog'], [role='alertdialog']")
        ) {
            return;
        }

        try {
            const appWindow = Window.getCurrent();
            // Native title bars maximize on double-click; event.detail
            // counts clicks within the double-click interval. While fullscreen
            // a double-click exits it (same reason as the maximize button).
            if (event.detail === 2) {
                await handleMaximize();
            } else {
                await appWindow.startDragging();
            }
        } catch (e) {
            console.error("Window drag failed:", e);
        }
    };

    // close() fires the Tauri close-requested event, which App intercepts when
    // the buffer is dirty (CLOSE-01) — same code path as Alt+F4 and the
    // taskbar close, so the unsaved-changes flow lives in exactly one place.
    const handleCloseClick = async () => {
        try {
            const appWindow = Window.getCurrent();
            await appWindow.close();
        } catch (e) {
            console.error("Close failed:", e);
        }
    };

    // Extract parent folder from path for breadcrumb
    const getPathBreadcrumb = () => {
        if (!filePath) return null;
        const parts = filePath.replace(/\\/g, "/").split("/");
        if (parts.length >= 2) {
            return parts.slice(-2, -1)[0];
        }
        return null;
    };

    const parentFolder = getPathBreadcrumb();
    const hasFile = !!fileName;
    const canSave = isDirty || !filePath;
    const openShortcut = useShortcutLabel("openFile");
    const newShortcut = useShortcutLabel("newFile");
    const saveShortcut = useShortcutLabel("save");
    const fullscreenShortcut = useShortcutLabel("fullscreen");

    return (
        <>
            <header
                onMouseDown={handleTitleBarMouseDown}
                className="h-12 shrink-0 flex items-center justify-between gap-0.5 px-1 sm:px-4 bg-[var(--bg-titlebar)] border-b border-[var(--border)] no-select drag-region transition-colors"
                // macOS draws its window buttons over the left end of this bar;
                // a fullscreen window has none to make room for. CHROME-05.
                style={MAC_WINDOW && !isFullscreen ? { paddingLeft: MAC_LIGHTS_INSET } : undefined}
            >
                {/* Room for the title and six actions at a 480px effective width.
                    Drop decorative spacing before touching the hit targets. CHROME-12. */}
                <div className="flex flex-1 min-w-0 items-center gap-0.5 sm:gap-1 lg:gap-3 no-drag">
                    <div className="hidden sm:flex shrink-0 items-center justify-center w-5 h-5">
                        <img src="/icon.svg" alt="Paperling" className="w-full h-full" />
                    </div>
                    <div className="flex flex-1 items-center gap-2 text-sm text-[var(--text-secondary)] min-w-0">
                        {parentFolder && (
                            <span className="hidden md:flex shrink-[4] min-w-0 gap-1" title={filePath}>
                                <span className="truncate max-w-[16vw]">{parentFolder}</span>
                                <span>/</span>
                            </span>
                        )}
                        <span title={filePath || fileName} className="text-[var(--text-primary)] font-semibold tracking-tight truncate max-w-[28vw]">
                            {fileName || "Paperling"}
                        </span>
                        {!fileName && openShortcut && (
                            <span className="text-[var(--text-muted)] text-xs ml-1 hidden min-[860px]:inline">{t("titleBar.dropHint")}{openShortcut}</span>
                        )}
                        {/* Always laid out, only shown when dirty: appearing
                            and disappearing it pushed the whole toolbar
                            (New / Open / Save / Export / More) ~60px sideways on the
                            first keystroke and back on every save. TITLE-02. */}
                        {fileName && (
                            <span
                                aria-hidden={!isDirty}
                                // Narrow windows leave this to the tab's dot: the slot
                                // it reserves had cut the note's name to "W…".
                                className={`hidden min-[860px]:inline text-[color-mix(in_srgb,var(--status-unsaved)_45%,var(--text-primary))] ml-1 italic text-xs whitespace-nowrap ${isDirty ? "" : "invisible"}`}
                            >
                                {t("titleBar.edited")}
                            </span>
                        )}
                    </div>

                    {/* CHROME-04: four everyday actions as buttons, the rest
                        under More. Shown once a note is open; the welcome
                        screen has its own Open / New / Open folder. */}
                    {hasFile && onOpenFile && (
                        <>
                            <div className="hidden sm:block shrink-0 w-[1px] h-4 bg-[var(--border)] mx-1"></div>
                            {onNewFile && (
                                <button
                                    onClick={onNewFile}
                                    aria-label={t("titleBar.newFile")}
                                    className="chrome-btn shrink-0 flex items-center justify-center gap-1 w-7 min-[420px]:w-8 min-[960px]:w-auto min-[960px]:px-2 h-8 text-xs"
                                    title={newShortcut ? t("titleBar.newFileTitle", { shortcut: newShortcut }) : t("titleBar.newFile")}
                                >
                                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">edit_note</span>
                                    <span className="hidden min-[960px]:inline truncate max-w-20">{t("titleBar.newLabel")}</span>
                                </button>
                            )}
                            <button
                                onClick={onOpenFile}
                                aria-label={t("titleBar.openFile")}
                                className="chrome-btn shrink-0 flex items-center justify-center gap-1 w-7 min-[420px]:w-8 min-[960px]:w-auto min-[960px]:px-2 h-8 text-xs"
                                title={openShortcut ? t("titleBar.openFileTitle", { shortcut: openShortcut }) : t("titleBar.openFile")}
                            >
                                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">folder_open</span>
                                <span className="hidden min-[960px]:inline truncate max-w-20">{t("titleBar.openLabel")}</span>
                            </button>
                            {onSave && (
                                // Stays in the layout and only dims when there is
                                // nothing to save, so the row never shifts (TITLE-02).
                                <button
                                    onClick={canSave ? onSave : undefined}
                                    aria-disabled={!canSave}
                                    aria-label={t("titleBar.saveLabel")}
                                    className={`chrome-btn shrink-0 flex items-center justify-center gap-1 w-7 min-[420px]:w-8 min-[960px]:w-auto min-[960px]:px-2 h-8 text-xs ${canSave ? "!text-[var(--text-primary)]" : "!text-[var(--text-muted)] !bg-transparent !transform-none cursor-default"}`}
                                    title={!filePath ? t("statusBar.firstSave") : canSave ? (saveShortcut ? t("titleBar.saveTitle", { shortcut: saveShortcut }) : t("titleBar.saveLabel")) : t("titleBar.allSaved")}
                                >
                                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">save</span>
                                    <span className="hidden min-[960px]:inline truncate max-w-20">{t("titleBar.saveLabel")}</span>
                                </button>
                            )}
                            {canExport && (
                                <ExportMenu
                                    fileName={fileName || 'document.md'}
                                    getExportHtml={getExportHtml}
                                    onSuccess={onExportSuccess}
                                    onError={onExportError}
                                    onCopy={onCopyDocument}
                                />
                            )}
                            {onFind && onReplace && onFindInFiles && (
                                <MoreMenu onOpenFolder={onOpenFolder} onOpenRecent={onOpenRecent} onFind={onFind} onReplace={onReplace} onFindInFiles={onFindInFiles} onSaveAs={onSaveAs} onPrint={onPrint} onFileHistory={onFileHistory} onAllCommands={onAllCommands} />
                            )}
                            {onToggleAI && (
                                <button
                                    onClick={onToggleAI}
                                    aria-label={t("titleBar.aiAssistant")}
                                    aria-pressed={aiActive}
                                    title={t("titleBar.aiAssistant")}
                                    className={`chrome-btn shrink-0 flex items-center justify-center gap-1 w-7 min-[420px]:w-8 sm:w-auto sm:px-2 h-8 text-xs font-semibold tracking-wide ${aiActive ? "chrome-btn-on !text-[var(--accent-ink)]" : ""}`}
                                >
                                    <span className={`material-symbols-outlined text-[18px]${aiIconAnimated ? " ai-shimmer" : ""}`} aria-hidden="true">auto_awesome</span>
                                    <span className="hidden sm:inline">AI</span>
                                </button>
                            )}
                        </>
                    )}
                </div>

                {/* Right: Settings & Window Controls */}
                {/* RLL-09 (#241): chrome always owns its width; the note name
                    yields first so a narrow desktop never loses Close. */}
                <div className={`flex shrink-0 items-center gap-0.5 sm:gap-1 no-drag ${MAC_WINDOW ? "" : "[&_[role=dialog]]:max-w-[calc(100vw-7.5rem)]"}`}>
                    <SettingsMenu />
                    {/* The frameless window (Windows, Linux) gets its buttons
                        from us. On macOS the system draws its own at the left,
                        and a second set here was the only one users saw: no
                        green button, so no way into fullscreen. CHROME-05 (#262). */}
                    {!MAC_WINDOW && (
                        <>
                            <div className="hidden sm:block w-[1px] h-4 bg-[var(--border)] mx-1"></div>
                            <button
                                onClick={handleMinimize}
                                aria-label={t("titleBar.minimize")}
                                className="chrome-btn flex items-center justify-center w-7 min-[420px]:w-8 sm:w-9 h-8"
                            >
                                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">remove</span>
                            </button>
                            <button
                                onClick={handleMaximize}
                                aria-label={isFullscreen ? t("titleBar.exitFullscreen") : sizeAction}
                                title={isFullscreen ? (fullscreenShortcut ? t("titleBar.exitFullscreenTitle", { shortcut: fullscreenShortcut }) : t("titleBar.exitFullscreen")) : sizeAction}
                                className="chrome-btn flex items-center justify-center w-7 min-[420px]:w-8 sm:w-9 h-8"
                            >
                                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">{isFullscreen ? "fullscreen_exit" : maximized ? "filter_none" : "crop_square"}</span>
                            </button>
                            <button
                                onClick={handleCloseClick}
                                aria-label={t("titleBar.close")}
                                className="chrome-btn chrome-btn-danger flex items-center justify-center w-7 min-[420px]:w-8 sm:w-9 h-8"
                            >
                                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
                            </button>
                        </>
                    )}
                </div>
            </header>
        </>
    );
}

// React.memo + useCallback'd parent props means the TitleBar skips re-render
// while the user is typing. Without this every keystroke reconciled the
// header — cheap individually, but it adds up on hot paths. The default
// shallow prop comparison is enough; all props are primitives or stable
// callbacks from App.
export const TitleBar = memo(TitleBarImpl);
