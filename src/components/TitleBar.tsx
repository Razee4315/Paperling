import { CloseIcon } from "./CloseIcon";
import { memo, useEffect, useState } from "react";
import type { MouseEvent } from "react";
import { WindowSizeIcon } from "./WindowSizeIcon";
import { Window } from "@tauri-apps/api/window";
import { SettingsMenu } from "./SettingsMenu";
import { ExportMenu } from "./ExportMenu";
import { MoreMenu } from "./MoreMenu";
import { useShortcutLabel } from "../hooks/useGlobalShortcuts";
import { getAIIconAnimation } from "../utils/persistence";
import { MAC_LIGHTS_INSET, MAC_WINDOW } from "../utils/platform";
import { useI18n } from "../i18n";
import { pathSeparators } from "../utils/tabsModel";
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
    backTarget?: string;
    forwardTarget?: string;
    onNavigateBack?: () => void;
    onNavigateForward?: () => void;
}

function hint(label: string, shortcut: string, target?: string) {
    const action = shortcut ? `${label} (${shortcut})` : label;
    // A right-to-left filename must not reorder the shortcut.
    return target ? `${action} · \u2068${target}\u2069` : action;
}

function TitleBarImpl({
    fileName, isDirty, filePath, onOpenFile, onOpenFolder, onOpenRecent, onNewFile,
    getExportHtml, canExport = true, onCopyDocument, onExportSuccess, onExportError,
    onToggleAI, aiActive, isFullscreen, onToggleFullscreen, onFind, onReplace, onFindInFiles,
    onSave, onSaveAs, onPrint, onFileHistory, onAllCommands,
    backTarget, forwardTarget, onNavigateBack, onNavigateForward,
}: TitleBarProps) {
    const { t } = useI18n();
    const { maximized, refresh } = useWindowMaximized(!MAC_WINDOW && !isFullscreen);
    const sizeAction = maximized ? t("titleBar.restore") : t("titleBar.maximize");
    // Explicit opt-ins get a single emphasis when the panel opens.
    // Keep the localized label still and readable while idle.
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
        const parts = pathSeparators(filePath).split("/");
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
    const findShortcut = useShortcutLabel("find");
    const backShortcut = useShortcutLabel("navBack");
    const forwardShortcut = useShortcutLabel("navForward");
    const history = [
        { icon: "arrow_back", label: t("shortcuts.item.navBack"), shortcut: backShortcut, target: backTarget, run: onNavigateBack },
        { icon: "arrow_forward", label: t("shortcuts.item.navForward"), shortcut: forwardShortcut, target: forwardTarget, run: onNavigateForward },
    ];

    return (
        <>
            <header
                onMouseDown={handleTitleBarMouseDown}
                className="app-titlebar no-select drag-region"
                // macOS draws its window buttons over the left end of this bar;
                // a fullscreen window has none to make room for. CHROME-05.
                style={MAC_WINDOW && !isFullscreen ? { paddingLeft: MAC_LIGHTS_INSET } : undefined}
            >
                <div className="title-main no-drag">
                    <img className="title-brand" src="/icon.svg" alt={fileName ? "Paperling" : ""} draggable={false} />
                    {hasFile && history.map(({ icon, label, shortcut, target, run }) => run && (
                        <button
                            key={icon}
                            type="button"
                            className="chrome-btn title-history"
                            aria-label={label}
                            aria-description={target}
                            aria-disabled={!target}
                            title={hint(label, shortcut, target)}
                            onClick={target ? run : undefined}
                        >
                            <span className="material-symbols-outlined" aria-hidden="true">{icon}</span>
                        </button>
                    ))}
                    {/* Keep the title draggable. Editing and saving never move a control. */}
                    <div className="title-document">
                        {parentFolder && (
                            <span className="title-folder" title={filePath}>
                                <bdi dir="auto">{parentFolder}</bdi>
                                <span aria-hidden="true">/</span>
                            </span>
                        )}
                        <bdi dir="auto" className="title-name" title={filePath || fileName}>
                            {fileName || "Paperling"}
                        </bdi>
                        {!fileName && openShortcut && (
                            <span className="title-hint">{t("titleBar.dropHint")}{openShortcut}</span>
                        )}
                        {fileName && (
                            <span className="title-edited" aria-hidden={!isDirty}>{t("titleBar.edited")}</span>
                        )}
                    </div>

                    {hasFile && onFind && (
                        <button
                            type="button"
                            onClick={onFind}
                            className="chrome-btn title-find"
                            aria-label={t("moreMenu.find")}
                            title={hint(t("moreMenu.find"), findShortcut)}
                        >
                            <span className="material-symbols-outlined" aria-hidden="true">search</span>
                        </button>
                    )}
                    {hasFile && onOpenFile && (
                        <>
                            <div className="title-rule" aria-hidden="true" />
                            {onNewFile && (
                                <button
                                    onClick={onNewFile}
                                    aria-label={t("titleBar.newFile")}
                                    className="chrome-btn title-action"
                                    title={newShortcut ? t("titleBar.newFileTitle", { shortcut: newShortcut }) : t("titleBar.newFile")}
                                >
                                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">edit_note</span>
                                    <span className="title-action-name">{t("titleBar.newLabel")}</span>
                                </button>
                            )}
                            <button
                                onClick={onOpenFile}
                                aria-label={t("titleBar.openFile")}
                                className="chrome-btn title-action"
                                title={openShortcut ? t("titleBar.openFileTitle", { shortcut: openShortcut }) : t("titleBar.openFile")}
                            >
                                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">folder_open</span>
                                <span className="title-action-name">{t("titleBar.openLabel")}</span>
                            </button>
                            {onSave && (
                                // Stays in the layout and only dims when there is
                                // nothing to save, so the row never shifts (TITLE-02).
                                <button
                                    onClick={canSave ? onSave : undefined}
                                    aria-disabled={!canSave}
                                    aria-label={t("titleBar.saveLabel")}
                                    className="chrome-btn title-action title-save"
                                    title={!filePath ? t("statusBar.firstSave") : canSave ? (saveShortcut ? t("titleBar.saveTitle", { shortcut: saveShortcut }) : t("titleBar.saveLabel")) : t("titleBar.allSaved")}
                                >
                                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">save</span>
                                    <span className="title-action-name">{t("titleBar.saveLabel")}</span>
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
                                <MoreMenu
                                    onOpenFolder={onOpenFolder} onOpenRecent={onOpenRecent}
                                    onFind={onFind} onReplace={onReplace} onFindInFiles={onFindInFiles}
                                    onSaveAs={onSaveAs} onPrint={onPrint} onFileHistory={onFileHistory}
                                    onAllCommands={onAllCommands} history={history}
                                />
                            )}
                            {onToggleAI && (
                                <button
                                    onClick={onToggleAI}
                                    aria-label={t("titleBar.aiAssistant")}
                                    aria-pressed={!!aiActive}
                                    title={t("titleBar.aiAssistant")}
                                    className={`chrome-btn title-ai${aiActive ? " chrome-btn-on" : ""}`}
                                >
                                    <span className={aiIconAnimated ? "ai-emphasis" : undefined}>{t("settings.sectionAi")}</span>
                                </button>
                            )}
                        </>
                    )}
                </div>

                {/* Right: Settings & Window Controls */}
                {/* RLL-09 (#241): chrome always owns its width; the note name
                    yields first so a narrow desktop never loses Close. */}
                <div className={`title-system no-drag${MAC_WINDOW ? "" : " title-frameless"}`}>
                    <SettingsMenu />
                    {/* The frameless window (Windows, Linux) gets its buttons
                        from us. On macOS the system draws its own at the left,
                        and a second set here was the only one users saw: no
                        green button, so no way into fullscreen. CHROME-05 (#262). */}
                    {!MAC_WINDOW && (
                        <>
                            <div className="title-rule" aria-hidden="true" />
                            <button
                                onClick={handleMinimize}
                                aria-label={t("titleBar.minimize")}
                                title={t("titleBar.minimize")}
                                className="chrome-btn title-window"
                            >
                                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3 8h10" stroke="currentColor" strokeWidth="1.25" /></svg>
                            </button>
                            <button
                                onClick={handleMaximize}
                                aria-label={isFullscreen ? t("titleBar.exitFullscreen") : sizeAction}
                                title={isFullscreen ? (fullscreenShortcut ? t("titleBar.exitFullscreenTitle", { shortcut: fullscreenShortcut }) : t("titleBar.exitFullscreen")) : sizeAction}
                                className="chrome-btn title-window"
                            >
                                <WindowSizeIcon fullscreen={!!isFullscreen} maximized={maximized} />
                            </button>
                            <button
                                onClick={handleCloseClick}
                                aria-label={t("titleBar.close")}
                                title={t("titleBar.close")}
                                className="chrome-btn title-window chrome-btn-danger"
                            >
                                <CloseIcon size={16} />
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
