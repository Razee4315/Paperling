/**
 * Split a very long table into short ones that parse quickly. PERF-D2.
 *
 * micromark's GFM table extension records every cell edit in a list it scans
 * from the start each time, so parsing costs the SQUARE of the cell count: a
 * 1,000-row table took 2 s, 2,000 rows 9 s, and 5,000 rows (a spreadsheet
 * pasted as Markdown) never finished within two minutes, all with the window
 * frozen. Rows are independent of each other, so the preview parses the header
 * with a batch of rows at a time and puts the rows back into one table.
 */

import { tableHeaderWidth } from "./tableModel";

/** Tables with fewer cells than this parse fast enough whole. */
const LARGE_TABLE_CELLS = 800;
const BATCH_CELLS = 400;
const ROW = /^ {0,3}\|/;

export interface TableBatches {
    /** Markdown of each batch: header, separator, some rows, then `tail`. */
    parts: string[];
    /** Lines the whole table spans, for the scroll-sync end line. */
    lineCount: number;
}

// TABLE-10. A final pipe is optional. Count delimiter cells exactly,
// including the last one, and never split an invalid GFM table.
function batchWidth(lines: readonly string[], start: number, end: number): number {
    if (end - start < 12 || !ROW.test(lines[start]) || !ROW.test(lines[start + 1])) return 0;
    const width = tableHeaderWidth(lines[start], lines[start + 1]);
    if ((end - start) * width < LARGE_TABLE_CELLS) return 0;
    for (let i = start + 2; i < end; i++) if (!ROW.test(lines[i])) return 0;
    return width;
}

/** True when `lines[start..end)` is nothing but one table worth batching.
 *  Every line has to start with a pipe: no other block can begin that way, so
 *  a row can never turn out to be a list, quote or heading that ends the table. */
export function isLargeTable(lines: readonly string[], start: number, end: number): boolean {
    return batchWidth(lines, start, end) > 0;
}

/** Batches for a block that is one large table, optionally followed by a blank
 *  line and reference definitions; null for anything else. */
export function splitLargeTable(text: string): TableBatches | null {
    if (!/^ {0,3}\|/.test(text)) return null;
    const lines = text.split("\n");
    let end = lines.findIndex((line) => line.trim() === "");
    if (end === -1) end = lines.length;
    const width = batchWidth(lines, 0, end);
    if (!width) return null;
    const head = `${lines[0]}\n${lines[1]}\n`;
    const tail = end < lines.length ? `\n${lines.slice(end).join("\n")}` : "";
    const rowsPerBatch = Math.max(5, Math.floor(BATCH_CELLS / width));
    const parts: string[] = [];
    for (let row = 2; row < end; row += rowsPerBatch) {
        parts.push(head + lines.slice(row, Math.min(end, row + rowsPerBatch)).join("\n") + tail);
    }
    return { parts, lineCount: end };
}

interface TreeNode { type: string; tagName?: string; properties?: Record<string, unknown>; children?: TreeNode[] }
const element = (nodes: TreeNode[] | undefined, tag: string) => nodes?.find((node) => node.type === "element" && node.tagName === tag);

/** Move every batch's rows into the first batch's table. Null when a batch
 *  did not come back as a table, so the caller can fall back to one parse. */
export function joinTableTrees<T extends TreeNode>(trees: T[], lineCount: number): T | null {
    const table = element(trees[0]?.children, "table");
    const body = element(table?.children, "tbody");
    if (!table || !body?.children) return null;
    for (const tree of trees.slice(1)) {
        const rows = element(element(tree.children, "table")?.children, "tbody")?.children;
        if (!rows) return null;
        for (const row of rows) body.children.push(row);
    }
    if (table.properties?.dataSourceLine) table.properties.dataSourceEndLine = lineCount;
    return trees[0];
}
