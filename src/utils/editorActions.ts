/**
 * Editor key-handling helpers for Paperling's CodeEditor.
 *
 * All functions are pure: they take the current text + selection and return the
 * new text + selection, or `null` if the key is not handled (so the textarea
 * default behavior runs).
 */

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

export const lineStartIndex = (text: string, pos: number): number => {
    if (pos <= 0) return 0;
    const nl = text.lastIndexOf("\n", pos - 1);
    return nl === -1 ? 0 : nl + 1;
};

export const lineEndIndex = (text: string, pos: number): number => {
    const idx = text.indexOf("\n", pos);
    return idx === -1 ? text.length : idx;
};

function cellEntryOffset(line: string, pipes: number[], idx: number, lineStart: number): number {
    const pipePos = pipes[idx];
    const nextPipe = pipes[idx + 1] ?? line.length;
    const after = pipePos + 1;
    return lineStart + (after < nextPipe && line[after] === " " ? after + 1 : after);
}

/* ---------- Table cell navigation ---------- */

const isTableLine = (line: string): boolean => {
    const t = line.trim();
    return t.startsWith("|") && t.endsWith("|") && t.length > 1;
};

/**
 * Tab inside a markdown table moves to the next cell (skipping the separator
 * `| --- |` row). At the last cell of a row, jumps to row 1 of next row.
 * At the last cell of the last row, creates a new row.
 */
