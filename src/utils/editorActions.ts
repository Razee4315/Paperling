/**
 * Editor key-handling helpers for Paperling's CodeEditor.
 *
 * All functions are pure: they take the current text + selection and return the
 * new text + selection, or `null` if the key is not handled (so the textarea
 * default behavior runs).
 */

import { isSeparatorRow, tableCells, tableColumn, tableHeaderWidth, isPipeRow } from "./tableModel";
import { HTTP_URL_RE, isEscaped, markdownLink } from "./editorLinks";

export interface EditorState {
    text: string;
    selStart: number;
    selEnd: number;
}

export interface EditorResult {
    text: string;
    selStart: number;
    selEnd: number;
}

const INDENT = "  "; // 2 spaces — markdown-friendly nested lists

/* ---------- Selection / line helpers ---------- */

const lineStartIndex = (text: string, pos: number): number => {
    if (pos <= 0) return 0;
    const nl = text.lastIndexOf("\n", pos - 1);
    return nl === -1 ? 0 : nl + 1;
};

const lineEndIndex = (text: string, pos: number): number => {
    const idx = text.indexOf("\n", pos);
    return idx === -1 ? text.length : idx;
};

/* ---------- Table cell navigation ---------- */

/** TABLE-08. A header with no body still has a separator. Insert AFTER it.
 * Rows with optional outer pipes are only treated as tables when the block
 * has a separator, so ordinary prose containing a pipe still indents. */
export function handleTableTab(state: EditorState, shift: boolean): EditorResult | null {
    const { text, selStart, selEnd } = state;
    if (selStart !== selEnd) return null;
    const ls = lineStartIndex(text, selStart);
    const le = lineEndIndex(text, selStart);
    const line = text.slice(ls, le);
    if (!line.includes("|")) return null;
    const cells = tableCells(line);
    if (!cells.length) return null;
    const col = tableColumn(cells, selStart - ls);
    let header = ls;
    while (header > 0) {
        const prev = lineStartIndex(text, header - 1);
        if (!isPipeRow(text.slice(prev, header - 1))) break;
        header = prev;
    }
    const sepStart = lineEndIndex(text, header) + 1;
    const sepEnd = lineEndIndex(text, sepStart);
    const sep = text.slice(sepStart, sepEnd);
    const width = tableHeaderWidth(text.slice(header, sepStart - 1), sep);
    const hasSeparator = width > 0;
    // Still support typing a fresh pipe row before the user has added
    // a separator. A malformed delimiter must not silently add rows.
    if (!hasSeparator && (sep.trim() === "|" || (sep.includes("|") && isSeparatorRow(sep)))) return null;
    if (!hasSeparator && !(line.trimStart().startsWith("|") && line.trimEnd().endsWith("|"))) return null;

    const move = (start: number, cell: { from: number; to: number }): EditorResult => {
        const pos = start + cell.from;
        const target = cell.from < cell.to && text[pos] === " " ? pos + 1 : pos;
        return { text, selStart: target, selEnd: target };
    };
    if (shift) {
        if (col > 0) return move(ls, cells[col - 1]);
        if (ls === header) return null;
        const end = hasSeparator && ls === sepEnd + 1 ? sepStart - 1 : ls - 1;
        const start = lineStartIndex(text, end);
        const prev = tableCells(text.slice(start, end));
        return prev.length ? move(start, prev[prev.length - 1]) : null;
    }
    if (col + 1 < cells.length) return move(ls, cells[col + 1]);
    const rowEnd = hasSeparator && ls === header ? sepEnd : le;
    const nextStart = rowEnd + 1;
    const next = tableCells(text.slice(nextStart, lineEndIndex(text, nextStart)));
    if (next.length) return move(nextStart, next[0]);

    const indent = /^[ \t]*/.exec(line)![0];
    const columns = width || cells.length;
    const blank = "\n" + indent + "|" + "  |".repeat(columns);
    const target = rowEnd + indent.length + 3;
    return { text: text.slice(0, rowEnd) + blank + text.slice(rowEnd), selStart: target, selEnd: target };
}

/* ---------- Tab / Shift+Tab ---------- */

export interface EditorKeyOpts {
    inCodeBlock?: boolean;
}

