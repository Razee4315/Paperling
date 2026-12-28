import { CloseIcon } from "./CloseIcon";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { IS_MOBILE } from "../utils/platform";
import { useI18n } from "../i18n";

/**
 * The one find-in-document mechanism (FIND-01). A single bar UI + behaviour
 * (debounce, clear-on-change, N-of-M, next/prev, Esc/Enter) drives a
 * `FindController` — the only surface-specific part. Cmd-F searches two genuinely
 * different surfaces, so there are two thin adapters behind this one component:
 *
 *   • the CodeMirror source text (code/split mode) — see CodeEditor's controller,
 *     which supports replace + regex and highlights matches with editor
 *     decorations;
 *   • the rendered markdown DOM (reader mode) — see createPreviewFindController,
 *     which is find-only and highlights with the CSS Custom Highlight API.
 *
 * Everything the user sees and feels is this component; the adapters only find,
 * highlight and (for the editor) replace.
 */

export interface FindOpts {
    caseSensitive: boolean;
    regex: boolean;
}

export interface FindResult {
    /** Number of matches found. */
    count: number;
    /** More matches exist than are painted. Replace All still covers all of them. */
    capped?: boolean;
    /** Which match to emphasise first (e.g. the one at/after the caret), or -1. */
    activeIndex: number;
    /** Recognize the one prop echo of an already searched literal edit. */
    matchesRevision?: (revision: unknown) => boolean;
}

export interface FindController {
    /** Source-text surfaces show the replace row; rendered-HTML surfaces don't. */
    supportsReplace: boolean;
    /** Regex only makes sense over source text, so the toggle is surface-gated. */
    supportsRegex: boolean;
    /** Half-typed regex reads as "Invalid pattern" rather than "No results". */
    isValidPattern(query: string, opts: FindOpts): boolean;
    /** True for a pattern that would freeze the window; checked before searching. */
    isTooSlow?(query: string, opts: FindOpts): Promise<boolean>;
    /** Recompute + paint every match; returns the count and where to start. */
    search(query: string, opts: FindOpts): FindResult;
    /** Emphasise + optionally reveal match #index (0-based); no-op if out of range. */
    setActive(index: number, reveal?: boolean): void;
    /** Remove every highlight this controller painted. */
    clear(): void;
    /**
     * Replace match #index. Present only when supportsReplace. Re-searches
     * synchronously and returns the FRESH result so the bar can advance to the
     * next match immediately — the old match list is stale after any
     * replacement of a different length, and acting on it again inside the
     * search debounce window spliced at shifted offsets (FIND-02).
     */
    replaceActive?(index: number, replacement: string, query: string, opts: FindOpts): FindResult | void;
    /** Replace every match; returns the fresh (usually empty) result. */
    replaceAll?(replacement: string, query: string, opts: FindOpts): FindResult | void;
}

interface FindBarProps {
    isOpen: boolean;
    initialMode?: "find" | "replace";
    controller: FindController;
    /** Changes whenever the searchable content changes; re-runs the search. */
    revision: unknown;
    onClose: () => void;
    /**
     * Bumped on every open request (Ctrl+F, menu, palette), including while
     * the bar is already open. `text` is the selection to search for, if any.
     * Every editor (VS Code, Obsidian, Typora, browsers) pre-fills find with
     * the selected word and re-focuses the field on a repeat Ctrl+F; Paperling
     * did neither, so the query had to be retyped and a second Ctrl+F from
     * the editor did nothing visible. FIND-06/07.
     */
    openRequest?: { nonce: number; text?: string };
}

/** Search quickly while the query is being typed (search-as-you-type), and
 *  more lazily when only the document changed underneath an open bar. FIND-09. */
const QUERY_DEBOUNCE_MS = 90;
const REVISION_DEBOUNCE_MS = 350;

