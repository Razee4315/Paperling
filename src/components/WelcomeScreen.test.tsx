// Welcome screen Recent Files pinning (PINS-01): right-click / long-press the
// menu toggles a file between pinned and unpinned, pins float to the top, and
// each row shows a pin glyph the moment it's pinned.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { getRecentFiles, clearRecentFiles, addRecentFile, addRecentFolder, removeRecentFolder } from "../utils/persistence";
import { WelcomeScreen } from "./WelcomeScreen";

// No IPC host under jsdom: existence checks always "succeed" and drag listeners
// register no-ops.
vi.mock("@tauri-apps/api/core", () => ({
    invoke: vi.fn().mockResolvedValue({ name: "x" }),
}));
vi.mock("@tauri-apps/api/event", () => ({
    listen: vi.fn().mockResolvedValue(() => {}),
    TauriEvent: { DRAG_ENTER: "drag-enter", DRAG_LEAVE: "drag-leave", DRAG_DROP: "drag-drop" },
}));

const platform = vi.hoisted(() => ({ IS_MOBILE: false, IS_TOUCH: false }));
vi.mock("../utils/platform", () => platform);

const findMenuAction = (label: string) =>
    screen.getAllByRole("menuitem").find((el) => el.textContent?.includes(label));

beforeEach(() => clearRecentFiles());

afterEach(() => {
    cleanup();
    platform.IS_MOBILE = false;
    platform.IS_TOUCH = false;
});

const renderScreen = () =>
    render(<WelcomeScreen onOpenFile={() => {}} onFileDrop={() => {}} onOpenRecent={() => {}} />);

