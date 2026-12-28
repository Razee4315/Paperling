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

        const editable = () => {
            const active = document.activeElement;
            return active instanceof HTMLElement &&
                (active.isContentEditable || active.matches("textarea, input:not([type=button]):not([type=checkbox]):not([type=radio]):not([type=range])"))
                ? active : null;
        };
        let baseline = root.clientHeight;
        let previousHeight = baseline;
        let baselineWidth = root.clientWidth;
        let keyboardOpen = false;
        let lastInset = 0;
        let revealTimer: number | undefined;
        let blurTimer: number | undefined;
        root.style.setProperty("--keyboard-inset", "0px");

        const apply = () => {
            const inset = keyboardInset({
                layoutHeight: root.clientHeight,
                visualHeight: visual.height,
                offsetTop: visual.offsetTop,
                scale: visual.scale,
            });
            // On some WebViews both viewports shrink together. There is no
            // overlay to pad out, but controls can still yield space. Only
            // compare a focused editable with its unzoomed, same-width frame.
            const focused = editable() !== null;
            const height = root.clientHeight;
            // Android can enter portrait split-screen without changing width.
            // Accept an idle window resize as a new baseline. A blur alone, or
            // another resize event for the same IME-sized frame, is not one.
            const idleResize = (!keyboardOpen || lastInset > 0) && !focused && blurTimer === undefined &&
                visual.scale <= 1.01 && height !== previousHeight;
            previousHeight = height;
            if (baselineWidth !== root.clientWidth || idleResize) {
                // A direct rotation during adjustResize may omit the
                // full-height frame. Reuse the previous short edge only
                // when the axes swapped and the IME was already present.
                const rotatedWithIme = keyboardOpen && focused && visual.scale <= 1.01 &&
                    Math.abs(root.clientWidth - baseline) <= 80 && baselineWidth - height >= 120;
                baseline = rotatedWithIme ? baselineWidth : height;
                baselineWidth = root.clientWidth;
            } else {
                // Focus may pass through the body between two fields while
                // adjustResize still reports the smaller layout. IME-04.
                baseline = Math.max(baseline, height);
            }
            const resized = IS_MOBILE && visual.scale <= 1.01 && baseline - height >= 120 &&
                (focused || (keyboardOpen && blurTimer !== undefined));
            const open = inset > 0 || resized;
            if (inset === lastInset && keyboardOpen === open) return;
            lastInset = inset;
            keyboardOpen = open;
            root.style.setProperty("--keyboard-inset", `${inset}px`);
            // Consumers key off this class to yield space to the IME (e.g. the
            // mobile bottom nav hides while composing).
            root.classList.toggle("kb-open", keyboardOpen);
            // IME-02: CodeMirror's whole contenteditable can span hundreds of
            // lines; scrollIntoView on that element doesn't reveal its caret.
            window.dispatchEvent(new Event("paperling:keyboard-resize"));
            // Focus usually precedes the keyboard's first resize. A listener
            // on focusin alone never revealed the first field. IME-03.
            if (IS_MOBILE) revealFocusedField();
        };

        const revealFocusedField = () => {
            if (revealTimer !== undefined) window.clearTimeout(revealTimer);
            if (!keyboardOpen) return;
            // The keyboard opening (or a second tap into another field) lands
            // after the focus event; give the IME a beat to settle first.
            revealTimer = window.setTimeout(() => {
                revealTimer = undefined;
                const active = editable();
                if (!active || !keyboardOpen) return;
                if (active.closest(".cm-editor")) {
                    window.dispatchEvent(new Event("paperling:keyboard-resize"));
                    return;
                }
                active.scrollIntoView?.({ block: "nearest" });
                // `scrollIntoView` walks every scrollable ancestor including
                // the root; on an exactly-sized shell the surplus would scroll
                // the whole app. Pin it back.
                root.scrollTop = 0;
                document.body.scrollTop = 0;
            }, 250);
        };

        const cancelBlur = () => {
            if (blurTimer !== undefined) window.clearTimeout(blurTimer);
            blurTimer = undefined;
        };
        const onFocus = () => { cancelBlur(); apply(); revealFocusedField(); };
        const onBlur = () => {
            if (revealTimer !== undefined) window.clearTimeout(revealTimer);
            cancelBlur();
            // Let focusin take over without flashing the nav between fields.
            // An actual blur can end input without another resize event.
            blurTimer = window.setTimeout(() => {
                blurTimer = undefined;
                apply();
            }, 0);
        };
        apply();
        visual.addEventListener("resize", apply);
        window.addEventListener("resize", apply);
        if (IS_MOBILE) {
            visual.addEventListener("scroll", apply);
            window.addEventListener("focusin", onFocus);
            window.addEventListener("focusout", onBlur);
        }

        return () => {
            cancelBlur();
            if (revealTimer !== undefined) window.clearTimeout(revealTimer);
            visual.removeEventListener("resize", apply);
            window.removeEventListener("resize", apply);
            if (IS_MOBILE) {
                visual.removeEventListener("scroll", apply);
                window.removeEventListener("focusin", onFocus);
                window.removeEventListener("focusout", onBlur);
            }
            root.style.removeProperty("--keyboard-inset");
            root.classList.remove("kb-open");
        };
    }, []);
}
