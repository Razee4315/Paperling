import { afterEach, describe, expect, it } from "vitest";
import { attachFocusTrap } from "./focusTrap";

let detach: (() => void) | null = null;
afterEach(() => { detach?.(); detach = null; document.body.innerHTML = ""; });

const tab = (shiftKey = false) => {
    const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event.defaultPrevented;
};
const setUp = (inner: string) => {
    document.body.innerHTML = `<button id="behind">b</button><div id="dialog" tabindex="-1">${inner}</div>`;
    const dialog = document.getElementById("dialog")!;
    detach = attachFocusTrap(dialog);
    return dialog;
};

describe("attachFocusTrap (A11Y-06)", () => {
    it("keeps Shift+Tab inside when the dialog itself has the focus", () => {
        const dialog = setUp('<button id="one">1</button><button id="two">2</button>');
        dialog.focus();
        expect(tab(true)).toBe(true);
        expect(document.activeElement?.id).toBe("two");
    });

    it("does not count buttons that Tab skips", () => {
        setUp('<input id="field"><button tabindex="-1">option</button>');
        document.getElementById("field")!.focus();
        expect(tab()).toBe(true);
        expect(document.activeElement?.id).toBe("field");
    });

    it("wraps at either edge and resumes in DOM order from a non-tabbable child", () => {
        setUp('<h2 tabindex="-1" id="heading">Title</h2><button id="one">1</button>' +
            '<button id="option" tabindex="-1">Option</button><button id="two">2</button>' +
            '<div id="footer" tabindex="-1">Footer</div>');
        const move = (from: string, backwards: boolean, to: string) => {
            document.getElementById(from)!.focus();
            expect(tab(backwards)).toBe(true);
            expect(document.activeElement?.id).toBe(to);
        };
        move("heading", true, "two");
        move("footer", false, "one");
        move("option", true, "one");
        move("option", false, "two");
        document.getElementById("one")!.focus();
        expect(tab()).toBe(false); // Native Tab between regular controls.
    });

    it("keeps a deliberate focus transfer made before dialog cleanup", () => {
        document.body.innerHTML = '<button id="old">Old</button><button id="next">Next</button><div id="dialog" tabindex="-1"></div>';
        document.getElementById("old")!.focus();
        const dialog = document.getElementById("dialog")!;
        detach = attachFocusTrap(dialog);
        dialog.focus();
        const next = document.getElementById("next")!;
        next.focus();
        detach();
        expect(document.activeElement).toBe(next);
    });

    it("brings the focus back after the focused button went away", () => {
        setUp('<button id="one">1</button><button id="two">2</button>');
        (document.activeElement as HTMLElement | null)?.blur();
        expect(document.activeElement).toBe(document.body);
        expect(tab()).toBe(true);
        expect(document.activeElement?.id).toBe("one");
    });

    it("skips hidden, inert and disabled controls even with an explicit tab index", () => {
        const panel = setUp('<div style="display:none"><button>invisible</button></div>' +
            '<input type="hidden" tabindex="0"><button disabled tabindex="0">disabled</button>' +
            '<button id="shown">shown</button><div inert><button>inert</button></div>');
        panel.focus();
        expect(tab()).toBe(true);
        expect(document.activeElement?.id).toBe("shown");
        expect(tab(true)).toBe(true);
        expect(document.activeElement?.id).toBe("shown");
    });

    it("leaves Tab alone in the page next to an open bubble", () => {
        setUp('<button id="one">1</button>');
        document.getElementById("behind")!.focus();
        expect(tab()).toBe(false);
    });
});
