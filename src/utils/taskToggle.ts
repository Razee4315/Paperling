/**
 * Write a ticked or unticked checkbox back to its source line. TASK-02.
 *
 * GFM draws a checkbox for any task list item: bulleted, numbered, and either
 * of those inside a quote or callout. The preview only knew the bulleted form,
 * so ticking `1. [ ] step` or `> - [ ] step` changed the box on screen and
 * never the file: the tick was gone the next time the note was opened.
 */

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
