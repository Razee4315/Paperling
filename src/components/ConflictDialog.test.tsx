import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConflictDialog } from "./ConflictDialog";

describe("ConflictDialog", () => {
    afterEach(cleanup);

    const setup = (historyEnabled = false, withDefer = false, fileName = "notes.md") => {
        const onDefer = vi.fn();
        const handlers = {
            onKeepMine: vi.fn(),
            onLoadFromDisk: vi.fn(),
            onSaveCopy: vi.fn(),
            onClose: vi.fn(),
        };
        render(
            <ConflictDialog isOpen fileName={fileName} {...handlers} historyEnabled={historyEnabled}
                onDefer={withDefer ? onDefer : undefined} />,
        );
        expect(screen.getByText("File changed on disk")).toBeInTheDocument();
        return { ...handlers, onDefer };
    };

    it("resolves through the save-a-copy, keep-mine and load-from-disk actions", () => {
        const h = setup();

        fireEvent.click(screen.getByRole("button", { name: "Save a copy…" }));
        expect(h.onSaveCopy).toHaveBeenCalledTimes(1);
        expect(h.onKeepMine).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Load from disk" }));
        expect(h.onLoadFromDisk).toHaveBeenCalledTimes(1);
        expect(h.onKeepMine).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Keep my version" }));
        expect(h.onKeepMine).toHaveBeenCalledTimes(1);
    });

    it("does not put focus on an answer, or the next Space while typing picks it (EXT-21)", () => {
        setup();
        const dialog = screen.getByRole("alertdialog");
        expect(dialog).toHaveFocus();
        expect(dialog).toHaveAccessibleDescription(/notes\.md was modified by another program You have unsaved edits/);
        expect(dialog).not.toHaveAccessibleDescription(/File history/);
    });

    it("keeps a long filename and all four actions available without resolving on a backdrop tap", () => {
        const name = "project-".repeat(20) + "draft.md";
        const h = setup(true, true, name);
        const dialog = screen.getByRole("alertdialog");
        expect(dialog).toHaveTextContent(name);
        fireEvent.click(dialog.previousElementSibling!);
        expect(h.onClose).not.toHaveBeenCalled();
        expect(dialog).toHaveFocus();
        fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
        const keep = screen.getByRole("button", { name: "Keep my version" });
        expect(keep).toHaveFocus();
        fireEvent.keyDown(keep, { key: "Tab" });
        const defer = screen.getByRole("button", { name: "Keep editing without saving" });
        expect(defer).toHaveFocus();
        expect(screen.getAllByRole("button")).toHaveLength(4);
        fireEvent.click(defer);
        expect(h.onDefer).toHaveBeenCalledOnce();
        expect(h.onKeepMine).not.toHaveBeenCalled();
        expect(h.onLoadFromDisk).not.toHaveBeenCalled();
        expect(h.onSaveCopy).not.toHaveBeenCalled();
    });

    it("does NOT resolve via Escape — dismissal must never arm an overwrite (EXT-02)", () => {
        const h = setup();

        fireEvent.keyDown(document, { key: "Escape" });
        // The Modal contract still fires onClose (the parent keeps the dialog
        // open on purpose), but no resolution may run.
        expect(h.onClose).toHaveBeenCalledTimes(1);
        expect(h.onKeepMine).not.toHaveBeenCalled();
        expect(h.onLoadFromDisk).not.toHaveBeenCalled();
        expect(h.onSaveCopy).not.toHaveBeenCalled();
    });

    it("describes the file, paused saves and available history to a screen reader", () => {
        setup(true);
        expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
            /notes\.md was modified.*autosave and manual save are paused.*File history/,
        );
    });

    it.each(["Save a copy…", "Keep editing without saving"])(
        "keeps focus on %s and prevents overlapping resolutions while waiting (EXT-26)",
        async (action) => {
            const h = setup(true, true);
            const button = screen.getByRole("button", { name: action });
            const copy = screen.getByRole("button", { name: "Save a copy…" });
            const defer = screen.getByRole("button", { name: "Keep editing without saving" });
            const chosen = button === copy ? h.onSaveCopy : h.onDefer;
            let finish!: () => void;
            const task = new Promise<void>((resolve) => { finish = resolve; });
            chosen.mockImplementationOnce(() => {
                // Re-enter before React can publish aria-disabled.
                fireEvent.click(button === copy ? defer : copy);
                return task;
            });
            button.focus();
            fireEvent.click(button);
            expect(screen.getByRole("group")).toHaveAttribute("aria-busy", "true");
            for (const choice of screen.getAllByRole("button")) {
                expect(choice).toBeEnabled();
                expect(choice).toHaveAttribute("aria-disabled", "true");
                fireEvent.click(choice);
            }
            fireEvent.keyDown(document, { key: "Escape" });
            expect(button).toHaveFocus();
            expect(h.onKeepMine).not.toHaveBeenCalled();
            expect(h.onLoadFromDisk).not.toHaveBeenCalled();
            expect(h.onSaveCopy).toHaveBeenCalledTimes(button === copy ? 1 : 0);
            expect(h.onDefer).toHaveBeenCalledTimes(button === defer ? 1 : 0);
            expect(h.onClose).not.toHaveBeenCalled();

            await act(async () => { finish(); await task; });
            expect(button).toHaveFocus();
            expect(screen.getByRole("group")).toHaveAttribute("aria-busy", "false");
            expect(button).toHaveAttribute("aria-disabled", "false");
            fireEvent.click(button);
            expect(chosen).toHaveBeenCalledTimes(2);
        },
    );

    it.each(["throw", "reject"])("keeps the choice open and announces a failed action (%s)", async (failure) => {
        const h = setup();
        const button = screen.getByRole("button", { name: "Load from disk" });
        const error = new Error("private/path/to/notes.md");
        h.onLoadFromDisk.mockImplementationOnce(() => {
            if (failure === "throw") throw error;
            return Promise.reject(error);
        });
        button.focus();
        fireEvent.click(button);
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(/Saving is paused/);
        expect(alert).not.toHaveTextContent("private/path");
        expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(/Saving is paused/);
        expect(screen.getByRole("group")).toHaveAttribute("aria-busy", "false");
        expect(button).toHaveFocus();
        expect(h.onClose).not.toHaveBeenCalled();
        expect(h.onKeepMine).not.toHaveBeenCalled();
        fireEvent.click(button);
        expect(h.onLoadFromDisk).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("does not carry a pending action or its late error into another prompt", async () => {
        let reject!: (error: Error) => void;
        const task = new Promise<void>((_, fail) => { reject = fail; });
        const props = { isOpen: true, onSaveCopy: () => task, onKeepMine: vi.fn(), onLoadFromDisk: vi.fn(), onClose: vi.fn() };
        const { rerender } = render(<ConflictDialog {...props} fileName="first.md" />);
        fireEvent.click(screen.getByRole("button", { name: "Save a copy…" }));
        rerender(<ConflictDialog {...props} fileName="second.md" />);
        await act(async () => { reject(new Error("late")); await task.catch(() => {}); });
        expect(screen.getByRole("alertdialog")).toHaveFocus();
        expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(/second\.md/);
        expect(screen.getByRole("group")).toHaveAttribute("aria-busy", "false");
        expect(screen.queryByRole("alert")).toBeNull();
    });
});
