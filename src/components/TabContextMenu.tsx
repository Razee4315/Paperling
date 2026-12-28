import { useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useDropdownKeyboard } from "../hooks/useDropdownKeyboard";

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

/**
 * Small floating menu for a tab's right-click actions (close variants, copy
 * path, reveal). Closes on outside click, Escape, scroll, or blur. TABS-12.
 */
export function TabContextMenu({ x, y, actions, label, onClose }: TabContextMenuProps) {
    const ref = useRef<HTMLDivElement>(null);
    const surface = useRef<HTMLElement>(null);
    const onMenuKeyDown = useDropdownKeyboard(true, ref, onClose);

    useEffect(() => {
        const onDown = (e: MouseEvent) => {
            if (surface.current && !surface.current.contains(e.target as Node)) onClose();
        };
        const onKey = (e: KeyboardEvent) => {
            if (!e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
            }
        };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey, true);
        window.addEventListener("blur", onClose);
        window.addEventListener("resize", onClose);
        return () => {
            document.removeEventListener("mousedown", onDown);
            document.removeEventListener("keydown", onKey, true);
            window.removeEventListener("blur", onClose);
            window.removeEventListener("resize", onClose);
        };
    }, [onClose]);

    // Measure the actual size, including translated text, touch targets and
    // separators. A guessed row count clipped the final commands in landscape.
    const width = Math.max(0, Math.min(220, window.innerWidth - 16));
    const left = Math.max(8, Math.min(x, window.innerWidth - width - 8));
    useLayoutEffect(() => {
        const menu = surface.current;
        if (!menu) return;
        const available = window.visualViewport?.height ?? window.innerHeight;
        menu.style.maxHeight = Math.max(0, available - 16) + "px";
        menu.style.top = Math.max(8, Math.min(y, available - menu.offsetHeight - 8)) + "px";
    }, [y, actions]);

    // Portal into document.body so CSS `transform` + `overflow-hidden` on panels
    // like FileExplorer cannot create a clipping containing block for `fixed`.
    return createPortal(
        <section ref={surface}
            aria-label={label}
            style={{ left, top: 8, width, overflowY: "auto", overscrollBehavior: "contain" }}
            className="context-menu fixed z-[120] py-1 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] shadow-2xl text-sm no-select"
        >
            <div ref={ref} role="menu" aria-label={label} onKeyDown={onMenuKeyDown}>
                {actions.map((a, i) => (
                    <div key={i}>
                        {a.dividerBefore && <div className="my-1 border-t border-[var(--border)]" />}
                        <button
                            role="menuitem"
                            disabled={a.disabled}
                            onClick={() => { a.onClick(); onClose(); }}
                            className="w-full flex items-center min-h-8 [@media(pointer:coarse)]:min-h-11 gap-2.5 px-3 py-1.5 text-left text-[var(--text-secondary)] enabled:hover:bg-[var(--bg-hover)] enabled:hover:text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-default transition-colors"
                        >
                            <span aria-hidden="true" className="material-symbols-outlined text-[16px] shrink-0">{a.icon}</span>
                            <span className="break-words min-w-0">{a.label}</span>
                        </button>
                    </div>
                ))}
            </div>
        </section>,
        document.body,
    );
}