export function handleTableTab(state: EditorState, shift: boolean): EditorResult | null {
    const { text, selStart, selEnd } = state;
    if (selStart !== selEnd) return null;

    const ls = lineStartIndex(text, selStart);
    const le = lineEndIndex(text, selStart);
    const line = text.slice(ls, le);
    if (!isTableLine(line)) return null;

    // Find unescaped pipe positions on the current line
    const pipes: number[] = [];
    for (let i = 0; i < line.length; i++) if (line[i] === "|" && line[i - 1] !== "\\") pipes.push(i);
    if (pipes.length < 2) return null;

    const localPos = selStart - ls;
    let cellIdx = 0;
    for (let i = 0; i < pipes.length - 1; i++) {
        if (localPos >= pipes[i] && localPos <= pipes[i + 1]) {
            cellIdx = i;
            break;
        }
    }

    if (!shift) {
        if (cellIdx < pipes.length - 2) {
            // Next cell, place caret at content start
            const target = cellEntryOffset(line, pipes, cellIdx + 1, ls);
            return { text, selStart: target, selEnd: target };
        }
        // Last cell — go to next row's first cell, skipping separator rows.
        // The scan treats a missing final line as "not a table row", so Tab on
        // the last cell of a table that ENDS the document still creates the
        // promised new row; the old bound (`scan < text.length`) skipped the
        // loop entirely and fell through to a plain 2-space indent. SHC-05.
        let scan = le + 1;
        for (;;) {
            const nle = scan <= text.length ? lineEndIndex(text, scan) : scan;
            const nextLine = scan <= text.length ? text.slice(scan, nle) : "";
            if (!isTableLine(nextLine)) {
                // Not a table — create a new row matching the column count
                const cols = pipes.length - 1;
                const blank = "| " + Array(cols).fill("").join(" | ") + " |";
                const inserted = "\n" + blank;
                const target = le + 3; // after first "| "
                return {
                    text: text.slice(0, le) + inserted + text.slice(le),
                    selStart: target,
                    selEnd: target,
                };
            }
            // Skip separator rows
            if (/^\|\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|$/.test(nextLine.trim())) {
                scan = nle + 1;
                continue;
            }
            // Found a body row — go to its first cell
            const nextPipes: number[] = [];
            for (let i = 0; i < nextLine.length; i++) if (nextLine[i] === "|" && nextLine[i - 1] !== "\\") nextPipes.push(i);
            const target = nextPipes.length >= 2 ? cellEntryOffset(nextLine, nextPipes, 0, scan) : scan + nextLine.indexOf("|") + 2;
            return { text, selStart: target, selEnd: target };
        }
    }

    // Shift+Tab — previous cell
    if (cellIdx > 0) {
        const target = cellEntryOffset(line, pipes, cellIdx - 1, ls);
        return { text, selStart: target, selEnd: target };
    }
    // First cell — try previous row
    if (ls > 0) {
        let prevLe = ls - 1;
        while (prevLe > 0) {
            const prevLs = lineStartIndex(text, prevLe - 1);
            const prevLine = text.slice(prevLs, prevLe);
            if (!isTableLine(prevLine)) break;
            if (/^\|\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|$/.test(prevLine.trim())) {
                prevLe = prevLs - 1;
                continue;
            }
            // Last cell of prev row
            const prevPipes: number[] = [];
            for (let i = 0; i < prevLine.length; i++) if (prevLine[i] === "|" && prevLine[i - 1] !== "\\") prevPipes.push(i);
            if (prevPipes.length < 2) break;
            const target = cellEntryOffset(prevLine, prevPipes, prevPipes.length - 2, prevLs);
            return { text, selStart: target, selEnd: target };
        }
    }
    return null;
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

const LIST_PATTERN = /^(\s*)([-*+]|\d+\.)\s+(\[[ xX]\]\s+)?/;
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
const nextMarkerAfter = (marker: string): string => {
    const n = marker.match(/^(\d+)\.$/);
    return n ? `${parseInt(n[1], 10) + 1}.` : marker;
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
    const numbered = /^\d+\.$/.test(item.marker);
    if (!shift) {
        const sibling = findPreviousSibling(text, ls, item.indent);
        // No item above to nest under: indenting would only produce a stray
        // over-indented line (or an indented code block), so keep the text
        // and just swallow the key.
        if (!sibling) return { text, selStart, selEnd };
        newIndent = item.indent + " ".repeat(sibling.marker.length + 1);
        if (numbered) {
            const prevChild = findPreviousSibling(text, ls, newIndent);
            newMarker = prevChild && /^\d+\.$/.test(prevChild.marker) ? nextMarkerAfter(prevChild.marker) : "1.";
        }
    } else {
        if (item.indent.length === 0) return { text, selStart, selEnd };
        const parent = findParentItem(text, ls, item.indent.length);
        newIndent = parent ? parent.indent : item.indent.slice(0, Math.max(0, item.indent.length - INDENT.length));
        if (numbered) {
            const prevAtLevel = findPreviousSibling(text, ls, newIndent);
            if (prevAtLevel && /^\d+\.$/.test(prevAtLevel.marker)) newMarker = nextMarkerAfter(prevAtLevel.marker);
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
                const outMarker = parent ? nextMarkerAfter(parent.marker) : marker;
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
        let nextMarker = marker;
        const lineEnd = fullLineEnd;
        const remainder = text.slice(selStart, lineEnd); // rest of the caret line ("" at line end)
        const newline = text.slice(lineEnd, lineEnd + 1); // the line's "\n", or "" at EOF
        let tail: string;
        const numMatch = marker.match(/^(\d+)\.$/);
        if (numMatch && lineEnd + 1 < text.length) {
            const current = parseInt(numMatch[1], 10);
            nextMarker = `${current + 1}.`;
            const changed: string[] = [];
            let scan = lineEnd + 1;
            let expected = current + 2;
            while (scan < text.length) {
                const nl = text.indexOf("\n", scan);
                const end = nl === -1 ? text.length : nl;
                const lineStr = text.slice(scan, end);
                const m = lineStr.match(/^(\s*)(\d+)(\.\s)/);
                if (!m || m[1] !== indent || parseInt(m[2], 10) !== expected - 1) break;
                changed.push(`${m[1]}${expected}${m[3]}${lineStr.slice(m[0].length)}${nl === -1 ? "" : "\n"}`);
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
            if (numMatch) nextMarker = `${parseInt(numMatch[1], 10) + 1}.`;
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

export function wrapSelection(
    state: EditorState,
    left: string,
    right: string = left,
    placeholder: string = ""
): EditorResult {
    const { text, selStart, selEnd } = state;
    const selected = text.slice(selStart, selEnd) || placeholder;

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
        if (edgeOk && !containsStandaloneDelimiter(inner, left)) {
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
    if (selStart !== selEnd && beforeSel === left && afterSel === right && outsideIsStarPair) {
        return {
            text: text.slice(0, selStart - left.length) + selected + text.slice(selEnd + right.length),
            selStart: selStart - left.length,
            selEnd: selEnd - left.length,
        };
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
            if (p >= s.ls) {
                shifted = Math.max(s.ls, shifted + s.delta);
            }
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
    const isUrl = /^https?:\/\//i.test(selected);
    const linkText = isUrl ? "" : selected;
    const url = isUrl ? selected : "url";
    const inserted = `[${linkText}](${url})`;
    const newText = text.slice(0, selStart) + inserted + text.slice(selEnd);
    // Place caret inside whichever part is empty
    const caret = isUrl
        ? selStart + 1 // inside [|]
        : selStart + linkText.length + 3; // inside (|)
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
    const TASK = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\](\s|$)/;
    const ITEM = /^(\s*(?:[-*+]|\d+[.)])\s+)/;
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