export function handleTab(state: EditorState, shift: boolean, opts?: EditorKeyOpts): EditorResult | null {
    // Try table-tab first; falls through to indent if not in a table.
    if (!opts?.inCodeBlock) {
        const tableResult = handleTableTab(state, shift);
        if (tableResult) return tableResult;
    }

    const { text, selStart, selEnd } = state;

    // Multi-line: indent or outdent each line in the selection
    const hasNewline = text.slice(selStart, selEnd).includes("\n");
    if (selStart !== selEnd && hasNewline) {
        const blockStart = lineStartIndex(text, selStart);
        // Whole lines selected with Shift+Down end at the start of the next line,
        // which is not part of the selection. LIST-08.
        const blockEnd = lineEndIndex(text, text[selEnd - 1] === "\n" ? selEnd - 1 : selEnd);
        const block = text.slice(blockStart, blockEnd);
        const lines = block.split("\n");

        let newBlock: string;
        if (shift) {
            newBlock = lines.map((l) => l.startsWith(INDENT) ? l.slice(INDENT.length) : (l.startsWith(" ") || l.startsWith("\t")) ? l.slice(1) : l).join("\n");
        } else {
            newBlock = lines.map((l) => INDENT + l).join("\n");
        }

        const newText = text.slice(0, blockStart) + newBlock + text.slice(blockEnd);
        const delta = newBlock.length - block.length;
        return {
            text: newText,
            selStart: blockStart,
            selEnd: blockEnd + delta,
        };
    }

    // A list item (caret anywhere on the line, or a selection inside it)
    // nests / un-nests the whole ITEM, like Obsidian, Typora and VS Code. It
    // used to splice two spaces at the caret (mid-text on a typical "- item|")
    // so Tab could never build a nested list. EDIT-04.
    if (!opts?.inCodeBlock) {
        const listResult = indentListItem(state, shift);
        if (listResult) return listResult;
    }

    // Single-line: insert / remove indent at cursor
    if (shift) {
        const ls = lineStartIndex(text, selStart);
        const removed = text.startsWith(INDENT, ls) ? INDENT.length : (text[ls] === " " || text[ls] === "\t") ? 1 : 0;
        if (removed > 0) {
            return {
                text: text.slice(0, ls) + text.slice(ls + removed),
                selStart: Math.max(ls, selStart - removed),
                selEnd: Math.max(ls, selEnd - removed),
            };
        }
        return null;
    }

    // Single-line selection: indent the containing LINE (like the multi-line
    // branch) and keep the selection. The old code spliced INDENT at the caret
    // with `text.slice(selEnd)` — deleting the selected text. SHC-04.
    if (selStart !== selEnd) {
        const blockStart = lineStartIndex(text, selStart);
        return {
            text: text.slice(0, blockStart) + INDENT + text.slice(blockStart),
            selStart: selStart + INDENT.length,
            selEnd: selEnd + INDENT.length,
        };
    }

    return {
        text: text.slice(0, selStart) + INDENT + text.slice(selStart),
        selStart: selStart + INDENT.length,
        selEnd: selStart + INDENT.length,
    };
}

/* ---------- Enter: list continuation ---------- */

// LIST-10. CommonMark permits one through nine digits. A longer invoice
// number is ordinary text and must not join a chain of list renumberings.
const LIST_PATTERN = /^(\s*)([-*+]|\d{1,9}\.)\s+(\[[ xX]\]\s+)?/;
const MAX_LIST_NUMBER = 999_999_999;
const ORDERED_MARKER = /^(\d{1,9})\.$/;
const QUOTE_PATTERN = /^(\s*>\s+)/;

interface ListLine {
    indent: string;
    marker: string;
    /** Full prefix length: indent + marker + spacing (+ task box). */
    prefixLength: number;
    taskBox: boolean;
}

function parseListLine(line: string): ListLine | null {
    const m = line.match(LIST_PATTERN);
    if (!m) return null;
    return { indent: m[1], marker: m[2], prefixLength: m[0].length, taskBox: !!m[3] };
}

/** Nearest list item ABOVE `lineStart` that is less indented than `indentLen`
 *  (the item a nested line belongs to). Blank lines and deeper lines are
 *  skipped; any other less-indented line ends the list, so there is no parent. */