/** A selection worth seeding find with: one line, not huge, not blank. */
export function findSeedFromSelection(text: string | null | undefined): string | undefined {
    if (!text || text.includes("\n") || text.length > 200 || !text.trim()) return undefined;
    return text;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// FIND-16. The search text can be a selection copied from a private note.
// Keep both text fields while the bar is mounted. Only preferences should
// survive a restart, including when upgrading an older stored state.
const FIND_STATE_KEY = "paperling.find.state";
interface FindState { query: string; replacement: string; caseSensitive: boolean; regex: boolean; showReplace: boolean }
const loadFindState = (): FindState => {
    const initial = { query: "", replacement: "", caseSensitive: false, regex: false, showReplace: false };
    try {
        const raw = JSON.parse(localStorage.getItem(FIND_STATE_KEY) || "{}") as Partial<FindState> | null;
        return { ...initial, caseSensitive: raw?.caseSensitive === true, regex: raw?.regex === true, showReplace: raw?.showReplace === true };
    } catch { return initial; }
};

export const FindBar = memo(function FindBar({ isOpen, initialMode = "find", controller, revision, onClose, openRequest }: FindBarProps) {
    const { t } = useI18n();
    const [findState, setFindState] = useState<FindState>(loadFindState);
    const showReplacePreference = findState.showReplace;
    useEffect(() => {
        try {
            const prefs = { caseSensitive: findState.caseSensitive, regex: findState.regex, showReplace: showReplacePreference };
            localStorage.setItem(FIND_STATE_KEY, JSON.stringify(prefs));
        } catch { /* Private mode or unavailable local storage. */ }
    }, [findState.caseSensitive, findState.regex, showReplacePreference]);
    const { query, replacement, caseSensitive, regex } = findState;
    const showReplace = findState.showReplace && controller.supportsReplace;
    const [activeIdx, setActiveIdx] = useState(-1);
    const [count, setCount] = useState(0);
    const [searchVersion, setSearchVersion] = useState(0);
    const [invalid, setInvalid] = useState<false | "pattern" | "slow">(false);
    const inputRef = useRef<HTMLInputElement>(null);
    const replacementRef = useRef<HTMLInputElement>(null);
    const shouldRevealRef = useRef(true);

    const useRegex = regex && controller.supportsRegex;

    const setQuery = (v: string) => setFindState((s) => ({ ...s, query: v }));
    const setReplacement = (v: string) => setFindState((s) => ({ ...s, replacement: v }));

    const prevOpenRef = useRef(false);
    useEffect(() => {
        const openedNow = isOpen && !prevOpenRef.current;
        prevOpenRef.current = isOpen;
        if (openedNow && initialMode === "replace" && controller.supportsReplace) {
            setFindState((s) => (s.showReplace ? s : { ...s, showReplace: true }));
        }
        if (isOpen) {
            inputRef.current?.focus();
            inputRef.current?.select();
        }
    }, [isOpen, initialMode, controller.supportsReplace, setFindState]);

    // An open request (possibly on an already-open bar) seeds the query from
    // the selection and puts the caret back in the field. FIND-06/07.
    const lastRequestRef = useRef<number | undefined>(undefined);
    useEffect(() => {
        if (!openRequest || openRequest.nonce === lastRequestRef.current) return;
        lastRequestRef.current = openRequest.nonce;
        const seed = openRequest.text;
        const forceReplace = initialMode === "replace" && controller.supportsReplace;
        if (seed || forceReplace) {
            setFindState((s) => ({
                ...s,
                ...(seed ? { query: s.regex && controller.supportsRegex ? escapeRegex(seed) : seed } : {}),
                ...(forceReplace ? { showReplace: true } : {}),
            }));
        }
        // After the render that applies the seed, so select() covers it.
        const frame = requestAnimationFrame(() => {
            inputRef.current?.focus();
            inputRef.current?.select();
        });
        return () => cancelAnimationFrame(frame);
    }, [openRequest, initialMode, controller, setFindState]);

    // Clear the previous highlights the instant the query (or its options)
    // changes, so nothing stale lingers on screen during the debounce window —
    // only matches for the settled query are ever painted. Navigation (next/prev)
    // doesn't touch these deps, so moving the active match never blanks the rest.
    useEffect(() => {
        controller.clear();
    }, [query, caseSensitive, regex, controller]);

    // Recompute matches (debounced) when the query, its options, or the content
    // changes. Editor keystrokes bump `revision`, so matches track live edits.
    const lastSearchKeyRef = useRef("");
    const searchKey = `${query}\u0000${caseSensitive}\u0000${useRegex}`;
    // FIND-17. A result belongs to a query *and* a document revision.
    // A single pending frame must not permit stale navigation or replacement.
    const [settled, setSettled] = useState<{
        key: string; revision: unknown; controller: FindController;
        capped?: boolean; matchesRevision?: FindResult["matchesRevision"];
    } | null>(null);
    const ready = settled !== null && settled.key === searchKey && settled.controller === controller
        && (Object.is(settled.revision, revision) || (!useRegex && settled.matchesRevision?.(revision) === true));
    useEffect(() => {
        // FIND-19. The controlled editor just echoed our own replacement.
        // Keep its fresh result usable on the next Enter and drop the old
        // snapshot. Regex edits always need a new safety probe.
        if (isOpen && ready) {
            setSettled((current) => current?.matchesRevision && !Object.is(current.revision, revision)
                ? { ...current, revision, matchesRevision: undefined } : current);
            return;
        }
        setSettled(null);
        setInvalid(false);
        if (!isOpen) { lastSearchKeyRef.current = ""; return; }
        const q = query;
        const opts: FindOpts = { caseSensitive, regex: useRegex };
        if (!q) {
            lastSearchKeyRef.current = "";
            controller.clear();
            setCount(0);
            setActiveIdx(-1);
            setInvalid(false);
            return;
        }
        if (!controller.isValidPattern(q, opts)) {
            controller.clear();
            setCount(0);
            setActiveIdx(-1);
            setInvalid("pattern");
            return;
        }
        const key = searchKey;
        const passiveRevision = key === lastSearchKeyRef.current;
        const delay = passiveRevision ? REVISION_DEBOUNCE_MS : QUERY_DEBOUNCE_MS;
        let superseded = false;
        const id = window.setTimeout(async () => {
            if (useRegex && controller.isTooSlow) {
                const slow = await controller.isTooSlow(q, opts).catch(() => true);
                if (superseded) return;
                if (slow) {
                    controller.clear();
                    setCount(0);
                    setActiveIdx(-1);
                    setInvalid("slow");
                    return;
                }
            }
            lastSearchKeyRef.current = key;
            shouldRevealRef.current = !passiveRevision;
            const { count: n, activeIndex, capped } = controller.search(q, opts);
            setSettled({ key, revision, controller, capped });
            setInvalid(false);
            setCount(n);
            setActiveIdx(n > 0 ? activeIndex : -1);
            setSearchVersion((v) => v + 1);
            if (n === 0) controller.clear();
        }, delay);
        return () => {
            superseded = true;
            window.clearTimeout(id);
        };
    }, [isOpen, query, caseSensitive, regex, useRegex, revision, controller, ready]);

    // Emphasise + optionally reveal the active match whenever it (or the result
    // set) changes. Passive revision refreshes pass reveal=false so typing in
    // the editor never yanks selection/scroll away from the user.
    useEffect(() => {
        if (ready && activeIdx >= 0 && activeIdx < count) {
            const reveal = shouldRevealRef.current;
            shouldRevealRef.current = true;
            controller.setActive(activeIdx, reveal);
        }
    }, [activeIdx, count, searchVersion, controller, ready]);

    // Drop every highlight when the bar closes or unmounts.
    useEffect(() => {
        if (!isOpen) controller.clear();
    }, [isOpen, controller]);
    useEffect(() => () => controller.clear(), [controller]);

    const move = (step: 1 | -1) => {
        if (!ready || !count) return;
        shouldRevealRef.current = true;
        // FIND-20. After scrolling away, a sole result still needs to be
        // revealed. React otherwise ignores the unchanged index.
        if (count === 1) setSearchVersion((version) => version + 1);
        setActiveIdx((i) => (i + step + count) % count);
    };
    const next = () => move(1);
    const prev = () => move(-1);

    const adoptReplacement = useCallback((fresh: FindResult | void) => {
        if (!fresh || useRegex) return;
        setSettled({ key: searchKey, revision, controller, capped: fresh.capped, matchesRevision: fresh.matchesRevision });
        setCount(fresh.count);
        setActiveIdx(fresh.count > 0 ? fresh.activeIndex : -1);
        setSearchVersion((v) => v + 1);
    }, [searchKey, revision, controller, useRegex]);

    const replaceCurrent = useCallback(() => {
        // The matches on screen still belong to the previous search text, and a new
        // pattern may be one that never ends. FIND-11.
        if (!ready || !showReplace || activeIdx < 0 || !controller.replaceActive || lastSearchKeyRef.current !== searchKey) return;
        shouldRevealRef.current = true;
        // Adopt the fresh result: the active index lands on the next match
        // (the caret was just advanced past the replacement), so repeated
        // Replace presses walk the list like VS Code (FIND-03).
        adoptReplacement(controller.replaceActive(activeIdx, replacement, query, { caseSensitive, regex: useRegex }));
    }, [activeIdx, controller, replacement, query, caseSensitive, useRegex, searchKey, ready, showReplace, adoptReplacement]);
    const replaceAll = useCallback(() => {
        if (!ready || !showReplace || count === 0 || !controller.replaceAll || lastSearchKeyRef.current !== searchKey) return;
        shouldRevealRef.current = true;
        adoptReplacement(controller.replaceAll(replacement, query, { caseSensitive, regex: useRegex }));
    }, [count, controller, replacement, query, caseSensitive, useRegex, searchKey, ready, showReplace, adoptReplacement]);

    const handleKey = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
            e.preventDefault();
            onClose();
        } else if (e.key === "Enter") {
            // On a button, Enter presses that button. KEY-01.
            if ((e.target as HTMLElement).closest("button")) return;
            e.preventDefault();
            if (e.shiftKey) prev();
            else next();
        }
    };

    // Enter in the REPLACE field replaces (and advances), it does not navigate
    // — the dialog-level Enter is "next match", which made the advertised
    // keyboard flow "query → Tab → Enter" navigate instead of replacing
    // (FIND-04). Shift+Enter still goes to the previous match.
    const handleReplaceKey = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            if (e.shiftKey) prev();
            else replaceCurrent();
        }
    };

    if (!isOpen) return null;

    const totalLabel = invalid
        ? t(invalid === "slow" ? "findBar.slowPattern" : "findBar.invalidPattern")
        : !query ? ""
            : !ready ? t("search.searching")
                : count === 0 ? t("findBar.noResults")
                    : t("findBar.matchOf", { current: activeIdx + 1, total: count });

    // FIND-22. Keep the live count with the navigation controls. On a phone
    // these follow Close in the tab order and can wrap to the next row.
    const navButtons = (
        <>
            <span role="status" className={`tabular-nums [overflow-wrap:anywhere] ${IS_MOBILE ? "flex-1 min-w-0 text-xs" : "w-20 min-w-0 text-right text-[11px]"} ${invalid ? "text-[var(--danger)]" : "text-[var(--text-secondary)]"}`}>
                {totalLabel}
            </span>
            <button disabled={!ready || !count} onClick={prev} title={t("findBar.prevTitle")} aria-label={t("findBar.prevAria")} className="w-6 h-6 rounded disabled:opacity-40 enabled:hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center">
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">keyboard_arrow_up</span>
            </button>
            <button disabled={!ready || !count} onClick={next} title={t("findBar.nextTitle")} aria-label={t("findBar.nextAria")} className="w-6 h-6 rounded disabled:opacity-40 enabled:hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center">
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">keyboard_arrow_down</span>
            </button>
            <button
                onClick={() => setFindState((s) => ({ ...s, caseSensitive: !s.caseSensitive }))}
                aria-pressed={caseSensitive}
                title={t("findBar.matchCase")}
                aria-label={`${t("findBar.matchCase")} (Aa)`}
                className={`w-6 h-6 rounded text-[12px] font-bold flex items-center justify-center ${caseSensitive ? "bg-[var(--accent)] text-[var(--accent-text)]" : "hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"}`}
            >
                Aa
            </button>
            {controller.supportsRegex && (
                <button
                    onClick={() => setFindState((s) => ({ ...s, regex: !s.regex }))}
                    aria-pressed={regex}
                    title={t("findBar.regex")}
                    aria-label={t("findBar.regex")}
                    className={`w-6 h-6 rounded text-[12px] font-mono flex items-center justify-center ${regex ? "bg-[var(--accent)] text-[var(--accent-text)]" : "hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"}`}
                >
                    .*
                </button>
            )}
        </>
    );

    return (
        <div
            role="dialog"
            aria-label={controller.supportsReplace ? t("findBar.dialogReplaceAria") : t("findBar.dialogFindAria")}
            className="find-bar absolute top-2 right-2 z-40 max-h-[calc(100%-1rem)] overflow-y-auto bg-[var(--bg-secondary)] border border-[var(--border)] rounded-lg shadow-xl px-2 py-2 flex flex-col gap-2 animate-fade-in-down"
            // Never wider than its pane: at the smallest window in Split view the
            // close button was cut off. RLL-12.
            style={IS_MOBILE ? undefined : { width: controller.supportsReplace ? 432 : 360, maxWidth: "calc(100% - 1rem)" }}
            onKeyDown={handleKey}
            // FIND-23. Keep the field and IME in place between taps on the
            // controls. Leave text selection and keyboard navigation alone.
            onMouseDown={IS_MOBILE ? (event) => {
                if (event.button !== 0 || !(event.target instanceof Element) || !event.target.closest("button")) return;
                const active = event.currentTarget.ownerDocument.activeElement;
                if (active === inputRef.current || active === replacementRef.current) event.preventDefault();
            } : undefined}
        >
            <div className={`find-entry flex items-center gap-x-2 gap-y-1 ${IS_MOBILE ? "" : "flex-wrap"}`}>
                {controller.supportsReplace && (
                    <button
                        type="button"
                        onClick={() => {
                            if (IS_MOBILE && showReplace && replacementRef.current?.matches(":focus")) inputRef.current?.focus();
                            setFindState((s) => ({ ...s, showReplace: !s.showReplace }));
                        }}
                        aria-expanded={showReplace}
                        aria-label={showReplace ? t("findBar.hideReplace") : t("findBar.showReplace")}
                        className="flex items-center justify-center w-6 h-6 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
                    >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                            {showReplace ? "expand_less" : "expand_more"}
                        </span>
                    </button>
                )}
                <input
                    ref={inputRef}
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t("findBar.placeholder")}
                    enterKeyHint="search"
                    className={`flex-1 ${IS_MOBILE ? "min-w-0" : "min-w-[7rem]"} px-2 py-1 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded text-[var(--text-primary)] outline-none focus:border-[var(--accent)]`}
                    aria-label={t("findBar.findTextAria")}
                />
                {!IS_MOBILE && <div className="find-tools flex items-center gap-2">{navButtons}</div>}
                <button onClick={onClose} title={t("findBar.closeTitle")} aria-label={t("findBar.closeAria")} className="panel-close w-6 h-6 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center">
                    <CloseIcon size={16} />
                </button>
            </div>

            {IS_MOBILE && (
                <div className="find-tools flex flex-wrap items-center gap-1">
                    {navButtons}
                </div>
            )}
            {ready && settled?.capped && (
                <div role="note" className="text-xs text-[var(--text-secondary)] max-w-prose">
                    {controller.supportsReplace ? t("findBar.capped", { count }) : `${count}+`}
                </div>
            )}

            {controller.supportsReplace && showReplace && (
                <div className={`find-replacement flex flex-wrap items-center gap-y-1 ${IS_MOBILE ? "pl-[calc(44px+0.5rem)] gap-x-1" : "pl-8 gap-x-2"}`}>
                    <input
                        ref={replacementRef}
                        type="text"
                        value={replacement}
                        onChange={(e) => setReplacement(e.target.value)}
                        onKeyDown={handleReplaceKey}
                        placeholder={t("findBar.replacePlaceholder")}
                        enterKeyHint="done"
                        className={`flex-1 ${IS_MOBILE ? "min-w-[min(9rem,100%)]" : "min-w-[7rem]"} px-2 py-1 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded text-[var(--text-primary)] outline-none focus:border-[var(--accent)]`}
                        aria-label={t("findBar.replaceAria")}
                    />
                    <div className={`flex flex-wrap items-center max-w-full gap-y-1 ${IS_MOBILE ? "gap-x-1 [&>button]:px-1.5" : "gap-x-2"}`}>
                        <button
                            onClick={replaceCurrent}
                            disabled={!ready || activeIdx < 0}
                            className="px-2 py-1 text-xs rounded bg-[var(--bg-input)] border border-[var(--border)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-not-allowed max-w-full [overflow-wrap:anywhere]"
                        >
                            {t("findBar.replace")}
                        </button>
                        <button
                            onClick={replaceAll}
                            disabled={!ready || count === 0}
                            className="px-2 py-1 text-xs rounded bg-[var(--bg-input)] border border-[var(--border)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-not-allowed max-w-full [overflow-wrap:anywhere]"
                        >
                            {t("findBar.replaceAll")}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
});
