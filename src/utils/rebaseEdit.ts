/** The one changed span between two texts. */
export function minimalDiff(old: string, next: string): { from: number; to: number; insert: string } {
    let from = 0;
    const max = Math.min(old.length, next.length);
    while (from < max && old.charCodeAt(from) === next.charCodeAt(from)) from++;
    let endOld = old.length;
    let endNew = next.length;
    while (endOld > from && endNew > from && old.charCodeAt(endOld - 1) === next.charCodeAt(endNew - 1)) {
        endOld--;
        endNew--;
    }
    return { from, to: endOld, insert: next.slice(from, endNew) };
}

/**
 * Apply an edit made on `shown` (the text the preview was drawn from) to `live`
 * (the text as it is now). The preview trails the editor by a moment, and
 * writing its whole text back undid whatever was typed in between, or ticked
 * the task that had moved into that line. TASK-03.
 *
 * Null when the edit touches the very place that changed: then the click was
 * aimed at something that is no longer there.
 */
export function rebaseEdit(shown: string, edited: string, live: string): string | null {
    if (shown === live) return edited;
    const edit = minimalDiff(shown, edited);
    const typed = minimalDiff(shown, live);
    const shift = edit.to < typed.from ? 0 : edit.from > typed.to ? live.length - shown.length : null;
    if (shift === null) return null;
    return live.slice(0, edit.from + shift) + edit.insert + live.slice(edit.to + shift);
}
