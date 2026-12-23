/**
 * Focus trap helper — when active, Tab/Shift+Tab cycles within the container
 * instead of escaping. Used by sidebar panels and dialogs.
 */

const FOCUSABLE = [
    "button:not([disabled])",
    "[href]",
    "input:not([disabled])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    "[tabindex]",
    // Tab skips these, so they can't be the first or last stop either: the
    // options of the command palette were, and Tab left it. A11Y-06.
].map((selector) => `${selector}:not([tabindex="-1"])`).join(",");

/** Open traps, the topmost last. */
const traps: HTMLElement[] = [];

export function attachFocusTrap(
    container: HTMLElement | null,
    // false: only remember and restore focus (non-modal side panels on
    // desktop must not hold Tab hostage). PANEL-01.
    { cycleTab = true }: { cycleTab?: boolean } = {},
): () => void {
    if (!container) return () => { };

    // Remember what had focus before the trap engaged so we can return focus
    // there on detach — keyboard/screen-reader users land back on the control
    // that opened the dialog instead of at the top of the document. Call this
    // BEFORE moving focus into the dialog so we capture the trigger, not the
    // dialog's own first field. UX-01.
    const previouslyFocused = document.activeElement as HTMLElement | null;

    const handler = (e: KeyboardEvent) => {
        if (e.key !== "Tab" || !cycleTab) return;
        const focusable = container.querySelectorAll<HTMLElement>(FOCUSABLE);
        // Nothing to move to (a dialog showing only progress): stay put.
        if (focusable.length === 0) {
            e.preventDefault();
            return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;

        // The dialog itself can hold the focus (it opened by itself, or the focused
        // button went away). Shift+Tab from there led to the page behind it.
        const inside = active !== container && container.contains(active);
        if (!inside) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && active === last) {
            e.preventDefault();
            first.focus();
        }
    };

    // A focused button that gets disabled hands the focus to the page body, where
    // the dialog hears nothing any more.
    const fromBody = (e: KeyboardEvent) => {
        if (document.activeElement === document.body && traps[traps.length - 1] === container) handler(e);
    };

    container.addEventListener("keydown", handler);
    if (cycleTab) {
        traps.push(container);
        document.addEventListener("keydown", fromBody);
    }
    return () => {
        container.removeEventListener("keydown", handler);
        if (cycleTab) {
            traps.splice(traps.lastIndexOf(container), 1);
            document.removeEventListener("keydown", fromBody);
        }
        if (
            previouslyFocused &&
            typeof previouslyFocused.focus === "function" &&
            document.contains(previouslyFocused)
        ) {
            previouslyFocused.focus();
        }
    };
}
