// Reader-mode adapter for the shared FindBar (FIND-01). Searches the rendered
// markdown text nodes and highlights matches with the CSS Custom Highlight API —
// no DOM mutation, so react-markdown's tree is untouched. On webviews without
// the Highlight API (none of our targets, but belt-and-braces) navigation still
// works; only the visual highlight is skipped.
//
// A match may run across formatting ("bold**text**"). FIND-11.

import type { FindController, FindOpts, FindResult } from "../components/FindBar";
import { collectStaticDomMatches } from "./domTextMatches";
import { RENDER_ALL_EVENT } from "./progressiveBlocks";

const HIGHLIGHT_ALL = "paperling-find";
const HIGHLIGHT_ACTIVE = "paperling-find-active";
const READER_FIND_SKIP = ["button", ".material-symbols-outlined", "[role='toolbar']", ".katex-mathml"] as const;

type HighlightsRegistry = Map<string, unknown> & {
    set(name: string, highlight: unknown): void;
    delete(name: string): void;
};

const cssHighlights = (): HighlightsRegistry | null => {
    const css = (globalThis as { CSS?: { highlights?: HighlightsRegistry } }).CSS;
    return css?.highlights ?? null;
};

const HighlightCtor = (): (new (...r: AbstractRange[]) => unknown) | undefined =>
    (globalThis as unknown as { Highlight?: new (...r: AbstractRange[]) => unknown }).Highlight;

/**
 * The match to show first: the one at or after the place being read, as every
 * browser does. It used to be match 1, so a search from the middle of a long
 * note threw the reader back to its beginning. FIND-12.
 */
function firstMatchFrom(ranges: readonly AbstractRange[], reached: (el: Element) => boolean): number {
    let lo = 0;
    let hi = ranges.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const el = ranges[mid].startContainer.parentElement;
        if (el && !reached(el)) lo = mid + 1;
        else hi = mid;
    }
    return lo < ranges.length ? lo : 0;
}

/**
 * Build a FindController over a rendered-markdown root. `rootRef` is read at call
 * time, so it tracks whichever preview element is currently mounted.
 */
export function createPreviewFindController(
    rootRef: React.RefObject<HTMLElement | null>
): FindController {
    let ranges: AbstractRange[] = [];
    // Where the current match is. Typing one more letter searches again from
    // here, not from the top of the view the match was centred in.
    let current: Element | null = null;

    const clear = () => {
        ranges = [];
        const reg = cssHighlights();
        if (reg) {
            reg.delete(HIGHLIGHT_ALL);
            reg.delete(HIGHLIGHT_ACTIVE);
        }
    };

    return {
        supportsReplace: false,
        supportsRegex: false,
        isValidPattern: () => true,

        search(query: string, opts: FindOpts): FindResult {
            // A long note may still be rendering its end. PERF-D1.
            if (query) window.dispatchEvent(new CustomEvent(RENDER_ALL_EVENT));
            const root = rootRef.current;
            ranges = root && query ? collectStaticDomMatches(root, query, opts.caseSensitive, READER_FIND_SKIP) : [];
            const reg = cssHighlights();
            const H = HighlightCtor();
            if (reg) {
                if (H && ranges.length) reg.set(HIGHLIGHT_ALL, new H(...ranges));
                else reg.delete(HIGHLIGHT_ALL);
                reg.delete(HIGHLIGHT_ACTIVE);
            }
            if (!root || !ranges.length) return { count: 0, activeIndex: -1 };
            const pane = (root.closest("[data-preview-pane]") ?? root.closest("main") ?? root).getBoundingClientRect();
            const from = current?.isConnected ? current : null;
            const seen = from?.getBoundingClientRect();
            const activeIndex = from && seen && seen.bottom > pane.top && seen.top < pane.bottom
                ? firstMatchFrom(ranges, (el) => el === from || !!(from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))
                : firstMatchFrom(ranges, (el) => el.getBoundingClientRect().bottom > pane.top);
            return { count: ranges.length, activeIndex };
        },

        setActive(index: number, reveal = true) {
            const r = ranges[index];
            if (!r) return;
            const reg = cssHighlights();
            const H = HighlightCtor();
            if (reg && H) reg.set(HIGHLIGHT_ACTIVE, new H(r));
            const el = r.startContainer.parentElement;
            current = el;
            // The note changed under an open bar: repaint, but stay put.
            if (!reveal) return;
            let details = el?.closest<HTMLDetailsElement>("details");
            while (details) {
                if (!details.open) details.open = true;
                details = details.parentElement?.closest<HTMLDetailsElement>("details") ?? null;
            }
            el?.scrollIntoView({ block: "center", behavior: "auto" });
        },

        clear,
    };
}
