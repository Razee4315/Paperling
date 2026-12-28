import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSidePanel } from "./useSidePanel";
import { attachFocusTrap, dismissOnEscape } from "../utils/focusTrap";

const platform = vi.hoisted(() => ({ IS_MOBILE: false }));
vi.mock("../utils/platform", () => platform);
afterEach(() => { cleanup(); platform.IS_MOBILE = false; });

function Host({ open, close }: { open: boolean; close: () => void }) {
    const panel = useRef<HTMLDivElement>(null);
    useSidePanel(panel, open, close);
    return <><input aria-label="Editor" /><div ref={panel} tabIndex={-1} data-testid="panel"><button>Panel action</button></div></>;
}

it("waits for the phone menu to release a newly mounted sheet", async () => {
    platform.IS_MOBILE = true;
    const close = vi.fn();
    const shell = (covered: boolean) => <>
        {covered && <button role="menuitem" autoFocus>Menu command</button>}
        <div inert={covered}><Host open close={close} /></div>
    </>;
    const { rerender } = render(shell(true));
    const item = screen.getByRole("menuitem");
    expect(item).toHaveFocus();
    fireEvent.keyDown(item, { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
    rerender(shell(false));
    await waitFor(() => expect(screen.getByTestId("panel")).toHaveFocus());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
});

it("gives hardware Escape to the dialog above Files, then to the phone sheet", () => {
    platform.IS_MOBILE = true;
    const close = vi.fn();
    render(<Host open close={close} />);
    const modal = render(<div role="dialog" tabIndex={-1}>Settings</div>);
    const dialog = screen.getByRole("dialog");
    const detach = attachFocusTrap(dialog);
    const dismissed = vi.fn();
    const key = (event: KeyboardEvent) => {
        if (dismissOnEscape(event, dialog)) dismissed();
    };
    document.addEventListener("keydown", key);
    try {
        dialog.focus();
        fireEvent.keyDown(dialog, { key: "Escape", keyCode: 229 });
        expect(dismissed).not.toHaveBeenCalled();
        fireEvent.keyDown(dialog, { key: "Escape" });
        expect(dismissed).toHaveBeenCalledOnce();
        expect(close).not.toHaveBeenCalled();
    } finally {
        document.removeEventListener("keydown", key);
        detach();
        modal.unmount();
    }
    expect(screen.getByTestId("panel")).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
});

describe("non-modal panel focus (PANEL-02)", () => {
    it("keeps editor focus across callback changes and uses the latest close handler", () => {
        const first = vi.fn(), next = vi.fn();
        const { rerender } = render(<Host open close={first} />);
        const editor = screen.getByLabelText("Editor");
        editor.focus();
        fireEvent.input(editor, { target: { value: "Typing with Files open" } });
        rerender(<Host open close={next} />);
        expect(document.activeElement).toBe(editor);
        fireEvent.keyDown(editor, { key: "Escape" });
        expect(next).not.toHaveBeenCalled();
        screen.getByTestId("panel").focus();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(next).toHaveBeenCalledOnce();
        expect(first).not.toHaveBeenCalled();
    });
    it("leaves composing Escape to the input method, including keyCode 229 (PANEL-04)", () => {
        const close = vi.fn();
        render(<Host open close={close} />);
        screen.getByRole("button", { name: "Panel action" }).focus();
        expect(fireEvent.keyDown(document, { key: "Escape", isComposing: true })).toBe(true);
        expect(fireEvent.keyDown(document, { key: "Escape", keyCode: 229 })).toBe(true);
        expect(close).not.toHaveBeenCalled();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(close).toHaveBeenCalledOnce();
    });
    it("remembers the opener before moving focus into the panel", () => {
        const close = vi.fn();
        const { rerender } = render(<Host open={false} close={close} />);
        const editor = screen.getByLabelText("Editor");
        editor.focus();
        rerender(<Host open close={close} />);
        expect(document.activeElement).toBe(screen.getByTestId("panel"));
        rerender(<Host open={false} close={close} />);
        expect(document.activeElement).toBe(editor);
    });
});