describe("WelcomeScreen recent files pinning", () => {
    it("offers Pin in the context menu of unpinned files", () => {
        addRecentFile("/x.md", "X.md");
        addRecentFile("/y.md", "Y.md");
        renderScreen();
        fireEvent.contextMenu(screen.getByText("Y.md"));
        const pin = findMenuAction("Pin");
        expect(pin).toBeTruthy();
        expect(pin?.textContent).toContain("Pin");
        expect(findMenuAction("Unpin")).toBeUndefined();
    });

    it("pins a file from its context menu, floats it to the top, and shows its glyph", () => {
        addRecentFile("/x.md", "X.md");
        addRecentFile("/y.md", "Y.md");
        renderScreen();
        let items = screen.getAllByRole("listitem");
        expect(items[0]).toHaveTextContent("Y.md"); // most recent first

        fireEvent.contextMenu(screen.getByText("Y.md"));
        fireEvent.click(findMenuAction("Pin")!);

        expect(getRecentFiles()[0].path).toBe("/y.md");
        expect(getRecentFiles()[0].pinned).toBe(true);
        // The independent pin toggle exposes state and the filename.
        expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Pin Y.md", pressed: true })).toHaveTextContent("push_pin");
        expect(screen.getByRole("button", { name: /Y\.md.*Pinned/ })).toBeInTheDocument();
        items = screen.getAllByRole("listitem");
        expect(items[0]).toHaveTextContent("Y.md");
        expect(items[0]).toHaveTextContent("push_pin");
    });

    it("offers Unpin for pinned files and drops them back below the pins on unpin", () => {
        addRecentFile("/x.md", "X.md");
        addRecentFile("/y.md", "Y.md");
        addRecentFile("/z.md", "Z.md");
        renderScreen();
        fireEvent.contextMenu(screen.getByText("Y.md"));
        fireEvent.click(findMenuAction("Pin")!);
        fireEvent.contextMenu(screen.getByText("X.md"));
        fireEvent.click(findMenuAction("Pin")!);

        // Both pinned: Y.md (more recent) then X.md, Z.md at the bottom.
        let items = screen.getAllByRole("listitem");
        expect(items[0]).toHaveTextContent("Y.md");
        expect(items[1]).toHaveTextContent("X.md");
        expect(items[2]).toHaveTextContent("Z.md");

        fireEvent.contextMenu(screen.getByText("Y.md"));
        expect(findMenuAction("Pin")).toBeUndefined();
        expect(findMenuAction("Unpin")).toBeTruthy();
        fireEvent.click(findMenuAction("Unpin")!);

        expect(getRecentFiles().find((f) => f.path === "/y.md")?.pinned).toBe(false);
        items = screen.getAllByRole("listitem");
        expect(items[0]).toHaveTextContent("X.md");
        expect(items[1]).toHaveTextContent("Z.md");
        expect(items[2]).toHaveTextContent("Y.md");
        expect(screen.getByRole("button", { name: "Pin X.md", pressed: true })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Pin Y.md", pressed: false })).toBeInTheDocument();
    });
});

it("leaves transient and missing files retryable and flags only recognised missing errors", async () => {
    addRecentFile("/offline.md", "offline.md");
    addRecentFile("/gone.md", "gone.md");
    vi.mocked(invoke).mockRejectedValueOnce("File not found: /gone.md").mockRejectedValueOnce("Access denied");
    const open = vi.fn();
    render(<WelcomeScreen onOpenFile={vi.fn()} onFileDrop={vi.fn()} onOpenRecent={open} />);
    expect(await screen.findByText("missing")).toBeTruthy();
    fireEvent.click(screen.getByText("offline.md"));
    fireEvent.click(screen.getByText("gone.md"));
    expect(open.mock.calls).toEqual([["/offline.md"], ["/gone.md"]]);
});

it("offers pinning by keyboard and makes clearing pinned recents cancellable", () => {
    addRecentFile("/one.md", "one.md");
    renderScreen();
    fireEvent.keyDown(screen.getByText("one.md"), { key: "F10", shiftKey: true });
    fireEvent.click(findMenuAction("Pin")!);
    fireEvent.click(screen.getByText("Clear recent files"));
    expect(screen.getByRole("dialog")).toHaveTextContent(/pinned files/i);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(getRecentFiles()[0].pinned).toBe(true);
});

it("returns to Open file after clearing the list removes the confirmation trigger", () => {
    addRecentFile("/one.md", "one.md");
    renderScreen();
    const clear = screen.getByRole("button", { name: /Clear recent files/ });
    clear.focus();
    fireEvent.click(clear);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Clear recent files" }));
    expect(clear).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open file" })).toHaveFocus();
});

it("keeps a reordered pin and its keyboard context menu trigger in view", () => {
    addRecentFile("/one.md", "one.md");
    addRecentFile("/two.md", "two.md");
    renderScreen();
    const pin = screen.getByRole("button", { name: "Pin one.md" });
    pin.scrollIntoView = vi.fn();
    pin.focus();
    fireEvent.click(pin);
    expect(pin).toHaveFocus();
    expect(pin.scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(screen.getAllByRole("listitem")[0]).toContainElement(pin);
    const row = screen.getByText("one.md").closest("button")!;
    row.scrollIntoView = vi.fn();
    row.focus();
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    fireEvent.click(findMenuAction("Unpin")!);
    expect(row).toHaveFocus();
    expect(row.scrollIntoView).toHaveBeenCalledOnce();
    expect(screen.getAllByRole("listitem")[1]).toContainElement(row);
});

it("sizes recent folder and clear controls for a touch desktop", () => {
    platform.IS_TOUCH = true;
    addRecentFolder("/notes");
    try {
        addRecentFile("/notes/one.md", "one.md");
        render(<WelcomeScreen onOpenFile={vi.fn()} onFileDrop={vi.fn()} onOpenRecent={vi.fn()} onOpenRecentFolder={vi.fn()} />);
        expect(screen.getByRole("button", { name: "/notes" })).toHaveClass("min-h-11", "min-w-11");
        expect(screen.getByRole("button", { name: /Clear recent files/ })).toHaveClass("min-h-11");
    } finally {
        removeRecentFolder("/notes");
    }
});

it("cancels an abandoned long-press on unmount", () => {
    vi.useFakeTimers();
    try {
        addRecentFile("/one.md", "one.md");
        const { unmount } = renderScreen();
        fireEvent.pointerDown(screen.getByText("one.md"), { pointerType: "touch" });
        unmount();
        vi.advanceTimersByTime(550);
        expect(screen.queryByRole("menu")).toBeNull();
    } finally {
        vi.useRealTimers();
    }
});

it("keeps mobile Pin and Remove separate from the long-press gesture on the note", () => {
    vi.useFakeTimers();
    try {
        platform.IS_MOBILE = true;
        addRecentFile("/notes/one.md", "one.md");
        const open = vi.fn();
        render(<WelcomeScreen onOpenFile={vi.fn()} onFileDrop={vi.fn()} onOpenRecent={open} />);
        const pin = screen.getByRole("button", { name: "Pin one.md", pressed: false });
        const remove = screen.getByRole("button", { name: "Remove one.md from recents" });
        for (const control of [pin, remove]) {
            expect(control).toHaveClass("w-11", "h-11");
            fireEvent.pointerDown(control, { pointerType: "touch" });
            vi.advanceTimersByTime(550);
            expect(screen.queryByRole("menu")).toBeNull();
            fireEvent.pointerUp(control, { pointerType: "touch" });
        }
        fireEvent.click(pin);
        expect(pin).toHaveAttribute("aria-pressed", "true");
        expect(pin).toHaveAttribute("title", "Unpin");
        expect(getRecentFiles()[0].pinned).toBe(true);
        fireEvent.click(remove);
        expect(getRecentFiles()).toEqual([]);
        expect(open).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
});

it("gives Android mirrors readable, stable labels and still opens the exact file", () => {
    platform.IS_MOBILE = true;
    const root = "/data/user/0/com.paperling/cache/open/";
    addRecentFile(root + "a1b2c3d4/n.md", "n.md");
    addRecentFile(root + "f1e2d3c4/n.md", "n.md");
    const open = vi.fn();
    render(<WelcomeScreen onOpenFile={vi.fn()} onFileDrop={vi.fn()} onOpenRecent={open} />);
    expect(screen.queryByText(/a1b2c3d4|f1e2d3c4/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Pin n.md · Working copy 1" }));
    expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Working copy 1");
    fireEvent.click(screen.getByText("Working copy 2"));
    expect(open).toHaveBeenCalledExactlyOnceWith(root + "f1e2d3c4/n.md");
});
