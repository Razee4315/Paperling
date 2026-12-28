import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, TauriEvent } from "@tauri-apps/api/event";
import { clearRecentFiles, getRecentFiles, getRecentFolders, pinRecentFile, removeRecentFile, unpinRecentFile, type RecentFile } from "../utils/persistence";
import { IS_MOBILE, IS_TOUCH } from "../utils/platform";
import { fileErrorKind } from "../utils/fileErrors";
import { isAndroidCachePath } from "../utils/nativePicker";
import { errMessage } from "../utils/errors";
import { Modal } from "./Modal";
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
    onOpenRecentFolder?: (path: string) => void | Promise<void>;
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

// A provider URI is represented by an app-private cache path. Its hash
// is no help to someone choosing a note. Number otherwise identical mirrors
// in stable order so pinning one never changes its displayed identity.
function recentDescription(file: RecentFile, recents: RecentFile[], workingCopy: string) {
    const sameName = recents.filter((other) => other.name === file.name);
    if (IS_MOBILE && isAndroidCachePath(file.path)) {
        const copies = sameName.map((item) => item.path).filter(isAndroidCachePath).sort();
        const detail = copies.length > 1 ? `${workingCopy} ${copies.indexOf(file.path) + 1}` : workingCopy;
        const title = `${file.name} · ${detail}`;
        return { detail, title, name: title };
    }
    return { detail: parentFolderOf(file.path), title: file.path, name: sameName.length > 1 ? file.path : file.name };
}

