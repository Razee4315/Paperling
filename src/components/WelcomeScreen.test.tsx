// Welcome screen Recent Files pinning (PINS-01): right-click / long-press the
// menu toggles a file between pinned and unpinned, pins float to the top, and
// each row shows a pin glyph the moment it's pinned.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, cleanup, fireEvent, within } from "@testing-library/react";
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

beforeEach(() => {
    clearRecentFiles();
    localStorage.removeItem("paperling:recentFolders");
    vi.mocked(invoke).mockReset().mockResolvedValue({ name: "x" });
});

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

it("shows missing files while a share stalls and rechecks just the menu target and new rows", async () => {
    addRecentFile("/share.md", "share.md");
    addRecentFile("/steady.md", "steady.md");
    addRecentFile("/target.md", "target.md");
    let finish!: () => void, restored = false;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const paths: string[] = [];
    vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
        const { path } = args as { path: string };
        paths.push(path);
        if (path === "/share.md") await gate;
        if (path === "/new.md" || (!restored && path === "/target.md")) throw new Error("File not found: " + path);
        return { name: path };
    });
    renderScreen();
    try {
        const target = screen.getByText("target.md").closest("li")!;
        expect(await within(target).findByText("missing")).toBeInTheDocument();
        restored = true;
        addRecentFile("/new.md", "new.md");
        fireEvent.contextMenu(screen.getByText("target.md"));
        const added = screen.getByText("new.md").closest("li")!;
        expect(await within(added).findByText("missing")).toBeInTheDocument();
        await waitFor(() => expect(within(target).queryByText("missing")).toBeNull());
        fireEvent.click(findMenuAction("Pin")!);
        expect(paths.sort()).toEqual(["/new.md", "/share.md", "/steady.md", "/target.md", "/target.md"]);
    } finally {
        await act(async () => { finish(); await gate; });
    }
});

it("ignores a stale missing result after the same path has been opened again", async () => {
    const key = "paperling:recentFiles";
    const save = (openedAt: number) => localStorage.setItem(key, JSON.stringify([{ path: "/one.md", openedAt }]));
    save(1);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(invoke).mockImplementationOnce(async () => {
        await gate;
        throw new Error("File not found: /one.md");
    });
    renderScreen();
    fireEvent.contextMenu(screen.getByText("one.md"));
    expect(invoke).toHaveBeenCalledOnce();
    fireEvent.keyDown(document, { key: "Escape" });
    save(2);
    fireEvent.contextMenu(screen.getByText("one.md"));
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => { finish(); await gate; });
    expect(screen.queryByText("missing")).toBeNull();
});

  it("distinguishes same-named recent folders without hiding the original opening target", () => {
    addRecentFolder("/work/A/reports");
    addRecentFolder("/work/B/reports");
    const open = vi.fn();
    render(<WelcomeScreen onOpenFile={vi.fn()} onFileDrop={vi.fn()} onOpenRecentFolder={open} />);
    expect(screen.getByText("A/reports")).toBeInTheDocument();
    fireEvent.click(screen.getByText("B/reports"));
    expect(open).toHaveBeenCalledExactlyOnceWith("/work/B/reports");
  });

it("refreshes folders on Open folder, removal and storage changes without native file checks", () => {
    const key = "paperling:recentFolders";
    const open = () => addRecentFolder("/notes");
    render(<WelcomeScreen onOpenFile={vi.fn()} onOpenFolder={open} onFileDrop={vi.fn()}
        onOpenRecentFolder={removeRecentFolder} />);
    fireEvent.click(screen.getByRole("button", { name: "Open folder…" }));
    const notes = screen.getByRole("button", { name: "/notes" });
    fireEvent.click(notes);
    expect(notes).not.toBeInTheDocument();
    localStorage.setItem(key, '["/other"]');
    fireEvent(window, new StorageEvent("storage", { key, newValue: '["/other"]', storageArea: localStorage }));
    const other = screen.getByRole("button", { name: "/other" });
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    try {
        fireEvent(window, new StorageEvent("storage", { key, storageArea: localStorage }));
        expect(other).toBeInTheDocument();
    } finally {
        read.mockRestore();
    }
    expect(invoke).not.toHaveBeenCalled();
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

it("refreshes after another window already removed the chosen row without writing again", () => {
    addRecentFile("/one.md", "one.md");
    addRecentFile("/two.md", "two.md");
    renderScreen();
    localStorage.setItem("paperling:recentFiles", JSON.stringify([{ path: "/two.md" }]));
    const write = vi.spyOn(Storage.prototype, "setItem");
    try {
        fireEvent.click(screen.getByRole("button", { name: "Remove one.md from recents" }));
        expect(screen.queryByText("one.md")).toBeNull();
        expect(screen.getByText("two.md")).toBeInTheDocument();
        expect(write).not.toHaveBeenCalled();
    } finally {
        write.mockRestore();
    }
});

it.each(["getItem", "setItem"] as const)("leaves pin and unpin retryable after %s fails", (method) => {
    addRecentFile("/one.md", "one.md");
    addRecentFile("/two.md", "two.md");
    renderScreen();
    for (const pinned of [false, true]) {
        const button = screen.getByRole("button", { name: "Pin one.md", pressed: pinned });
        const storage = vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error("storage unavailable"); });
        try {
            fireEvent.click(button);
            expect(button).toHaveAttribute("aria-pressed", String(pinned));
            expect(screen.getByText("two.md")).toBeInTheDocument();
        } finally {
            storage.mockRestore();
        }
        expect(getRecentFiles()).toHaveLength(2);
        expect(getRecentFiles().find((file) => file.name === "one.md")?.pinned).toBe(pinned);
        fireEvent.click(button);
        expect(button).toHaveAttribute("aria-pressed", String(!pinned));
    }
});

