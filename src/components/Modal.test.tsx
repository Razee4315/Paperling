import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Modal } from "./Modal";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";

afterEach(cleanup);

describe("Modal", () => {
    // DLG-03: every parent render (a toast going away) pulled focus back.
    it("leaves focus alone when the parent renders again, and still closes with the newest handler", () => {
        const first = vi.fn();
        const second = vi.fn();
        const dialog = (onClose: () => void) => (
            <Modal isOpen onClose={() => onClose()} ariaLabel="Test"><button>One</button><button>Two</button></Modal>
        );
        const { rerender } = render(dialog(first));
        expect(screen.getByRole("button", { name: "One" })).toHaveFocus();
        screen.getByRole("button", { name: "Two" }).focus();
        rerender(dialog(second));
        expect(screen.getByRole("button", { name: "Two" })).toHaveFocus();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
    });
});

describe("UnsavedChangesDialog", () => {
    // DLG-04: a double click on a slow drive saved twice.
    it("saves once, and can't be answered differently while it does", async () => {
        let done!: () => void;
        const onSave = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
        const onClose = vi.fn();
        const onDiscard = vi.fn();
        render(<UnsavedChangesDialog isOpen onSave={onSave} onClose={onClose} onDiscard={onDiscard} dirtyNames={["a.md"]} />);
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        for (const button of screen.getAllByRole("button")) fireEvent.click(button);
        fireEvent.keyDown(document, { key: "Escape" });
        expect(onSave).toHaveBeenCalledTimes(1);
        expect(onClose).not.toHaveBeenCalled();
        expect(onDiscard).not.toHaveBeenCalled();
        done();
        await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
    });
});
