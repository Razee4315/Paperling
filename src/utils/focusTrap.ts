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

function topTrap() {
    return traps[traps.length - 1];
}

/** DLG-05: do not let one Escape close both a child and its parent, or
 * cancel the dialog while a text field is dismissing an IME candidate. */
export function dismissOnEscape(event: KeyboardEvent, container: HTMLElement | null): boolean {
    if (!container || container !== topTrap() || event.key !== "Escape" || event.defaultPrevented ||
        event.isComposing || event.keyCode === 229) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
}

// offsetParent is null for fixed-position controls and in headless DOMs.
// Inspect ancestors instead, including responsive display:none sidebars.
export function tabStops(container: HTMLElement): HTMLElement[] {
    const hidden = new Map<HTMLElement, boolean>();
    function isHidden(node: HTMLElement): boolean {
        const cached = hidden.get(node);
        if (cached !== undefined) return cached;
        const style = getComputedStyle(node);
        // hidden="until-found" also removes descendants from the tab order.
        const excluded = Boolean(node.hidden) || node.hasAttribute("inert") || style.display === "none" ||
            style.visibility === "hidden" || (node !== container && !!node.parentElement && isHidden(node.parentElement));
        hidden.set(node, excluded);
        return excluded;
    }
    return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((node) =>
        node.tabIndex >= 0 && !node.matches(':disabled, input[type="hidden"]') && !isHidden(node)
    );
}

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
        if (e.key !== "Tab" || e.defaultPrevented || !cycleTab || container !== topTrap()) return;
        const focusable = tabStops(container);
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
        if (!active || active === container || !container.contains(active)) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
        } else if (!focusable.some((stop) => stop === active)) {
            // A heading or roving option can receive programmatic focus
            // without being in the Tab order. Resume from that position
            // and wrap at the edges, just as for an ordinary stop. A11Y-08.
            e.preventDefault();
            const direction = e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
            const ordered = e.shiftKey ? focusable.reverse() : focusable;
            (ordered.find((stop) => active.compareDocumentPosition(stop) & direction) ?? ordered[0]).focus();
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
        if (document.activeElement === document.body && topTrap() === container) handler(e);
    };

    container.addEventListener("keydown", handler);
    if (cycleTab) {
        traps.push(container);
        document.addEventListener("keydown", fromBody);
    }
    let detached = false;
    return () => {
        if (detached) return;
        detached = true;
        container.removeEventListener("keydown", handler);
        // A layout effect may already have picked a successor (for example
        // Close on a tab that stopped being active during confirmation).
        // Never override that deliberate transfer during passive cleanup.
        const restore = (!cycleTab || topTrap() === container) &&
            (container.contains(document.activeElement) || document.activeElement === document.body);
        if (cycleTab) {
            traps.splice(traps.lastIndexOf(container), 1);
            document.removeEventListener("keydown", fromBody);
        }
        if (
            restore &&
            previouslyFocused &&
            typeof previouslyFocused.focus === "function" &&
            document.contains(previouslyFocused)
        ) {
            previouslyFocused.focus();
        }
    };
}
