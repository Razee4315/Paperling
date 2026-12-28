import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * Drag handle on the left edge of a right-anchored panel. Issue #111.
 *
 * Separate from SplitDivider, which resizes two in-flow panes and therefore
 * works in ratios. This one sizes a `fixed right-0` element, so it works in
 * pixels measured from the right edge of the window.
 *
 * `onResize` fires continuously while dragging (so layout tracks the pointer);
 * `onCommit` fires once on release, which is where persistence belongs — writing
 * on every pointermove would hit localStorage a hundred times a second.
 */
interface PanelResizeHandleProps {
    /** Current width in px, needed so keyboard nudges are relative. */
    width: number;
    min: number;
    max: number;
    onResize: (width: number) => void;
    onCommit: (width: number) => void;
    label: string;
}

/** One arrow press. Big enough to feel responsive, small enough to be precise. */
const NUDGE_PX = 16;

export function PanelResizeHandle({ width, min, max, onResize, onCommit, label }: PanelResizeHandleProps) {
    const handleRef = useRef<HTMLDivElement>(null);
    const [rendered, setRendered] = useState<number | null>(null);
    const dragRef = useRef<{ id: number; cursor: string; select: string; latest: number } | null>(null);

    const clamp = useCallback(
        (px: number) => Math.min(max, Math.max(min, Math.round(px))),
        [min, max]
    );

    // Panel is anchored to the right edge, so its width is the distance from the
    // pointer to that edge.
    const widthFromPointer = useCallback(
        (clientX: number) => clamp(window.innerWidth - clientX),
        [clamp]
    );

    const current = clamp(width);
    // The shell limits the visible panel to leave room for the note. In a
    // narrow window the stored preference can be much larger. Announce and
    // nudge from the actual edge, while preserving the stored desktop width.
    useLayoutEffect(() => {
        const panel = handleRef.current?.closest<HTMLElement>("[data-panel]");
        if (!panel) return;
        const measure = () => {
            const measured = Math.round(panel.getBoundingClientRect().width);
            setRendered(measured > 0 ? measured : null);
        };
        measure();
        if (typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(measure);
        observer.observe(panel);
        return () => observer.disconnect();
    }, []);
    const visible = Math.min(current, rendered ?? current);
    const upper = visible < current ? visible : max;
    const lower = Math.min(min, visible);

    const onPointerDown = (e: React.PointerEvent) => {
        if (dragRef.current || e.button !== 0) return;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { return; }
        const style = document.body.style;
        dragRef.current = { id: e.pointerId, cursor: style.cursor, select: style.userSelect, latest: current };
        style.cursor = "col-resize";
        style.userSelect = "none";
    };

    const onPointerMove = (e: React.PointerEvent) => {
        const drag = dragRef.current;
        if (!drag || drag.id !== e.pointerId) return;
        // React can batch a final move and release. The committed value must
        // be exactly what we last sent, even if props haven't caught up.
        drag.latest = widthFromPointer(e.clientX);
        onResize(drag.latest);
    };

    const reset = useCallback(() => {
        const drag = dragRef.current;
        if (!drag) return;
        dragRef.current = null;
        document.body.style.cursor = drag.cursor;
        document.body.style.userSelect = drag.select;
    }, []);

    const endDrag = (e: React.PointerEvent) => {
        const drag = dragRef.current;
        if (!drag || drag.id !== e.pointerId) return;
        reset();
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* already released */ }
        onCommit(clamp(drag.latest));
    };

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (dragRef.current || e.defaultPrevented || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
        // Left grows the right-hand panel, as dragging its near edge would.
        const delta = e.key === "ArrowLeft" ? NUDGE_PX : e.key === "ArrowRight" ? -NUDGE_PX : 0;
        if (!delta && e.key !== "Home" && e.key !== "End") return;
        e.preventDefault();
        const next = e.key === "Home" ? min : e.key === "End" ? clamp(upper) : clamp(Math.min(upper, visible + delta));
        onResize(next);
        onCommit(next);
    };

    useEffect(() => {
        window.addEventListener("blur", reset);
        return () => { window.removeEventListener("blur", reset); reset(); };
    }, [reset]);

    return (
        <div
            ref={handleRef}
            role="separator"
            aria-label={label}
            aria-orientation="vertical"
            aria-valuenow={visible}
            aria-valuetext={visible + " px"}
            aria-valuemin={lower}
            aria-valuemax={upper}
            tabIndex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onLostPointerCapture={endDrag}
            onKeyDown={onKeyDown}
            // Sits just outside the panel's left border and stretches full
            // height. Wider than it looks so it is easy to grab (#111).
            className="absolute left-0 top-0 bottom-0 -translate-x-1/2 w-3 touch-none z-10 cursor-col-resize group focus:outline-none"
        >
            <div className="absolute inset-y-0 left-1/2 -translate-x-1/2 w-[3px] bg-transparent group-hover:bg-[var(--accent)] group-active:bg-[var(--accent)] group-focus-visible:bg-[var(--accent)] transition-colors" />
        </div>
    );
}
