// Plain-text matching over rendered DOM, shared by the two find surfaces that
// search painted output rather than source text: reader mode (previewFind) and
// the removed lines of an AI review (reviewFindHighlight).
//
// Extracted from previewFind so both use one implementation, and so the
// text-node walking is testable on its own.
//
// Known limit, inherited and deliberate: a match that spans element boundaries
// (`bold**text**`, or a review line split at a change boundary) is not found,
// because each text node is scanned independently. That is the same trade-off
// VS Code's webview find makes.

export const MAX_DOM_MATCHES = 5000;

function walkDomMatches<T>(
    root: HTMLElement,
    query: string,
    caseSensitive: boolean,
    skip: readonly string[],
    regex: boolean,
    makeRange: (node: Text, start: number, end: number) => T,
): T[] {
    const ranges: T[] = [];
    if (!query) return ranges;

    let re: RegExp | null = null;
    if (regex) {
        try {
            re = new RegExp(query, caseSensitive ? "gm" : "gim");
        } catch {
            return ranges;
        }
    }
    const q = caseSensitive ? query : query.toLowerCase();

    // PERF: precompute the combined skip selector once and prune entire
    // matching element subtrees with FILTER_REJECT instead of walking up to
    // <html> via closest() on every single text node.
    const skipSelector = skip.length ? skip.join(",") : "";
    if (skipSelector && root.closest(skipSelector)) return ranges;

    const walker = skipSelector
        ? document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
              acceptNode: (node) => {
                  if (node.nodeType === Node.ELEMENT_NODE) {
                      return (node as Element).matches(skipSelector)
                          ? NodeFilter.FILTER_REJECT
                          : NodeFilter.FILTER_SKIP;
                  }
                  return NodeFilter.FILTER_ACCEPT;
              },
          })
        : document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

    let node: Node | null;
    while ((node = walker.nextNode())) {
        const textNode = node as Text;
        const data = textNode.data;
        if (re) {
            re.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = re.exec(data)) !== null) {
                if (m[0].length > 0) {
                    ranges.push(makeRange(textNode, m.index, m.index + m[0].length));
                    if (ranges.length >= MAX_DOM_MATCHES) return ranges;
                }
                if (m.index === re.lastIndex) re.lastIndex++;
            }
            continue;
        }
        const text = caseSensitive ? data : data.toLowerCase();
        let i = text.indexOf(q);
        while (i !== -1) {
            ranges.push(makeRange(textNode, i, i + q.length));
            if (ranges.length >= MAX_DOM_MATCHES) return ranges;
            i = text.indexOf(q, i + q.length);
        }
    }
    return ranges;
}

function createLiveRange(node: Text, start: number, end: number): Range {
    const r = new Range();
    r.setStart(node, start);
    r.setEnd(node, end);
    return r;
}

function createStaticOrLiveRange(node: Text, start: number, end: number): AbstractRange {
    if (typeof StaticRange === "function") {
        return new StaticRange({
            startContainer: node,
            startOffset: start,
            endContainer: node,
            endOffset: end,
        });
    }
    return createLiveRange(node, start, end);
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
    return walkDomMatches(root, query, caseSensitive, skip, regex, createLiveRange);
}

/**
 * Lightweight variant using `StaticRange` when available (no browser live-range
 * mutation tracking overhead for CSS Custom Highlight API consumers such as
 * previewFind). Falls back to `Range` where `StaticRange` is unavailable.
 */
export function collectStaticDomMatches(
    root: HTMLElement,
    query: string,
    caseSensitive: boolean,
    skip: readonly string[] = [],
    regex = false,
): AbstractRange[] {
    return walkDomMatches(root, query, caseSensitive, skip, regex, createStaticOrLiveRange);
}
