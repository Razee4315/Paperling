import { CloseIcon } from "./CloseIcon";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { IS_MOBILE, IS_TOUCH } from "../utils/platform";
import { useShortcutLabel } from "../hooks/useGlobalShortcuts";
import { useI18n } from "../i18n";

export interface TabBarItem {
    id: string;
    /** Original file name. Use label for everything presented to the user. */
    name: string;
    /** Display label; may be disambiguated with a folder suffix (TABS-09). */
    label: string;
    dirty: boolean;
}

interface TabBarProps {
    tabs: TabBarItem[];
    activeId: string | null;
    /** The tab waiting for a Save, Discard or Cancel decision. */
    closingId?: string;
    /** Tab owning the open context menu, if any. */
    menuId?: string;
    onSelect: (id: string) => void;
    onPointerFocus?: () => void;
    onClose: (id: string) => void;
    onNewTab: () => void;
    /** Drag-reorder: move the tab at fromIndex to toIndex. TABS-10. */
    onReorder?: (fromIndex: number, toIndex: number) => void;
    /** Right-click (or long-press) context menu on a tab. TABS-12. */
    onContextMenu?: (id: string, x: number, y: number) => void;
}

// Long-press guards (the lessons-doc pair): cancel past ~10px of movement or
// every flick down the strip opens the menu, and the click that follows a
// fired long-press is swallowed or the tab would BOTH open its menu and
// activate.
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;
// Mouse travel before a press on a tab becomes a reorder drag, so an ordinary
// click with a slight wobble still just selects the tab. TABS-24.
const DRAG_START_PX = 5;

/**
 * Horizontal offset for a tab that isn't being dragged: tabs between the
 * drag's origin and its current slot slide one dragged-tab width toward the
 * origin, opening a gap where the tab will land, like a browser tab strip.
 * TABS-24.
 */
export function tabShiftFor(index: number, from: number, over: number, width: number): number {
    if (from < over && index > from && index <= over) return -width;
    if (from > over && index >= over && index < from) return width;
    return 0;
}

/**
 * Index of the tab under clientX, from the tabs' left/right edges in strip
 * order. Past either end it clamps to the first or last tab. TABS-24.
 */
export function tabIndexAtX(rects: ReadonlyArray<{ left: number; right: number }>, x: number): number {
    if (rects.length === 0) return -1;
    for (let i = 0; i < rects.length; i++) {
        if (x < rects[i].right) return i;
    }
    return rects.length - 1;
}

// A wide tab's centre cannot reach the first slot when its neighbour
// is half as wide. Instead, slide each neighbour aside when the leading
// edge of the dragged tab crosses that neighbour's midpoint.
function dragSlot(rects: ReadonlyArray<{ left: number; right: number }>, from: number, dx: number): number {
    if (!dx) return from;
    const x = (dx < 0 ? rects[from].left : rects[from].right) + dx;
    const slot = tabIndexAtX(rects, x);
    const mid = (rects[slot].left + rects[slot].right) / 2;
    if (dx < 0) return Math.min(from, x <= mid ? slot : slot + 1);
    return Math.max(from, x >= mid ? slot : slot - 1);
}

