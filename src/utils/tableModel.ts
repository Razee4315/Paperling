/**
 * Pure GFM-table model + operations for Paperling's visual table editing.
 *
 * Everything here is pure: parse a markdown table block into a {headers, aligns,
 * rows} model, run row/column/alignment operations on it, and serialize back to
 * aligned, padded GFM markdown. `applyTableOp` ties it together against an
 * EditorState (text + caret) so the UI layer just calls one function and applies
 * the EditorResult — same contract as editorActions.ts.
 *
 * Serializing always re-pads columns to a uniform width, which also fixes the
 * column-drift the raw Tab-navigation left behind (every line ends up the same
 * length, so a "Format table" pass tidies hand-edited tables).
 */

import type { EditorState, EditorResult } from "./editorActions";
import { isEscaped } from "./editorLinks";
import { parseFrontmatter } from "./frontmatter";
import { INLINE_PROTECTED_RE, stripNoteComments, WIKILINK_RE } from "./remarkNoteSyntax";

export type Align = "none" | "left" | "center" | "right";

export interface TableModel {
    headers: string[];
    aligns: Align[];
    rows: string[][];
}

export interface TableRegion {
    /** Offset of the start of the table's first line. */
    from: number;
    /** Offset of the end of the table's last line (no trailing newline). */
    to: number;
    /** The raw markdown of the block, i.e. text.slice(from, to). */
    text: string;
    model: TableModel;
}

export type TableOp =
    | { kind: "format" }
    | { kind: "row-above" }
    | { kind: "row-below" }
    | { kind: "row-delete" }
    | { kind: "col-left" }
    | { kind: "col-right" }
    | { kind: "col-delete" }
    | { kind: "align"; align: Align };

/** TABLE-09. A table needs a blank line against neighboring prose, especially
 * prose with pipes which would become an editable row. Only the two nearest
 * characters on either side matter, so paste can pass a small editor slice. */
export function insertTableBlock(state: EditorState, table: string, caretOffset?: number): EditorResult {
    const before = state.text.slice(0, state.selStart);
    const after = state.text.slice(state.selEnd);
    const leading = !before || before === "\n" || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    const trailing = !after ? "\n" : after === "\n" || after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
    // Rest on the blank line, not at the start of the following paragraph.
    const caret = before.length + leading.length + (caretOffset ?? table.length + 1);
    return { text: before + leading + table + trailing + after, selStart: caret, selEnd: caret };
}

const SEPARATOR_RE = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;
const MAX_TABLE_CELLS = 500_000;
const MAX_FORMATTED_LENGTH = 16 * 1024 * 1024;

// Block openers can contain literal pipes without being table cells. Share
// these boundaries with Tab and the toolbar, not just destructive edits.
const BLOCK_START = /^(?:#{1,6}(?:\s|$)|>|`{3,}|~{3,}|(?:[-+*]|\d{1,9}[.)])\s|\[[^\]\n]+\]:|<[!?])/;
const HTML_BLOCK = /^<\/?(?:address|article|aside|base|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|nav|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>)/i;

/** One tokenizer for the model, keyboard navigation and floating toolbar.
 * Outer pipes are optional. An odd run of backslashes escapes a pipe. */
export function tableCells(line: string): { from: number; to: number }[] {
    if (!line.includes("|")) return [];
    const start = line.trimStart();
    // Tab and the toolbar inspect individual lines. Stop at a standalone
    // note comment too. findTableAt checks multiline context before editing.
    if (start.startsWith("%%") && !stripNoteComments(start).trim()) return [];
    if ((BLOCK_START.test(start) && !isSeparatorRow(line)) || HTML_BLOCK.test(start)) return [];
    const pipes: number[] = [];
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
        if (line[i] === "|" && !escaped) pipes.push(i);
        escaped = line[i] === "\\" && !escaped;
    }
    if (!pipes.length || line.trim() === "|") return [];
    let from = line.search(/\S|$/);
    let end = line.trimEnd().length;
    if (pipes[0] === from) { from++; pipes.shift(); }
    if (pipes[pipes.length - 1] === end - 1) { end--; pipes.pop(); }
    return [...pipes, end].map((to) => {
        const cell = { from, to };
        from = to + 1;
        return cell;
    });
}

export function tableColumn(cells: ReturnType<typeof tableCells>, offset: number): number {
    const index = cells.findIndex((cell) => offset <= cell.to);
    return index < 0 ? Math.max(0, cells.length - 1) : index;
}

