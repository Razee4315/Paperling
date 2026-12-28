/**
 * Editor ⇄ preview scroll sync, and "keep my place" across view-mode switches.
 *
 * Each side (the CodeMirror editor, the preview <main>) registers a Scroller.
 * The sync is LINE-anchored: the side that scrolled reports which source line
 * sits at its top edge, and the other side scrolls that same line to its top.
 * The old version mirrored the scroll FRACTION, which drifts badly whenever
 * the two sides have different shapes — an image, a table or a long code
 * block is a few source lines but a tall rendered block, so halfway down the
 * source was nowhere near halfway down the preview. SYNC-01.
 *
 * The fraction path is kept for the ends (top/bottom must line up exactly
 * even when the last lines render taller or shorter) and as a fallback for a
 * side that can't map lines yet.
 *
 * To avoid feedback loops, when we set the position programmatically on side
 * X we mark X as "ignoring" for a short window — its native scroll handler
 * fires from the imperative scrollTop change, and we drop that echo. A fresh
 * wheel, touch, key or pointer gesture takes precedence over the timer.
 */

export interface Scroller {
    setFraction: (fraction: number) => void;
    /** Content-relative source line (1-based, fractional) at the top edge, or
     *  null when unknown (hidden pane, nothing rendered yet). */
    getTopLine?: () => number | null;
    /** Scroll so this (fractional) source line sits at the top edge. A
     *  `handoff` call (view-mode switch) may also bring the caret along. */
    scrollToLine?: (line: number, opts?: HandoffOptions) => void;
    /** The current bottom is a temporary end while more blocks render. */
    isPartial?: () => boolean;
    /** A direct user gesture supersedes any deferred scroll replay. */
    cancelPendingScroll?: () => void;
}

export type SyncSide = "code" | "preview";

export interface HandoffOptions {
    /** A view-mode switch, not a continuous sync: the pane was just shown. */
    handoff?: boolean;
    /** Also focus the pane (entering the editor from the reader). */
    focus?: boolean;
}

export interface ScrollSync {
    /** Side X registers its imperative scroller. */
    register: (side: SyncSide, scroller: Scroller | null) => void;
    /** Side X reports a scroll (user-driven or not); fraction is 0..1. */
    notify: (side: SyncSide, fraction: number) => void;
    /** A fresh scroll gesture on side X, before its native scroll fires. */
    userInput: (side: SyncSide) => void;
    /** Disable / enable syncing (used to turn off in non-split modes). */
    setEnabled: (enabled: boolean) => void;
    /** Top line side X last reported while it was visible (null = never). */
    lastTopLine: (side: SyncSide) => number | null;
    /**
     * Put `to` where `from` was: used when the view mode switches, so the
     * editor opens at the paragraph you were reading (and vice versa) instead
     * of wherever it was left. MODE-01.
     */
    handoff: (from: SyncSide, to: SyncSide, opts?: HandoffOptions) => void;
    /** Record side X's current top line now, if it can be measured (a
     *  visible pane). Called right before a layout change. MODE-02. */
    capture: (side: SyncSide) => void;
    /** Cancel late handoffs and drop the previous document's positions on a swap. */
    beginLayout: (documentChanged: boolean) => void;
}

/** Top/bottom snap zone for the fraction ends. */
const END_EPSILON = 0.002;
export const isBottomFraction = (fraction: number): boolean => fraction >= 1 - END_EPSILON;

