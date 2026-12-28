import { memo, useMemo, useEffect, useRef, useState } from "react";
import { useSidePanel } from "../hooks/useSidePanel";
import { extractHeadings } from "../utils/outline";
import { IS_MOBILE } from "../utils/platform";
import mascotReading from "../assets/mascot/mascot-reading.png";
import mascotMagnify from "../assets/mascot/mascot-magnify.png";
import { useI18n } from "../i18n";

interface TocItem {
    id: string;
    text: string;
    level: number;
    line: number;
}

interface TableOfContentsProps {
    isOpen: boolean;
    content: string;
    onClose: () => void;
    /** Current cursor line in code mode, or top-of-viewport line in preview. */
    activeLine?: number;
}

function TableOfContentsImpl({
    isOpen,
    content,
    onClose,
    activeLine = 1,
}: TableOfContentsProps) {
    const { t } = useI18n();
    const panelRef = useRef<HTMLElement>(null);
    const [filter, setFilter] = useState("");

    const headings = useMemo((): TocItem[] => {
        // Skip the parse entirely when the panel isn't open. Saves walking
        // every line for headings on every keystroke for users who don't
        // currently have the outline visible.
        if (!isOpen || !content) return [];
        // Fence/frontmatter aware (TOC-02); clean heading text and setext
        // headings (TOC-03). See utils/outline.
        return extractHeadings(content).map((h) => ({ ...h, id: `heading-${h.line}` }));
    }, [content, isOpen]);

    // Active heading: the last one whose source line is at-or-above the active line
    const activeHeadingIdx = useMemo(() => {
        let idx = -1;
        for (let i = 0; i < headings.length; i++) {
            if (headings[i].line <= activeLine) idx = i;
            else break;
        }
        return idx;
    }, [headings, activeLine]);

    // Filtered list (filter by text only — keeps stable indexes)
    const visible = useMemo(() => {
        if (!filter.trim()) return headings.map((h, i) => ({ h, i }));
        const q = filter.trim().toLowerCase();
        return headings.map((h, i) => ({ h, i })).filter(({ h }) => h.text.toLowerCase().includes(q));
    }, [headings, filter]);

    // Keep the active row in view when activeHeadingIdx changes
    useEffect(() => {
        if (activeHeadingIdx === -1) return;
        const el = panelRef.current?.querySelector<HTMLElement>(`[data-toc-idx="${activeHeadingIdx}"]`);
        el?.scrollIntoView?.({ block: "nearest" });
    }, [activeHeadingIdx, filter]);

    // Escape / focus behaviour for a docked, non-modal panel. PANEL-01.
    useSidePanel(panelRef, isOpen, onClose);

    // Jump by SOURCE LINE, not heading text (NAV-01). The editor and the
    // preview both listen for this event and scroll themselves, so the click
    // works in code, preview, and split mode — and lands on the right heading
    // even when two sections share the same title (the old text-matching
    // approach always hit the first occurrence, and only in preview mode).
    // On the phone the outline is a full-screen sheet: after navigating it
    // must step aside, or the user stays staring at the list instead of the
    // heading they just picked.
    // `focus`: a visible editor takes focus at the heading, so typing
    // continues there instead of going into the outline's button. PANEL-01.
    const handleHeadingClick = (line: number) => {
        window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line, focus: !IS_MOBILE } }));
        if (IS_MOBILE) onClose();
    };

    const getIndent = (level: number): string => {
        const indents = ["", "pl-4", "pl-8", "pl-12", "pl-16", "pl-20"];
        return indents[level - 1] || "";
    };

    const getIcon = (level: number): string => {
        return level === 1 ? "title" : `format_h${level}`;
    };

    return (
        <aside
            ref={panelRef}
            role="navigation"
            aria-label={t("toc.ariaLabel")}
            tabIndex={-1}
            inert={!isOpen}
            aria-hidden={!isOpen}
            onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                const target = event.target as HTMLElement;
                const filterField = target.tagName === "INPUT";
                if (event.key === "Escape" && filter && filterField) {
                    event.preventDefault();
                    setFilter("");
                    return;
                }
                if (filterField && event.key === "Enter" && visible.length) {
                    event.preventDefault();
                    handleHeadingClick(visible[0].h.line);
                    return;
                }
                if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                if (filterField && (event.key === "Home" || event.key === "End")) return;
                const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-toc-idx] button"));
                if (!rows.length) return;
                const index = rows.indexOf(target as HTMLButtonElement);
                const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
                    : event.key === "ArrowDown" ? (index + 1) % rows.length
                    : index <= 0 ? rows.length - 1 : index - 1;
                event.preventDefault();
                rows[next].focus();
            }}
            data-panel={IS_MOBILE ? "left" : "right"}
            style={IS_MOBILE ? undefined : { width: "var(--sidebar-width)" }}
            className={`fixed ${IS_MOBILE ? "left-0 border-r" : "right-0 border-l"} top-12 bottom-7 w-72 bg-[var(--bg-secondary)] border-[var(--border)] z-50 shadow-2xl flex flex-col overflow-hidden transition-transform duration-200 ease-out ${isOpen ? "translate-x-0" : IS_MOBILE ? "-translate-x-full" : "translate-x-full"
                }`}
        >
            {/* Header */}
            <div className="h-10 shrink-0 px-4 flex items-center justify-between border-b border-[var(--border)] bg-[var(--bg-titlebar)]">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)] no-select">
                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">format_list_bulleted</span>
                    <span>{t("toc.title")}</span>
                </div>
                <button
                    onClick={onClose}
                    aria-label={t("toc.close")}
                    className="btn-press flex items-center justify-center w-7 h-7 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                >
                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
                </button>
            </div>

            {/* Filter (only shown when there are >5 headings to keep it clean) */}
            {(headings.length > 5 || filter) && (
                <div className="px-3 py-2 shrink-0 border-b border-[var(--border-subtle)]">
                    <input
                        type="text"
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                        placeholder={t("toc.filterPlaceholder")}
                        aria-label={t("toc.filterAria")}
                        className="w-full px-2 py-1 text-xs bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-sm)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                </div>
            )}

            {/* Content */}
            <div className="flex-1 min-h-0 overflow-y-auto">
                {headings.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-8 text-[var(--text-secondary)] text-sm gap-2 px-4 text-center">
                        <img src={mascotReading} alt="" aria-hidden="true" draggable={false} className="w-20 h-20 object-contain select-none opacity-90" />
                        <span>{t("toc.empty")}</span>
                        <span className="text-[11px] text-[var(--text-muted)]">{t("toc.addHeadingBefore")}<code className="font-mono">#</code>{t("toc.addHeadingAfter")}</span>
                    </div>
                ) : visible.length === 0 ? (
                    <div role="status" className="flex flex-col items-center justify-center py-8 gap-2 text-[var(--text-secondary)] text-sm">
                        <img src={mascotMagnify} alt="" aria-hidden="true" draggable={false} className="w-20 h-20 object-contain select-none opacity-90" />
                        <span>{t("toc.noMatches")}</span>
                    </div>
                ) : (
                    <ul className="py-2">
                        {visible.map(({ h: heading, i: index }) => {
                            const isActive = index === activeHeadingIdx;
                            return (
                            <li key={`${heading.id}-${index}`} data-toc-idx={index}>
                                <button
                                    onClick={() => handleHeadingClick(heading.line)}
                                    aria-current={isActive ? "location" : undefined}
                                    title={heading.text}
                                    className={`btn-press w-full px-4 py-1.5 text-left text-sm flex items-center gap-2 transition-colors ${getIndent(heading.level)} ${isActive
                                        ? "bg-[var(--bg-hover)] text-[var(--text-primary)] border-l-2 border-[var(--accent)] -ml-px"
                                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                        }`}
                                >
                                    <span aria-hidden="true" className={`material-symbols-outlined text-[18px] ${heading.level === 1 ? "text-[var(--text-primary)]" : "opacity-60"}`}>
                                        {getIcon(heading.level)}
                                    </span>
                                    <span dir="auto" className={`line-clamp-2 [overflow-wrap:anywhere] ${heading.level === 1 ? "font-semibold" : heading.level === 2 ? "font-medium" : ""}`}>
                                        {heading.text}
                                    </span>
                                </button>
                            </li>
                            );
                        })}
                    </ul>
                )}
            </div>
        </aside>
    );
}

export const TableOfContents = memo(TableOfContentsImpl);
