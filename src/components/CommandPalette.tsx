import { CloseIcon } from "./CloseIcon";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { attachFocusTrap, dismissOnEscape } from "../utils/focusTrap";
import { IS_TOUCH } from "../utils/platform";
import { useI18n } from "../i18n";
import { localizeCommand } from "../utils/paletteLabels";

export interface PaletteCommand {
    id: string;
    label: string;
    /** Optional secondary description shown on the right (path, shortcut, etc). */
    hint?: string;
    /** Section label — items are grouped by this. */
    section: string;
    /** Material symbol icon name. */
    icon?: string;
    /** Extra search keywords (not visible). */
    keywords?: string;
    /** Non-actionable guidance (e.g. a partial or malformed line number). */
    disabled?: boolean;
    run: () => void;
}

interface CommandPaletteProps {
    isOpen: boolean;
    items: PaletteCommand[];
    onClose: () => void;
    /** Runs in the same flush as dismissal, only for a committed selection. */
    onBeforeRun?: (id: string) => void;
    /** Text to start with, e.g. ":" for go-to-line (Ctrl+G). */
    initialQuery?: string;
    /** Total lines in the open document, for the ":N" go-to-line mode. */
    lineCount?: number;
    onGoToLine?: (line: number) => void;
}

const MAX_RENDERED_RESULTS = 120;

interface PreparedQuery {
    terms: string[];
    phrase: string | null;
}

function prepareQuery(query: string): PreparedQuery {
    const trimmed = query.trim();
    if (!trimmed) return { terms: [], phrase: null };
    const terms = trimmed.toLowerCase().split(/\s+/);
    return { terms, phrase: terms.length > 1 ? terms.join(" ") : null };
}

function scoreItemPrepared(prepared: PreparedQuery, fields: string[]): number {
    const { terms, phrase } = prepared;
    if (terms.length === 0) return 0;
    // A phrase typed word for word beats a match on the same words in another
    // order: "Sort lines Z to A" ranked "Sort lines A to Z" first, so Enter
    // sorted the wrong way. EDIT-04.
    if (phrase !== null) {
        if (fields[0]?.toLowerCase().includes(phrase)) return 0;
        // PAL-06. A translated command keeps its English name among the
        // keywords. Keep the order of "Z to A" meaningful there, too.
        if (fields.some((field) => field.toLowerCase().includes(phrase))) return 1;
    }
    let total = phrase === null ? 0 : 2;
    for (let ti = 0; ti < terms.length; ti++) {
        const term = terms[ti];
        let best = -1;
        for (let fi = 0; fi < fields.length; fi++) {
            const s = fuzzyScoreLower(term, fields[fi]);
            if (s !== -1 && (best === -1 || s < best)) best = s;
        }
        if (best === -1) return -1;
        total += best;
    }
    return total;
}

/**
 * Score an item against a possibly multi-word query: every whitespace-separated
 * term must match one of the item's fields (so "fil new" finds "New file",
 * which a single fuzzy pass over the whole string never did). Lower = better;
 * -1 = no match.
 */
export function scoreItem(query: string, fields: string[]): number {
    return scoreItemPrepared(prepareQuery(query), fields);
}

/** Indices in `haystack` that pre-lowercased `n` matches, mirroring fuzzyScore's
 *  logic (substring first, then subsequence). Returns null when there's no match. */
function matchIndicesLower(n: string, haystack: string): number[] | null {
    if (!n) return null;
    const h = haystack.toLowerCase();
    const sub = h.indexOf(n);
    if (sub !== -1) {
        return Array.from({ length: n.length }, (_, i) => sub + i);
    }
    const out: number[] = [];
    let hi = 0;
    for (let ni = 0; ni < n.length; ni++) {
        const found = h.indexOf(n[ni], hi);
        if (found === -1) return null;
        out.push(found);
        hi = found + 1;
    }
    return out;
}

/** Render `label` with the characters matched by pre-split lowercased `terms`
 *  accented, so it's obvious why a result ranked where it did. */
function highlightLabelTerms(label: string, terms: readonly string[]): React.ReactNode {
    if (terms.length === 0) return label;
    const matched = new Set<number>();
    for (let ti = 0; ti < terms.length; ti++) {
        const idx = matchIndicesLower(terms[ti], label);
        if (idx) {
            for (const pos of idx) matched.add(pos);
        }
    }
    if (matched.size === 0) return label;
    const parts: React.ReactNode[] = [];
    let buf = "";
    let bufMatched = matched.has(0);
    const flush = (key: number) => {
        if (!buf) return;
        parts.push(
            bufMatched
                ? <mark key={key} className="bg-transparent text-[var(--accent-ink)] font-semibold">{buf}</mark>
                : <span key={key}>{buf}</span>
        );
        buf = "";
    };
    for (let i = 0; i < label.length; i++) {
        const m = matched.has(i);
        if (i > 0 && m !== bufMatched) {
            flush(i);
            bufMatched = m;
        }
        buf += label[i];
    }
    flush(label.length);
    return parts;
}