it("does not erase other recents if the list is unreadable during removal", () => {
    addRecentFile("/one.md", "one.md");
    addRecentFile("/two.md", "two.md");
    renderScreen();
    const remove = screen.getByRole("button", { name: "Remove one.md from recents" });
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("storage unavailable"); });
    try {
        fireEvent.click(remove);
        expect(remove).toBeInTheDocument();
    } finally {
        read.mockRestore();
    }
    expect(getRecentFiles().map((file) => file.name)).toEqual(["two.md", "one.md"]);
});

it.each(["remove", "clear"])("keeps recents visible on failed %s and allows retry", (action) => {
    addRecentFile("/one.md", "one.md");
    renderScreen();
    if (action === "clear") fireEvent.click(screen.getByRole("button", { name: /Clear recent files/ }));
    const button = action === "clear"
        ? within(screen.getByRole("dialog")).getByRole("button", { name: "Clear recent files" })
        : screen.getByRole("button", { name: "Remove one.md from recents" });
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage denied"); });
    try {
        fireEvent.click(button);
        expect(screen.getByText("one.md")).toBeInTheDocument();
        expect(getRecentFiles()).toHaveLength(1);
        expect(button).toBeInTheDocument();
    } finally {
        write.mockRestore();
    }
    fireEvent.click(button);
    expect(getRecentFiles()).toEqual([]);
    expect(screen.queryByText("one.md")).toBeNull();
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
        act(() => removeRecentFolder("/notes"));
    }
});

it.each([true, false])("protects a recent when its native menu arrives after release (mobile=%s)", (mobile) => {
    platform.IS_MOBILE = mobile;
    platform.IS_TOUCH = true;
    vi.useFakeTimers();
    try {
        addRecentFile("/one.md", "one.md");
        const open = vi.fn();
        render(<WelcomeScreen onOpenFile={vi.fn()} onFileDrop={vi.fn()} onOpenRecent={open} />);
        const row = screen.getByText("one.md").closest("button")!;
        const touch = { pointerType: "touch", pointerId: 1, clientX: 40, clientY: 55 };
        fireEvent.pointerDown(row, touch);
        act(() => { vi.advanceTimersByTime(450); });
        fireEvent.pointerUp(row, touch);
        fireEvent(row, new Event("lostpointercapture", { bubbles: true }));
        expect(screen.queryByRole("menu")).toBeNull();
        fireEvent.contextMenu(row, touch);
        const pin = screen.getByRole("menuitem");
        expect(pin).toHaveFocus();
        act(() => { vi.advanceTimersByTime(750); });
        fireEvent.mouseDown(row, { button: 0 });
        fireEvent.click(row, { detail: 1 });
        expect(open).not.toHaveBeenCalled();
        expect(pin).toHaveFocus();

        fireEvent.keyDown(pin, { key: "Escape" });
        expect(row).toHaveFocus();
        fireEvent.contextMenu(row, touch);
        expect(screen.queryByRole("menu")).toBeNull();
        fireEvent.keyDown(row, { key: "F10", shiftKey: true });
        fireEvent.keyDown(screen.getByRole("menuitem"), { key: "Escape" });
        fireEvent.click(row, { detail: 0 });
        expect(open).toHaveBeenCalledWith("/one.md");
        fireEvent.pointerDown(row, touch);
        fireEvent.pointerUp(row, touch);
        fireEvent.click(row, { detail: 1 });
        expect(open).toHaveBeenCalledTimes(2);
    } finally {
        vi.useRealTimers();
    }
});