function findParentItem(text: string, lineStart: number, indentLen: number): ListLine | null {
    let end = lineStart - 1;
    for (let guard = 0; end >= 0 && guard < 500; guard++) {
        const start = lineStartIndex(text, end);
        const line = text.slice(start, end);
        end = start - 1;
        if (line.trim() === "") continue;
        const lineIndent = line.length - line.trimStart().length;
        if (lineIndent >= indentLen) continue;
        return parseListLine(line);
    }
    return null;
}

/** The sibling item directly above at exactly `indent` (same list level). */
function findPreviousSibling(text: string, lineStart: number, indent: string): ListLine | null {
    let end = lineStart - 1;
    for (let guard = 0; end >= 0 && guard < 500; guard++) {
        const start = lineStartIndex(text, end);
        const line = text.slice(start, end);
        end = start - 1;
        if (line.trim() === "") continue;
        const lineIndent = line.length - line.trimStart().length;
        if (lineIndent > indent.length) continue;
        const item = parseListLine(line);
        if (lineIndent === indent.length && item) return item;
        return null;
    }
    return null;
}

/** Next marker after `marker` in the same list: "3." becomes "4.", bullets repeat. */
const nextMarkerAfter = (marker: string): string | null => {
    const n = marker.match(ORDERED_MARKER);
    if (!n) return marker;
    const value = Number(n[1]) + 1;
    return value > MAX_LIST_NUMBER ? null : String(value).padStart(n[1].length, "0") + ".";
};

/**
 * Tab / Shift+Tab on a list line: move the whole item one level deeper or
 * shallower. Nesting indents by the previous sibling's marker width ("- " is
 * 2, "1. " is 3) so the child really nests in CommonMark; two spaces under
 * "1." does not. A numbered item that becomes a first child restarts at 1.
 * Returns null for non-list lines and multi-line selections. EDIT-04.
 */
function indentListItem(state: EditorState, shift: boolean): EditorResult | null {
    const { text, selStart, selEnd } = state;
    if (text.slice(selStart, selEnd).includes("\n")) return null;
    const ls = lineStartIndex(text, selStart);
    const le = lineEndIndex(text, selStart);
    const line = text.slice(ls, le);
    const item = parseListLine(line);
    if (!item) return null;

    let newIndent: string;
    let newMarker = item.marker;
    const numbered = ORDERED_MARKER.test(item.marker);
    if (!shift) {
        const sibling = findPreviousSibling(text, ls, item.indent);
        // No item above to nest under: indenting would only produce a stray
        // over-indented line (or an indented code block), so keep the text
        // and just swallow the key.
        if (!sibling) return { text, selStart, selEnd };
        newIndent = item.indent + " ".repeat(sibling.marker.length + 1);
        if (numbered) {
            const prevChild = findPreviousSibling(text, ls, newIndent);
            newMarker = prevChild && ORDERED_MARKER.test(prevChild.marker)
                ? nextMarkerAfter(prevChild.marker) ?? item.marker : "1.";
        }
    } else {
        if (item.indent.length === 0) return { text, selStart, selEnd };
        const parent = findParentItem(text, ls, item.indent.length);
        newIndent = parent ? parent.indent : item.indent.slice(0, Math.max(0, item.indent.length - INDENT.length));
        if (numbered) {
            const prevAtLevel = findPreviousSibling(text, ls, newIndent);
            if (prevAtLevel && ORDERED_MARKER.test(prevAtLevel.marker)) {
                newMarker = nextMarkerAfter(prevAtLevel.marker) ?? item.marker;
            }
        }
    }

    const oldHead = item.indent + item.marker;
    const newHead = newIndent + newMarker;
    const newLine = newHead + line.slice(oldHead.length);
    const delta = newHead.length - oldHead.length;
    // Carets inside the old head land just after the new marker's indent;
    // everything after it moves with the text.
    const shiftPos = (p: number) => (p - ls <= oldHead.length ? Math.max(ls + newIndent.length, p + delta) : p + delta);
    return {
        text: text.slice(0, ls) + newLine + text.slice(le),
        selStart: shiftPos(selStart),
        selEnd: shiftPos(selEnd),
    };
}

