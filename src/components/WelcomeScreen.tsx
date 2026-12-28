import { CloseIcon } from "./CloseIcon";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, TauriEvent } from "@tauri-apps/api/event";
import { clearRecentFiles, getRecentFiles, getRecentFolders, subscribeRecentFolders, pinRecentFile, removeRecentFile, unpinRecentFile, type RecentFile } from "../utils/persistence";
import { IS_MOBILE, IS_TOUCH } from "../utils/platform";
import { fileErrorKind } from "../utils/fileErrors";
import { isAndroidCachePath } from "../utils/nativePicker";
import { parentLabels } from "../utils/tabsModel";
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


// A provider URI is represented by an app-private cache path. Its hash
// is no help to someone choosing a note. Number otherwise identical mirrors
// in stable order so pinning one never changes its displayed identity.
function recentDescription(file: RecentFile, recents: RecentFile[], workingCopy: string) {
    const sameName = recents.filter((other) => other.name === file.name);
    if (IS_MOBILE && isAndroidCachePath(file.path)) {
        const copies = sameName.map((item) => item.path).filter(isAndroidCachePath).sort();
        const detail = copies.length > 1 ? `${workingCopy} ${copies.indexOf(file.path) + 1}` : workingCopy;
        const title = `${file.name} · ${detail}`;
    return { detail, title, name: title, wrap: true };
  }
  const local = sameName.filter((entry) => !(IS_MOBILE && isAndroidCachePath(entry.path)));
  const detail = parentLabels(local.map(({ path }) => ({ id: path, filePath: path })), 2).get(file.path) || "/";
  return { detail, title: file.path, name: sameName.length > 1 ? file.path : file.name, wrap: local.length > 1 };
}

