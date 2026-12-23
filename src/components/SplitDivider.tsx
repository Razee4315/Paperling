import { memo, useCallback, useEffect, useRef } from "react";
import { useI18n } from "../i18n";

interface SplitDividerProps {
    onDrag: (ratio: number) => void;
    containerRef: React.RefObject<HTMLDivElement | null>;
}

const MIN_RATIO = 0.2;
const MAX_RATIO = 0.8;

/**
 * The panes' flex-basis percentages resolve against the container's CONTENT
 * box. The container reserves padding for an open side panel (left) and the
 * AI panel (right), so measuring its border box put the divider off the
 * cursor whenever a panel was open. SPLIT-01.
 */
export function contentBox(el: HTMLElement): { left: number; width: number } {
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const pl = parseFloat(cs.paddingLeft) || 0;
    const pr = parseFloat(cs.paddingRight) || 0;
    return { left: rect.left + pl, width: Math.max(1, rect.width - pl - pr) };
}

export const SplitDivider = memo(function SplitDivider({ onDrag, containerRef }: SplitDividerProps) {
    const { t } = useI18n();
    const draggingRef = useRef(false);

    const computeRatio = useCallback((clientX: number) => {
        const c = containerRef.current;
        if (!c) return 0.5;
        const box = contentBox(c);
        const r = (clientX - box.left) / box.width;
        return Math.min(MAX_RATIO, Math.max(MIN_RATIO, r));
    }, [containerRef]);

    const onPointerDown = useCallback((e: React.PointerEvent) => {
        draggingRef.current = true;
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
    }, []);

    const onPointerMove = useCallback((e: React.PointerEvent) => {
        if (!draggingRef.current) return;
        onDrag(computeRatio(e.clientX));
    }, [computeRatio, onDrag]);

    const onPointerUp = useCallback((e: React.PointerEvent) => {
        draggingRef.current = false;
        try { (e.target as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* noop */ }
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
    }, []);

    // Keyboard accessibility: arrow keys nudge the divider
    const onKeyDown = useCallback((e: React.KeyboardEvent) => {
        if (e.key === "ArrowLeft") {
            e.preventDefault();
            const c = containerRef.current;
            if (c) {
                const current = (c.querySelector("[data-split-left]") as HTMLElement)?.getBoundingClientRect().width ?? 0;
                onDrag(Math.max(MIN_RATIO, current / contentBox(c).width - 0.02));
            }
        } else if (e.key === "ArrowRight") {
            e.preventDefault();
            const c = containerRef.current;
            if (c) {
                const current = (c.querySelector("[data-split-left]") as HTMLElement)?.getBoundingClientRect().width ?? 0;
                onDrag(Math.min(MAX_RATIO, current / contentBox(c).width + 0.02));
            }
        }
    }, [containerRef, onDrag]);

    useEffect(() => {
        return () => {
            document.body.style.cursor = "";
            document.body.style.userSelect = "";
        };
    }, []);

    return (
        <div
            role="separator"
            aria-label={t("editor.splitAria")}
            aria-orientation="vertical"
            tabIndex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            // A touch the system takes over ends here, not in pointerup. SPLIT-03.
            onPointerCancel={onPointerUp}
            onKeyDown={onKeyDown}
            // Double-click resets to an even split (VS Code's sash). SPLIT-02.
            onDoubleClick={() => onDrag(0.5)}
            title={t("editor.splitTitle")}
            className="w-1 shrink-0 bg-[var(--border)] hover:bg-[var(--accent)] active:bg-[var(--accent)] cursor-col-resize transition-colors relative group"
        >
            <div className="absolute inset-y-0 -left-1 -right-1 group-hover:bg-[var(--accent)]/10" />
        </div>
    );
});
