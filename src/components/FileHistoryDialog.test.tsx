import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FileHistoryDialog } from "./FileHistoryDialog";
import type { Snapshot } from "../utils/fileHistory";

const platform = vi.hoisted(() => ({ IS_MOBILE: false }));
vi.mock("../utils/platform", async (original) => ({
    ...await original<typeof import("../utils/platform")>(),
    get IS_MOBILE() { return platform.IS_MOBILE; },
}));

const list = vi.hoisted(() => vi.fn());
vi.mock("../utils/fileHistory", () => ({ fileHistory: { list } }));

const snap = (id: number, content: string, reason: Snapshot["reason"] = "saved"): Snapshot => ({
    id, key: "k", path: "/a.md", savedAt: 1_700_000_000_000 + id, startedAt: 0, reason, content,
});

const open = (current: string, onRestore = vi.fn()) => {
    render(<FileHistoryDialog isOpen path="/a.md" fileName="a.md" current={current} onRestore={onRestore} onClose={() => {}} />);
    return onRestore;
};

afterEach(() => { cleanup(); list.mockReset(); platform.IS_MOBILE = false; });

describe("FileHistoryDialog (HIST-01)", () => {
    it("explains an empty history", async () => {
        list.mockResolvedValue([]);
        open("text");
        expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
        expect(await screen.findByText(/No earlier versions yet/)).toBeTruthy();
    });

    it("exposes the full path without hovering and starts above the comparison on a phone", async () => {
        platform.IS_MOBILE = true;
        const path = "/files/" + "folder-".repeat(22) + "/a.md";
        const onClose = vi.fn();
        const onRestore = vi.fn();
        list.mockResolvedValue([snap(2, "current"), snap(1, "earlier")].map((item) => ({ ...item, path })));
        render(<FileHistoryDialog isOpen path={path} fileName="a.md" current="current" onRestore={onRestore} onClose={onClose} />);
        const dialog = screen.getByRole("dialog", { name: "File history: a.md" });
        expect(screen.getByText(path)).toBeVisible();
        expect(dialog).toHaveAccessibleDescription(/folder-.*a\.md Kept on this device/);
        await screen.findByRole("list", { name: "Versions" });
        expect(dialog).toHaveFocus();
        const restore = screen.getByRole("button", { name: "Restore this version" });
        fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
        expect(restore).toHaveFocus();
        fireEvent.keyDown(restore, { key: "Tab" });
        expect(screen.getByRole("button", { pressed: false })).toHaveFocus();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(onClose).toHaveBeenCalledOnce();
        expect(onRestore).not.toHaveBeenCalled();
    });

    it("starts on the newest version that differs, and restores it", async () => {
        list.mockResolvedValue([snap(3, "current"), snap(2, "older"), snap(1, "oldest", "opened")]);
        const onRestore = open("current");
        await screen.findByRole("list", { name: "Versions" });
        expect(screen.getAllByRole("button", { pressed: true })[0].textContent).toContain("Saved");
        fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
        expect(onRestore).toHaveBeenCalledWith("older");
    });

    it("can pick any version", async () => {
        list.mockResolvedValue([snap(2, "older"), snap(1, "oldest", "opened")]);
        const onRestore = open("current");
        fireEvent.click(await screen.findByRole("button", { name: /Opened/ }));
        fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
        expect(onRestore).toHaveBeenCalledWith("oldest");
    });

    it("won't restore a version identical to the current text", async () => {
        list.mockResolvedValue([snap(1, "same")]);
        open("same");
        await screen.findByText("Same as your current text");
        expect((screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("clears previous restore targets before the next list arrives and names the keyboard-readable comparison", async () => {
        list.mockResolvedValueOnce([snap(1, "previous")]).mockReturnValueOnce(new Promise(() => {}));
        const props = { isOpen: true, current: "now", onRestore: vi.fn(), onClose: vi.fn() };
        const { rerender } = render(<FileHistoryDialog {...props} path="/a.md" fileName="a.md" />);
        await screen.findByRole("list", { name: "Versions" });
        // HIST-12. VersionDiff mounts CodeMirror in an effect after the
        // list renders. Wait for the labelled comparison itself.
        const diff = await screen.findByLabelText(/^a\.md · /, { selector: ".cm-content" });
        expect(diff).toHaveAttribute("tabindex", "0");
        expect(diff).toHaveAttribute("aria-readonly", "true");
        expect(diff).toHaveAccessibleDescription(/Kept on this device/);
        rerender(<FileHistoryDialog {...props} path="/b.md" fileName="b.md" />);
        expect(diff).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Restore this version" })).toBeDisabled();
        expect(screen.queryByRole("list")).toBeNull();
    });
});