export function WelcomeScreen({ onOpenFile, onOpenFolder, onNewFile, onOpenSettings, onFileDrop, onOpenRecent, onOpenRecentFolder }: WelcomeScreenProps) {
    const { t, locale } = useI18n();
    const [recents, setRecents] = useState<RecentFile[]>(getRecentFiles);
    const touch = IS_TOUCH || IS_MOBILE;
    const [recentFolders, setRecentFolders] = useState(getRecentFolders);
    const [missing, setMissing] = useState<Set<string>>(new Set());
    const [confirmClear, setConfirmClear] = useState(false);
    const openFileRef = useRef<HTMLButtonElement>(null);
    const recentFocus = useRef<HTMLButtonElement | null>(null);
    // A pin can move a focused row out of view or detach it. Clear removes
    // the modal's trigger altogether. Restore after the list has settled
    // and the modal/menu has released its focus trap.
    useEffect(() => {
        const target = recentFocus.current;
        recentFocus.current = null;
        if (!target?.isConnected || (document.activeElement !== document.body && document.activeElement !== target)) return;
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [recents]);
    // Highlight while a markdown file is dragged over the welcome screen so
    // the user gets immediate visual confirmation that the drop will be
    // handled. Reset on drop / dragleave.
    const [isDragging, setIsDragging] = useState(false);
    // Right-click / long-press context menu for a recent file row (pin/unpin).
    const [recentMenu, setRecentMenu] = useState<{
        path: string; x: number; y: number; trigger: HTMLButtonElement | null;
    } | null>(null);
    useEffect(() => {
        if (!confirmClear && !recentMenu) return;
        const dismiss = (event: Event) => {
            if (event.defaultPrevented) return;
            event.preventDefault();
            if (confirmClear) setConfirmClear(false);
            else setRecentMenu(null);
        };
        window.addEventListener("paperling:overlay-back", dismiss);
        return () => window.removeEventListener("paperling:overlay-back", dismiss);
    }, [confirmClear, recentMenu]);

    // Touch long-press -> same context menu a right-click opens on desktop.
    // HTML5 drag events never fire for the menu on a phone, so track the hold
    // manually and suppress the tap that follows it (like TabBar does).
    const longPressRef = useRef<{ timer: number; x: number; y: number; path: string; fired: boolean } | null>(null);
    const suppressClickRef = useRef<string | null>(null);
    const releaseTimer = useRef<number | undefined>(undefined);
    const suppressRelease = (path: string) => {
        suppressClickRef.current = path;
        window.clearTimeout(releaseTimer.current);
        releaseTimer.current = window.setTimeout(() => { suppressClickRef.current = null; }, 400);
    };
    const LONG_PRESS_MS = 500;
    const LONG_PRESS_MOVE_PX = 10;

    const clearLongPress = () => {
        if (longPressRef.current) {
            window.clearTimeout(longPressRef.current.timer);
            longPressRef.current = null;
        }
    };

    useEffect(() => {
        window.addEventListener("blur", clearLongPress);
        return () => {
            window.removeEventListener("blur", clearLongPress);
            clearLongPress();
            window.clearTimeout(releaseTimer.current);
        };
    }, []);

    const openRecentMenu = (path: string, x: number, y: number, trigger: HTMLButtonElement) => {
        // Sync with storage so the menu reflects the freshest pinned state.
        setRecents(getRecentFiles());
        setRecentMenu({ path, x, y, trigger: document.activeElement === trigger ? trigger : null });
    };

    const onRecentPointerDown = (e: React.PointerEvent<HTMLButtonElement>, path: string) => {
        clearLongPress();
        window.clearTimeout(releaseTimer.current);
        suppressClickRef.current = null;
        if (e.pointerType !== "touch") return;
        const trigger = e.currentTarget;
        const startX = e.clientX;
        const startY = e.clientY;
        const state = { timer: 0, x: startX, y: startY, path, fired: false };
        state.timer = window.setTimeout(() => {
            if (state !== longPressRef.current) return;
            state.fired = true;
            suppressRelease(path);
            openRecentMenu(path, startX, startY, trigger);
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
        // Existence checks are advisory. A removable drive, a share or a
        // permission prompt can become available without a remount.
        let cancelled = false;
        Promise.all(
            recents.map(async (f) => {
                try {
                    await invoke("get_file_info", { path: f.path });
                    return null;
                } catch (error) {
                    return fileErrorKind(errMessage(error)) === "missing" ? f.path : null;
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
        const unlistens: Array<() => void> = [];
        for (const event of [TauriEvent.DRAG_ENTER, TauriEvent.DRAG_LEAVE, TauriEvent.DRAG_DROP]) {
            // Each subscription owns its cleanup even when another fails.
            listen(event, () => { if (mounted) setIsDragging(event === TauriEvent.DRAG_ENTER); })
                .then((stop) => { if (mounted) unlistens.push(stop); else stop(); })
                .catch(() => { /* HTML5 fallback in a browser. */ });
        }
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

    const togglePin = (file: RecentFile, trigger?: HTMLButtonElement) => {
        recentFocus.current = trigger
            ? document.activeElement === trigger ? trigger : null
            : recentMenu?.trigger ?? null;
        setRecents(file.pinned ? unpinRecentFile(file.path) : pinRecentFile(file.path));
    };

    const handleRemoveRecent = (e: React.MouseEvent, path: string) => {
        e.stopPropagation();
        e.preventDefault();
        const row = e.currentTarget.closest("li");
        const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
        const fallback = adjacent?.querySelector("button") ?? row?.closest("main")?.querySelector("button");
        if (document.activeElement === e.currentTarget) recentFocus.current = fallback ?? null;
        setRecents(removeRecentFile(path));
    };

    const handleClearAll = () => {
        recentFocus.current = openFileRef.current;
        setConfirmClear(false);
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
                            ref={openFileRef}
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
                                title={t("welcome.settings")}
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
                                    onClick={async () => {
                                        await onOpenRecentFolder(path);
                                        setRecentFolders(getRecentFolders());
                                    }}
                                    title={path}
                                    aria-label={path}
                                    className={`btn-press flex items-center gap-1 max-w-[min(180px,100%)] px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] ${touch ? "min-w-11 min-h-11" : "min-h-7"}`}
                                >
                                    <span className="material-symbols-outlined text-[14px]" aria-hidden="true">folder</span>
                                    <span className="truncate">{path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || path}</span>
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
                                    onClick={() => setConfirmClear(true)}
                                    aria-label={t("welcome.clearAllAria")}
                                    title={t("welcome.clearAllTitle")}
                                    className={`text-xs text-[var(--text-secondary)] hover:text-[var(--danger)] transition-colors px-1.5 py-0.5 rounded ${touch ? "min-h-11" : "min-h-8"}`}
                                >
                                    {t("welcome.clearAll")}
                                </button>
                            </div>
                            <ul className="flex flex-col">
                                {recents.map((f) => {
                                    const isMissing = missing.has(f.path);
                                    const { detail, title, name } = recentDescription(f, recents, t("welcome.deviceCopy"));
                                    return (
                                    <li key={f.path} className="group flex min-w-0 items-center rounded-[var(--radius-md)] hover:bg-[var(--bg-hover)]">
                                        {/* Only the note responds to a hold. A press on Pin or
                                            Remove must never also open the context menu. */}
                                        <button
                                            aria-keyshortcuts="Shift+F10"
                                            aria-haspopup="menu"
                                            aria-expanded={recentMenu?.path === f.path}
                                            onContextMenu={(e) => {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                if (longPressRef.current?.fired) return;
                                                if (longPressRef.current) {
                                                    window.clearTimeout(longPressRef.current.timer);
                                                    longPressRef.current.fired = true;
                                                    suppressRelease(f.path);
                                                }
                                                openRecentMenu(f.path, e.clientX, e.clientY, e.currentTarget);
                                            }}
                                            onPointerDown={(e) => onRecentPointerDown(e, f.path)}
                                            onPointerMove={onRecentPointerMove}
                                            onPointerUp={() => {
                                                if (longPressRef.current?.fired) suppressRelease(f.path);
                                                clearLongPress();
                                            }}
                                            onLostPointerCapture={clearLongPress}
                                            onPointerCancel={clearLongPress}
                                            onKeyDown={(event) => {
                                                if (event.nativeEvent.isComposing || event.keyCode === 229 || (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey))) return;
                                                event.preventDefault();
                                                event.stopPropagation();
                                                const rect = event.currentTarget.getBoundingClientRect();
                                                openRecentMenu(f.path, rect.left, rect.bottom, event.currentTarget);
                                            }}
                                            onClick={() => {
                                                // Swallow the tap that follows a fired long-press.
                                                if (suppressClickRef.current === f.path) {
                                                    suppressClickRef.current = null;
                                                    return;
                                                }
                                                onOpenRecent(f.path);
                                            }}
                                            className="btn-press flex-1 min-w-0 min-h-11 flex items-center gap-2 px-2 py-2 rounded-[var(--radius-md)] transition-colors text-left"
                                            title={isMissing ? t("welcome.missingTitle", { path: title }) : title}
                                        >
                                            <span className="material-symbols-outlined text-[18px] shrink-0 text-[var(--text-secondary)]" aria-hidden="true">
                                                {isMissing ? "broken_image" : "description"}
                                            </span>
                                            <span className="flex-1 min-w-0">
                                                <span className={`block text-sm truncate ${isMissing ? "line-through text-[var(--text-muted)]" : "text-[var(--text-primary)]"}`}>{f.name}</span>
                                                {f.pinned && <span className="sr-only">{t("welcome.pinned")}</span>}
                                                <span className="block text-[11px] text-[var(--text-muted)] truncate">{detail}</span>
                                            </span>
                                            <span className="text-[11px] text-[var(--text-muted)] tabular-nums max-w-[32%] [overflow-wrap:anywhere]">
                                                {isMissing ? t("welcome.missing") : formatRelative(f.openedAt, t, locale)}
                                            </span>
                                        </button>
                                        <button
                                            type="button"
                                            aria-label={t("welcome.pinRecentAria", { name })}
                                            aria-pressed={!!f.pinned}
                                            title={f.pinned ? t("welcome.unpin") : t("welcome.pin")}
                                            onClick={(e) => togglePin(f, e.currentTarget)}
                                            className={`chrome-btn shrink-0 flex items-center justify-center focus-visible:-outline-offset-3 ${touch ? "w-11 h-11" : "w-7 h-7"} ${f.pinned ? "chrome-btn-on !text-[var(--accent-ink)]" : ""}`}
                                        >
                                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">push_pin</span>
                                        </button>
                                        <button
                                            type="button"
                                            aria-label={t("welcome.removeRecentAria", { name })}
                                            title={t("welcome.removeRecentTitle")}
                                            onClick={(e) => handleRemoveRecent(e, f.path)}
                                            className={`chrome-btn chrome-btn-remove flex shrink-0 items-center justify-center focus-visible:-outline-offset-3 ${
                                                touch ? "w-11 h-11" : "w-7 h-7 mx-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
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
            <Modal isOpen={confirmClear} onClose={() => setConfirmClear(false)} initialFocusRef="panel"
                labelledBy="clear-files-title" describedBy="clear-files-scope" panelClassName="w-[min(380px,92vw)] p-5">
                <h2 id="clear-files-title" className="font-semibold text-[var(--text-primary)]">{t("welcome.clearAll")}</h2>
                <p id="clear-files-scope" className="my-4 text-sm text-[var(--text-secondary)]">{t("welcome.clearAllTitle")}</p>
                <div className="flex flex-wrap justify-end gap-2 text-sm">
                    <button className={`px-3 rounded hover:bg-[var(--bg-hover)] ${touch ? "min-h-11" : "min-h-10"}`} onClick={() => setConfirmClear(false)}>{t("common.cancel")}</button>
                    <button className={`px-3 rounded font-medium text-[var(--danger)] hover:bg-[var(--bg-hover)] ${touch ? "min-h-11" : "min-h-10"}`} onClick={handleClearAll}>{t("welcome.clearAll")}</button>
                </div>
            </Modal>
            {recentMenu && (() => {
                const f = recents.find((r) => r.path === recentMenu.path);
                if (!f) return null;
                const isPinned = f.pinned === true;
                return (
                    <TabContextMenu
                        label={t("explorer.moreActions", { name: f.name })}
                        x={recentMenu.x}
                        y={recentMenu.y}
                        onClose={() => setRecentMenu(null)}
                        actions={[
                            {
                                label: isPinned ? t("welcome.unpin") : t("welcome.pin"),
                                icon: "push_pin",
                                onClick: () => togglePin(f),
                            },
                        ]}
                    />
                );
            })()}
        </>
    );
}
