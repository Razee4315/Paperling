// Reader-mode adapter for the shared FindBar (FIND-01). Searches the rendered
// markdown text nodes and highlights matches with the CSS Custom Highlight API —
// no DOM mutation, so react-markdown's tree is untouched. On webviews without
// the Highlight API (none of our targets, but belt-and-braces) navigation still
// works; only the visual highlight is skipped.
//
// Matches that span element boundaries (e.g. "bold**text**") aren't found —
// acceptable for a reading aid, the same trade-off VS Code's webview find makes.

import type { FindController, FindOpts, FindResult } from "../components/FindBar";
import { collectStaticDomMatches } from "./domTextMatches";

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
 * Build a FindController over a rendered-markdown root. `rootRef` is read at call
 * time, so it tracks whichever preview element is currently mounted.
 */
export function createPreviewFindController(
    rootRef: React.RefObject<HTMLElement | null>
): FindController {
    let ranges: AbstractRange[] = [];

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
            const root = rootRef.current;
            ranges = root && query ? collectStaticDomMatches(root, query, opts.caseSensitive, READER_FIND_SKIP) : [];
            const reg = cssHighlights();
            const H = HighlightCtor();
            if (reg) {
                if (H && ranges.length) reg.set(HIGHLIGHT_ALL, new H(...ranges));
                else reg.delete(HIGHLIGHT_ALL);
                reg.delete(HIGHLIGHT_ACTIVE);
            }
            return { count: ranges.length, activeIndex: ranges.length ? 0 : -1 };
        },

        setActive(index: number) {
            const r = ranges[index];
            if (!r) return;
            const reg = cssHighlights();
            const H = HighlightCtor();
            if (reg && H) reg.set(HIGHLIGHT_ACTIVE, new H(r));
            let el = r.startContainer.parentElement;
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
