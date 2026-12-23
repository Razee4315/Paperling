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

    it("brings the focus back after the focused button went away", () => {
        setUp('<button id="one">1</button><button id="two">2</button>');
        (document.activeElement as HTMLElement | null)?.blur();
        expect(document.activeElement).toBe(document.body);
        expect(tab()).toBe(true);
        expect(document.activeElement?.id).toBe("one");
    });

    it("leaves Tab alone in the page next to an open bubble", () => {
        setUp('<button id="one">1</button>');
        document.getElementById("behind")!.focus();
        expect(tab()).toBe(false);
    });
});
