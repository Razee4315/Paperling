import { memo, useEffect, useRef, useState } from "react";
import type { TextCommandId } from "../utils/textCommands";
import { useI18n, type TKey } from "../i18n";

export interface SlashCommand {
    id: string;
    /** English name. Typing it works in every language. */
    label: string;
    labelKey: TKey;
    description: string;
    descriptionKey?: TKey;
    /** Markdown the command inserts when chosen. */
    snippet: string;
    /** Caret offset inside `snippet` after insertion (0 = beginning). */
    caretOffset?: number;
    /** Run this editor command instead of inserting `snippet`. EDIT-01. */
    command?: TextCommandId;
    icon: string;
}

const commands: SlashCommand[] = [
    { id: "h1", label: "Heading 1", labelKey: "formatToolbar.heading1", description: "# Heading", snippet: "# ", caretOffset: 2, icon: "format_h1" },
    { id: "h2", label: "Heading 2", labelKey: "formatToolbar.heading2", description: "## Heading", snippet: "## ", caretOffset: 3, icon: "format_h2" },
    { id: "h3", label: "Heading 3", labelKey: "formatToolbar.heading3", description: "### Heading", snippet: "### ", caretOffset: 4, icon: "format_h3" },
    { id: "ul", label: "Bullet list", labelKey: "formatToolbar.bulletList", description: "- item", snippet: "- ", caretOffset: 2, icon: "format_list_bulleted" },
    { id: "ol", label: "Numbered list", labelKey: "formatToolbar.numberedList", description: "1. item", snippet: "1. ", caretOffset: 3, icon: "format_list_numbered" },
    { id: "task", label: "Task list", labelKey: "formatToolbar.taskList", description: "- [ ] todo", snippet: "- [ ] ", caretOffset: 6, icon: "check_box" },
    { id: "quote", label: "Quote", labelKey: "slashMenu.quote", description: "> blockquote", snippet: "> ", caretOffset: 2, icon: "format_quote" },
    { id: "code", label: "Code block", labelKey: "formatToolbar.codeBlock", description: "```", snippet: "```\n\n```\n", caretOffset: 4, icon: "code" },
    { id: "table", label: "Table", labelKey: "slashMenu.table", description: "| a | b |", snippet: "| Header 1 | Header 2 |\n| --- | --- |\n| Cell | Cell |\n", caretOffset: 10, icon: "table_chart" },
    { id: "hr", label: "Divider", labelKey: "slashMenu.divider", description: "---", snippet: "\n---\n\n", caretOffset: 6, icon: "horizontal_rule" },
    { id: "math", label: "Math block", labelKey: "slashMenu.math", description: "$$ ... $$", snippet: "$$\n\n$$\n", caretOffset: 3, icon: "function" },
    { id: "chem", label: "Chemistry equation", labelKey: "slashMenu.chem", description: "$\\ce{...}$ (mhchem)", snippet: "$\\ce{}$", caretOffset: 5, icon: "science" },
    { id: "mermaid", label: "Mermaid diagram", labelKey: "slashMenu.mermaid", description: "```mermaid", snippet: "```mermaid\ngraph LR\n  A --> B\n```\n", caretOffset: 11, icon: "schema" },
    { id: "callout", label: "Callout", labelKey: "slashMenu.callout", description: "> [!NOTE]", snippet: "> [!NOTE]\n> ", caretOffset: 12, icon: "info" },
    { id: "toc", label: "Table of contents", labelKey: "slashMenu.toc", description: "", descriptionKey: "slashMenu.tocHint", snippet: "", command: "toc", icon: "toc" },
    { id: "date", label: "Today's date", labelKey: "slashMenu.date", description: "YYYY-MM-DD", snippet: "", command: "date", icon: "today" },
    { id: "datetime", label: "Date and time", labelKey: "slashMenu.datetime", description: "YYYY-MM-DD HH:MM", snippet: "", command: "datetime", icon: "schedule" },
];

export interface SlashMenuPosition {
    x: number;
    y: number;
}

interface SlashMenuProps {
    isOpen: boolean;
    position: SlashMenuPosition | null;
    query: string;
    onSelect: (cmd: SlashCommand) => void;
    onClose: () => void;
}

