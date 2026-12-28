export interface ReaderSelection {
    line: number;
    text: string;
    cue: { run: string; offset: number; endLine: number } | null;
}

export type ShownReaderSelection = ReaderSelection & { source: string };

// MODE-08. A rendered text node supplies context as well as the exact
// UTF-16 offset, even for a backward selection or the second identical word.
export function readerCue(range: Range, text: string, endLine: number): ReaderSelection["cue"] {
    let node = range.startContainer;
    if (node !== range.endContainer) return null;
    let from = range.startOffset;
    let to = range.endOffset;
    // selectNode(strong) puts the endpoints on its parent, whereas
    // selectNodeContents(strong) puts them on the element itself.
    // Descend only through wrappers enclosing a single text run.
    if (node.nodeType === Node.ELEMENT_NODE && to === from + 1) {
        node = node.childNodes[from];
        while (node.nodeType === Node.ELEMENT_NODE && node.childNodes.length === 1) node = node.firstChild!;
        from = 0;
        to = node.textContent?.length ?? 0;
    }
    if (node.nodeType !== Node.TEXT_NODE ||
        node.parentElement?.closest("button, [data-copy-exclude], [data-wikilink], .katex, .mermaid-rendered")) return null;
    const run = node.textContent ?? "";
    // Two distinct Markdown strings can render identically. A unique
    // literal in the source alone would then choose the wrong occurrence.
    const source = node.parentElement?.closest("[data-source-line]");
    // MODE-10. Markdown folds newlines inside an inline code span. Its
    // one literal match might be a link target elsewhere in the paragraph.
    // Compare the two local coordinates, before any frontmatter/chunk offset.
    const code = node.parentElement?.closest("code");
    if (code && !code.closest("pre") &&
        Number(source?.getAttribute("data-source-end-line")) > Number(source?.getAttribute("data-source-line"))) return null;
    const visible = source?.textContent ?? "";
    const occurrence = visible.indexOf(run);
    if (!run || occurrence < 0 || occurrence !== visible.lastIndexOf(run)) return null;
    const selected = run.slice(from, to);
    if (!text || selected.trim() !== text) return null;
    return { run, offset: from + selected.length - selected.trimStart().length, endLine };
}

// MODE-09. A ")" can close a nested part of a URL or be literal text
// inside a quoted title. Trust a later label only after the outer link
// closes. Escapes are rejected by readerRange before this scan.
function insideLinkTarget(before: string): boolean {
    const first = before.indexOf("](");
    if (first < 0) return false;
    let depth = 0;
    for (let i = first + 1; i < before.length; i++) {
        const ch = before[i];
        if (ch === "(" && (depth || before[i - 1] === "]")) depth++;
        else if (depth && ch === ")") depth--;
        else if (depth && ch === "`") return true; // The apparent opener may itself be in code.
        else if (depth && ch === "<") return true; // Angle destinations can contain unbalanced parentheses.
        else if (depth === 1 && (ch === '"' || ch === "'") && /\s/.test(before[i - 1])) {
            i = before.indexOf(ch, i + 1);
            if (i < 0) return true;
        }
    }
    return depth > 0;
}

/** A source selection can be replaced by the next keystroke or AI action.
 * Only one literal match for the entire run in its own block is safe.
 * For transformed or ambiguous text, move a caret and clear any old range. */
export function readerRange(block: string, text: string, cue: ReaderSelection["cue"]): { from: number; to: number } {
    const start = { from: 0, to: 0 };
    // Backslash escapes and entities can render another spelling of
    // exactly the text that occurs literally elsewhere in the block.
    if (!text || /\\|%%|<[!?a-z/]|&(?:#\d+|#x[\da-f]+|[a-z]\w*);/i.test(block)) return start;
    if (!cue) {
        // A cross-node selection can still guide navigation across emphasis.
        if (/\[\[|!\[|\]\(|\]\[/.test(block)) return start;
        const from = locateText(block, 1, text.slice(0, 256))?.from ?? 0;
        return { from, to: from };
    }
    const { run, offset } = cue;
    if (!run || !Number.isInteger(offset) || offset < 0 || run.slice(offset, offset + text.length) !== text) return start;
    const at = block.indexOf(run);
    if (at < 0 || block.lastIndexOf(run) !== at) return start;
    // A run can include a whole link or start halfway through a two-
    // character delimiter. Include the preceding character in this check.
    if (/\[\[|!\[|\]\(|\]\[/.test(block.slice(Math.max(0, at - 1), at + run.length))) return start;
    const before = block.slice(0, at);
    if (before.lastIndexOf("[[") > before.lastIndexOf("]]") || insideLinkTarget(before)) return start;
    // MODE-09. A code span folds line breaks to spaces. Its only literal
    // match may be a hidden reference ID or image description. Track
    // nested brackets in alt text, without excluding nearby visible labels.
    if (before.includes("][") || before.includes("![")) {
        let depth = 0;
        for (let i = 1; i < before.length; i++) {
            if (before[i] === "[" && (depth || before[i - 1] === "!" || before[i - 1] === "]")) depth++;
            else if (depth && before[i] === "]") depth--;
            // A code span in a label can contain a literal closing bracket.
            else if (depth && before[i] === "`") return start;
        }
        if (depth) return start;
    }
    const from = at + offset;
    return { from, to: from + text.length };
}

/**
 * Approximate navigation only. Never replace text using this guess. MODE-03.
 *
 * Rendered text and source differ by markdown syntax ("bold word" in the
 * reader is "**bold** word" in the source), so after an exact search the
 * words are matched with any run of whitespace or markdown punctuation
 * between them. The search starts at the source line of the block the
 * selection was in and only looks a limited distance ahead, so a common
 * word lands in the right paragraph, not its first occurrence in the note.
 */

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// What markdown can put between two rendered words.
const GAP = "[\\s*_~`=\\[\\]()!#>|:\\^-]*";

export function locateText(doc: string, startLine: number, text: string, maxLines = 80): { from: number; to: number } | null {
    const wanted = text.split("\n")[0].replace(/\s+/g, " ").trim();
    if (!wanted) return null;
    // Offset of startLine (1-based) and of startLine + maxLines.
    let from = 0;
    for (let line = 1; line < startLine && from !== -1; line++) {
        from = doc.indexOf("\n", from);
        if (from !== -1) from += 1;
    }
    if (from === -1) from = 0;
    let to = from;
    for (let i = 0; i < maxLines && to !== -1; i++) {
        to = doc.indexOf("\n", to + 1);
    }
    if (to === -1) to = doc.length;
    const region = doc.slice(from, to);

    const exact = region.indexOf(wanted);
    if (exact !== -1) return { from: from + exact, to: from + exact + wanted.length };

    const words = wanted.split(" ").filter(Boolean).slice(0, 12);
    const loose = new RegExp(words.map(escape).join(GAP), "u");
    const m = loose.exec(region);
    if (m) return { from: from + m.index, to: from + m.index + m[0].length };

    // Last resort: the longest word that is actually there.
    for (const word of [...words].sort((a, b) => b.length - a.length)) {
        if (word.length < 3) break;
        const i = region.indexOf(word);
        if (i !== -1) return { from: from + i, to: from + i + word.length };
    }
    return null;
}
