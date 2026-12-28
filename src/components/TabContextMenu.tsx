import { CloseIcon } from "./CloseIcon";
import { useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useDropdownKeyboard } from "../hooks/useDropdownKeyboard";
import { IS_MOBILE, IS_TOUCH } from "../utils/platform";
import { dismissOnEscape } from "../utils/focusTrap";

export interface TabMenuAction {
    label: string;
    icon: string;
    onClick: () => void;
    disabled?: boolean;
    /** Renders a thin separator above this item. */
    dividerBefore?: boolean;
}

interface TabContextMenuProps {
    x: number;
    y: number;
    actions: TabMenuAction[];
    label?: string;
    onClose: () => void;
}

// TABS-30. File, tab and recent menus are portalled outside the padded
// shell. Intersect the safe layout with the visible viewport so an IME
// measured by both is reserved only once.
function positionMenu(menu: HTMLElement, x: number, y: number) {
    const viewport = window.visualViewport;
    const style = IS_MOBILE ? getComputedStyle(document.documentElement) : null;
    const inset = (name: string) => parseFloat(style?.getPropertyValue(name) ?? "") || 0;
    const vx = viewport?.offsetLeft ?? 0;
    const vy = viewport?.offsetTop ?? 0;
    const minX = Math.max(vx, inset("--safe-area-left")) + 8;
    const minY = Math.max(vy, inset("--safe-area-top")) + 8;
    const right = Math.min(vx + (viewport?.width ?? window.innerWidth),
        window.innerWidth - inset("--safe-area-right")) - 8;
    const bottom = Math.min(vy + (viewport?.height ?? window.innerHeight),
        window.innerHeight - Math.max(inset("--safe-area-bottom"), inset("--keyboard-inset"))) - 8;

    const scroll = menu.scrollTop;
    const focused = document.activeElement;
    const rect = focused instanceof HTMLElement && menu.contains(focused) ? focused.getBoundingClientRect() : null;
    const previous = menu.getBoundingClientRect();
    const width = Math.max(0, Math.min(220, right - minX));
    const left = Math.max(minX, Math.min(x, right - width));
    menu.style.left = left + "px";
    menu.style.width = width + "px";
    menu.style.maxHeight = Math.max(0, bottom - minY) + "px";
    const height = menu.offsetHeight;
    const limit = bottom - height;
    let top = Math.max(minY, Math.min(y, limit));

    // A recent note's menu can open directly under a save confirmation.
    const toast = document.querySelector("[data-toast-stack]")?.getBoundingClientRect();
    if (toast && toast.width && toast.height && left < toast.right && left + width > toast.left
        && top < toast.bottom && top + height > toast.top) {
        const above = Math.floor(toast.top - height - 8);
        const below = Math.ceil(toast.bottom + 8);
        if (below <= limit && (above < minY || below - top <= top - above)) top = below;
        else if (above >= minY) top = above;
        else {
            // Leave at least a complete touch target and the menu padding.
            const roomAbove = Math.floor(toast.top - minY - 8);
            const roomBelow = Math.floor(bottom - below);
            const room = Math.max(roomAbove, roomBelow);
            if (room >= (IS_MOBILE ? 54 : 48)) {
                menu.style.maxHeight = room + "px";
                top = roomAbove >= roomBelow ? minY : below;
            }
        }
    }
    menu.style.top = top + "px";
    menu.scrollTop = scroll;
    // Keep visible keyboard focus in reach after resize. A user who has
    // scrolled away from the first focused command keeps that scroll.
    if (rect && rect.bottom > previous.top && rect.top < previous.bottom) {
        focused?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
}

/** Tab, file and recent actions. Close on outside activation, Escape or blur. */
export function TabContextMenu({ x, y, actions, label, onClose }: TabContextMenuProps) {
    const ref = useRef<HTMLDivElement>(null);
    const surface = useRef<HTMLElement>(null);
    const onMenuKeyDown = useDropdownKeyboard(true, ref, onClose);
    const pressed = useRef<Element | null>(null);

    useEffect(() => {
        const onDown = (e: MouseEvent) => {
            if (surface.current && !surface.current.contains(e.target as Node)) onClose();
        };
        const onKey = (e: KeyboardEvent) => {
            if (dismissOnEscape(e, ref.current)) onClose();
        };
        // File and recent menus own Back before their parent sheet.
        const onBack = (event: Event) => {
            if (event.defaultPrevented) return;
            event.preventDefault();
            onClose();
        };
        window.addEventListener("paperling:overlay-back", onBack, true);
        if (!IS_MOBILE) document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey, true);
        window.addEventListener("blur", onClose);
        if (!IS_MOBILE) window.addEventListener("resize", onClose);
        return () => {
            window.removeEventListener("paperling:overlay-back", onBack, true);
            document.removeEventListener("mousedown", onDown);
            document.removeEventListener("keydown", onKey, true);
            window.removeEventListener("blur", onClose);
            window.removeEventListener("resize", onClose);
        };
    }, [onClose]);

    // Parent rerenders rebuild the actions. Keep the same position when a
    // toast times out so a command can't move away from the pointer.
    const layout = actions.map(a => (a.dividerBefore ? "|" : "") + a.label).join("\n");
    useLayoutEffect(() => {
        const menu = surface.current;
        if (!menu) return;
        const place = () => positionMenu(menu, x, y);
        place();
        if (!IS_MOBILE) return;
        // Focusing the first command can retract the keyboard. Keep the
        // menu and its focus through that resize and a change of orientation.
        const viewport = window.visualViewport;
        window.addEventListener("resize", place);
        window.addEventListener("paperling:keyboard-resize", place);
        viewport?.addEventListener?.("resize", place);
        viewport?.addEventListener?.("scroll", place);
        return () => {
            window.removeEventListener("resize", place);
            window.removeEventListener("paperling:keyboard-resize", place);
            viewport?.removeEventListener?.("resize", place);
            viewport?.removeEventListener?.("scroll", place);
        };
    }, [x, y, layout]);

    // TABS-32. Long presses on a touch desktop can deliver a click
    // directly to the command that appeared under the finger. Require
    // a press on that command, while allowing keyboard and AT clicks.
    // Desktop keeps outside clicks available to the underlying controls.
    const target = (node: EventTarget) => node instanceof Element ? node.closest('[role="menuitem"]') ?? node : null;
    const activation = {
        onPointerDownCapture(event: React.PointerEvent) { pressed.current = target(event.target); },
        onPointerCancelCapture() { pressed.current = null; },
        onClickCapture(event: React.MouseEvent) {
            const fresh = pressed.current === target(event.target);
            pressed.current = null;
            if (event.detail > 0 && !fresh) {
                event.preventDefault();
                event.stopPropagation();
            }
        },
    };

    // Portal into document.body so CSS `transform` + `overflow-hidden` on panels
    // like FileExplorer cannot create a clipping containing block for `fixed`.
    const content = (
        <section ref={surface}
            {...(!IS_MOBILE && IS_TOUCH ? activation : {})}
            aria-label={label}
            style={{ overflowY: "auto", overscrollBehavior: "contain" }}
            className="context-menu fixed z-[120] py-1 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] shadow-2xl text-sm no-select"
        >
            <div ref={ref} role="menu" aria-label={label} onKeyDown={onMenuKeyDown}>
                {actions.map((a, i) => (
                    <div key={i}>
                        {a.dividerBefore && <div className="my-1 border-t border-[var(--border)]" />}
                        <button
                            type="button"
                            role="menuitem"
                            disabled={a.disabled}
                            onClick={() => { a.onClick(); onClose(); }}
                            className="w-full flex items-center min-h-8 [@media(pointer:coarse)]:min-h-11 gap-2.5 px-3 py-1.5 text-left focus-visible:-outline-offset-3 text-[var(--text-secondary)] enabled:hover:bg-[var(--bg-hover)] enabled:hover:text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-default transition-colors"
                        >
                            {a.icon === "close" ? <CloseIcon size={16} /> :
                                <span aria-hidden="true" className="material-symbols-outlined text-[16px] shrink-0">{a.icon}</span>}
                            <span className="break-words min-w-0">{a.label}</span>
                        </button>
                    </div>
                ))}
            </div>
        </section>
    );
    if (!IS_MOBILE) return createPortal(content, document.body);

    // Wait for the completed tap on this layer. Closing on mousedown
    // could also press a Close, Open or Remove command underneath it.
    return createPortal(
        <div data-context-backdrop="" className="fixed inset-0 z-[90]"
            {...activation}
            onContextMenu={(event) => event.preventDefault()}
            onMouseDown={(event) => { if (event.target === event.currentTarget) event.preventDefault(); }}
            onClick={(event) => {
                event.stopPropagation();
                if (event.target === event.currentTarget) onClose();
            }}
        >
            {content}
        </div>,
        document.body,
    );
}
