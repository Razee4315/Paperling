import { useEffect } from "react";
import { keyboardInset } from "../utils/keyboardInset";
import { IS_MOBILE } from "../utils/platform";

/**
 * Publishes the on-screen keyboard's height as the CSS variable
 * `--keyboard-inset` on `<html>`, and keeps focused fields visible while the
 * keyboard is up.
 *
 * Consumers apply it as PADDING (`padding-bottom: var(--keyboard-inset)`) —
 * never as a height. On devices where the WebView resizes the layout viewport
 * for the keyboard, `100dvh` already accounts for it and the measured inset
 * is 0, so nothing double-applies. See utils/keyboardInset.ts for the math.
 *
 * The `focusin`/`focusout` handlers scroll the focused element into view with
 * `block: 'nearest'` roughly 250 ms after focus: tapping a second field while
 * the keyboard is already open fires no viewport resize, and 'center' would
 * scroll further than needed — the surplus goes into scrolling the whole
 * shell, which is then pinned back so the header can't vanish.
 */
export function useKeyboardInset(): void {
    useEffect(() => {
        const root = document.documentElement;
        const visual = window.visualViewport;
        if (!visual) return;

        let keyboardOpen = false;
        let lastInset = 0;
        let revealTimer: number | undefined;
        root.style.setProperty("--keyboard-inset", "0px");

        const apply = () => {
            const inset = keyboardInset({
                layoutHeight: root.clientHeight,
                visualHeight: visual.height,
                offsetTop: visual.offsetTop,
                scale: visual.scale,
            });
            if (inset === lastInset) return;
            lastInset = inset;
            keyboardOpen = inset > 0;
            root.style.setProperty("--keyboard-inset", `${inset}px`);
            // Consumers key off this class to yield space to the IME (e.g. the
            // mobile bottom nav hides while composing).
            root.classList.toggle("kb-open", keyboardOpen);
            // IME-02: CodeMirror's whole contenteditable can span hundreds of
            // lines; scrollIntoView on that element doesn't reveal its caret.
            window.dispatchEvent(new Event("paperling:keyboard-resize"));
        };

        const revealFocusedField = () => {
            if (!keyboardOpen) return;
            if (revealTimer !== undefined) window.clearTimeout(revealTimer);
            // The keyboard opening (or a second tap into another field) lands
            // after the focus event; give the IME a beat to settle first.
            revealTimer = window.setTimeout(() => {
                revealTimer = undefined;
                const active = document.activeElement;
                if (!(active instanceof HTMLElement)) return;
                if (!/(input|textarea)/i.test(active.tagName) && !active.isContentEditable) return;
                if (active.closest(".cm-editor")) {
                    window.dispatchEvent(new Event("paperling:keyboard-resize"));
                    return;
                }
                active.scrollIntoView({ block: "nearest" });
                // `scrollIntoView` walks every scrollable ancestor including
                // the root; on an exactly-sized shell the surplus would scroll
                // the whole app. Pin it back.
                root.scrollTop = 0;
                document.body.scrollTop = 0;
            }, 250);
        };

        apply();
        visual.addEventListener("resize", apply);
        window.addEventListener("resize", apply);
        if (IS_MOBILE) {
            visual.addEventListener("scroll", apply);
            window.addEventListener("focusin", revealFocusedField);
        }

        return () => {
            if (revealTimer !== undefined) window.clearTimeout(revealTimer);
            visual.removeEventListener("resize", apply);
            window.removeEventListener("resize", apply);
            if (IS_MOBILE) {
                visual.removeEventListener("scroll", apply);
                window.removeEventListener("focusin", revealFocusedField);
            }
            root.style.removeProperty("--keyboard-inset");
            root.classList.remove("kb-open");
        };
    }, []);
}