/** Tiny fzf-style ranker over a pre-lowercased needle. Returns -1 for no match,
 *  otherwise a score (lower = better). Uses a single indexOf for substring hits. */
function fuzzyScoreLower(n: string, haystack: string): number {
    if (!n) return 0;
    const h = haystack.toLowerCase();
    const sub = h.indexOf(n);
    if (sub !== -1) return sub; // substring match — best
    let hi = 0;
    let score = 0;
    let lastIdx = -1;
    for (let ni = 0; ni < n.length; ni++) {
        const found = h.indexOf(n[ni], hi);
        if (found === -1) return -1;
        if (lastIdx !== -1) score += (found - lastIdx);
        lastIdx = found;
        hi = found + 1;
    }
    return 1000 + score; // worse than substring matches
}

const PaletteRow = memo(function PaletteRow({
    cmd,
    idx,
    active,
    queryTerms,
    onHover,
    onSelect,
}: {
    cmd: PaletteCommand;
    idx: number;
    active: boolean;
    queryTerms: readonly string[];
    onHover: (id: string) => void;
    onSelect: (cmd: PaletteCommand) => void;
}) {
    return (
        <li role="none">
            <button
                type="button"
                disabled={cmd.disabled}
                aria-disabled={cmd.disabled}
                title={cmd.hint ? `${cmd.label} — ${cmd.hint}` : cmd.label}
                id={`palette-option-${idx}`}
                tabIndex={-1}
                role="option"
                aria-selected={active && !cmd.disabled}
                data-idx={idx}
                onMouseEnter={() => onHover(cmd.id)}
                onClick={() => onSelect(cmd)}
                className={`w-full min-h-10 flex disabled:cursor-default items-center gap-3 px-4 py-2 text-left transition-colors ${active && !cmd.disabled ? "bg-[var(--bg-hover)]" : ""}`}
            >
                <span className={`material-symbols-outlined text-[18px] shrink-0 ${active ? "text-[var(--accent-ink)]" : "text-[var(--text-secondary)]"}`} aria-hidden="true">
                    {cmd.icon ?? "chevron_right"}
                </span>
                <span className="flex-1 min-w-0 text-sm text-[var(--text-primary)] truncate">{highlightLabelTerms(cmd.label, queryTerms)}</span>
                {cmd.hint && !(IS_TOUCH && isShortcutHint(cmd.hint)) && (
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums truncate max-w-[42%] ml-2 shrink-0">
                        {cmd.hint}
                    </span>
                )}
            </button>
        </li>
    );
});

/** Keyboard-shortcut hints (Ctrl+P, Alt+J, F11…) are desktop affordances;
 *  touch devices hide them rather than advertise chords nobody can press. */
function isShortcutHint(hint: string): boolean {
    return /^(Ctrl|Alt|Shift|⌘|Meta)\+|^(Ctrl|Alt|Shift|⌘|Meta)$|^F\d{1,2}$/.test(hint.trim());
}