export function createScrollSync(): ScrollSync {
    const scrollers: Record<SyncSide, Scroller | null> = { code: null, preview: null };
    const ignore: Record<SyncSide, boolean> = { code: false, preview: false };
    const lastTop: Record<SyncSide, number | null> = { code: null, preview: null };
    const topDirty: Record<SyncSide, boolean> = { code: false, preview: false };
    const lastFraction: Record<SyncSide, number> = { code: 0, preview: 0 };
    let enabled = false;
    const ignoreTimers: Record<SyncSide, number | null> = { code: null, preview: null };
    const pending: Partial<Record<SyncSide, (target: Scroller) => void>> = {};

    const captureSide = (side: SyncSide) => {
        topDirty[side] = false;
        const line = scrollers[side]?.getTopLine?.() ?? null;
        if (line != null) lastTop[side] = line;
    };

    const clearIgnore = (side: SyncSide) => {
        const timer = ignoreTimers[side];
        if (timer !== null) window.clearTimeout(timer);
        ignoreTimers[side] = null;
        ignore[side] = false;
    };

    const setIgnore = (side: SyncSide) => {
        clearIgnore(side);
        ignore[side] = true;
        ignoreTimers[side] = window.setTimeout(() => {
            ignore[side] = false;
            ignoreTimers[side] = null;
        }, 80);
    };

    /** Move `target` to match `fraction` / `line` of the other side. */
    const apply = (target: Scroller, fraction: number, line: number | null, opts?: HandoffOptions) => {
        const f = Math.max(0, Math.min(1, fraction));
        if (line == null || !target.scrollToLine || (!opts?.handoff && (f <= END_EPSILON || isBottomFraction(f)))) {
            target.setFraction(f);
            return;
        }
        target.scrollToLine(line, opts);
    };

    return {
        register: (side, scroller) => {
            if (scroller === null && topDirty[side]) captureSide(side);
            scrollers[side] = scroller;
            if (scroller && pending[side]) {
                const deliver = pending[side];
                delete pending[side];
                deliver(scroller);
            }
        },
        notify: (side, fraction) => {
            lastFraction[side] = fraction;
            // PERF: skip getTopLine() DOM/anchor reads on every scroll frame when
            // split sync is disabled; mark dirty so lastTopLine/handoff can sample
            // lazily if called without an intervening capture().
            if (!enabled) {
                topDirty[side] = true;
                return;
            }
            if (ignore[side]) return; // this scroll was triggered by our own programmatic sync
            const source = scrollers[side];
            topDirty[side] = false;
            const line = source?.getTopLine?.() ?? null;
            if (line != null) lastTop[side] = line;
            const otherSide: SyncSide = side === "code" ? "preview" : "code";
            const other = scrollers[otherSide];
            if (!other) return;
            // SYNC-03. A progressive preview's scrollbar currently ends
            // partway through the note. Its bottom is never the file's end,
            // and its fraction can't stand in for a missing source line.
            if (fraction > END_EPSILON && source?.isPartial?.()) {
                if (line != null && other.scrollToLine) {
                    setIgnore(otherSide);
                    other.scrollToLine(line);
                }
                return;
            }
            setIgnore(otherSide);
            apply(other, fraction, line);
        },
        userInput: (side) => {
            delete pending[side];
            scrollers[side]?.cancelPendingScroll?.();
            if (!ignore[side]) return;
            // A scroll from the old side may still be waiting for its
            // animation frame. Don't let it cancel the new gesture.
            clearIgnore(side);
            if (enabled) setIgnore(side === "code" ? "preview" : "code");
        },
        setEnabled: (e) => {
            enabled = e;
        },
        lastTopLine: (side) => {
            if (topDirty[side]) captureSide(side);
            return lastTop[side];
        },
        handoff: (from, to, opts) => {
            if (topDirty[from]) captureSide(from);
            const line = lastTop[from];
            // Nothing recorded yet (the source pane was never scrolled or
            // shown): leave the target where it is.
            if (line == null) return;
            const fraction = lastFraction[from];
            const deliver = (target: Scroller) => {
                setIgnore(to);
                apply(target, fraction, line, { handoff: true, ...opts });
                lastTop[to] = line;
                topDirty[to] = false;
                lastFraction[to] = fraction;
            };
            const target = scrollers[to];
            if (target) deliver(target);
            else pending[to] = deliver;
        },
        beginLayout: (documentChanged) => {
            for (const side of ["preview", "code"] as const) {
                delete pending[side];
                clearIgnore(side);
                if (!documentChanged) continue;
                topDirty[side] = false;
                lastTop[side] = null;
                lastFraction[side] = 0;
            }
        },
        capture: captureSide,
    };
}

/**
 * Source-line ⇄ pixel mapping over a list of block anchors (the preview's
 * `data-source-line` blocks), interpolating linearly INSIDE a block so a long
 * code block or table scrolls smoothly instead of jumping block to block.
 * Accessors (not arrays) so callers can binary-search live DOM rects without
 * measuring every block on every scroll frame.
 */
export interface AnchorList {
    count: number;
    /** Source line of anchor i (ascending). */
    lineAt: (i: number) => number;
    /** Top offset (px, scroll-content coordinates) of anchor i (ascending). */
    topAt: (i: number) => number;
    /** Line just past the last anchor's block, and the content bottom (px). */
    endLine: number;
    endTop: number;
}

function lastIndexWhere(count: number, pred: (i: number) => boolean): number {
    let lo = 0, hi = count - 1, ans = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (pred(mid)) { ans = mid; lo = mid + 1; }
        else hi = mid - 1;
    }
    return ans;
}

/** Fractional source line shown at scroll offset `y`. */
export function offsetToLine(a: AnchorList, y: number): number {
    // A metadata-only document has a card but no Markdown block anchors.
    if (a.count === 0) return a.endTop > 0
        ? 1 + Math.max(0, Math.min(1, y / a.endTop)) * (a.endLine - 1)
        : 1;
    const i = lastIndexWhere(a.count, (k) => a.topAt(k) <= y);
    if (i < 0) {
        // Above the first block (frontmatter card, top padding).
        const top0 = a.topAt(0);
        const line0 = a.lineAt(0);
        return top0 > 0 ? 1 + (Math.max(0, y) / top0) * (line0 - 1) : line0;
    }
    const line = a.lineAt(i);
    const top = a.topAt(i);
    const nextLine = i + 1 < a.count ? a.lineAt(i + 1) : a.endLine;
    const nextTop = i + 1 < a.count ? a.topAt(i + 1) : a.endTop;
    const span = nextTop - top;
    if (span <= 0) return line;
    return line + Math.min(1, (y - top) / span) * (nextLine - line);
}

/** Scroll offset at which (fractional) source line `line` reaches the top. */
export function lineToOffset(a: AnchorList, line: number): number {
    if (a.count === 0) return a.endLine > 1
        ? Math.max(0, Math.min(1, (line - 1) / (a.endLine - 1))) * a.endTop
        : 0;
    const i = lastIndexWhere(a.count, (k) => a.lineAt(k) <= line);
    if (i < 0) {
        const line0 = a.lineAt(0);
        return line0 > 1 ? ((line - 1) / (line0 - 1)) * a.topAt(0) : 0;
    }
    const l = a.lineAt(i);
    const top = a.topAt(i);
    const nextLine = i + 1 < a.count ? a.lineAt(i + 1) : a.endLine;
    const nextTop = i + 1 < a.count ? a.topAt(i + 1) : a.endTop;
    const lines = nextLine - l;
    if (lines <= 0) return top;
    return top + Math.min(1, (line - l) / lines) * (nextTop - top);
}
