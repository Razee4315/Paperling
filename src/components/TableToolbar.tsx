import { memo, useLayoutEffect, useRef, useState } from "react";
import type { Align, TableOp } from "../utils/tableModel";
import { useI18n, type TKey } from "../i18n";
import { IS_MOBILE } from "../utils/platform";

interface TableToolbarProps {
    /** Anchor pixel position: top-left of the table's first line. Null hides it. */
    anchor: { x: number; y: number } | null;
    /** Alignment of the column the caret is in, so the active button can light up. */
    activeAlign: Align;
    canDeleteRow: boolean;
    canDeleteColumn: boolean;
    /** Run a table operation against the table under the caret. */
    onOp: (op: TableOp) => void;
}

interface Btn {
    op: TableOp;
    icon: string;
    titleKey: TKey;
}

const ROW_BTNS: Btn[] = [
    { op: { kind: "row-above" }, icon: "arrow_upward", titleKey: "tableToolbar.rowAbove" },
    { op: { kind: "row-below" }, icon: "arrow_downward", titleKey: "tableToolbar.rowBelow" },
    { op: { kind: "row-delete" }, icon: "delete", titleKey: "tableToolbar.rowDelete" },
];
const COL_BTNS: Btn[] = [
    { op: { kind: "col-left" }, icon: "arrow_back", titleKey: "tableToolbar.colLeft" },
    { op: { kind: "col-right" }, icon: "arrow_forward", titleKey: "tableToolbar.colRight" },
    { op: { kind: "col-delete" }, icon: "delete", titleKey: "tableToolbar.colDelete" },
];
const ALIGN_BTNS: Array<Btn & { align: Align }> = [
    { op: { kind: "align", align: "left" }, align: "left", icon: "format_align_left", titleKey: "tableToolbar.alignLeft" },
    { op: { kind: "align", align: "center" }, align: "center", icon: "format_align_center", titleKey: "tableToolbar.alignCenter" },
    { op: { kind: "align", align: "right" }, align: "right", icon: "format_align_right", titleKey: "tableToolbar.alignRight" },
];

export const TableToolbar = memo(function TableToolbar({ anchor, activeAlign, canDeleteRow, canDeleteColumn, onOp }: TableToolbarProps) {
    const { t, locale } = useI18n();
    const ref = useRef<HTMLDivElement>(null);
    const [adjusted, setAdjusted] = useState<{ left: number; top: number } | null>(null);

    // Keep the bar inside the viewport, floating just above the table; flip below
    // the first row if there isn't room above. Mirrors AIBubble's measure pass.
    useLayoutEffect(() => {
        if (!anchor || !ref.current) return;
        const toolbar = ref.current;
        const viewport = window.visualViewport;
        const measure = () => {
            const margin = 8;
            const width = viewport?.width ?? window.innerWidth;
            const height = viewport?.height ?? window.innerHeight;
            const x = viewport?.offsetLeft ?? 0;
            const y = viewport?.offsetTop ?? 0;
            toolbar.style.maxWidth = `${Math.max(0, width - margin * 2)}px`;
            const rect = toolbar.getBoundingClientRect();
            const left = Math.max(x + margin, Math.min(anchor.x, x + width - rect.width - margin));
            const upper = anchor.y - rect.height - 6;
            const desired = upper >= y + 48 ? upper : anchor.y + 30;
            const top = Math.max(y + margin, Math.min(desired, y + height - rect.height - margin));
            setAdjusted((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
        };
        measure();
        window.addEventListener("resize", measure);
        viewport?.addEventListener("resize", measure);
        viewport?.addEventListener("scroll", measure);
        return () => {
            window.removeEventListener("resize", measure);
            viewport?.removeEventListener("resize", measure);
            viewport?.removeEventListener("scroll", measure);
        };
    }, [anchor, locale]);

    if (!anchor) return null;

    // preventDefault on mousedown keeps the editor's selection (and DOM focus) so
    // the op acts on the right cell; onOp refocuses afterwards anyway.
    const hold = (e: React.MouseEvent) => e.preventDefault();

    const button = (b: Btn, active = false) => (
        <button
            key={b.titleKey}
            type="button"
            title={t(b.titleKey)}
            aria-label={t(b.titleKey)}
            disabled={(b.op.kind === "row-delete" && !canDeleteRow) || (b.op.kind === "col-delete" && !canDeleteColumn)}
            aria-pressed={b.op.kind === "align" ? active : undefined}
            onMouseDown={hold}
            onClick={() => onOp(active ? { kind: "align", align: "none" } : b.op)}
            className={`${IS_MOBILE ? "w-11 h-11" : "w-7 h-7"} shrink-0 disabled:opacity-40 flex items-center justify-center rounded-[var(--radius-sm)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] ${
                active ? "bg-[var(--bg-hover)] text-[var(--accent-ink)]" : "text-[var(--text-secondary)]"
            }`}
        >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">{b.icon}</span>
        </button>
    );

    const Divider = () => <span className="shrink-0 mx-0.5 h-5 w-px bg-[var(--border-subtle)]" aria-hidden="true" />;
    const GroupLabel = ({ children }: { children: string }) => (
        <span className="shrink-0 px-1 text-[10px] uppercase tracking-wider text-[var(--text-muted)] select-none">{children}</span>
    );

    return (
        <div
            ref={ref}
            role="toolbar"
            aria-label={t("tableToolbar.ariaLabel")}
            className="fixed z-[35] flex overflow-x-auto max-w-[calc(100vw-16px)] items-center gap-0.5 px-1.5 py-1 bg-[var(--bg-secondary)] border border-[var(--border)] rounded-[var(--radius-md)] shadow-2xl animate-fade-in"
            style={{
                left: adjusted?.left ?? anchor.x,
                top: adjusted?.top ?? anchor.y,
                visibility: adjusted ? "visible" : "hidden",
            }}
        >
            <GroupLabel>{t("tableToolbar.row")}</GroupLabel>
            {ROW_BTNS.map((b) => button(b))}
            <Divider />
            <GroupLabel>{t("tableToolbar.col")}</GroupLabel>
            {COL_BTNS.map((b) => button(b))}
            <Divider />
            {ALIGN_BTNS.map((b) => button(b, activeAlign === b.align))}
            <Divider />
            {button({ op: { kind: "format" }, icon: "grid_on", titleKey: "tableToolbar.tidy" })}
        </div>
    );
});