export function CommandPalette({ isOpen, items: rawItems, onClose, onBeforeRun, initialQuery, lineCount, onGoToLine }: CommandPaletteProps) {
    const { t, locale, revision } = useI18n();
    const items = useMemo(
        () => (isOpen ? rawItems.map((it) => localizeCommand(it, t)) : rawItems),
        // Both a language change and its later dictionary arrival update the rows.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [isOpen, rawItems, t, locale, revision],
    );
    const [query, setQuery] = useState("");
    const [activeId, setActiveId] = useState<string | null>(null);
    const dialogRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLUListElement>(null);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    // Reset state on open
    useLayoutEffect(() => {
        if (isOpen) {
            setQuery(initialQuery ?? "");
            setActiveId(null);
        }
    }, [isOpen, initialQuery]);

    // Focus input + trap, Escape to close
    useEffect(() => {
        if (!isOpen) return;
        // Trap first (captures the trigger for focus-restore on close), then
        // move focus into the search input. UX-01.
        const detach = attachFocusTrap(dialogRef.current);
        const input = dialogRef.current?.querySelector<HTMLInputElement>("input");
        input?.focus();
        const onKey = (e: KeyboardEvent) => {
            if (dismissOnEscape(e, dialogRef.current)) onCloseRef.current();
        };
        document.addEventListener("keydown", onKey);
        return () => {
            detach();
            document.removeEventListener("keydown", onKey);
        };
    }, [isOpen]);

    // Pre-split and lowercase query terms once per search (shared by scoring + label highlight).
    const preparedQuery = useMemo(() => (query.startsWith(":") ? { terms: [], phrase: null } : prepareQuery(query)), [query]);

    // Filtered + sorted result
    const ranked = useMemo<PaletteCommand[]>(() => {
        if (!isOpen) return [];
        // ":42" — go to line (VS Code / Sublime convention). NAV-10.
        if (query.startsWith(":")) {
            const digits = query.slice(1).trim();
            const n = Number(digits);
            const valid = !!onGoToLine && /^\d+$/.test(digits) && Number.isSafeInteger(n) && n >= 1;
            const line = valid ? Math.min(n, Math.max(1, lineCount ?? Infinity)) : 0;
            return [{
                id: "goto.line",
                disabled: !valid,
                label: valid
                    ? t("palette.gotoLine", { line })
                    : (lineCount ? t("palette.typeLineRange", { max: lineCount }) : t("palette.typeLine")),
                section: t("palette.goToLine"),
                icon: "move_down",
                run: () => {
                    if (valid) onGoToLine?.(line);
                },
            }];
        }
        if (preparedQuery.terms.length === 0) return items;
        const scored: Array<{ item: PaletteCommand; score: number }> = [];
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            const score = scoreItemPrepared(preparedQuery, [it.label, it.hint ?? "", it.keywords ?? "", it.section]);
            if (score !== -1) scored.push({ item: it, score });
        }
        scored.sort((a, b) => a.score - b.score);
        return scored.map((r) => r.item);
    }, [items, query, preparedQuery, isOpen, lineCount, onGoToLine, t, locale]);

    const visibleRanked = useMemo(
        () => (ranked.length > MAX_RENDERED_RESULTS ? ranked.slice(0, MAX_RENDERED_RESULTS) : ranked),
        [ranked],
    );

    // Group by section preserving order (capped to MAX_RENDERED_RESULTS rows)
    const grouped = useMemo(() => {
        const out: Array<{ section: string; items: PaletteCommand[] }> = [];
        const seen = new Map<string, number>();
        for (const it of visibleRanked) {
            const idx = seen.get(it.section);
            if (idx === undefined) {
                seen.set(it.section, out.length);
                out.push({ section: it.section, items: [it] });
            } else {
                out[idx].items.push(it);
            }
        }
        return out;
    }, [visibleRanked]);

    const handleSelectCmd = useCallback((cmd: PaletteCommand) => {
        if (cmd.disabled) return;
        // PAL-08. Release the focus trap first. Otherwise its cleanup
        // restores the old trigger over a command that synchronously
        // focuses the document, Find, or a newly opened control.
        flushSync(() => {
            onCloseRef.current();
            onBeforeRun?.(cmd.id);
        });
        cmd.run();
    }, [onBeforeRun]);

    // Visual render order matches `grouped`, not global score-sorted `ranked`,
    // so keyboard navigation & Enter stay aligned with the highlighted row.
    const flatItems = useMemo(() => grouped.flatMap((g) => g.items), [grouped]);

    // PAL-07. Folder and heading results can arrive after a keyboard
    // or pointer choice. Follow that command through a reorder. If it
    // vanishes or leaves the visible set, Enter must not run its neighbor.
    const activeIdx = activeId === null ? 0 : flatItems.findIndex((item) => item.id === activeId);

    // Auto-scroll active row into view
    useEffect(() => {
        const list = listRef.current;
        if (!list) return;
        const active = list.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
        active?.scrollIntoView?.({ block: "nearest" });
    }, [activeIdx, query, isOpen]);

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (!(e.target instanceof HTMLInputElement) || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (flatItems.length === 0) return;
            const index = e.key === "ArrowDown"
                ? (activeIdx + 1) % flatItems.length
                : (Math.max(activeIdx, 0) - 1 + flatItems.length) % flatItems.length;
            setActiveId(flatItems[index].id);
        } else if (e.key === "Enter") {
            e.preventDefault();
            const cmd = flatItems[activeIdx];
            if (cmd && !e.repeat) handleSelectCmd(cmd);
        }
    };

    if (!isOpen) return null;

    let runningIdx = -1;
    const activeOptionId = flatItems[activeIdx] ? `palette-option-${activeIdx}` : undefined;

    return (
        <div className="fixed inset-0 z-[110] flex items-start justify-center pt-[min(12vh,5rem)]" role="dialog" aria-modal="true" aria-label={t("shortcuts.item.palette")}>
            <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />

            <div
                ref={dialogRef}
                // NAV-14: capped to the window, and the list is what gives way.
                // At the 400px minimum height the end of the list and the
                // footer were below the window edge.
                className="relative z-10 w-[640px] max-w-[92vw] max-h-[calc(100dvh-min(12vh,5rem)-1rem-var(--keyboard-inset,0px))] flex flex-col bg-[var(--bg-secondary)] border border-[var(--border)] rounded-[var(--radius-lg)] shadow-2xl overflow-hidden animate-fade-in"
                onKeyDown={onKeyDown}
            >
                <div className="flex items-center gap-3 px-4 py-3 border-b border-[var(--border)]">
                    <span className="material-symbols-outlined text-[20px] text-[var(--text-secondary)]" aria-hidden="true">search</span>
                    <input
                        type="text"
                        role="combobox"
                        aria-expanded={isOpen}
                        aria-autocomplete="list"
                        aria-invalid={query.startsWith(":") && query.slice(1).trim().length > 0 && !!flatItems[0]?.disabled}
                        aria-controls="command-palette-listbox"
                        aria-activedescendant={activeOptionId}
                        value={query}
                        onChange={(e) => {
                            setQuery(e.target.value);
                            setActiveId(null); // A new query selects its own best match. PAL-05.
                        }}
                        placeholder={t("palette.placeholder")}
                        aria-label={t("palette.ariaLabel")}
                        className="flex-1 min-w-0 bg-transparent text-[var(--text-primary)] outline-none text-sm placeholder:text-[var(--text-muted)]"
                    />
                    <button type="button" title={t("common.close")} aria-label={t("common.close")} onClick={onClose}
                        className="panel-close min-w-9 min-h-9 flex items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] rounded">
                        {IS_TOUCH ? <CloseIcon size={20} /> :
                            <kbd className="px-1.5 py-0.5 text-[11px] font-mono rounded border border-[var(--border)] bg-[var(--bg-input)]">Esc</kbd>}
                    </button>
                </div>

                <ul id="command-palette-listbox" ref={listRef} className="flex-1 min-h-0 max-h-[420px] overflow-y-auto py-1" role="listbox" aria-label={t("palette.ariaLabel")}>
                    {flatItems.length === 0 ? (
                        <li role="option" aria-disabled="true" aria-selected="false" className="px-4 py-6 text-center text-sm text-[var(--text-secondary)]">{t("findBar.noResults")}</li>
                    ) : grouped.map((g) => (
                        <li key={g.section} role="group" aria-label={g.section}>
                            <div aria-hidden="true" className="px-4 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                                {g.section}
                            </div>
                            <ul role="none">
                                {g.items.map((cmd) => {
                                    runningIdx++;
                                    const idx = runningIdx;
                                    return (
                                        <PaletteRow
                                            key={cmd.id}
                                            cmd={cmd}
                                            idx={idx}
                                            active={idx === activeIdx}
                                            queryTerms={preparedQuery.terms}
                                            onHover={setActiveId}
                                            onSelect={handleSelectCmd}
                                        />
                                    );
                                })}
                            </ul>
                        </li>
                    ))}
                </ul>

                <div className="px-4 py-1.5 text-[10px] text-[var(--text-muted)] border-t border-[var(--border-subtle)] bg-[var(--bg-titlebar)] flex items-center gap-3">
                    {/* ↑↓/↵ hint chips are keyboard affordances; touch users
                        navigate by tapping, so only the count stays. */}
                    {!IS_TOUCH && (
                        <span className="flex items-center gap-3">
                            <span><kbd className="px-1 font-mono rounded border border-[var(--border)] bg-[var(--bg-input)]">↑↓</kbd> {t("palette.navigate")}</span>
                            <span><kbd className="px-1 font-mono rounded border border-[var(--border)] bg-[var(--bg-input)]">↵</kbd> {t("palette.run")}</span>
                        </span>
                    )}
                    <span role="status" className="ml-auto">
                        {ranked.length > MAX_RENDERED_RESULTS
                            ? t("palette.resultsCapped", { shown: MAX_RENDERED_RESULTS, total: ranked.length })
                            : t("palette.results", { count: ranked.length })}
                    </span>
                </div>
            </div>
        </div>
    );
}
