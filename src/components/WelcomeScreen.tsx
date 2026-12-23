import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, TauriEvent } from "@tauri-apps/api/event";
import { clearRecentFiles, getRecentFiles, getRecentFolders, pinRecentFile, removeRecentFile, unpinRecentFile, type RecentFile } from "../utils/persistence";
import { IS_MOBILE } from "../utils/platform";
import { isDocumentPath } from "../utils/documentPaths";
import { MascotIdle } from "./MascotIdle";
import { TabContextMenu } from "./TabContextMenu";
import { formatShortcut } from "../config/keybindings";
import { useI18n } from "../i18n";

interface WelcomeScreenProps {
    onOpenFile: () => void;
    onOpenFolder?: () => void;
    onNewFile?: () => void;
    onOpenSettings?: () => void;
    onFileDrop: (path: string) => void;
    onOpenRecent?: (path: string) => void;
    /** Reopen a folder from the recent list. FILES-11. */
    onOpenRecentFolder?: (path: string) => void;
}

const formatRelative = (ts: number, t: ReturnType<typeof useI18n>["t"], locale: string): string => {
    const diff = Date.now() - ts;
    const min = 60_000, hr = 60 * min, day = 24 * hr;
    if (diff < min) return t("welcome.justNow");
    if (diff < hr) return t("welcome.minutesAgo", { n: Math.floor(diff / min) });
    if (diff < day) return t("welcome.hoursAgo", { n: Math.floor(diff / hr) });
    if (diff < 7 * day) return t("welcome.daysAgo", { n: Math.floor(diff / day) });
    return new Date(ts).toLocaleDateString(locale);
};

const parentFolderOf = (path: string): string => {
    const norm = path.replace(/\\/g, "/");
    const segs = norm.split("/").slice(0, -1);
    return segs.slice(-2).join("/") || segs.join("/");
};