export function handleEnter(state: EditorState, opts?: EditorKeyOpts): EditorResult | null {
    if (opts?.inCodeBlock) return null;
    const { text, selStart, selEnd } = state;
    if (selStart !== selEnd) return null;

    const ls = lineStartIndex(text, selStart);
    const currentLine = text.slice(ls, selStart);

    // Blockquote continuation
    const qm = currentLine.match(QUOTE_PATTERN);
    const fullLineEnd = lineEndIndex(text, selStart);
    if (qm) {
        // If only the quote prefix is on the line, terminate the quote. The
        // WHOLE line decides: with the caret right after "> " on "> text",
        // the text before the caret alone looked empty, so Enter deleted the
        // quote marker instead of splitting the line. EDIT-03.
        if (text.slice(ls, fullLineEnd).trim() === ">") {
            return {
                text: text.slice(0, ls) + "\n" + text.slice(fullLineEnd),
                selStart: ls + 1,
                selEnd: ls + 1,
            };
        }
        const insert = "\n" + qm[1];
        return {
            text: text.slice(0, selStart) + insert + text.slice(selEnd),
            selStart: selStart + insert.length,
            selEnd: selStart + insert.length,
        };
    }

    // List continuation
    // `* * *` and `- - -` are rules, not items.
    const isRule = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(text.slice(ls, fullLineEnd));
    const lm = isRule ? null : currentLine.match(LIST_PATTERN);
    if (lm) {
        const indent = lm[1];
        const marker = lm[2];
        const taskBox = lm[3] ? "[ ] " : "";
        // Emptiness is judged on the WHOLE line, not just the text before the
        // caret: Enter with the caret right after "- " (or "- [ ] ") on a
        // non-empty item used to count as an empty item and deleted the marker
        // and checkbox. Now it splits there, pushing the text into a new item
        // below, the same as Obsidian. EDIT-03.
        const restOfLine = text.slice(ls + lm[0].length, fullLineEnd);

        if (restOfLine.trim() === "") {
            // Empty NESTED item: step out one level (Obsidian/Typora) instead
            // of ending the whole list. EDIT-05.
            if (indent.length > 0) {
                const parent = findParentItem(text, ls, indent.length);
                const outIndent = parent ? parent.indent : indent.slice(0, Math.max(0, indent.length - INDENT.length));
                const outMarker = parent ? nextMarkerAfter(parent.marker) ?? marker : marker;
                const head = `${outIndent}${outMarker} ${taskBox}`;
                return {
                    text: text.slice(0, ls) + head + text.slice(fullLineEnd),
                    selStart: ls + head.length,
                    selEnd: ls + head.length,
                };
            }
            // Top-level empty item: end the list.
            return {
                text: text.slice(0, ls) + "\n" + text.slice(fullLineEnd),
                selStart: ls + 1,
                selEnd: ls + 1,
            };
        }

        // Numbered list: increment the new item's marker AND renumber the
        // same-indent items below it (2.→3.→4. …, stopping at the first line
        // that breaks the chain). The old code only incremented the new item,
        // leaving the rest of the list stale after any insert. SHC-06.
        // Walk forward line-by-line via indexOf("\n") rather than splitting
        // the entire remainder of the document on every Enter.
        const nextMarker = nextMarkerAfter(marker);
        if (nextMarker === null) {
            // Let the user continue on a plain line. A ten-digit marker
            // would no longer parse as a list, including on nested items.
            const insert = "\n" + indent;
            const caret = selStart + insert.length;
            return { text: text.slice(0, selStart) + insert + text.slice(selEnd), selStart: caret, selEnd: caret };
        }
        const lineEnd = fullLineEnd;
        const remainder = text.slice(selStart, lineEnd); // rest of the caret line ("" at line end)
        const newline = text.slice(lineEnd, lineEnd + 1); // the line's "\n", or "" at EOF
        let tail: string;
        const numMatch = marker.match(ORDERED_MARKER);
        if (numMatch && lineEnd + 1 < text.length) {
            const current = parseInt(numMatch[1], 10);
            const changed: string[] = [];
            let scan = lineEnd + 1;
            let expected = current + 2;
            while (scan < text.length && expected <= MAX_LIST_NUMBER) {
                const nl = text.indexOf("\n", scan);
                const end = nl === -1 ? text.length : nl;
                const lineStr = text.slice(scan, end);
                const m = lineStr.match(/^(\s*)(\d{1,9})(\.\s)/);
                if (!m || m[1] !== indent || parseInt(m[2], 10) !== expected - 1) break;
                changed.push(`${m[1]}${String(expected).padStart(m[2].length, "0")}${m[3]}${lineStr.slice(m[0].length)}${nl === -1 ? "" : "\n"}`);
                expected++;
                if (nl === -1) {
                    scan = text.length;
                    break;
                }
                scan = nl + 1;
            }
            tail = changed.length > 0
                ? remainder + newline + changed.join("") + text.slice(scan)
                : text.slice(selStart);
        } else {
            tail = text.slice(selStart);
        }

        const insert = `\n${indent}${nextMarker} ${taskBox}`;
        return {
            text: text.slice(0, selStart) + insert + tail,
            selStart: selStart + insert.length,
            selEnd: selStart + insert.length,
        };
    }

    return null;
}

