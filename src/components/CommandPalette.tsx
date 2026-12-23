import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { attachFocusTrap } from "../utils/focusTrap";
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
    run: () => void;
}

interface CommandPaletteProps {
    isOpen: boolean;
    items: PaletteCommand[];
    onClose: () => void;
    /** Text to start with, e.g. ":" for go-to-line (Ctrl+G). */
    initialQuery?: string;
    /** Total lines in the open document, for the ":N" go-to-line mode. */
    lineCount?: number;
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
    if (phrase !== null && fields[0]?.toLowerCase().includes(phrase)) return 0;
    let total = 0;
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
    onHover: (idx: number) => void;
    onSelect: (cmd: PaletteCommand) => void;
}) {
    return (
        <li>
            <button
                id={`palette-option-${idx}`}
                tabIndex={-1}
                role="option"
                aria-selected={active}
                data-idx={idx}
                onMouseEnter={() => onHover(idx)}
                onClick={() => onSelect(cmd)}
                className={`w-full flex items-center gap-3 px-4 py-2 text-left transition-colors ${active ? "bg-[var(--bg-hover)]" : ""}`}
            >
                <span className={`material-symbols-outlined text-[18px] shrink-0 ${active ? "text-[var(--accent-ink)]" : "text-[var(--text-secondary)]"}`} aria-hidden="true">
                    {cmd.icon ?? "chevron_right"}
                </span>
                <span className="flex-1 min-w-0 text-sm text-[var(--text-primary)] truncate">{highlightLabelTerms(cmd.label, queryTerms)}</span>
                {cmd.hint && !(IS_TOUCH && isShortcutHint(cmd.hint)) && (
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums truncate ml-2 shrink-0">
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

export function CommandPalette({ isOpen, items: rawItems, onClose, initialQuery, lineCount }: CommandPaletteProps) {
    const { t, locale } = useI18n();
    const items = useMemo(
        () => (isOpen ? rawItems.map((it) => localizeCommand(it, t)) : rawItems),
        // `t` never changes identity; `locale` is what makes this recompute.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [isOpen, rawItems, t, locale],
    );
    const [query, setQuery] = useState("");
    const [activeIdx, setActiveIdx] = useState(0);
    const dialogRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLUListElement>(null);

    // Reset state on open
    useEffect(() => {
        if (isOpen) {
            setQuery(initialQuery ?? "");
            setActiveIdx(0);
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
            if (e.key === "Escape") {
                e.preventDefault();
                onClose();
            }
        };
        document.addEventListener("keydown", onKey);
        return () => {
            detach();
            document.removeEventListener("keydown", onKey);
        };
    }, [isOpen, onClose]);

    // Pre-split and lowercase query terms once per search (shared by scoring + label highlight).
    const preparedQuery = useMemo(() => (query.startsWith(":") ? { terms: [], phrase: null } : prepareQuery(query)), [query]);

    // Filtered + sorted result
    const ranked = useMemo(() => {
        if (!isOpen) return [];
        // ":42" — go to line (VS Code / Sublime convention). NAV-10.
        if (query.startsWith(":")) {
            const n = parseInt(query.slice(1).trim(), 10);
            const max = lineCount ?? Infinity;
            const valid = Number.isFinite(n) && n >= 1;
            const line = valid ? Math.min(n, max) : 0;
            return [{
                id: "goto.line",
                label: valid
                    ? t("palette.gotoLine", { line })
                    : (lineCount ? t("palette.typeLineRange", { max: lineCount }) : t("palette.typeLine")),
                section: t("palette.goToLine"),
                icon: "move_down",
                run: () => {
                    if (valid) window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line } }));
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
    }, [items, query, preparedQuery, isOpen, lineCount, t]);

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
        onClose();
        cmd.run();
    }, [onClose]);

    // Visual render order matches `grouped`, not global score-sorted `ranked`,
    // so keyboard navigation & Enter stay aligned with the highlighted row.
    const flatItems = useMemo(() => grouped.flatMap((g) => g.items), [grouped]);

    // Keep activeIdx valid when results change. Functional update so React
    // bails out via Object.is when no clamp is needed — otherwise this effect
    // would queue a setState on every render where activeIdx is already in
    // range, triggering the same setState-in-effect pattern that caused the
    // earlier "Maximum update depth" crash.
    useEffect(() => {
        setActiveIdx((prev) => (prev >= flatItems.length ? 0 : prev));
    }, [flatItems.length]);

    // A new query, a new best match: Enter used to run whichever row the old
    // position happened to point at. PAL-05.
    useEffect(() => { setActiveIdx(0); }, [query]);

    // Auto-scroll active row into view
    useEffect(() => {
        const list = listRef.current;
        if (!list) return;
        const active = list.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
        active?.scrollIntoView?.({ block: "nearest" });
    }, [activeIdx]);

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIdx((i) => (flatItems.length === 0 ? 0 : (i + 1) % flatItems.length));
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIdx((i) => (flatItems.length === 0 ? 0 : (i - 1 + flatItems.length) % flatItems.length));
        } else if (e.key === "Enter") {
            e.preventDefault();
            const cmd = flatItems[activeIdx];
            if (cmd) {
                onClose();
                cmd.run();
            }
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
                className="relative z-10 w-[640px] max-w-[92vw] max-h-[calc(100dvh-min(12vh,5rem)-1rem)] flex flex-col bg-[var(--bg-secondary)] border border-[var(--border)] rounded-[var(--radius-lg)] shadow-2xl overflow-hidden animate-fade-in"
                onKeyDown={onKeyDown}
            >
                <div className="flex items-center gap-3 px-4 py-3 border-b border-[var(--border)]">
                    <span className="material-symbols-outlined text-[20px] text-[var(--text-secondary)]" aria-hidden="true">search</span>
                    <input
                        type="text"
                        role="combobox"
                        aria-expanded={isOpen}
                        aria-controls="command-palette-listbox"
                        aria-activedescendant={activeOptionId}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={t("palette.placeholder")}
                        aria-label={t("palette.ariaLabel")}
                        className="flex-1 bg-transparent text-[var(--text-primary)] outline-none text-sm placeholder:text-[var(--text-muted)]"
                    />
                    {!IS_TOUCH && (
                        <kbd className="px-1.5 py-0.5 text-[11px] font-mono rounded border border-[var(--border)] bg-[var(--bg-input)] text-[var(--text-muted)]">Esc</kbd>
                    )}
                </div>

                <ul id="command-palette-listbox" ref={listRef} className="flex-1 min-h-0 max-h-[420px] overflow-y-auto py-1" role="listbox">
                    {flatItems.length === 0 ? (
                        <li className="px-4 py-6 text-center text-sm text-[var(--text-secondary)]">{t("findBar.noResults")}</li>
                    ) : grouped.map((g) => (
                        <li key={g.section}>
                            <div className="px-4 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                                {g.section}
                            </div>
                            <ul>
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
                                            onHover={setActiveIdx}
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
                    <span className="ml-auto">
                        {ranked.length > MAX_RENDERED_RESULTS
                            ? t("palette.resultsCapped", { shown: MAX_RENDERED_RESULTS, total: ranked.length })
                            : t("palette.results", { count: ranked.length })}
                    </span>
                </div>
            </div>
        </div>
    );
}