export function isPipeRow(line: string): boolean {
    // Most large tables have a leading pipe. No need to allocate every
    // cell in every row just to locate the header.
    if (!line.includes("|")) return false;
    const start = line.trimStart();
    return start.startsWith("|") ? start.trimEnd().length > 1 : tableCells(line).length > 0;
}

export const isSeparatorRow = (line: string): boolean => line.includes("-") && SEPARATOR_RE.test(line.trim());

// TABLE-10. GFM requires one delimiter for each header cell. Body rows
// can be ragged, but an invalid start stays ordinary, non-editable prose.
export function tableHeaderWidth(header: string, separator: string): number {
    if (!separator.includes("|") || !isSeparatorRow(separator)) return 0;
    const width = tableCells(separator).length;
    return width === tableCells(header).length ? width : 0;
}

function splitRow(line: string): string[] {
    if (!line.includes("|")) return [line.trim()];
    const cells = tableCells(line);
    return cells.length ? cells.map(({ from, to }) => line.slice(from, to).trim()) : [line.trim()];
}

function parseAlign(cell: string): Align {
    const c = cell.trim();
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "none";
}

export function tableAlignment(separator: string, column: number): Align {
    return parseAlign(splitRow(separator)[column] ?? "");
}

/** Preserve every cell, padding short rows to the widest row. */
export function parseTable(lines: string[]): TableModel {
    const rawHeaders = splitRow(lines[0] ?? "");
    const rawSep = splitRow(lines[1] ?? "");
    const rawRows = lines.slice(2).map((line) => splitRow(line));
    const n = rawRows.reduce((width, row) => Math.max(width, row.length), Math.max(rawHeaders.length, rawSep.length));
    const headers = Array.from({ length: n }, (_, i) => rawHeaders[i] ?? "");
    const aligns: Align[] = Array.from({ length: n }, (_, i) => parseAlign(rawSep[i] ?? ""));
    const rows = rawRows.map((cells) => Array.from({ length: n }, (_, c) => cells[c] ?? ""));
    return { headers, aligns, rows };
}

// TABLE-11. A raw alias or embed pipe can disappear in Reader's rewrite.
// Allow GFM's escaped form, but refuse to reserialize an ambiguous row.
function hasRawAliasPipe(line: string): boolean {
    if (!line.includes("[[") || !line.includes("]]")) return false;
    return line.split(INLINE_PROTECTED_RE).some((part, index) => {
        if (index % 2) return false;
        for (const match of part.matchAll(WIKILINK_RE)) {
            if (!match[3] || isEscaped(part, match.index!)) continue;
            const link = match[0];
            for (let i = link.indexOf("|"); i !== -1; i = link.indexOf("|", i + 1)) {
                if (!isEscaped(link, i)) return true;
            }
        }
        return false;
    });
}

/** Locate the contiguous markdown table block containing `pos`, or null. A valid
 *  block is a run of consecutive pipe rows whose second line is an alignment
 *  separator. */
export function findTableAt(text: string, pos: number): TableRegion | null {
    const lines = text.split("\n");
    const starts: number[] = [];
    let acc = 0;
    for (const ln of lines) {
        starts.push(acc);
        acc += ln.length + 1; // +1 for the '\n'
    }
    // Which line is the caret on? (a caret at a line's end still belongs to it)
    let caretLine = 0;
    for (let i = 0; i < lines.length; i++) {
        const start = starts[i];
        const end = start + lines[i].length;
        if (pos >= start && pos <= end) { caretLine = i; break; }
        if (pos > end) caretLine = i; // past this line; keep advancing
    }
    if (!isPipeRow(lines[caretLine])) return null;

    // Reader removes note comments before parsing the table. A hidden row
    // ends the table, even when the comment opened on another line. Keep
    // the original offsets and never rewrite a partly hidden row.
    const shown = text.includes("%%") ? stripNoteComments(parseFrontmatter(text).body).split("\n") : null;
    const offset = shown ? lines.length - shown.length : 0;
    const hidden = (i: number) => shown && !shown[i - offset]?.trim();
    if (hidden(caretLine)) return null;
    let top = caretLine;
    while (top > 0 && !hidden(top - 1) && isPipeRow(lines[top - 1])) top--;
    let bot = caretLine;
    while (bot < lines.length - 1 && !hidden(bot + 1) && isPipeRow(lines[bot + 1])) bot++;

    // Need at least a header + separator, and the 2nd line must be a separator.
    if (bot - top < 1) return null;
    if (!tableHeaderWidth(lines[top], lines[top + 1])) return null;

    const from = starts[top];
    const to = starts[bot] + lines[bot].length;
    // A single ragged row can turn a few kilobytes into millions of
    // blank cells. Leave the source intact if it cannot be edited safely.
    const height = bot - top + 1;
    const maxWidth = Math.floor(MAX_TABLE_CELLS / height);
    if (!maxWidth) return null;
    for (let i = top; i <= bot; i++) {
        if ((shown && shown[i - offset] !== lines[i]) || hasRawAliasPipe(lines[i])) return null;
        if (lines[i].length >= maxWidth && tableCells(lines[i]).length > maxWidth) return null;
    }
    const model = parseTable(lines.slice(top, bot + 1));
    return { from, to, text: text.slice(from, to), model };
}

