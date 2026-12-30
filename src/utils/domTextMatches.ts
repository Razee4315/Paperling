// Plain-text matching over rendered DOM, shared by the two find surfaces that
// search painted output rather than source text: reader mode (previewFind) and
// the removed lines of an AI review (reviewFindHighlight).
//
// Extracted from previewFind so both use one implementation, and so the
// text-node walking is testable on its own.
//
// The legacy ordinal fallback scans one text node at a time. The active
// review painter uses the model hit to cross syntax spans. Reader find
// joins the text of a block first (collectStaticDomMatches, FIND-11).

export const MAX_DOM_MATCHES = 5000;

/** Text nodes of `root` outside `skip`; null when root itself is skipped. */
function createTextWalker(root: HTMLElement, skip: readonly string[], boundary?: () => void): TreeWalker | null {
    // PERF: precompute the combined skip selector once and prune entire
    // matching element subtrees with FILTER_REJECT instead of walking up to
    // <html> via closest() on every single text node.
    const skipSelector = skip.length ? skip.join(",") : "";
    if (!skipSelector && !boundary) return document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    if (skipSelector && root.closest(skipSelector)) return null;
    return document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: (node) => {
            if (node.nodeType === Node.ELEMENT_NODE) {
                const element = node as Element;
                // Neither a control we skipped nor a visible hard break
                // should turn the words on its two sides into a single hit.
                if (skipSelector && element.matches(skipSelector)) {
                    boundary?.();
                    return NodeFilter.FILTER_REJECT;
                }
                if (element.tagName === "BR") boundary?.();
                return NodeFilter.FILTER_SKIP;
            }
            return NodeFilter.FILTER_ACCEPT;
        },
    });
}

/**
 * Ranges for every occurrence of `query` in `root`'s text nodes, in document
 * order. Nodes under any selector in `skip` are ignored, which keeps chrome
 * (e.g. a review chunk's Accept/Reject buttons) out of the results.
 */
export function collectDomMatches(
    root: HTMLElement,
    query: string,
    caseSensitive: boolean,
    skip: readonly string[] = [],
    regex = false,
): Range[] {
    const ranges: Range[] = [];
    if (!query) return ranges;

    let re: RegExp | null = null;
    if (regex) {
        try {
            re = new RegExp(query, caseSensitive ? "gm" : "gim");
        } catch {
            return ranges;
        }
    }
    const q = caseSensitive ? query : foldCase(query);

    const walker = createTextWalker(root, skip);
    if (!walker) return ranges;

    let node: Node | null;
    while ((node = walker.nextNode())) {
        const textNode = node as Text;
        const data = textNode.data;
        if (re) {
            re.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = re.exec(data)) !== null) {
                if (m[0].length > 0) {
                    ranges.push(createLiveRange(textNode, m.index, textNode, m.index + m[0].length));
                    if (ranges.length >= MAX_DOM_MATCHES) return ranges;
                }
                if (m.index === re.lastIndex) re.lastIndex++;
            }
            continue;
        }
        const text = caseSensitive ? data : foldCase(data);
        let i = text.indexOf(q);
        while (i !== -1) {
            ranges.push(createLiveRange(textNode, i, textNode, i + q.length));
            if (ranges.length >= MAX_DOM_MATCHES) return ranges;
            i = text.indexOf(q, i + q.length);
        }
    }
    return ranges;
}

function createLiveRange(startNode: Text, start: number, endNode: Text, end: number): Range {
    const r = new Range();
    r.setStart(startNode, start);
    r.setEnd(endNode, end);
    return r;
}

function createStaticOrLiveRange(startNode: Text, start: number, endNode: Text, end: number): AbstractRange {
    if (typeof StaticRange === "function") {
        return new StaticRange({
            startContainer: startNode,
            startOffset: start,
            endContainer: endNode,
            endOffset: end,
        });
    }
    return createLiveRange(startNode, start, endNode, end);
}

/** Blocks a reader sees as separate pieces of text: a match never runs from
 *  one into the next. */
const TEXT_BLOCKS = new Set([
    "p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "td", "th", "dt", "dd",
    "pre", "summary", "figcaption", "blockquote", "div", "section", "article", "ul", "ol", "dl", "table",
]);
const TEXT_BLOCK_SELECTOR = [...TEXT_BLOCKS].join(",");

// PERF-E6: these selectors are all bare tag names. Walk to the nearest
// block without evaluating the full selector list on every text node.
function textBlock(parent: Element | null): Element | null {
    while (parent instanceof HTMLElement) {
        if (TEXT_BLOCKS.has(parent.localName)) return parent;
        parent = parent.parentElement;
    }
    // SVG and MathML can have mixed-case local names. Keep the browser's
    // selector semantics for these elements and their ancestors.
    return parent?.closest(TEXT_BLOCK_SELECTOR) ?? null;
}

/** Lower-case without moving any offset (a few letters grow, such as "İ"). */
function foldCase(text: string): string {
    const lower = text.toLowerCase();
    if (lower.length === text.length) return lower;
    let out = "";
    for (const letter of text) {
        const c = letter.toLowerCase();
        out += c.length === letter.length ? c : letter;
    }
    return out;
}

/**
 * Reader find: matches in the text as it is READ. FIND-11.
 *
 * Formatting splits a sentence into several text nodes, and a line break in
 * the source stays a newline inside one. Searching node by node therefore
 * answered "No results" for words the reader could plainly see: "paper planes"
 * with "planes" in bold or linked, or with the words on two source lines. The
 * text of a block is joined and its white space evened out before searching.
 *
 * Returns `StaticRange` where available (no live-range tracking cost for the
 * CSS Custom Highlight API), and `Range` elsewhere.
 */
export function collectStaticDomMatches(
    root: HTMLElement,
    query: string,
    caseSensitive: boolean,
    skip: readonly string[] = [],
): AbstractRange[] {
    const found: AbstractRange[] = [];
    const prepare = (text: string) => {
        // Normalize one character at a time, skipping spaces that already match.
        const spaced = text.replace(/[^\S ]/g, " ");
        return caseSensitive ? spaced : foldCase(spaced);
    };
    const needle = prepare(query);
    if (!needle) return found;

    let nodes: Text[] = [];
    let starts: number[] = [];
    let text = "";
    let block: Element | null = null;
    const flush = () => {
        const haystack = prepare(text);
        // Matches come in order, so the node positions only ever move forward.
        let first = 0;
        for (let at = haystack.indexOf(needle); at !== -1 && found.length < MAX_DOM_MATCHES; at = haystack.indexOf(needle, at + needle.length)) {
            const end = at + needle.length;
            while (first + 1 < nodes.length && starts[first + 1] <= at) first++;
            let last = first;
            while (last + 1 < nodes.length && starts[last + 1] < end) last++;
            found.push(createStaticOrLiveRange(nodes[first], at - starts[first], nodes[last], end - starts[last]));
        }
        nodes = [];
        starts = [];
        text = "";
    };

    const walker = createTextWalker(root, skip, () => { if (nodes.length) flush(); });
    if (!walker) return found;
    let node: Node | null;
    while ((node = walker.nextNode()) && found.length < MAX_DOM_MATCHES) {
        const textNode = node as Text;
        if (!textNode.data) continue;
        const owner = textBlock(textNode.parentElement);
        if (owner !== block) {
            flush();
            block = owner;
        }
        nodes.push(textNode);
        starts.push(text.length);
        text += textNode.data;
    }
    if (found.length < MAX_DOM_MATCHES) flush();
    return found;
}