export const SlashMenu = memo(function SlashMenu({ isOpen, position, query, onSelect, onClose }: SlashMenuProps) {
    const { t } = useI18n();
    const [activeIdx, setActiveIdx] = useState(0);
    const listRef = useRef<HTMLUListElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);

    // Rank: label/word prefix first ("/h" → Headings before "Math"), then any
    // substring. Stable within a rank, so the menu order is preserved.
    const filtered = query
        ? commands
              .map((c) => {
                  const q = query.toLowerCase();
                  // The name on screen and the English one both match, so a
                  // guide that says "type /table" holds in any language.
                  const names = [t(c.labelKey).toLowerCase(), c.label.toLowerCase(), c.id];
                  const rank = names.some((name) => name.startsWith(q))
                      ? 0
                      : names.some((name) => name.split(/\s+/).some((w) => w.startsWith(q)))
                        ? 1
                        : names.some((name) => name.includes(q))
                          ? 2
                          : -1;
                  return { c, rank };
              })
              .filter((r) => r.rank !== -1)
              .sort((a, b) => a.rank - b.rank)
              .map((r) => r.c)
        : commands;

    useEffect(() => { setActiveIdx(0); }, [query, isOpen]);

    useEffect(() => {
        const list = listRef.current;
        if (!list) return;
        list.querySelector<HTMLElement>(`[data-slash-idx="${activeIdx}"]`)?.scrollIntoView?.({ block: "nearest" });
    }, [activeIdx, isOpen, query]);

    useEffect(() => {
        if (!isOpen || !position || filtered.length === 0) return;
        const handler = (e: KeyboardEvent) => {
            if (e.isComposing || e.keyCode === 229) return;
            // Only keys typed into the note. The menu stays up while the command
            // palette or a search is open, and Enter there also turned the "/"
            // into a heading. SLASH-03.
            if (e.ctrlKey || e.altKey || e.metaKey) return;
            if (e.target instanceof Element && !e.target.closest(".cm-content")) return;
            if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % filtered.length);
            } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + filtered.length) % filtered.length);
            } else if (e.key === "Enter" || e.key === "Tab") {
                if (filtered[activeIdx]) {
                    e.preventDefault();
                    onSelect(filtered[activeIdx]);
                }
            } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
            }
        };
        const onFocus = (e: FocusEvent) => {
            if (e.target instanceof Element && !e.target.closest(".cm-content")) onClose();
        };
        document.addEventListener("keydown", handler, true);
        document.addEventListener("focusin", onFocus);
        return () => {
            document.removeEventListener("keydown", handler, true);
            document.removeEventListener("focusin", onFocus);
        };
    }, [isOpen, position, activeIdx, filtered, onSelect, onClose]);

    if (!isOpen || !position || filtered.length === 0) return null;

    const menuWidth = 288;
    const menuMaxHeight = 288;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
    const vh = typeof window !== "undefined" ? window.innerHeight : 768;
    const left = Math.max(8, Math.min(position.x, vw - menuWidth - 8));
    const top = position.y + menuMaxHeight + 8 > vh
        ? Math.max(8, position.y - menuMaxHeight - 28)
        : Math.max(8, position.y);

    return (
        <div
            ref={menuRef}
            className="fixed z-[80] w-72 max-h-72 overflow-y-auto bg-[var(--bg-secondary)] border border-[var(--border)] rounded-[var(--radius-md)] shadow-2xl animate-fade-in"
            style={{ left, top }}
        >
            {/* Focus stays in the text, so a screen reader is told about the
                highlighted item here. A11Y-04. */}
            <div role="status" className="sr-only">
                {filtered[activeIdx] && t("slashMenu.option", { label: t(filtered[activeIdx].labelKey), current: activeIdx + 1, total: filtered.length })}
            </div>
            <ul ref={listRef} role="listbox" aria-label={t("slashMenu.ariaLabel")} className="py-1">
                {filtered.map((cmd, i) => {
                    const active = i === activeIdx;
                    return (
                        <li key={cmd.id} role="none">
                            <button
                                type="button"
                                tabIndex={-1}
                                data-slash-idx={i}
                                role="option"
                                aria-selected={active}
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => onSelect(cmd)}
                                onMouseEnter={() => setActiveIdx(i)}
                                className={`w-full flex items-center gap-3 px-3 py-2 text-left transition-colors ${active ? "bg-[var(--bg-hover)]" : ""}`}
                            >
                                <span aria-hidden="true" className={`material-symbols-outlined text-[18px] shrink-0 ${active ? "text-[var(--accent-ink)]" : "text-[var(--text-secondary)]"}`}>
                                    {cmd.icon}
                                </span>
                                <span className="flex-1 min-w-0">
                                    <span className="text-sm text-[var(--text-primary)] block">{t(cmd.labelKey)}</span>
                                    <span className="text-[11px] text-[var(--text-muted)] font-mono truncate block">{cmd.descriptionKey ? t(cmd.descriptionKey) : cmd.description}</span>
                                </span>
                            </button>
                        </li>
                    );
                })}
            </ul>
        </div>
    );
});
