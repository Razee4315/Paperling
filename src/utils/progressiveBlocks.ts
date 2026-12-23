/**
 * How much of a long note the preview renders at a time. PERF-D1.
 *
 * Opening a note used to render all of it before showing any of it: a 1 MB
 * note kept the window frozen for seconds although the reader only ever sees
 * the first screen. The first commit now holds enough text for several
 * screens, and the rest follows in the background in growing steps.
 */

/** Text rendered in the first commit; notes up to twice this render at once. */
export const FIRST_RENDER_CHARS = 40_000;

export interface RenderWindow {
    /** Characters of the note to render. Infinity once everything is in. */
    chars: number;
    /** Always reach this body line, whatever `chars` says (a restored reading
     *  position or a jump target). */
    line: number;
}
export const FIRST_WINDOW: RenderWindow = { chars: FIRST_RENDER_CHARS, line: 0 };
export const WHOLE_NOTE: RenderWindow = { chars: Infinity, line: 0 };

/** Ask the preview to finish rendering a long note right now, for work that
 *  needs all of it: find, print, export, a jump to a later section. The DOM is
 *  complete when dispatchEvent returns. */
export const RENDER_ALL_EVENT = "paperling:preview-render-all";

interface Block { text: string; lineOffset: number }

/** Number of leading blocks to render. Past `line`, another first screenful is
 *  included, so the position can be scrolled to the top of the pane. */
export function visibleBlockCount(blocks: readonly Block[], view: RenderWindow): number {
    if (view.chars === Infinity) return blocks.length;
    let total = 0;
    let budget = view.chars;
    for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].lineOffset < view.line) budget = Math.max(budget, total + FIRST_RENDER_CHARS);
        if (total >= budget) {
            // A short remainder is not worth a second pass.
            let rest = 0;
            for (let j = i; j < blocks.length && rest <= FIRST_RENDER_CHARS; j++) rest += blocks[j].text.length;
            return rest <= FIRST_RENDER_CHARS ? blocks.length : i;
        }
        total += blocks[i].text.length;
    }
    return blocks.length;
}

/** The next, larger window: `step` characters more than is shown now. */
export function widerWindow(blocks: readonly Block[], shown: number, step: number): RenderWindow {
    let done = 0;
    for (let i = 0; i < shown; i++) done += blocks[i].text.length;
    return { chars: done + step, line: 0 };
}

export const FIRST_STEP_CHARS = 60_000;
const STEP_TARGET_MS = 300;

/**
 * Size of the next background step, from how long the last one took. Short
 * steps matter twice: a commit is the part that can't be interrupted, and
 * React stops interrupting a transition that has run for five seconds, which
 * on a slow machine turned one big step into a long freeze.
 */
export function nextStepChars(last: number, tookMs: number): number {
    const factor = Math.min(2, Math.max(0.5, STEP_TARGET_MS / Math.max(1, tookMs)));
    return Math.round(Math.min(400_000, Math.max(15_000, last * factor)));
}