export function WelcomeScreen({ onOpenFile, onOpenFolder, onNewFile, onOpenSettings, onFileDrop, onOpenRecent, onOpenRecentFolder }: WelcomeScreenProps) {
    const { t, locale } = useI18n();
    const [recents, setRecents] = useState<RecentFile[]>(getRecentFiles);
    const touch = IS_TOUCH || IS_MOBILE;
    // CHROME-08. Leave room for Settings on a 320px phone. Labels can
    // wrap inside Open and New without shrinking any of the touch targets.
    const actionSize = IS_MOBILE
        ? "flex-1 min-w-11 min-h-11 justify-center px-1.5 py-1.5 [overflow-wrap:anywhere]"
        : "whitespace-nowrap h-11 px-5";
    const [recentFolders, setRecentFolders] = useState(getRecentFolders);
  const visibleFolders = recentFolders.slice(0, 4);
  const folderLabels = parentLabels(visibleFolders.map((path) => ({ id: path, filePath: path })), 1, "folder");
    // Open folder, drag and drop, and the palette can all change the
    // workspace without unmounting Welcome. No native lookup is needed.
    useEffect(() => subscribeRecentFolders(setRecentFolders), []);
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

    // PINS-03. A native contextmenu may arrive after pointerup, before
    // our hold timer fires. Refreshing the list can then put a different
    // note, Pin or Remove under the original touch. Guard the list until
    // a fresh press, without suppressing keyboard or assistive clicks.
    const longPressRef = useRef<{ timer: number; x: number; y: number; path: string } | null>(null);
    const touchRelease = useRef<"released" | "menu" | null>(null);
    const guardRecentRelease = (event: React.MouseEvent) => {
        if (event.button !== 0 || (event.type === "click" && !event.detail)) return;
        if (touchRelease.current === "menu") {
            event.preventDefault();
            event.stopPropagation();
        } else if (event.type === "click") touchRelease.current = null;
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
        };
    }, []);

    const openRecentMenu = (path: string, x: number, y: number, trigger: HTMLButtonElement, source: "pointer" | "keyboard" = "pointer") => {
        if (source === "pointer") {
            if (touchRelease.current === "menu") return;
            if (longPressRef.current?.path === path || touchRelease.current === "released") {
                clearLongPress();
                touchRelease.current = "menu";
                trigger.focus({ preventScroll: true });
            }
        }
        // Sync with storage so the menu reflects the freshest pinned state.
        const latest = getRecentFiles(recents);
        setRecents(latest);
        if (latest.some((file) => file.path === path)) {
            setRecentMenu({ path, x, y, trigger: document.activeElement === trigger ? trigger : null });
        }
    };

    const onRecentPointerDown = (e: React.PointerEvent<HTMLButtonElement>, path: string) => {
        if (e.pointerType !== "touch") return;
        const trigger = e.currentTarget;
        const startX = e.clientX;
        const startY = e.clientY;
        const state = { timer: 0, x: startX, y: startY, path };
        state.timer = window.setTimeout(() => {
            if (state !== longPressRef.current) return;
            openRecentMenu(path, startX, startY, trigger);
        }, LONG_PRESS_MS);
        longPressRef.current = state;
    };

    const onRecentPointerMove = (e: React.PointerEvent) => {
        const st = longPressRef.current;
        if (!st) return;
        if (Math.abs(e.clientX - st.x) > LONG_PRESS_MOVE_PX || Math.abs(e.clientY - st.y) > LONG_PRESS_MOVE_PX) {
            clearLongPress();
        }
    };

    // PINS-02. A slow share should hold up only its own badge. Check
    // newly opened files and the row whose menu refreshed the list,
    // reusing pending checks and leaving pin-only changes alone.
    const checks = useRef(new Map<string, { openedAt: number; pending: boolean; missing: boolean }>());
    useEffect(() => {
        const active = checks.current;
        return () => active.clear();
    }, []);
    useEffect(() => {
        const active = checks.current;
        const opened = new Map(recents.map(({ path, openedAt }) => [path, openedAt] as const));
        const mark = (path: string, absent: boolean) => setMissing((previous) => {
            const next = new Set(previous);
            if (absent) next.add(path);
            else next.delete(path);
            return next;
        });
        for (const [path, check] of active) {
            if (opened.get(path) === check.openedAt) continue;
            active.delete(path);
            if (check.missing) mark(path, false);
        }
        for (const [path, openedAt] of opened) {
            const previous = active.get(path);
            if (previous && (previous.pending || recentMenu?.path !== path)) continue;
            const request = { openedAt, pending: true, missing: previous?.missing ?? false };
            active.set(path, request);
            void (async () => {
                let absent = false;
                try { await invoke("get_file_info", { path }); }
                catch (error) { absent = fileErrorKind(errMessage(error)) === "missing"; }
                if (active.get(path) !== request) return;
                request.pending = false;
                if (request.missing !== absent) {
                    request.missing = absent;
                    mark(path, absent);
                }
            })();
        }
    }, [recents, recentMenu]);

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
        const next = file.pinned ? unpinRecentFile(file.path) : pinRecentFile(file.path);
        if (!next) return;
        recentFocus.current = trigger
            ? document.activeElement === trigger ? trigger : null
            : recentMenu?.trigger ?? null;
        setRecents(next);
    };

    const handleRemoveRecent = (e: React.MouseEvent, path: string) => {
        e.stopPropagation();
        e.preventDefault();
        const remaining = removeRecentFile(path);
        if (!remaining) return;
        const row = e.currentTarget.closest("li");
        const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
        const fallback = adjacent?.querySelector("button") ?? row?.closest("main")?.querySelector("button");
        if (document.activeElement === e.currentTarget) recentFocus.current = fallback ?? null;
        setRecents(remaining);
    };

    const handleClearAll = () => {
        if (!clearRecentFiles()) return;
        recentFocus.current = openFileRef.current;
        setConfirmClear(false);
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
    
                    <div className={IS_MOBILE
                        ? "flex w-full max-w-[22rem] items-stretch gap-2"
                        : "flex flex-wrap justify-center gap-2 items-center [@media(min-width:560px)]:-mx-12"}>
                        <button
                            ref={openFileRef}
                            onClick={onOpenFile}
                            className={`btn-press flex items-center gap-2 bg-[var(--accent)] hover:opacity-90 text-[var(--accent-text)] border border-transparent font-medium text-sm rounded-[var(--radius-md)] transition-all duration-200 ${actionSize}`}
                        >
                            <span className="material-symbols-outlined text-[20px] shrink-0" aria-hidden="true">folder_open</span>
                            <span className="min-w-0">{IS_MOBILE ? t("welcome.openMobile") : t("welcome.openDesktop")}</span>
                        </button>
                        {onNewFile && (
                            <button
                                onClick={onNewFile}
                                className={`btn-press flex items-center gap-2 bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] border border-[var(--border)] font-medium text-sm rounded-[var(--radius-md)] transition-all duration-200 ${actionSize}`}
                            >
                                <span className="material-symbols-outlined text-[20px] shrink-0" aria-hidden="true">edit_note</span>
                                <span className="min-w-0">{IS_MOBILE ? t("welcome.newMobile") : t("welcome.newDesktop")}</span>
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
                                className="btn-press flex shrink-0 items-center justify-center w-11 min-h-11 rounded-[var(--radius-md)] bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--border)] transition-all duration-200"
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
                                    : onNewFile && t("welcome.mobileHintFirst", { name: t("welcome.newMobile") })}
                            </>
                        ) : (
                            <>
                                {t("welcome.dragA")}<code className="bg-[var(--bg-secondary)] px-1.5 py-0.5 rounded text-[var(--text-secondary)] border border-[var(--border)]">.md</code>{t("welcome.dragMid1")}<kbd className="px-1 py-0.5 font-mono rounded border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)]">{formatShortcut("palette")}</kbd>{t("welcome.dragMid2")}<kbd className="px-1 py-0.5 font-mono rounded border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)]">{formatShortcut("cheatsheet")}</kbd>{t("welcome.dragAfter")}
                            </>
                        )}
                    </p>
    
                    {recentFolders.length > 0 && onOpenRecentFolder && (
                        <div className="w-full flex flex-wrap items-center justify-center gap-1.5 mt-4" aria-label={t("welcome.recentFoldersAria")} role="group">
                            {visibleFolders.map((path) => (
                                <button
                                    key={path}
                                    onClick={() => void onOpenRecentFolder(path)}
                                    title={path}
                                    aria-label={path}
                                    className={`btn-press flex items-center gap-1 max-w-[min(180px,100%)] px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] ${touch ? "min-w-11 min-h-11" : "min-h-7"}`}
                                >
                                    <span className="material-symbols-outlined text-[14px]" aria-hidden="true">folder</span>
                  <span dir="auto" className="min-w-0 text-start [overflow-wrap:anywhere]">{folderLabels.get(path) || path}</span>
                                </button>
                            ))}
                        </div>
                    )}

                    {recents.length > 0 && onOpenRecent && (
                        <div className="w-full mt-4 text-left">
                            <div className="flex items-center justify-between gap-2 mb-2 px-1 [overflow-wrap:anywhere]">
                                <div className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">
                                    {t("welcome.recent")}
                                </div>
                                <button
                                    onClick={() => setConfirmClear(true)}
                                    aria-label={t("welcome.clearAllAria")}
                                    title={t("welcome.clearAllTitle")}
                                    className={`text-xs text-[var(--text-secondary)] hover:text-[var(--danger)] transition-colors text-end px-1.5 py-0.5 rounded ${touch ? "min-h-11 min-w-11" : "min-h-8"}`}
                                >
                                    {t("welcome.clearAll")}
                                </button>
                            </div>
                            <ul className="flex flex-col"
                                onPointerDownCapture={() => { clearLongPress(); touchRelease.current = null; }}
                                onMouseDownCapture={guardRecentRelease}
                                onClickCapture={guardRecentRelease}
                            >
                                {recents.map((f) => {
                                    const isMissing = missing.has(f.path);
                                    const { detail, title, name, wrap } = recentDescription(f, recents, t("welcome.deviceCopy"));
                                    const detailLabel = (
                                        <span dir="auto" className={`block max-w-full text-start text-[11px] text-[var(--text-muted)] ${wrap ? "[overflow-wrap:anywhere]" : "truncate"}`}>{detail}</span>
                                    );
                                    const age = (
                                        <span className={`text-[11px] text-[var(--text-muted)] tabular-nums [overflow-wrap:anywhere] ${IS_MOBILE ? "max-w-full" : "max-w-[32%]"}`}>
                                            {isMissing ? t("welcome.missing") : formatRelative(f.openedAt, t, locale)}
                                        </span>
                                    );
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
                                                openRecentMenu(f.path, e.clientX, e.clientY, e.currentTarget);
                                            }}
                                            onPointerDown={(e) => onRecentPointerDown(e, f.path)}
                                            onPointerMove={onRecentPointerMove}
                                            onPointerUp={() => {
                                                if (longPressRef.current?.path === f.path) touchRelease.current = "released";
                                                clearLongPress();
                                            }}
                                            onLostPointerCapture={clearLongPress}
                                            onPointerCancel={clearLongPress}
                                            onKeyDown={(event) => {
                                                if (event.nativeEvent.isComposing || event.keyCode === 229 || (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey))) return;
                                                event.preventDefault();
                                                event.stopPropagation();
                                                const rect = event.currentTarget.getBoundingClientRect();
                                                openRecentMenu(f.path, rect.left, rect.bottom, event.currentTarget, "keyboard");
                                            }}
                                            onClick={() => onOpenRecent(f.path)}
                                            className="btn-press flex-1 min-w-0 min-h-11 flex items-center gap-2 px-2 py-2 rounded-[var(--radius-md)] transition-colors text-left"
                                            title={isMissing ? t("welcome.missingTitle", { path: title }) : title}
                                        >
                                            <span className="material-symbols-outlined text-[18px] shrink-0 text-[var(--text-secondary)]" aria-hidden="true">
                                                {isMissing ? "broken_image" : "description"}
                                            </span>
                                            <span className="flex-1 min-w-0">
                                                <span dir="auto" className={`block text-start text-sm truncate ${isMissing ? "line-through text-[var(--text-muted)]" : "text-[var(--text-primary)]"}`}>{f.name}</span>
                                                {f.pinned && <span className="sr-only">{t("welcome.pinned")}</span>}
                                                {/* On phones the timestamp can move below the location.
                                                    Keep the distinguishing copy number visible. */}
                                                {IS_MOBILE
                                                    ? <span className="flex flex-wrap justify-between gap-x-2">{detailLabel}{age}</span>
                                                    : detailLabel}
                                            </span>
                                            {!IS_MOBILE && age}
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
                                            <CloseIcon size={16} />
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
