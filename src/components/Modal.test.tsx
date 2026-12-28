import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SaveAsNameModal } from "./SaveAsNameModal";
import { Modal } from "./Modal";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";
import { useKeyboardInset } from "../hooks/useKeyboardInset";
import { saveToDownloads } from "../utils/nativePicker";

const platform = vi.hoisted(() => ({ IS_MOBILE: false }));
vi.mock("../utils/platform", async (original) => ({
    ...await original<typeof import("../utils/platform")>(),
    get IS_MOBILE() { return platform.IS_MOBILE; },
}));

afterEach(() => { cleanup(); platform.IS_MOBILE = false; });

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
    it.each([
        { width: 320, height: 568, visible: 260, resized: false },
        { width: 320, height: 568, visible: 260, resized: true },
        { width: 640, height: 360, visible: 130, resized: false },
        { width: 640, height: 360, visible: 130, resized: true },
    ])("reveals the name field at $width × $height with one keyboard inset (resized $resized)", ({ width, height, visible, resized }) => {
        platform.IS_MOBILE = true;
        vi.useFakeTimers();
        const root = document.documentElement;
        const visual = Object.assign(new EventTarget(), { height, scale: 1, offsetTop: 0 });
        const layout = vi.spyOn(root, "clientHeight", "get").mockReturnValue(height);
        const viewport = vi.spyOn(root, "clientWidth", "get").mockReturnValue(width);
        vi.stubGlobal("visualViewport", visual);
        const inset = renderHook(() => useKeyboardInset());
        try {
            render(<SaveAsNameModal isOpen defaultName="Draft" notesPath="/notes/" onConfirm={vi.fn()} />);
            const dialog = screen.getByRole("dialog");
            const layer = dialog.parentElement!;
            const input = screen.getByRole("textbox", { name: "Note name" });
            expect(screen.getByText("Note name", { selector: "label" })).toHaveAttribute("for", input.id);
            input.scrollIntoView = vi.fn();
            visual.height = visible;
            if (resized) layout.mockReturnValue(visible);
            visual.dispatchEvent(new Event("resize"));
            vi.advanceTimersByTime(250);
            expect(input.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
            expect(root).toHaveClass("kb-open");
            expect(root.style.getPropertyValue("--keyboard-inset")).toBe(resized ? "0px" : `${height - visible}px`);
            expect(layer.className).toContain("max(var(--keyboard-inset,0px),var(--safe-area-bottom,0px))");
            for (const side of ["left", "right", "top"]) expect(layer.className).toContain("--safe-area-" + side);
            expect(dialog).toHaveClass("max-h-full", "overflow-y-auto", "overscroll-contain");
            expect(dialog.className).not.toMatch(/dvh|keyboard-inset/);
            expect(input).toHaveFocus();
            const notes = screen.getByRole("button", { name: "Save to Notes" });
            expect(notes).toBeEnabled();
            fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
            expect(notes).toHaveFocus();
            fireEvent.keyDown(notes, { key: "Tab" });
            expect(input).toHaveFocus();
        } finally {
            inset.unmount();
            layout.mockRestore();
            viewport.mockRestore();
            vi.unstubAllGlobals();
            vi.useRealTimers();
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
            expect(canSaveToDownloads).toHaveBeenCalledTimes(2);
            expect(onConfirm).toHaveBeenCalledWith({ destination: "downloads", name: "Other.md" });
        } finally {
            vi.unstubAllGlobals();
        }
    });

  it("keeps the name when an export occupies Downloads and retries after its receipt", async () => {
    const native = vi.fn();
    vi.stubGlobal("PaperlingAndroid", { saveToDownloads: native });
    const pending = saveToDownloads("file.html", "<p>text</p>", "text/html", false);
    const finish = () => Reflect.get(window, "__paperlingOnSaveResult")?.(true, null, "file.html", native.mock.calls[0][3]);
    try {
      const confirm = vi.fn();
      render(<SaveAsNameModal isOpen defaultName="My:Note" onConfirm={confirm} />);
      const save = screen.getByRole("button", { name: "Save to Downloads" });
      const input = screen.getByRole("textbox");
      fireEvent.click(save);
      expect(confirm).not.toHaveBeenCalled();
      expect(input).toHaveValue("My:Note");
      expect(screen.getByRole("alert")).toHaveTextContent("already in progress");
      fireEvent.change(input, { target: { value: "My:Edit" } });
      expect(screen.queryByRole("alert")).toBeNull();
      finish();
      expect((await pending).ok).toBe(true);
      fireEvent.click(save);
      expect(confirm.mock.calls).toEqual([[{ destination: "downloads", name: "My-Edit.md" }]]);
    } finally {
      finish();
      vi.unstubAllGlobals();
    }
  });

    it.each(["notes", "downloads"])("keeps the name after Downloads detaches, then allows %s", (destination) => {
        const canSaveToDownloads = vi.fn().mockReturnValue(true);
        vi.stubGlobal("PaperlingAndroid", { canSaveToDownloads, saveToDownloads: vi.fn() });
        try {
            const confirm = vi.fn();
            const invalidate = vi.fn();
            render(<SaveAsNameModal isOpen onConfirm={confirm} onNameChange={invalidate} />);
            const input = screen.getByRole("textbox", { name: "Note name" });
            fireEvent.change(input, { target: { value: "My:Note" } });
            const save = screen.getByRole("button", { name: "Save to Downloads" });
            invalidate.mockClear();
            canSaveToDownloads.mockReturnValue(false);
            fireEvent.click(save);
            expect(invalidate).toHaveBeenCalledOnce();
            expect(confirm).not.toHaveBeenCalled();
            expect(input).toHaveValue("My:Note");
            expect(screen.getByRole("alert")).toHaveTextContent("Could not start saving to Downloads");
            expect(save).toHaveAccessibleDescription(/My-Note\.md.*Could not start/);
            canSaveToDownloads.mockReturnValue(true);
            fireEvent.click(destination === "notes" ? screen.getByRole("button", { name: "Save to Notes" }) : save);
            expect(confirm.mock.calls).toEqual([[{ destination, name: "My-Note.md" }]]);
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
    it("shows the warning first on a phone and keeps the file list and all actions in the focus cycle", () => {
        platform.IS_MOBILE = true;
        const names = ["folder/" + "long-".repeat(30) + "a.md", "other/a.md"];
        const save = vi.fn();
        const discard = vi.fn();
        const close = vi.fn();
        render(<UnsavedChangesDialog isOpen dirtyNames={names} onClose={close} onSave={save} onDiscard={discard} />);
        const dialog = screen.getByRole("alertdialog");
        expect(dialog).toHaveFocus();
        const files = screen.getByRole("list", { name: "2 files have unsaved changes" });
        expect(files).toHaveTextContent(names[0]);
        expect(files).toHaveTextContent(names[1]);
        fireEvent.keyDown(dialog, { key: "Tab" });
        expect(files).toHaveFocus();
        fireEvent.keyDown(files, { key: "Tab", shiftKey: true });
        expect(screen.getByRole("button", { name: "Save all" })).toHaveFocus();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(close).toHaveBeenCalledOnce();
        expect(discard).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
    });

    it("keeps a failed save visible and allows a retry without exposing exception data", async () => {
        const onSave = vi.fn().mockRejectedValueOnce(new Error("private document content"));
        const onClose = vi.fn();
        render(<UnsavedChangesDialog isOpen onSave={onSave} onClose={onClose} onDiscard={vi.fn()} dirtyNames={["note.md"]} />);
        expect(screen.getByRole("button", { name: "Save" })).toHaveFocus();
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