/* ---------- Bold / Italic / Link ---------- */

function countCharLeft(text: string, pos: number, ch: string): number {
    let n = 0;
    while (pos - 1 - n >= 0 && text[pos - 1 - n] === ch) n++;
    return n;
}

function countCharRight(text: string, pos: number, ch: string): number {
    let n = 0;
    while (pos + n < text.length && text[pos + n] === ch) n++;
    return n;
}

function containsStandaloneDelimiter(inner: string, delim: string): boolean {
    if (delim === "*") {
        // Odd asterisk runs (* or ***) indicate an inline italic delimiter;
        // an even run (**) belongs to bold markup nested or neighboring inside.
        for (let i = 0; i < inner.length; i++) {
            if (inner[i] !== "*") continue;
            let run = 1;
            while (i + run < inner.length && inner[i + run] === "*") run++;
            if (run % 2 === 1) return true;
            i += run - 1;
        }
        return false;
    }
    return inner.includes(delim);
}

// EDIT-07. Remove emphasis only when the surrounding marks can open
// and close that span. In "2 * 3 * 4" they are literal multiplication,
// and selecting the interior of two spans must not eat their outer marks.
function canUnwrap(text: string, from: number, to: number, mark: string): boolean {
    const inner = text.slice(from, to);
    if (containsStandaloneDelimiter(inner, mark)) return false;
    if (mark !== "*" && mark !== "**" && mark !== "~~") return true;
    if (!inner || /^\s|\s$|\n[ \t]*\n/.test(inner)) return false;
    const open = from - countCharLeft(text, from, mark[0]);
    const end = to + countCharRight(text, to, mark[0]);
    if (isEscaped(text, open) || isEscaped(text, to)) return false;
    const punct = /[\p{P}\p{S}]/u;
    const word = /[^\s\p{P}\p{S}]/u;
    if (open && punct.test(text[from]) && word.test(text[open - 1])) return false;
    if (end < text.length && punct.test(text[to - 1]) && word.test(text[end])) return false;
    return true;
}