/** Which (lineIndex, colIndex) does an absolute offset land on inside a region?
 *  lineIndex: 0 = header, 1 = separator, 2.. = body rows. */
export function locateCell(region: TableRegion, pos: number): { lineIndex: number; colIndex: number } {
    const local = clamp(pos, region.from, region.to) - region.from;
    const lineIndex = countNewlines(region.text, local);
    const lineStart = nthLineStart(region.text, lineIndex);
    const localPos = Math.max(0, local - lineStart);
    const line = nthLine(region.text, lineIndex);
    const column = tableColumn(tableCells(line), localPos);
    const colIndex = clamp(column, 0, Math.max(0, region.model.headers.length - 1));
    return { lineIndex, colIndex };
}

/* ---------- pure model operations ---------- */

const blankRow = (n: number): string[] => new Array(n).fill("");

export function insertColumn(m: TableModel, at: number): TableModel {
    const idx = clamp(at, 0, m.headers.length);
    return {
        headers: insertAt(m.headers, idx, ""),
        aligns: insertAt(m.aligns, idx, "none"),
        rows: m.rows.map((r) => insertAt(r, idx, "")),
    };
}

export function deleteColumn(m: TableModel, at: number): TableModel {
    if (m.headers.length <= 1) return m; // never leave a column-less table
    const idx = clamp(at, 0, m.headers.length - 1);
    return {
        headers: removeAt(m.headers, idx),
        aligns: removeAt(m.aligns, idx),
        rows: m.rows.map((r) => removeAt(r, idx)),
    };
}

export function insertRow(m: TableModel, at: number): TableModel {
    const idx = clamp(at, 0, m.rows.length);
    return { ...m, rows: insertAt(m.rows, idx, blankRow(m.headers.length)) };
}

export function deleteRow(m: TableModel, at: number): TableModel {
    if (m.rows.length === 0) return m;
    const idx = clamp(at, 0, m.rows.length - 1);
    return { ...m, rows: removeAt(m.rows, idx) };
}

export function setAlignment(m: TableModel, col: number, align: Align): TableModel {
    if (col < 0 || col >= m.aligns.length) return m;
    const aligns = m.aligns.slice();
    aligns[col] = align;
    return { ...m, aligns };
}

/* ---------- serialization ---------- */

function columnWidths(m: TableModel): number[] {
    const n = m.headers.length;
    const w = new Array<number>(n).fill(3); // separators need >= 3 dashes for ":-:"
    for (let i = 0; i < n; i++) {
        w[i] = Math.max(w[i], (m.headers[i] ?? "").length);
        for (const row of m.rows) w[i] = Math.max(w[i], (row[i] ?? "").length);
    }
    return w;
}

function padCell(content: string, width: number, align: Align): string {
    const c = content ?? "";
    if (c.length >= width) return c;
    const total = width - c.length;
    if (align === "right") return " ".repeat(total) + c;
    if (align === "center") {
        const left = Math.floor(total / 2);
        return " ".repeat(left) + c + " ".repeat(total - left);
    }
    return c + " ".repeat(total); // left / none
}

function separatorCell(width: number, align: Align): string {
    if (align === "left") return ":" + "-".repeat(width - 1);
    if (align === "right") return "-".repeat(width - 1) + ":";
    if (align === "center") return ":" + "-".repeat(width - 2) + ":";
    return "-".repeat(width);
}

export function serializeTable(m: TableModel): string {
    const w = columnWidths(m);
    const row = (cells: string[]) =>
        "|" + w.map((width, i) => " " + padCell(cells[i] ?? "", width, m.aligns[i] ?? "none") + " ").join("|") + "|";
    const sep = "|" + w.map((width, i) => " " + separatorCell(width, m.aligns[i] ?? "none") + " ").join("|") + "|";
    return [row(m.headers), sep, ...m.rows.map(row)].join("\n");
}

/** Absolute-within-table offset of the start of a cell's content, used to place
 *  the caret after an edit. Every serialized line is the same length (all cells
 *  padded to the column width), so the math is uniform. */
