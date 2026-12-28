import { memo, useCallback, useEffect, useRef } from "react";
import { useI18n } from "../i18n";

interface SplitDividerProps {
    onDrag: (ratio: number) => void;
    ratio?: number;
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

const clampRatio = (value: number) =>
    Number.isFinite(value) ? Math.max(MIN_RATIO, Math.min(MAX_RATIO, value)) : 0.5;

export const SplitDivider = memo(function SplitDivider({ onDrag, containerRef, ratio = 0.5 }: SplitDividerProps) {
    const { t } = useI18n();
    const current = clampRatio(ratio);
    const percent = Math.round(current * 100);
    const dragRef = useRef<{ id: number; grabOffset: number; cursor: string; select: string } | null>(null);

    const computeRatio = useCallback((clientX: number) => {
        const c = containerRef.current;
        if (!c) return 0.5;
        const box = contentBox(c);
        const r = (clientX - box.left) / box.width;
        return clampRatio(r);
    }, [containerRef]);

    const onPointerDown = (e: React.PointerEvent) => {
        if (dragRef.current || e.button !== 0) return;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { return; }
        const style = document.body.style;
        // Keep the divider under the same part of the finger. On a wide
        // touch target its far edge can be 24px away from the pane edge.
        const grabOffset = e.clientX - e.currentTarget.getBoundingClientRect().left;
        dragRef.current = { id: e.pointerId, grabOffset, cursor: style.cursor, select: style.userSelect };
        style.cursor = "col-resize";
        style.userSelect = "none";
    };
    const onPointerMove = (e: React.PointerEvent) => {
        const drag = dragRef.current;
        if (drag && drag.id === e.pointerId) onDrag(computeRatio(e.clientX - drag.grabOffset));
    };
    const reset = useCallback(() => {
        const drag = dragRef.current;
        if (!drag) return;
        dragRef.current = null;
        document.body.style.cursor = drag.cursor;
        document.body.style.userSelect = drag.select;
    }, []);
    const onPointerUp = (e: React.PointerEvent) => {
        if (dragRef.current?.id !== e.pointerId) return;
        reset();
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* capture already lost */ }
    };

    // Read the same controlled ratio that sizes the panes. Measuring a child
    // included the divider's flex shrink and drifted on every nudge. SPLIT-04.
    const onKeyDown = (e: React.KeyboardEvent) => {
        if (dragRef.current || e.defaultPrevented || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
        const step = e.shiftKey ? 0.1 : 0.02;
        const target = e.key === "ArrowLeft" ? current - step
            : e.key === "ArrowRight" ? current + step
            : e.key === "Home" ? MIN_RATIO
            : e.key === "End" ? MAX_RATIO
            : e.key === "Enter" ? 0.5 : null;
        if (target === null) return;
        e.preventDefault();
        onDrag(clampRatio(target));
    };

    useEffect(() => {
        window.addEventListener("blur", reset);
        return () => { window.removeEventListener("blur", reset); reset(); };
    }, [reset]);

    return (
        <div
            role="separator"
            aria-label={t("editor.splitAria")}
            aria-orientation="vertical"
            aria-valuemin={MIN_RATIO * 100}
            aria-valuemax={MAX_RATIO * 100}
            aria-valuenow={percent}
            aria-valuetext={percent + "%"}
            tabIndex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            // A touch the system takes over ends here, not in pointerup. SPLIT-03.
            onPointerCancel={onPointerUp}
            onLostPointerCapture={onPointerUp}
            onKeyDown={onKeyDown}
            // Double-click resets to an even split (VS Code's sash). SPLIT-02.
            onDoubleClick={() => onDrag(0.5)}
            title={t("editor.splitTitle")}
            // Reserve the coarse pointer target in the flex row, so it cannot
            // cover a neighbouring action or steal the preview scrollbar.
            className="relative z-[1] group w-1 any-pointer-coarse:w-6 shrink-0 touch-none cursor-col-resize"
        >
            <div className="absolute inset-y-0 -inset-x-1 any-pointer-coarse:inset-x-0 group-hover:bg-[var(--accent)]/10" />
            <div className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 bg-[var(--border)] group-hover:bg-[var(--accent)] group-active:bg-[var(--accent)] group-focus-visible:bg-[var(--accent)] transition-colors" />
        </div>
    );
});