it.each(["original", "reordered", "remove"])("rejects the hold's delayed click on the %s target", (target) => {
    platform.IS_TOUCH = true;
    vi.useFakeTimers();
    try {
        addRecentFile("/one.md", "one.md");
        const open = vi.fn();
        render(<WelcomeScreen onOpenFile={vi.fn()} onFileDrop={vi.fn()} onOpenRecent={open} />);
        const row = screen.getByText("one.md").closest("button")!;
        const touch = { pointerType: "touch", pointerId: 1, clientX: 40, clientY: 55 };
        fireEvent.pointerDown(row, touch);
        // Another window opens a file. The pending menu refreshes this list.
        addRecentFile("/two.md", "two.md");
        act(() => { vi.advanceTimersByTime(550); });
        const menu = screen.getByRole("menu", { name: "More actions for one.md" });
        const pin = within(menu).getByRole("menuitem");
        const first = screen.getAllByRole("listitem")[0];
        expect(first).toHaveTextContent("two.md");
        const underFinger = target === "original" ? row : target === "reordered"
            ? within(first).getByText("two.md").closest("button")!
            : within(first).getByRole("button", { name: "Remove two.md from recents" });
        fireEvent.pointerUp(row, touch);
        act(() => { vi.advanceTimersByTime(target === "original" ? 800 : 50); });
        fireEvent.mouseDown(underFinger, { button: 0 });
        fireEvent.click(underFinger, { detail: 1 });
        expect(open).not.toHaveBeenCalled();
        expect(getRecentFiles()).toHaveLength(2);
        expect(pin).toHaveFocus();

        fireEvent.pointerDown(pin, touch);
        fireEvent.pointerUp(pin, touch);
        fireEvent.click(pin, { detail: 1 });
        expect(getRecentFiles()[0]).toMatchObject({ path: "/one.md", pinned: true });
    } finally {
        vi.useRealTimers();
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

it("keeps the empty mobile screen focused on Open, New and Settings", () => {
    platform.IS_MOBILE = true;
    const open = vi.fn(), create = vi.fn(), settings = vi.fn(), folder = vi.fn();
    render(<WelcomeScreen onOpenFile={open} onOpenFolder={folder} onNewFile={create}
        onOpenSettings={settings} onFileDrop={vi.fn()} onOpenRecent={vi.fn()} />);
    const home = within(screen.getByRole("main"));
    expect(home.queryByRole("list")).toBeNull();
    expect(screen.getByRole("main")).toHaveTextContent("Tap New to write your first one.");
    const buttons = home.getAllByRole("button");
    expect(buttons).toHaveLength(3);
    for (const [index, label] of ["Open", "New", "Settings"].entries()) {
        expect(buttons[index]).toHaveAccessibleName(label);
        expect(buttons[index]).toHaveClass("min-h-11");
    }
    fireEvent.click(buttons[0]);
    expect(open).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
    expect(settings).not.toHaveBeenCalled();
    fireEvent.click(buttons[1]);
    expect(create).toHaveBeenCalledOnce();
    fireEvent.click(buttons[2]);
    expect(settings).toHaveBeenCalledOnce();
    expect(folder).not.toHaveBeenCalled();
});

  it.each([false, true])("shows enough of the folder to distinguish duplicate names on mobile=%s", (mobile) => {
    platform.IS_MOBILE = mobile;
    for (const parent of ["A", "B"]) addRecentFile(`/notes/${parent}/reports/2026/log.md`, "log.md");
    const open = vi.fn();
    render(<WelcomeScreen onOpenFile={vi.fn()} onFileDrop={vi.fn()} onOpenRecent={open} />);
    for (const parent of ["A", "B"]) {
      const label = screen.getByText(`${parent}/reports/2026`);
      expect(label).not.toHaveClass("truncate");
      fireEvent.click(label);
      expect(open).toHaveBeenLastCalledWith(`/notes/${parent}/reports/2026/log.md`);
    }
  });

it("isolates a right-to-left filename from its parent folder and opens the original path", () => {
    platform.IS_MOBILE = true;
    const name = "ملاحظات-योजना.md";
    const path = `/notes/Projects/${name}`;
    addRecentFile(path, name);
    const open = vi.fn();
    render(<WelcomeScreen onOpenFile={vi.fn()} onFileDrop={vi.fn()} onOpenRecent={open} />);
    const label = screen.getByText(name);
    expect(label).toHaveAttribute("dir", "auto");
    expect(screen.getByText("notes/Projects")).toHaveAttribute("dir", "auto");
    fireEvent.click(label);
    expect(open).toHaveBeenCalledExactlyOnceWith(path);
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
    const copy = screen.getByText("Working copy 2");
    expect(copy).not.toHaveClass("truncate");
    expect(copy.parentElement).toHaveClass("flex-wrap");
    fireEvent.click(copy);
    expect(open).toHaveBeenCalledExactlyOnceWith(root + "f1e2d3c4/n.md");
});
