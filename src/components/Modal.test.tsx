import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SaveAsNameModal } from "./SaveAsNameModal";
import { Modal } from "./Modal";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";
import { useKeyboardInset } from "../hooks/useKeyboardInset";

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

    it("dismisses just the top dialog and respects composition and child controls", () => {
        const parent = vi.fn();
        const child = vi.fn();
        render(<Modal isOpen onClose={parent}><button>Parent</button></Modal>);
        const top = render(<Modal isOpen onClose={child}>
            <button disabled>Unavailable</button>
            <input aria-label="Name" onKeyDown={(e) => e.preventDefault()} />
        </Modal>);
        const input = screen.getByRole("textbox");
        expect(input).toHaveFocus();
        fireEvent.keyDown(input, { key: "Escape" });
        fireEvent.keyDown(document, { key: "Escape", isComposing: true });
        expect(child).not.toHaveBeenCalled();
        expect(parent).not.toHaveBeenCalled();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(parent).not.toHaveBeenCalled();
        expect(child).toHaveBeenCalledTimes(1);
        top.unmount();
        expect(screen.getByRole("button", { name: "Parent" })).toHaveFocus();
    });
});

describe("SaveAsNameModal", () => {
    it.each([false, true])("keeps a scrollable panel inside the safe keyboard area (layout resized %s)", (resized) => {
        const root = document.documentElement;
        const visual = Object.assign(new EventTarget(), { height: 760, scale: 1, offsetTop: 0 });
        const height = vi.spyOn(root, "clientHeight", "get").mockReturnValue(760);
        vi.stubGlobal("visualViewport", visual);
        const inset = renderHook(() => useKeyboardInset());
        try {
            render(<SaveAsNameModal isOpen defaultName="Draft" notesPath="/notes/" onConfirm={vi.fn()} />);
            const dialog = screen.getByRole("dialog");
            const layer = dialog.parentElement!;
            visual.height = 320;
            if (resized) height.mockReturnValue(320);
            visual.dispatchEvent(new Event("resize"));
            expect(root.style.getPropertyValue("--keyboard-inset")).toBe(resized ? "0px" : "440px");
            expect(layer.className).toContain("max(var(--keyboard-inset,0px),var(--safe-area-bottom,0px))");
            for (const side of ["left", "right", "top"]) expect(layer.className).toContain("--safe-area-" + side);
            expect(dialog).toHaveClass("max-h-full", "overflow-y-auto", "overscroll-contain");
            expect(dialog.className).not.toMatch(/dvh|keyboard-inset/);
            expect(screen.getByRole("textbox")).toHaveFocus();
            expect(screen.getByRole("button", { name: "Save to Notes" })).toBeEnabled();
        } finally {
            inset.unmount();
            height.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    it("describes the normalized name and destination without a live announcement on every key", () => {
        const onConfirm = vi.fn();
        const canSaveToDownloads = vi.fn().mockReturnValue(true);
        vi.stubGlobal("PaperlingAndroid", { canSaveToDownloads, saveToDownloads: vi.fn() });
        try {
            render(<SaveAsNameModal isOpen defaultName="Draft" notesPath="/notes/" onConfirm={onConfirm} />);
            const input = screen.getByRole("textbox", { name: "Note name" });
            const notes = screen.getByRole("button", { name: "Save to Notes" });
            const downloads = screen.getByRole("button", { name: "Save to Downloads" });
            expect(input).toHaveFocus();
            expect(input).toHaveValue("Draft");
            expect(input).toHaveAccessibleDescription("Will save as “Draft.md”");
            for (const button of screen.getAllByRole("button")) expect(button).toHaveClass("min-h-11");
            fireEvent.change(input, { target: { value: "My:Note" } });
            expect(screen.queryByRole("status")).toBeNull();
            expect(input).toHaveAccessibleDescription("Will save as “My-Note.md”");
            expect(notes).toHaveAccessibleDescription(/My-Note\.md.*\/notes\//);
            expect(downloads).toHaveAccessibleDescription(/My-Note\.md.*Downloads/);
            fireEvent.change(input, { target: { value: "   " } });
            expect(input).not.toHaveAttribute("aria-describedby");
            expect(notes).toBeDisabled();
            expect(downloads).toBeDisabled();
            fireEvent.change(input, { target: { value: "Other.md" } });
            expect(input).not.toHaveAttribute("aria-describedby");
            expect(canSaveToDownloads).toHaveBeenCalledOnce();
            fireEvent.click(downloads);
            expect(onConfirm).toHaveBeenCalledWith({ destination: "downloads", name: "Other.md" });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("lets IME input finish and resolves Escape only once", () => {
        const onConfirm = vi.fn();
        render(<SaveAsNameModal isOpen defaultName="note" onConfirm={onConfirm} />);
        const input = screen.getByRole("textbox", { name: "Note name" });
        fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
        fireEvent.keyDown(input, { key: "Escape", isComposing: true });
        expect(onConfirm).not.toHaveBeenCalled();
        fireEvent.keyDown(input, { key: "Escape" });
        expect(onConfirm.mock.calls).toEqual([[null]]);
    });
});

describe("UnsavedChangesDialog", () => {
    it("keeps a failed save visible and allows a retry without exposing exception data", async () => {
        const onSave = vi.fn().mockRejectedValueOnce(new Error("private document content"));
        const onClose = vi.fn();
        render(<UnsavedChangesDialog isOpen onSave={onSave} onClose={onClose} onDiscard={vi.fn()} dirtyNames={["note.md"]} />);
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("Failed to save file");
        expect(screen.queryByText(/private document content/)).toBeNull();
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    });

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