function caretOffset(m: TableModel, lineIndex: number, colIndex: number): number {
    const w = columnWidths(m);
    const lineLen = 1 + w.reduce((a, b) => a + b + 3, 0); // "|" + per col " <width> |"
    const totalLines = 2 + m.rows.length;
    const line = clamp(lineIndex, 0, totalLines - 1);
    const col = clamp(colIndex, 0, w.length - 1);
    let contentStart = 2; // past the leading "| "
    for (let j = 0; j < col; j++) contentStart += w[j] + 3;
    return line * (lineLen + 1) + contentStart;
}

/* ---------- the one entry point the UI calls ---------- */

/** Apply a table operation to the table under the caret. Returns a full new
 *  text + caret (EditorResult), or null if the caret isn't in a table (or the
 *  op would be invalid, e.g. deleting the only column). */
export function applyTableOp(state: EditorState, op: TableOp): EditorResult | null {
    const region = findTableAt(state.text, state.selStart);
    if (!region) return null;
    const { lineIndex, colIndex } = locateCell(region, state.selStart);
    const m = region.model;
    const bodyIndex = Math.max(0, lineIndex - 2);
    const inBody = lineIndex >= 2;

    let next: TableModel;
    let targetLine = lineIndex;
    let targetCol = colIndex;

    switch (op.kind) {
        case "format":
            next = m;
            break;
        case "align":
            next = setAlignment(m, colIndex, op.align);
            break;
        case "row-below": {
            const at = inBody ? bodyIndex + 1 : 0;
            next = insertRow(m, at);
            targetLine = at + 2;
            targetCol = 0;
            break;
        }
        case "row-above": {
            const at = inBody ? bodyIndex : 0;
            next = insertRow(m, at);
            targetLine = at + 2;
            targetCol = 0;
            break;
        }
        case "row-delete": {
            if (!inBody || m.rows.length === 0) return null; // can't delete the header
            next = deleteRow(m, bodyIndex);
            targetLine = Math.min(lineIndex, 2 + next.rows.length - 1);
            if (next.rows.length === 0) targetLine = 0; // fell back to header
            break;
        }
        case "col-left":
            next = insertColumn(m, colIndex);
            targetCol = colIndex;
            break;
        case "col-right":
            next = insertColumn(m, colIndex + 1);
            targetCol = colIndex + 1;
            break;
        case "col-delete": {
            if (m.headers.length <= 1) return null;
            next = deleteColumn(m, colIndex);
            targetCol = Math.min(colIndex, next.headers.length - 1);
            break;
        }
        default:
            return null;
    }

    // Keep the table where it is: without its indent a table inside a list item
    // became a table after the list, and split it in two. TABLE-07.
    const indent = /^[ \t]*/.exec(region.text)![0];
    // A very long cell also pads every other row in its column.
    const lineSize = columnWidths(next).reduce((size, width) => size + width + 3, indent.length + 2);
    if (lineSize * (next.rows.length + 2) > MAX_FORMATTED_LENGTH) return null;
    const serialized = serializeTable(next).split("\n").map((line) => indent + line).join("\n");
    const text = state.text.slice(0, region.from) + serialized + state.text.slice(region.to);
    const lastLine = 1 + next.rows.length;
    const caret = region.from + caretOffset(next, targetLine, targetCol) + indent.length * (clamp(targetLine, 0, lastLine) + 1);
    return { text, selStart: caret, selEnd: caret };
}

/* ---------- small array/offset helpers ---------- */

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi);

function insertAt<T>(arr: T[], idx: number, value: T): T[] {
    const out = arr.slice();
    out.splice(idx, 0, value);
    return out;
}
function removeAt<T>(arr: T[], idx: number): T[] {
    const out = arr.slice();
    out.splice(idx, 1);
    return out;
}

// Region text helpers (locateCell is the only consumer).
function countNewlines(s: string, upto: number): number {
    let n = 0;
    for (let i = 0; i < upto && i < s.length; i++) if (s[i] === "\n") n++;
    return n;
}
function nthLineStart(s: string, lineIndex: number): number {
    let idx = 0;
    for (let k = 0; k < lineIndex; k++) {
        const nl = s.indexOf("\n", idx);
        if (nl === -1) return idx;
        idx = nl + 1;
    }
    return idx;
}
function nthLine(s: string, lineIndex: number): string {
    const start = nthLineStart(s, lineIndex);
    const nl = s.indexOf("\n", start);
    return nl === -1 ? s.slice(start) : s.slice(start, nl);
}