export function WelcomeScreen({ onOpenFile, onOpenFolder, onNewFile, onOpenSettings, onFileDrop, onOpenRecent, onOpenRecentFolder }: WelcomeScreenProps) {
    const { t, locale } = useI18n();
    const [recents, setRecents] = useState<RecentFile[]>(getRecentFiles);
    const [recentFolders] = useState(getRecentFolders);
    const [missing, setMissing] = useState<Set<string>>(new Set());
    // Highlight while a markdown file is dragged over the welcome screen so
    // the user gets immediate visual confirmation that the drop will be
    // handled. Reset on drop / dragleave.
    const [isDragging, setIsDragging] = useState(false);
    // Right-click / long-press context menu for a recent file row (pin/unpin).
    const [recentMenu, setRecentMenu] = useState<{ path: string; x: number; y: number } | null>(null);

    // Touch long-press -> same context menu a right-click opens on desktop.
    // HTML5 drag events never fire for the menu on a phone, so track the hold
    // manually and suppress the tap that follows it (like TabBar does).
    const longPressRef = useRef<{ timer: number; x: number; y: number; path: string; fired: boolean } | null>(null);
    const suppressClickRef = useRef(false);
    const LONG_PRESS_MS = 500;
    const LONG_PRESS_MOVE_PX = 10;

    const clearLongPress = () => {
        if (longPressRef.current) {
            window.clearTimeout(longPressRef.current.timer);
            longPressRef.current = null;
        }
    };

    const openRecentMenu = (path: string, x: number, y: number) => {
        // Sync with storage so the menu reflects the freshest pinned state.
        setRecents(getRecentFiles());
        setRecentMenu({ path, x, y });
    };

    const onRecentPointerDown = (e: React.PointerEvent, path: string) => {
        if (e.pointerType !== "touch") return;
        clearLongPress();
        const startX = e.clientX;
        const startY = e.clientY;
        const state = { timer: 0, x: startX, y: startY, path, fired: false };
        state.timer = window.setTimeout(() => {
            state.fired = true;
            suppressClickRef.current = true;
            openRecentMenu(path, startX, startY);
            longPressRef.current = state;
        }, LONG_PRESS_MS);
        longPressRef.current = state;
    };

    const onRecentPointerMove = (e: React.PointerEvent) => {
        const st = longPressRef.current;
        if (!st || st.fired) return;
        if (Math.abs(e.clientX - st.x) > LONG_PRESS_MOVE_PX || Math.abs(e.clientY - st.y) > LONG_PRESS_MOVE_PX) {
            clearLongPress();
        }
    };

    useEffect(() => {
        if (recents.length === 0) return;
        // Quick existence check for each — gray out missing entries
        let cancelled = false;
        Promise.all(
            recents.map(async (f) => {
                try {
                    await invoke("get_file_info", { path: f.path });
                    return null;
                } catch {
                    return f.path;
                }
            })
        ).then((results) => {
            if (cancelled) return;
            setMissing(new Set(results.filter((p): p is string => !!p)));
        });
        return () => { cancelled = true; };
        // Only run the existence sweep once on mount against the initial recents list.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Drag highlight via the NATIVE Tauri drag events. With Tauri's drag-drop
    // handling enabled, the webview never receives HTML5 drag events on
    // Windows — so the dashed-outline feedback below only worked in browser
    // dev mode. These listeners light it up in the real app too; the HTML5
    // handlers stay as the browser-dev fallback.
    useEffect(() => {
        let mounted = true;
        let unlistens: Array<() => void> = [];
        Promise.all([
            listen(TauriEvent.DRAG_ENTER, () => setIsDragging(true)),
            listen(TauriEvent.DRAG_LEAVE, () => setIsDragging(false)),
            listen(TauriEvent.DRAG_DROP, () => setIsDragging(false)),
        ]).then((fns) => {
            if (mounted) unlistens = fns;
            else fns.forEach((f) => f());
        }).catch(() => {/* browser dev mode — HTML5 handlers cover it */});
        return () => {
            mounted = false;
            unlistens.forEach((f) => f());
        };
    }, []);

    const handleDragOver = (e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        if (!isDragging) setIsDragging(true);
    };

    const handleDragLeave = (e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        // Only reset when the drag leaves the outer container, not when it
        // crosses into a child element.
        if (e.currentTarget === e.target) setIsDragging(false);
    };

    const handleDrop = (e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragging(false);

        const files = e.dataTransfer.files;
        for (const file of Array.from(files)) {
            // @ts-expect-error - Tauri adds path to File objects
            const path = file.path || file.name;
            if (isDocumentPath(path)) {
                onFileDrop(path);
            }
        }
    };

    const handleRemoveRecent = (e: React.MouseEvent, path: string) => {
        e.stopPropagation();
        e.preventDefault();
        setRecents(removeRecentFile(path));
    };

    const handleClearAll = () => {
        clearRecentFiles();
        setRecents([]);
        setMissing(new Set());
    };

    return (
        <>
            <main
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                // `justify-start` (not `justify-center`) plus generous vertical
                // padding keeps the logo anchored at the top of the visible area
                // when the Recents list grows tall enough for the page to scroll.
                // With `justify-center` + `overflow-y-auto` the centered content
                // can be taller than the viewport, which causes flexbox to push
                // the top edge (the logo) above the scrollable area — invisible
                // unless the user scrolls up. The inner column's `my-auto` centers
                // it when there IS room, and collapses to 0 when there isn't.
                className={`flex-1 flex flex-col items-center justify-start py-10 [@media(max-height:520px)]:py-4 px-6 no-select overflow-y-auto transition-colors ${isDragging ? "bg-[var(--bg-hover)] outline outline-2 outline-dashed outline-[var(--accent)] -outline-offset-8" : ""}`}
                aria-dropeffect="copy"
            >
                <div className="my-auto flex flex-col items-center gap-8 [@media(max-height:520px)]:gap-4 max-w-md w-full text-center animate-fade-in-up">
                    <div className="flex items-center justify-center w-28 h-28 [@media(max-height:520px)]:w-20 [@media(max-height:520px)]:h-20">
                        <MascotIdle className="w-full h-full" />
                    </div>
    
                    <div className="flex flex-col gap-2">
                        <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
                            Paperling
                        </h1>
                        <p className="text-sm text-[var(--text-secondary)]">
                            {t("welcome.tagline")}
                        </p>
                    </div>
    
                    {/* CHROME-08: one height for the whole row. Border, padding
                        and icon size used to add up to 44, 46, 42 and 40px. */}
                    {/* The negative margin lets the longer German and
                        Japanese labels stay on one line too. */}
                    <div className="flex flex-wrap justify-center gap-2 items-center [@media(min-width:560px)]:-mx-12">
                        <button
                            onClick={onOpenFile}
                            className="btn-press whitespace-nowrap flex items-center gap-2 bg-[var(--accent)] hover:opacity-90 text-[var(--accent-text)] border border-transparent font-medium text-sm h-11 px-5 rounded-[var(--radius-md)] transition-all duration-200"
                        >
                            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">folder_open</span>
                            <span>{IS_MOBILE ? t("welcome.openMobile") : t("welcome.openDesktop")}</span>
                        </button>
                        {onNewFile && (
                            <button
                                onClick={onNewFile}
                                className="btn-press whitespace-nowrap flex items-center gap-2 bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] border border-[var(--border)] font-medium text-sm h-11 px-5 rounded-[var(--radius-md)] transition-all duration-200"
                            >
                                <span className="material-symbols-outlined text-[20px]" aria-hidden="true">edit_note</span>
                                <span>{IS_MOBILE ? t("welcome.newMobile") : t("welcome.newDesktop")}</span>
                            </button>
                        )}
                        {onOpenFolder && !IS_MOBILE && (
                            <button
                                onClick={onOpenFolder}
                                className="btn-press whitespace-nowrap flex items-center gap-2 bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] border border-[var(--border)] font-medium text-sm h-11 px-5 rounded-[var(--radius-md)] transition-all duration-200"
                            >
                                <span className="material-symbols-outlined text-[20px]" aria-hidden="true">folder</span>
                                <span>{t("welcome.openFolder")}</span>
                            </button>
                        )}
                        {/* Phone only: on desktop the title bar's gear sits a
                            few hundred pixels away on this same screen. */}
                        {onOpenSettings && IS_MOBILE && (
                            <button
                                onClick={onOpenSettings}
                                aria-label={t("welcome.settings")}
                                title={t("welcome.settingsTitle", { shortcut: formatShortcut("settings") })}
                                className="btn-press flex items-center justify-center w-11 h-11 rounded-[var(--radius-md)] bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--border)] transition-all duration-200"
                            >
                                <span className="material-symbols-outlined text-[20px]" aria-hidden="true">settings</span>
                            </button>
                        )}
                    </div>
    
                    <p className="text-xs text-[var(--text-muted)]">
                        {IS_MOBILE ? (
                            <>
                                {t("welcome.mobileHintBefore")}<strong>{t("welcome.mobileHintBold")}</strong>
                                {recents.length > 0
                                    ? <>{t("welcome.mobileHintMid")}<span className="font-medium">{t("welcome.openMobile")}</span>{t("welcome.mobileHintAfter")}</>
                                    // First launch: there is no "recent file below" to tap yet.
                                    : t("welcome.mobileHintFirst", { name: t("welcome.newMobile") })}
                            </>
                        ) : (
                            <>
                                {t("welcome.dragA")}<code className="bg-[var(--bg-secondary)] px-1.5 py-0.5 rounded text-[var(--text-secondary)] border border-[var(--border)]">.md</code>{t("welcome.dragMid1")}<kbd className="px-1 py-0.5 font-mono rounded border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)]">{formatShortcut("palette")}</kbd>{t("welcome.dragMid2")}<kbd className="px-1 py-0.5 font-mono rounded border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)]">{formatShortcut("cheatsheet")}</kbd>{t("welcome.dragAfter")}
                            </>
                        )}
                    </p>
    
                    {recentFolders.length > 0 && onOpenRecentFolder && (
                        <div className="w-full flex flex-wrap items-center justify-center gap-1.5 mt-4" aria-label={t("welcome.recentFoldersAria")} role="group">
                            {recentFolders.slice(0, 4).map((path) => (
                                <button
                                    key={path}
                                    onClick={() => onOpenRecentFolder(path)}
                                    title={path}
                                    className="btn-press flex items-center gap-1 max-w-[180px] px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                                >
                                    <span className="material-symbols-outlined text-[14px]" aria-hidden="true">folder</span>
                                    <span className="truncate">{path.replace(/[/\\]+$/, "").split(/[/\\]/).pop()}</span>
                                </button>
                            ))}
                        </div>
                    )}

                    {recents.length > 0 && onOpenRecent && (
                        <div className="w-full mt-4 text-left">
                            <div className="flex items-center justify-between mb-2 px-1">
                                <div className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">
                                    {t("welcome.recent")}
                                </div>
                                <button
                                    onClick={handleClearAll}
                                    aria-label={t("welcome.clearAllAria")}
                                    title={t("welcome.clearAllTitle")}
                                    className="text-[10px] uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--danger)] transition-colors px-1.5 py-0.5 rounded"
                                >
                                    {t("welcome.clearAll")}
                                </button>
                            </div>
                            <ul className="flex flex-col">
                                {recents.map((f) => {
                                    const isMissing = missing.has(f.path);
                                    return (
                                    <li
                                        key={f.path}
                                        className="group relative"
                                        onContextMenu={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            openRecentMenu(f.path, e.clientX, e.clientY);
                                        }}
                                        onPointerDown={(e) => onRecentPointerDown(e, f.path)}
                                        onPointerMove={onRecentPointerMove}
                                        onPointerUp={clearLongPress}
                                        onPointerCancel={clearLongPress}
                                    >
                                        {/* Two siblings instead of nested buttons:
                                            the previous form had a `<span
                                            role="button">` inside a `<button>`,
                                            which is invalid HTML — depending on
                                            browser, the click could bubble to
                                            the outer button and re-open the file
                                            right after the user removed it. */}
                                        <button
                                            onClick={() => {
                                                // Swallow the tap that follows a fired long-press.
                                                if (suppressClickRef.current) {
                                                    suppressClickRef.current = false;
                                                    return;
                                                }
                                                if (!isMissing) onOpenRecent(f.path);
                                            }}
                                            disabled={isMissing}
                                            className={`btn-press w-full flex items-center gap-3 px-3 pr-9 py-2 rounded-[var(--radius-md)] transition-colors text-left ${isMissing ? "opacity-50 cursor-not-allowed" : "hover:bg-[var(--bg-hover)] group-hover:bg-[var(--bg-hover)]"}`}
                                            title={isMissing ? t("welcome.missingTitle", { path: f.path }) : f.path}
                                        >
                                            <span className={`material-symbols-outlined text-[18px] shrink-0 ${f.pinned ? "text-[var(--accent-ink)]" : "text-[var(--text-secondary)]"}`} aria-hidden="true">
                                                {isMissing ? "broken_image" : f.pinned ? "push_pin" : "description"}
                                            </span>
                                            <div className="flex-1 min-w-0">
                                                <div className={`text-sm truncate ${isMissing ? "line-through text-[var(--text-muted)]" : "text-[var(--text-primary)]"}`}>{f.name}</div>
                                                <div className="text-[11px] text-[var(--text-muted)] truncate">{parentFolderOf(f.path)}</div>
                                            </div>
                                            <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">{isMissing ? t("welcome.missing") : formatRelative(f.openedAt, t, locale)}</span>
                                        </button>
                                        <button
                                            type="button"
                                            aria-label={t("welcome.removeRecentAria", { name: f.name })}
                                            title={t("welcome.removeRecentTitle")}
                                            onClick={(e) => {
                                                // Swallow the tap that follows a fired long-press.
                                                if (suppressClickRef.current) {
                                                    suppressClickRef.current = false;
                                                    return;
                                                }
                                                handleRemoveRecent(e, f.path);
                                            }}
                                            // CHROME-03: a real button under the pointer
                                            // (tinted hover, press-in), not a static glyph.
                                            className={`chrome-btn chrome-btn-remove absolute right-1.5 top-1/2 -translate-y-1/2 focus-visible:opacity-100 w-7 h-7 flex items-center justify-center ${
                                                // A hover-only remove is unreachable on touch.
                                                IS_MOBILE ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                                            }`}
                                        >
                                            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">close</span>
                                        </button>
                                    </li>
                                    );
                                })}
                            </ul>
                        </div>
                    )}
                </div>
            </main>
            {recentMenu && (() => {
                const f = recents.find((r) => r.path === recentMenu.path);
                if (!f) return null;
                const isPinned = f.pinned === true;
                return (
                    <TabContextMenu
                        x={recentMenu.x}
                        y={recentMenu.y}
                        onClose={() => setRecentMenu(null)}
                        actions={[
                            {
                                label: isPinned ? t("welcome.unpin") : t("welcome.pin"),
                                icon: "push_pin",
                                onClick: () => {
                                    const list = isPinned ? unpinRecentFile(f.path) : pinRecentFile(f.path);
                                    setRecents(list);
                                },
                            },
                        ]}
                    />
                );
            })()}
        </>
    );
}