// EDIT-08. Inline and block code need delimiters longer than any run
// inside the payload. Padding stops boundary backticks joining a fence.
export function backtickFence(value: string, minimum = 3): string {
    let width = minimum;
    for (const run of value.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
    return "`".repeat(width);
}

function needsCodePadding(value: string): boolean {
    return /^`|`$/.test(value) || (value.startsWith(" ") && value.endsWith(" ") && /\S/.test(value));
}

export function inlineCodeDelimiters(value: string) {
    const ticks = backtickFence(value, 1);
    const pad = needsCodePadding(value) ? " " : "";
    return { left: ticks + pad, right: pad + ticks };
}

function hasMatchingRun(value: string, width: number): boolean {
    for (const run of value.matchAll(/`+/g)) if (run[0].length === width) return true;
    return false;
}

function wrapCode({ text, selStart, selEnd }: EditorState, value: string): EditorResult {
    const replace = (from: number, to: number, inner: string, left = "", right = "") => ({
        text: text.slice(0, from) + left + inner + right + text.slice(to),
        selStart: from + left.length,
        selEnd: from + left.length + inner.length,
    });
    if (selStart !== selEnd) {
        const pad = needsCodePadding(value) && text[selStart - 1] === " " && text[selEnd] === " " ? 1 : 0;
        const width = countCharLeft(text, selStart - pad, "`");
        const from = selStart - pad - width;
        if (width && (pad || !/^`|`$/.test(value)) && countCharRight(text, selEnd + pad, "`") === width &&
            !isEscaped(text, from) && !hasMatchingRun(value, width)) {
            return replace(from, selEnd + pad + width, value);
        }

        const inside = countCharRight(value, 0, "`");
        if (inside && inside * 2 < value.length && countCharLeft(value, value.length, "`") === inside &&
            !isEscaped(text, selStart) && text[selStart - 1] !== "`" && text[selEnd] !== "`") {
            const content = value.slice(inside, -inside);
            if (!hasMatchingRun(content, inside) && !(inside >= 3 && content.startsWith("\n"))) {
                // CommonMark removes one padding space from both ends.
                const padded = content.startsWith(" ") && content.endsWith(" ") && /\S/.test(content);
                return replace(selStart, selEnd, padded ? content.slice(1, -1) : content);
            }
        }
    }
    const { left, right } = inlineCodeDelimiters(value);
    return replace(selStart, selEnd, value, left, right);
}

export function wrapSelection(
    state: EditorState,
    left: string,
    right: string = left,
    placeholder: string = ""
): EditorResult {
    const { text, selStart, selEnd } = state;
    const selected = text.slice(selStart, selEnd) || placeholder;
    if (left === "`" && right === left) return wrapCode(state, selected);

    // Toggle, case 1: the selection carries its OWN markers (e.g. "**bold**"
    // selected, Ctrl+B pressed) — strip them. SHC-07. Guard against stripping
    // "**bold**" as "*italic*", or stripping across two disjoint spans like
    // "**a** and **b**".
    if (
        selStart !== selEnd &&
        right === left &&
        selected.length > left.length + right.length &&
        selected.startsWith(left) &&
        selected.endsWith(right)
    ) {
        const edgeOk =
            left !== "*" ||
            (countCharRight(selected, 0, "*") % 2 === 1 && countCharLeft(selected, selected.length, "*") % 2 === 1);
        const inner = selected.slice(left.length, selected.length - right.length);
        if (edgeOk && canUnwrap(text, selStart + left.length, selEnd - right.length, left)) {
            return {
                text: text.slice(0, selStart) + inner + text.slice(selEnd),
                selStart,
                selEnd: selStart + inner.length,
            };
        }
    }

    // Toggle, case 2: the markers sit just OUTSIDE the selection.
    const beforeSel = text.slice(Math.max(0, selStart - left.length), selStart);
    const afterSel = text.slice(selEnd, selEnd + right.length);
    const outsideIsStarPair =
        left !== "*" ||
        right !== "*" ||
        (countCharLeft(text, selStart, "*") % 2 === 1 && countCharRight(text, selEnd, "*") % 2 === 1);
    if (selStart !== selEnd && beforeSel === left && afterSel === right && outsideIsStarPair &&
        canUnwrap(text, selStart, selEnd, left)) {
        return {
            text: text.slice(0, selStart - left.length) + selected + text.slice(selEnd + right.length),
            selStart: selStart - left.length,
            selEnd: selEnd - left.length,
        };
    }

    // Include the selected words, leaving spaces next to punctuation in
    // place. An emphasis delimiter beside whitespace cannot open or close.
    if (selStart !== selEnd && left === right && (left === "*" || left === "**" || left === "~~")) {
        const inner = selected.trim();
        if (inner && inner !== selected) {
            const from = selStart + selected.length - selected.trimStart().length;
            return {
                text: text.slice(0, from) + left + inner + right + text.slice(from + inner.length),
                selStart: from + left.length,
                selEnd: from + left.length + inner.length,
            };
        }
    }

    const wrapped = left + selected + right;
    return {
        text: text.slice(0, selStart) + wrapped + text.slice(selEnd),
        selStart: selStart + left.length,
        selEnd: selStart + left.length + selected.length,
    };
}

/**
 * Toggle a line-start Markdown prefix (`> `, `- `, `1. `, `- [ ] `) across the
 * caret line or all selected lines, safely clamping offsets so col 0 on line 1
 * never produces negative selection points.
 */
export function toggleLinePrefix(state: EditorState, prefix: string): EditorResult {
    const { text, selStart, selEnd } = state;
    const blockStart = lineStartIndex(text, selStart);
    const blockEnd = lineEndIndex(text, Math.max(selStart, selEnd - (selEnd > selStart && text[selEnd - 1] === "\n" ? 1 : 0)));
    const lines = text.slice(blockStart, blockEnd).split("\n");
    const multiLine = lines.length > 1;
    const targetLines = multiLine ? lines.filter((l) => l.length > 0) : lines;
    const strip = targetLines.length > 0 && targetLines.every((l) => l.startsWith(prefix));

    const shifts: Array<{ ls: number; delta: number }> = [];
    let offset = blockStart;
    const out = lines.map((line) => {
        let next = line;
        if (strip) {
            if (line.startsWith(prefix)) next = line.slice(prefix.length);
        } else if (!multiLine || line.length > 0) {
            next = prefix + line;
        }
        const delta = next.length - line.length;
        if (delta !== 0) shifts.push({ ls: offset, delta });
        offset += line.length + 1;
        return next;
    });

    const mapPos = (p: number) => {
        let shifted = p;
        for (const s of shifts) {
            if (p < s.ls) break;
            // LIST-09. Clamp just this line's removal to its original
            // distance from p. Earlier lines have already moved the start.
            shifted += Math.max(s.delta, s.ls - p);
        }
        return shifted;
    };

    const nextText = text.slice(0, blockStart) + out.join("\n") + text.slice(blockEnd);
    return {
        text: nextText,
        selStart: Math.min(nextText.length, Math.max(0, mapPos(selStart))),
        selEnd: Math.min(nextText.length, Math.max(0, mapPos(selEnd))),
    };
}

export function insertLink(state: EditorState): EditorResult {
    const { text, selStart, selEnd } = state;
    const selected = text.slice(selStart, selEnd);
    const isUrl = HTTP_URL_RE.test(selected);
    const url = isUrl ? selected : "url";
    const inserted = markdownLink(isUrl ? "" : selected, url);
    const newText = text.slice(0, selStart) + inserted + text.slice(selEnd);
    // Place caret inside whichever part is empty
    const caret = isUrl
        ? selStart + 1 // inside [|]
        : selStart + inserted.length - url.length - 1; // inside (|), after the escaped label
    return {
        text: newText,
        selStart: caret,
        selEnd: isUrl ? caret : caret + url.length,
    };
}

/* ---------- Task toggle (Ctrl/Cmd+Enter) ---------- */

/**
 * Toggle the task checkbox on every line the selection touches, like
 * Obsidian's Ctrl+Enter: "- [ ] x" <-> "- [x] x", a plain list item gains a
 * checkbox, and a plain line becomes "- [ ] line". Blank lines are left
 * alone. When lines disagree, the first non-blank line decides whether the
 * whole selection gets checked or unchecked. TASK-01.
 */
export function toggleTask(state: EditorState): EditorResult {
    const { text, selStart, selEnd } = state;
    const blockStart = lineStartIndex(text, selStart);
    const blockEnd = lineEndIndex(text, Math.max(selStart, selEnd - (selEnd > selStart && text[selEnd - 1] === "\n" ? 1 : 0)));
    const lines = text.slice(blockStart, blockEnd).split("\n");
    const TASK = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)\[([ xX])\](\s|$)/;
    const ITEM = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)/;
    const first = lines.find((l) => l.trim() !== "") ?? "";
    const firstTask = first.match(TASK);
    const check = !(firstTask && firstTask[2] !== " ");

    // Map every old offset in the block to its new offset, so the caret and
    // selection stay on the same text.
    const out: string[] = [];
    const shifts: { at: number; delta: number }[] = [];
    let offset = blockStart;
    for (const line of lines) {
        let next = line;
        let at = offset;
        const task = line.match(TASK);
        if (line.trim() === "") {
            next = line;
        } else if (task) {
            next = `${task[1]}[${check ? "x" : " "}]${line.slice(task[1].length + 3)}`;
        } else if (check) {
            const item = line.match(ITEM);
            if (item) {
                next = `${item[1]}[ ] ${line.slice(item[1].length)}`;
                at = offset + item[1].length;
            } else {
                const indent = line.match(/^\s*/)![0];
                next = `${indent}- [ ] ${line.slice(indent.length)}`;
                at = offset + indent.length;
            }
        }
        if (next.length !== line.length) shifts.push({ at, delta: next.length - line.length });
        out.push(next);
        offset += line.length + 1;
    }
    const map = (p: number) => shifts.reduce((acc, s) => (p >= s.at ? acc + s.delta : acc), p);
    return {
        text: text.slice(0, blockStart) + out.join("\n") + text.slice(blockEnd),
        selStart: map(selStart),
        selEnd: map(selEnd),
    };
}
