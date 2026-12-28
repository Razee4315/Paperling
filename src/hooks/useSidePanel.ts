import { useEffect, useRef, type RefObject } from "react";
import { attachFocusTrap, dismissOnEscape } from "../utils/focusTrap";
import { IS_MOBILE } from "../utils/platform";

/**
 * Keyboard behaviour shared by the docked side panels (files, outline,
 * backlinks). PANEL-01.
 *
 * On desktop these panels sit BESIDE the editor (the layout reserves their
 * width), so they must behave like a non-modal region, not a dialog:
 *  - Escape closes the panel only when focus is inside it. It used to close
 *    on Escape pressed anywhere, so leaving vim insert mode, closing the find
 *    bar or dismissing the slash menu also shut the outline.
 *  - Tab is not trapped on desktop; it is on the phone, where the panel is a
 *    full-screen sheet.
 *  - Focus moves into the panel when it opens (keyboard access) and returns
 *    to where it came from when it closes.
 */
export function useSidePanel(panelRef: RefObject<HTMLElement | null>, isOpen: boolean, onClose: () => void): void {
    // PANEL-02 (#225/#226): App supplies inline close callbacks. Typing changes
    // their identity; restarting this effect on each render pulled focus out
    // of Code/Reader and back into Files/Outline after the first character.
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    useEffect(() => {
        if (!isOpen) return;
        const panel = panelRef.current;
        const handleKeyDown = (e: KeyboardEvent) => {
            // PANEL-05. A phone sheet can outlive an overlaid palette or
            // Settings. Only the top focus trap may consume hardware Escape.
            if (IS_MOBILE) {
                if (panel?.closest("[inert]") || !dismissOnEscape(e, panel)) return;
            } else {
                if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229 ||
                    !panel?.contains(document.activeElement)) return;
                e.preventDefault();
            }
            closeRef.current();
        };
        // A lazy phone sheet can mount underneath an already open Menu.
        // Wait to take focus and register its trap until that layer is gone.
        let detach: (() => void) | undefined;
        let waiting: MutationObserver | undefined;
        const activate = () => {
            if (!panel || detach) return;
            if (IS_MOBILE && (panel.closest("[inert]") ||
                document.querySelector('[aria-modal="true"]:not([hidden]), [role="menu"]:not([hidden])'))) return;
            waiting?.disconnect();
            document.addEventListener("keydown", handleKeyDown);
            detach = attachFocusTrap(panel, { cycleTab: IS_MOBILE });
            panel.focus();
        };
        activate();
        if (panel && !detach) {
            waiting = new MutationObserver(activate);
            waiting.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["inert", "hidden", "aria-modal"] });
        }
        return () => {
            waiting?.disconnect();
            document.removeEventListener("keydown", handleKeyDown);
            detach?.();
        };
    }, [panelRef, isOpen]);
}
