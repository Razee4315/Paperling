import { memo, useEffect, useState } from "react";
import type { EditorResult, EditorState } from "../utils/editorActions";
import { formatShortcut, aiShortcutLabel } from "../config/keybindings";
import { backtickFence, wrapSelection, insertLink, toggleLinePrefix } from "../utils/editorActions";
import { insertTableBlock } from "../utils/tableModel";
import { useI18n } from "../i18n";

interface FormatToolbarProps {
    /** Returns the current editor text + selection, or null if not mounted. */
    getState: () => EditorState | null;
    /** Apply an EditorResult: parent updates content + restores selection. */
    apply: (r: EditorResult) => void;
    /** Insert plain text at the caret. */
    insert: (text: string) => void;
    /** Open the AI assist bubble on the current selection. Renders an AI button
     *  when provided — the primary visible affordance for the AI feature
     *  (it was keyboard-only before). */
    onAIAssist?: () => void;
}

interface ToolButtonProps {
    icon: string;
    textIcon?: boolean;
    title: string;
    onClick: () => void;
}

function ToolButton({ icon, textIcon, title, onClick }: ToolButtonProps) {
    return (
        <button
            type="button"
            onMouseDown={(e) => e.preventDefault()} // keep editor focus
            onClick={onClick}
            title={title}
            aria-label={title}
            className="w-8 h-8 mx-px @max-[600px]:w-7 @max-[600px]:mx-0 shrink-0 flex items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
        >
            <span className={textIcon ? "text-xs font-semibold" : "material-symbols-outlined text-[20px]"} aria-hidden="true">{icon}</span>
        </button>
    );
}

export const FormatToolbar = memo(function FormatToolbar({ getState, apply, insert, onAIAssist }: FormatToolbarProps) {
    const { t } = useI18n();
    const [, setBindingsVersion] = useState(0);
    useEffect(() => {
        const refresh = () => setBindingsVersion((v) => v + 1);
        window.addEventListener("paperling:keybindings-changed", refresh);
        return () => window.removeEventListener("paperling:keybindings-changed", refresh);
    }, []);
    const withHint = (label: string, shortcut: string) => shortcut ? `${label} (${shortcut})` : label;
    const wrap = (left: string, right: string, ph: string) => () => {
        const st = getState();
        if (!st) return;
        apply(wrapSelection(st, left, right, ph));
    };

    const link = () => {
        const st = getState();
        if (!st) return;
        apply(insertLink(st));
    };

    const heading = (level: number) => () => {
        const st = getState();
        if (!st) return;
        const pos = st.selStart;
        const ls = pos <= 0 ? 0 : st.text.lastIndexOf("\n", pos - 1) + 1;
        const lineEnd = st.text.indexOf("\n", pos);
        const end = lineEnd === -1 ? st.text.length : lineEnd;
        const line = st.text.slice(ls, end);
        // Strip existing heading markers, then re-add
        const stripped = line.replace(/^#{1,6}\s+/, "");
        const newLine = `${"#".repeat(level)} ${stripped}`;
        apply({
            text: st.text.slice(0, ls) + newLine + st.text.slice(end),
            selStart: ls + newLine.length,
            selEnd: ls + newLine.length,
        });
    };

    const block = (prefix: string) => () => {
        const st = getState();
        if (!st) return;
        apply(toggleLinePrefix(st, prefix));
    };

    const codeBlock = () => {
        const st = getState();
        if (!st) return;
        const sel = st.text.slice(st.selStart, st.selEnd) || "code";
        const ticks = backtickFence(sel);
        const opening = "\n" + ticks + "\n";
        const inserted = opening + sel + "\n" + ticks + "\n";
        // Start the selection on the first code character even when
        // the selected text required a longer opening fence. SHC-08.
        const fence = opening.length;
        apply({
            text: st.text.slice(0, st.selStart) + inserted + st.text.slice(st.selEnd),
            selStart: st.selStart + fence,
            selEnd: st.selStart + fence + sel.length,
        });
    };

    const insertTable = () => {
        const st = getState();
        if (!st) return;
        apply(insertTableBlock(st, "| Header 1 | Header 2 |\n| --- | --- |\n| Cell | Cell |"));
    };

    const insertHr = () => insert("\n\n---\n\n");
    const boldSc = formatShortcut("bold");
    const italicSc = formatShortcut("italic");
    const quoteSc = formatShortcut("blockquote");
    const linkSc = formatShortcut("link");

    return (
        // RLL-15. Let whole groups wrap first. Keep Assist with the insert
        // tools so a lone final action cannot create an extra line.
        <div
            className="format-toolbar @container flex flex-wrap items-center px-2 py-px min-h-9 bg-[var(--bg-secondary)] border-b border-[var(--border-subtle)] no-select shrink-0"
            onFocus={({ currentTarget, target }) => {
                // RLL-16. Native Tab scrolling can leave part of a 44px
                // touch button outside the strip on a narrow split.
                if (currentTarget.scrollWidth > currentTarget.clientWidth) {
                    target.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "instant" });
                }
            }}
        >
            <div className="format-group">
                <ToolButton icon="format_h1" title={t("formatToolbar.heading1")} onClick={heading(1)} />
                <ToolButton icon="format_h2" title={t("formatToolbar.heading2")} onClick={heading(2)} />
                <ToolButton icon="format_h3" title={t("formatToolbar.heading3")} onClick={heading(3)} />
            </div>
            <div className="format-group">
                <ToolButton icon="format_bold" title={boldSc ? t("formatToolbar.boldTitle", { shortcut: boldSc }) : t("shortcuts.item.bold")} onClick={wrap("**", "**", "bold")} />
                <ToolButton icon="format_italic" title={italicSc ? t("formatToolbar.italicTitle", { shortcut: italicSc }) : t("shortcuts.item.italic")} onClick={wrap("*", "*", "italic")} />
                <ToolButton icon="strikethrough_s" title={withHint(t("formatToolbar.strikethrough"), formatShortcut("strikethrough"))} onClick={wrap("~~", "~~", "text")} />
                <ToolButton icon="code" title={withHint(t("formatToolbar.inlineCode"), formatShortcut("inlineCode"))} onClick={wrap("`", "`", "code")} />
            </div>
            <div className="format-group">
                <ToolButton icon="format_list_bulleted" title={t("formatToolbar.bulletList")} onClick={block("- ")} />
                <ToolButton icon="format_list_numbered" title={t("formatToolbar.numberedList")} onClick={block("1. ")} />
                <ToolButton icon="check_box" title={t("formatToolbar.taskList")} onClick={block("- [ ] ")} />
                <ToolButton icon="format_quote" title={quoteSc ? t("formatToolbar.blockquoteTitle", { shortcut: quoteSc }) : t("shortcuts.item.blockquote")} onClick={block("> ")} />
            </div>
            <div className="format-group">
                <ToolButton icon="link" title={linkSc ? t("formatToolbar.linkTitle", { shortcut: linkSc }) : t("shortcuts.item.link")} onClick={link} />
                <ToolButton icon="data_object" title={t("formatToolbar.codeBlock")} onClick={codeBlock} />
                <ToolButton icon="table_chart" title={t("formatToolbar.insertTable")} onClick={insertTable} />
                <ToolButton icon="horizontal_rule" title={t("formatToolbar.horizontalRule")} onClick={insertHr} />
                {onAIAssist && (
                    <div className="format-assist">
                        <ToolButton icon={t("settings.sectionAi")} textIcon title={t("formatToolbar.aiAssistTitle", { shortcut: aiShortcutLabel })} onClick={onAIAssist} />
                    </div>
                )}
            </div>
        </div>
    );
});
