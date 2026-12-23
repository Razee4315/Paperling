/**
 * Write a ticked or unticked checkbox back to its source line. TASK-02.
 *
 * GFM draws a checkbox for any task list item: bulleted, numbered, and either
 * of those inside a quote or callout. The preview only knew the bulleted form,
 * so ticking `1. [ ] step` or `> - [ ] step` changed the box on screen and
 * never the file: the tick was gone the next time the note was opened.
 */

import { rebaseEdit } from "./rebaseEdit";

// Any mix of quote and list markers, ending in the item that owns the box.
const TASK_LINE = /^((?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])(\](?:[ \t]|$))/;

/** `content` with the task on `line` (1-based) set, or null when that line
 *  holds no task, in which case nothing may be written. */
export function setTaskAtLine(content: string, line: number, checked: boolean): string | null {
    if (!Number.isInteger(line) || line < 1) return null;
    let start = 0;
    for (let n = 1; n < line; n++) {
        const newline = content.indexOf("\n", start);
        if (newline === -1) return null;
        start = newline + 1;
    }
    const newline = content.indexOf("\n", start);
    const text = content.slice(start, newline === -1 ? content.length : newline).replace(/\r$/, "");
    const match = TASK_LINE.exec(text);
    if (!match) return null;
    const at = start + match[1].length;
    return `${content.slice(0, at)}${checked ? "x" : " "}${content.slice(at + 1)}`;
}

/** Tick a task in the preview, which trails the text by a moment: `shown` is what
 *  it was drawn from, `live` is the text now. Null when it can't be placed. */
export function setShownTask(shown: string, live: string, line: number, checked: boolean): string | null {
    const ticked = setTaskAtLine(shown, line, checked);
    if (ticked === null) return null;
    const rows = (text: string) => text.split("\n");
    if (ticked !== shown || shown === live) {
        const result = rebaseEdit(shown, ticked, live);
        if (result === null || shown === live) return result;
        // Which of two equal-looking places the edit belongs to is a guess when a
        // task was added or removed next to it, and the neighbour got the tick. The
        // row that changed must be the one that was clicked; only typing within
        // that row, with no row added or removed, may make it differ. TASK-05.
        const [before, after, target] = [rows(live), rows(result), rows(shown)[line - 1]];
        const at = after.findIndex((row, i) => row !== before[i]);
        if (at === -1 || before[at] === target || before.length === rows(shown).length) return result;
        const moved = line + before.length - rows(shown).length;
        return before[moved - 1] === target ? setTaskAtLine(live, moved, checked) : null;
    }
    // Ticked and unticked before the preview caught up: what is shown needs no
    // change, the text does. Only if the line is still that same task. TASK-04.
    const result = setTaskAtLine(live, line, checked);
    return result !== null && rows(result)[line - 1] === rows(ticked)[line - 1] ? result : null;
}