function TabBarImpl({ tabs, activeId, closingId, menuId, onSelect, onPointerFocus, onClose, onNewTab, onReorder, onContextMenu }: TabBarProps) {
    const { t } = useI18n();
    const touchTabs = IS_MOBILE || IS_TOUCH;
    const keyHint = useId();
    const previousActive = useRef(activeId);
    const newTabShortcut = useShortcutLabel("newFile");
    const listRef = useRef<HTMLDivElement>(null);
    const tabRefs = useRef<Map<string, HTMLDivElement>>(new Map());
    const tabRefCallbacks = useRef<Map<string, (el: HTMLDivElement | null) => void>>(new Map());
    const getTabRef = useCallback((id: string) => {
        let cb = tabRefCallbacks.current.get(id);
        if (!cb) {
            cb = (el: HTMLDivElement | null) => {
                if (el) tabRefs.current.set(id, el);
                else {
                    tabRefs.current.delete(id);
                    tabRefCallbacks.current.delete(id);
                }
            };
            tabRefCallbacks.current.set(id, cb);
        }
        return cb;
    }, []);
    const [dragIndex, setDragIndex] = useState<number | null>(null);
    const [overIndex, setOverIndex] = useState<number | null>(null);
    // True for the frame after a drop, so tabs snap into their new DOM order
    // instead of animating out of their old shifted positions.
    const [settling, setSettling] = useState(false);
    const longPressRef = useRef<{ id: string; timer: number; x: number; y: number } | null>(null);
    // TABS-31. A WebView may send both a native contextmenu and a
    // delayed compatibility click after pointerup, in either order.
    // A new press ends this guard. Keyboard activation stays available.
    const heldTab = useRef<string | null>(null);
    // TABS-32. Android can deliver its native menu after pointerup
    // even when the local timer never fired. Retain a completed tap
    // until its click or the next press, without keeping a timer alive.
    const releasedTouch = useRef<string | null>(null);
    const focusedTab = useRef<string | null>(null);
    const returnFocus = useRef<{ id: string; active: string | null; trigger: HTMLElement } | null>(null);
    // A cancelled reorder may still send its release click to the dragged tab.
    const suppressClickRef = useRef<string | null>(null);
    const releaseTimer = useRef<number | undefined>(undefined);
    const settlingFrame = useRef(0);
    const suppressRelease = useCallback((id: string) => {
        suppressClickRef.current = id;
        window.clearTimeout(releaseTimer.current);
        releaseTimer.current = window.setTimeout(() => { suppressClickRef.current = null; }, 400);
    }, []);
    // Desktop reorder drag. Tracked with pointer events, not HTML5
    // drag-and-drop: Tauri's native file-drop handler (dragDropEnabled, which
    // opening a dropped .md depends on) swallows in-page drag events in the
    // macOS webview, so `draggable` tabs never moved there. TABS-24.
    // `rects` is the strip's layout at drag start: once tabs are transformed,
    // live bounding rects would chase their own animation.
    // `dx` is applied directly to the dragged DOM element in rAF so continuous
    // pointer movement does not re-render React on every pixel.
    const mouseDragRef = useRef<{
        pointerId: number;
        id: string;
        from: number;
        order: string[];
        x: number;
        dx: number;
        raf: number;
        el: HTMLDivElement | null;
        started: boolean;
        over: number;
        rects: { left: number; right: number }[];
    } | null>(null);

    const cancelDrag = useCallback(() => {
        const drag = mouseDragRef.current;
        mouseDragRef.current = null;
        if (drag?.raf) window.cancelAnimationFrame(drag.raf);
        if (drag?.el) drag.el.style.transform = "";
    }, []);
    useEffect(() => {
        const cancel = () => {
            if (longPressRef.current) window.clearTimeout(longPressRef.current.timer);
            longPressRef.current = null;
            cancelDrag();
        };
        const blur = () => { cancel(); setDragIndex(null); setOverIndex(null); };
        window.addEventListener("blur", blur);
        return () => {
            window.removeEventListener("blur", blur);
            window.cancelAnimationFrame(settlingFrame.current);
            window.clearTimeout(releaseTimer.current);
            cancel();
        };
    }, [cancelDrag]);

    useLayoutEffect(() => {
        // An async open/close or another reorder can redirect a drop even
        // if the dragged tab itself stayed at the same source index.
        const drag = mouseDragRef.current;
        if (drag && (tabs.length !== drag.order.length || drag.order.some((id, index) => tabs[index].id !== id))) {
            if (drag.started) suppressRelease(drag.id);
            cancelDrag();
            setDragIndex(null);
            setOverIndex(null);
        }
        if (longPressRef.current && !tabRefs.current.has(longPressRef.current.id)) {
            window.clearTimeout(longPressRef.current.timer);
            longPressRef.current = null;
        }
        // TABS-27. Both the context menu and a dirty-close prompt move
        // focus away from the tab. Their traps can restore a surviving
        // trigger, but cannot choose its successor after Close removes it.
        // Carry the same origin across menu → prompt. A Ctrl+W from the
        // editor or a mobile top-bar action must never focus the strip.
        const selectionChanged = previousActive.current !== activeId;
        previousActive.current = activeId;
        const owner = closingId ?? menuId;
        if (owner) {
            if (returnFocus.current?.id !== owner) {
                const trigger = document.activeElement;
                returnFocus.current = trigger instanceof HTMLElement && tabRefs.current.get(owner)?.contains(trigger)
                    ? { id: owner, active: activeId, trigger } : null;
            }
            return;
        }
        // Ctrl+Tab can switch files while the old Close button still
        // has focus. Enter must not close the now-inactive document.
        if (selectionChanged && activeId && focusedTab.current !== activeId &&
            listRef.current?.contains(document.activeElement)) {
            tabRefs.current.get(activeId)?.querySelector<HTMLElement>("[data-tab-select]")?.focus();
        }
        const origin = returnFocus.current;
        returnFocus.current = null;
        const removed = focusedTab.current && !tabRefs.current.has(focusedTab.current);
        if (removed) focusedTab.current = null;
        const stale = !!origin && origin.active !== activeId && origin.id !== activeId;
        if (document.querySelector('[aria-modal="true"]')) return;
        if (stale && activeId && document.activeElement === origin.trigger) {
            tabRefs.current.get(activeId)?.querySelector<HTMLElement>("[data-tab-select]")?.focus();
            return;
        }
        if ((!origin && !removed) || document.activeElement !== document.body) return;
        // Cancel returns to Close (or the tab itself). After confirmation
        // that control is gone, so focus the newly selected tab instead.
        if (!stale && origin?.trigger.isConnected) origin.trigger.focus();
        else if (activeId) tabRefs.current.get(activeId)?.querySelector<HTMLElement>("[data-tab-select]")?.focus();
    }, [tabs, activeId, closingId, menuId, cancelDrag, suppressRelease]);

    // Keep the active tab scrolled into view when it changes (e.g. Ctrl+Tab to a
    // tab that's currently off-screen in an overflowing bar). TABS-13.
    useEffect(() => {
        if (!activeId) return;
        const list = listRef.current;
        const reveal = () => {
            // Docking a side panel also narrows the strip. Keep the whole
            // selected tab, including its separate Close button, reachable.
            const focused = list?.contains(document.activeElement) && focusedTab.current;
            tabRefs.current.get(focused || activeId)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        };
        reveal();
        if (!list || typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(reveal);
        observer.observe(list);
        return () => observer.disconnect();
    }, [activeId, tabs.length]);

    // Vertical wheel scrolls the bar horizontally, like a browser tab strip.
    const onWheel = (e: React.WheelEvent) => {
        const el = listRef.current;
        if (!el || e.ctrlKey || e.metaKey || e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        el.scrollLeft += e.deltaY;
    };

    const clearLongPress = () => {
        if (longPressRef.current) {
            window.clearTimeout(longPressRef.current.timer);
            longPressRef.current = null;
        }
    };

    // Touch-only: a held tab opens the same context menu a right-click does on
    // desktop. HTML5 drag-and-drop never fires on touch, so this is the phone's
    // route to the reorder actions ("Move left/right" in the menu).
    const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>, id: string, index: number) => {
        clearLongPress();
        heldTab.current = null;
        releasedTouch.current = null;
        suppressClickRef.current = null;
        window.clearTimeout(releaseTimer.current);
        if (e.pointerType !== "touch") {
            if (e.button !== 0 || !onReorder) return;
            // Capture on press so a quick move off the tab cannot leave a stale drag.
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch { return; }
            mouseDragRef.current = {
                pointerId: e.pointerId,
                id,
                from: index,
                order: tabs.map((tab) => tab.id),
                x: e.clientX,
                dx: 0,
                raf: 0,
                el: null,
                started: false,
                over: index,
                rects: [],
            };
            return;
        }
        if (!onContextMenu) return;
        const trigger = e.currentTarget;
        const startX = e.clientX;
        const startY = e.clientY;
        const state = { id, timer: 0, x: startX, y: startY };
        state.timer = window.setTimeout(() => {
            if (longPressRef.current !== state || !tabRefs.current.has(id)) return;
            longPressRef.current = null;
            heldTab.current = id;
            trigger.focus({ preventScroll: true });
            onContextMenu(id, startX, startY);
        }, LONG_PRESS_MS);
        longPressRef.current = state;
    };
    const onPointerMove = (e: React.PointerEvent) => {
        const drag = mouseDragRef.current;
        if (drag && drag.pointerId === e.pointerId) {
            if (tabs[drag.from]?.id !== drag.id) { endMouseDrag(e, false); return; }
            if (!drag.started) {
                if (Math.abs(e.clientX - drag.x) < DRAG_START_PX) return;
                drag.started = true;
                drag.el = tabRefs.current.get(drag.id) ?? e.currentTarget.closest<HTMLDivElement>("[data-tab-id]");
                drag.rects = tabs.map((t) => {
                    const r = tabRefs.current.get(t.id)?.getBoundingClientRect();
                    return { left: r?.left ?? 0, right: r?.right ?? 0 };
                });
                setDragIndex(drag.from);
                setOverIndex(drag.from);
            }
            const { rects, from } = drag;
            const origin = rects[from];
            // The tab follows the pointer but stays within the strip.
            const dx = Math.min(
                Math.max(e.clientX - drag.x, rects[0].left - origin.left),
                rects[rects.length - 1].right - origin.right,
            );
            drag.dx = dx;
            if (!drag.raf) {
                drag.raf = window.requestAnimationFrame(() => {
                    drag.raf = 0;
                    if (mouseDragRef.current === drag && drag.el) {
                        drag.el.style.transform = drag.dx ? `translateX(${drag.dx}px)` : "";
                    }
                });
            }
            const over = dragSlot(rects, from, dx);
            if (over !== drag.over) {
                drag.over = over;
                setOverIndex(over);
            }
            return;
        }
        const st = longPressRef.current;
        if (!st) return;
        if (Math.abs(e.clientX - st.x) > LONG_PRESS_MOVE_PX || Math.abs(e.clientY - st.y) > LONG_PRESS_MOVE_PX) {
            clearLongPress();
        }
    };

    const endMouseDrag = (e: React.PointerEvent, commit: boolean) => {
        const drag = mouseDragRef.current;
        if (!drag || drag.pointerId !== e.pointerId) return;
        mouseDragRef.current = null;
        if (drag.raf) {
            window.cancelAnimationFrame(drag.raf);
            drag.raf = 0;
        }
        if (drag.el) drag.el.style.transform = "";
        if (!drag.started) return;
        if (commit) suppressRelease(drag.id);
        if (commit && tabs[drag.from]?.id === drag.id && tabs[drag.over] && drag.over !== drag.from) {
            onReorder?.(drag.from, drag.over);
        }
        setDragIndex(null);
        setOverIndex(null);
        setSettling(true);
        window.cancelAnimationFrame(settlingFrame.current);
        settlingFrame.current = window.requestAnimationFrame(() => setSettling(false));
    };

    // Roving keyboard focus across the open documents. TABS-14.
    const onKeyDown = (e: React.KeyboardEvent, index: number) => {
        if (e.defaultPrevented) return;
        const activate = e.key === "Enter" || e.key === " ";
        if (e.nativeEvent.isComposing || e.keyCode === 229) {
            if (activate) e.preventDefault();
            return;
        }
        if (e.ctrlKey || e.altKey || e.metaKey || (e.shiftKey && e.key !== "F10")) return;
        if (onContextMenu && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
            e.preventDefault();
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            onContextMenu(tabs[index].id, rect.left, rect.bottom);
            return;
        }
        const focusAndSelect = (i: number) => {
            const t = tabs[i];
            if (!t) return;
            onSelect(t.id);
            tabRefs.current.get(t.id)?.querySelector<HTMLElement>("[data-tab-select]")?.focus();
        };
        if (e.key === "ArrowRight") {
            e.preventDefault();
            focusAndSelect((index + 1) % tabs.length);
        } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            focusAndSelect((index - 1 + tabs.length) % tabs.length);
        } else if (e.key === "Home") {
            e.preventDefault();
            focusAndSelect(0);
        } else if (e.key === "End") {
            e.preventDefault();
            focusAndSelect(tabs.length - 1);
        } else if (activate) {
            e.preventDefault();
            onSelect(tabs[index].id);
        } else if (e.key === "Delete" || e.key === "Backspace") {
            e.preventDefault();
            if (!e.repeat) onClose(tabs[index].id);
        }
    };

    return (
        <div className="flex min-w-0 items-stretch bg-[var(--bg-titlebar)] border-b border-[var(--border)] no-select">
            <span className="sr-only" id={keyHint}>{t("tabBar.keyboardHelp")}</span>
            <div
                ref={listRef}
                role="group"
                aria-describedby={keyHint}
                aria-label={t("tabBar.openFiles")}
                onWheel={onWheel}
                // Double-click the empty strip for a new tab, as in browsers and
                // VS Code. TABS-21.
                onDoubleClick={(e) => { if (e.target === e.currentTarget) onNewTab(); }}
                onFocusCapture={(event) => {
                    focusedTab.current = (event.target as HTMLElement).closest<HTMLElement>("[data-tab-id]")?.dataset.tabId ?? null;
                }}
                onBlurCapture={(event) => {
                    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) focusedTab.current = null;
                }}
                className={`tab-strip @container/strip min-w-0 flex-1 flex items-stretch overflow-x-auto ${touchTabs ? "h-11" : "h-9"}`}
            >
                {tabs.map((tab, index) => {
                    const isActive = tab.id === activeId;
                    const isDragged = dragIndex === index;
                    let offset = 0;
                    if (isDragged) offset = mouseDragRef.current?.dx ?? 0;
                    else if (dragIndex !== null && overIndex !== null) {
                        const r = mouseDragRef.current?.rects[dragIndex];
                        offset = tabShiftFor(index, dragIndex, overIndex, r ? r.right - r.left : 0);
                    }
                    return (
                        <div
                            key={tab.id}
                            ref={getTabRef(tab.id)}
                            role="presentation"
                            data-tab-id={tab.id}
                            className={`group/tab relative flex items-center shrink-0 min-w-[min(110px,100%)] max-w-[min(220px,100%)] border-r border-[var(--border)] ${isDragged ? "cursor-grabbing z-10 shadow-md bg-[var(--bg-primary)]" : ""} ${isActive
                                ? "bg-[var(--bg-primary)] text-[var(--text-primary)]"
                                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                            }`}
                            style={{
                                transform: offset ? `translateX(${offset}px)` : undefined,
                                // The dragged tab tracks the pointer 1:1; the others
                                // glide aside. Nothing animates on the drop frame.
                                transition: isDragged || settling
                                    ? "none"
                                    : dragIndex !== null
                                        ? "transform 150ms ease"
                                        : "background-color 150ms, color 150ms",
                            }}
                        >
                            {/* Active-tab top accent */}
                            {isActive && <span className="absolute left-0 top-0 h-[2px] w-full bg-[var(--accent)]" aria-hidden="true" />}
                            <button
                                type="button"
                                data-tab-select=""
                                aria-current={isActive ? "page" : undefined}
                                tabIndex={isActive || (!activeId && index === 0) ? 0 : -1}
                                title={tab.label}
                                aria-label={tab.dirty ? t("tabBar.unsavedName", { name: tab.label }) : tab.label}
                                aria-haspopup={onContextMenu ? "menu" : undefined}
                                aria-expanded={onContextMenu ? menuId === tab.id : undefined}
                                // Reordering on a phone goes through the long-press
                                // menu; desktop drags with pointer events (TABS-24).
                                onKeyDown={(e) => onKeyDown(e, index)}
                                onPointerDown={(e) => onPointerDown(e, tab.id, index)}
                                onPointerMove={onPointerMove}
                                onPointerUp={(e) => {
                                    endMouseDrag(e, true);
                                    if (longPressRef.current?.id === tab.id) releasedTouch.current = tab.id;
                                    clearLongPress();
                                }}
                                onLostPointerCapture={(e) => { endMouseDrag(e, false); clearLongPress(); }}
                                onPointerCancel={(e) => { endMouseDrag(e, false); clearLongPress(); }}
                                onClick={(e) => {
                                    // Leave modified activation to global shortcuts.
                                    if (!e.detail && (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey)) return;
                                    if (e.detail > 0 && heldTab.current === tab.id) return;
                                    if (e.detail > 0 && releasedTouch.current === tab.id) releasedTouch.current = null;
                                    if (e.detail > 0 && suppressClickRef.current === tab.id) {
                                        suppressClickRef.current = null;
                                        return;
                                    }
                                    onSelect(tab.id);
                                    // A mouse click on a tab means "show me this
                                    // note": focus goes to the note, as in VS Code.
                                    // It used to stay on the tab, so typing did
                                    // nothing and Backspace/Delete (the tab strip's
                                    // keyboard close keys) CLOSED the tab. Keyboard
                                    // navigation of the strip keeps focus. FOCUS-01.
                                    if (e.detail > 0) onPointerFocus?.();
                                }}
                                onMouseDown={(e) => {
                                    // A touch desktop can synthesize mousedown before
                                    // click, dismissing the menu it just opened.
                                    if (e.button === 0 && heldTab.current === tab.id) {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        return;
                                    }
                                    // Middle-click closes, like a browser.
                                    if (e.button === 1) { e.preventDefault(); onClose(tab.id); }
                                }}
                                onContextMenu={(e) => {
                                    if (!onContextMenu) return;
                                    e.preventDefault();
                                    if (heldTab.current === tab.id) return;
                                    if (longPressRef.current?.id === tab.id || releasedTouch.current === tab.id) {
                                        clearLongPress();
                                        releasedTouch.current = null;
                                        heldTab.current = tab.id;
                                    }
                                    if (IS_MOBILE || heldTab.current === tab.id) e.currentTarget.focus({ preventScroll: true });
                                    onContextMenu(tab.id, e.clientX, e.clientY);
                                }}
                                className="self-stretch flex-auto min-w-0 flex items-center gap-1 pl-2 @[8rem]/strip:gap-2 @[8rem]/strip:pl-3 pr-1 cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)]"
                            >
                                <span className="hidden @[8rem]/strip:inline-flex shrink-0 opacity-70" aria-hidden="true">
                                    <span className="material-symbols-outlined text-[14px]">description</span>
                                </span>
                                {/* Reserve one unsaved marker on every tab. The label and
                                    close control stay put through typing, hover and save. TABS-23. */}
                                <span data-tab-dirty="" aria-hidden="true"
                                    className={`-mr-1 shrink-0 w-1.5 h-1.5 rounded-full bg-[var(--status-unsaved)] ${tab.dirty ? "" : "invisible"}`}
                                />
                                <span className="truncate text-xs">{tab.label}</span>
                            </button>
                            {/* Keep Close independently named and keyboard reachable. */}
                            <button
                                type="button"
                                data-tab-close=""
                                onClick={() => onClose(tab.id)}
                                tabIndex={isActive ? 0 : -1}
                                aria-label={t("tabBar.closeNamed", { name: tab.label })}
                                title={t("tabBar.closeNamed", { name: tab.label }) + (tab.dirty ? " · " + t("tabBar.closeDirty") : "")}
                                className={`shrink-0 flex items-center justify-center rounded text-[var(--text-muted)] ${
                                    touchTabs ? "w-11 h-11" : "w-6 h-6 mr-1"
                                }`}
                            >
                                <CloseIcon size={touchTabs ? 20 : 16}
                                    className={touchTabs || isActive ? undefined : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100"}
                                />
                            </button>
                        </div>
                    );
                })}
            </div>
            {/* New-tab button — always visible so it's clear more files can be
                opened in tabs. */}
            <button
                type="button"
                onClick={onNewTab}
                aria-label={t("tabBar.newTab")}
                title={newTabShortcut ? t("tabBar.newTabTitle", { shortcut: newTabShortcut }) : t("tabBar.newTab")}
                className={`chrome-btn shrink-0 flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors focus-visible:-outline-offset-3 ${
                    touchTabs ? "w-11" : "w-9"
                }`}
            >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">add</span>
            </button>
        </div>
    );
}

export const TabBar = memo(TabBarImpl);
