import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, cleanup, waitFor, screen, fireEvent } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { isPathWithin } from "../utils/documentPaths";
import { FileExplorer, validEntryName } from "./FileExplorer";
import { TableOfContents } from "./TableOfContents";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));
const platform = vi.hoisted(() => ({ IS_MOBILE: false, IS_TOUCH: false }));
vi.mock("../utils/platform", () => platform);

afterEach(() => { cleanup(); vi.clearAllMocks(); platform.IS_MOBILE = false; });

const listings: Record<string, { name: string; path: string; is_dir: boolean }[]> = {
    "C:/notes": [
        { name: "sub", path: "C:/notes/sub", is_dir: true },
        { name: "a.md", path: "C:/notes/a.md", is_dir: false },
    ],
    "C:/notes/sub": [{ name: "b.md", path: "C:/notes/sub/b.md", is_dir: false }],
};

// FILES-02: with the explorer open, switching to a note in another folder
// must move the list there. It used to keep showing the folder it was opened
// with until the panel was closed and reopened.
describe("FileExplorer follows the active note (FILES-02)", () => {
    it("re-lists the active note's folder and highlights it on a tab switch", async () => {
        (invoke as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string, args: { directory: string }) =>
            cmd === "list_directory_files" ? listings[args.directory] ?? [] : null,
        );
        const props = { isOpen: true, onFileSelect: () => {}, onClose: () => {} };
        const { container, rerender } = render(<FileExplorer {...props} currentFilePath="C:/notes/a.md" />);
        await waitFor(() => expect(container.querySelector('[aria-current="page"]')?.textContent).toContain("a.md"));

        rerender(<FileExplorer {...props} currentFilePath="C:/notes/sub/b.md" />);
        await waitFor(() => expect(container.querySelector('[aria-current="page"]')?.textContent).toContain("b.md"));
        expect(container.textContent).not.toContain("a.md");
    });
});

describe("opening from the Files panel (#225)", () => {
    it.each([false, true])("closes only the mobile sheet (mobile=%s)", async (mobile) => {
        platform.IS_MOBILE = mobile;
        vi.mocked(invoke).mockResolvedValue(listings["C:/notes"]);
        const onClose = vi.fn();
        const onFileSelect = vi.fn();
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={onClose} onFileSelect={onFileSelect} />);
        fireEvent.click(await screen.findByRole("button", { name: "a.md" }));
        expect(onFileSelect).toHaveBeenCalledWith("C:/notes/a.md");
        expect(onClose).toHaveBeenCalledTimes(mobile ? 1 : 0);
    });
});

it("keeps an explicit folder rooted when the active tab changes elsewhere (#227)", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd, args) => cmd === "list_directory_files" ? listings[(args as { directory: string }).directory] ?? [] : null);
    const props = { isOpen: true, rootDirectory: "C:/notes", onClose: vi.fn(), onFileSelect: vi.fn() };
    const { rerender } = render(<FileExplorer {...props} currentFilePath="C:/elsewhere/a.md" />);
    expect(await screen.findByRole("button", { name: "a.md" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "sub" }));
    expect(await screen.findByRole("button", { name: "b.md" })).toBeDefined();
    rerender(<FileExplorer {...props} currentFilePath="C:/elsewhere/b.md" />);
    expect(screen.getByRole("button", { name: "b.md" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /Go up/ }));
    await screen.findByRole("button", { name: "a.md" });
    expect(screen.getByRole("button", { name: /Go up/ }).hasAttribute("disabled")).toBe(true);
});

it("expands and collapses folders inline without navigating away", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd, args) =>
        cmd === "list_directory_files" ? listings[(args as { directory: string }).directory] ?? [] : null,
    );
    render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={vi.fn()} />);
    const expandBtn = await screen.findByRole("button", { name: "Expand sub" });
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expandBtn);
    expect(await screen.findByRole("button", { name: "b.md" })).toBeDefined();
    expect(screen.getByRole("button", { name: "a.md" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Collapse sub" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse sub" }));
    expect(screen.queryByRole("button", { name: "b.md" })).toBeNull();
});

it("offers a deleted note back until it is dismissed (FILES-13)", async () => {
    let deleted = false;
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd === "list_directory_files") {
            const all = listings[(args as { directory: string }).directory] ?? [];
            return deleted ? all.filter((entry) => entry.name !== "a.md") : all;
        }
        if (cmd === "trash_path") { deleted = true; return "C:/notes/.trash/a.md"; }
        if (cmd === "restore_path") { deleted = false; return null; }
        return null;
    });
    vi.mocked(ask).mockResolvedValueOnce(true);
    const onPathChanged = vi.fn();
    const props = { isOpen: true, onClose: vi.fn(), onFileSelect: vi.fn(), onPathChanged };
    const { unmount } = render(<FileExplorer {...props} currentFilePath="C:/notes/a.md" />);
    fireEvent.keyDown(await screen.findByRole("button", { name: "a.md" }), { key: "Delete" });
    await screen.findByRole("button", { name: "Undo" });
    expect(ask).toHaveBeenCalledWith(expect.stringContaining("a.md"), { title: "Move to trash", kind: "warning" });
    // Closing the panel must not take the promised way back with it.
    unmount();
    const { rerender } = render(<FileExplorer {...props} currentFilePath="C:/notes/a.md" />);
    const undo = await screen.findByRole("button", { name: "Undo" });
    expect(undo).not.toHaveClass("panel-close");
    expect(screen.getByRole("button", { name: "Dismiss" })).toHaveClass("panel-close");
    expect(onPathChanged).toHaveBeenCalledWith("C:/notes/a.md", null);

    // Its tab closed, and the note now on screen lives in another folder.
    rerender(<FileExplorer {...props} currentFilePath="C:/notes/sub/b.md" />);
    await screen.findByRole("button", { name: "b.md" });
    fireEvent.click(undo);
    await waitFor(() =>
        expect(vi.mocked(invoke)).toHaveBeenCalledWith("restore_path", { trashed: "C:/notes/.trash/a.md", original: "C:/notes/a.md" }),
    );
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

it.each(["touch", "keyboard"])("ignores a late Files hold click after Back, then accepts %s activation (FILES-31)", async (method) => {
    platform.IS_MOBILE = true;
    vi.mocked(invoke).mockResolvedValue(listings["C:/notes"]);
    const onClose = vi.fn();
    const onFileSelect = vi.fn();
    render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={onClose} onFileSelect={onFileSelect} />);
    const row = await screen.findByRole("button", { name: "a.md" });
    fireEvent.pointerDown(row, { pointerType: "touch" });
    fireEvent.contextMenu(row);
    expect(screen.getByRole("menuitem", { name: "Open" })).toHaveFocus();
    expect(fireEvent(window, new Event("paperling:overlay-back", { cancelable: true }))).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(row).toHaveFocus();
    fireEvent.pointerUp(row, { pointerType: "touch" });
    expect(fireEvent.mouseDown(row, { button: 0, detail: 1 })).toBe(false);
    expect(fireEvent.click(row, { detail: 1 })).toBe(false);
    expect(onFileSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    if (method === "touch") fireEvent.pointerDown(row, { pointerType: "touch" });
    fireEvent.click(row, { detail: method === "touch" ? 1 : 0 });
    expect(onFileSelect).toHaveBeenCalledOnce();
    expect(onFileSelect).toHaveBeenCalledWith("C:/notes/a.md");
    expect(onClose).toHaveBeenCalledOnce();
});

it("consumes the original hold and returns to the mobile Files control after dismissing only its menu", async () => {
    platform.IS_MOBILE = true;
    vi.mocked(invoke).mockResolvedValue(listings["C:/notes"]);
    const onClose = vi.fn();
    const onFileSelect = vi.fn();
    render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={onClose} onFileSelect={onFileSelect} />);
    const row = await screen.findByRole("button", { name: "a.md" });
    fireEvent.contextMenu(row);
    fireEvent.click(row, { detail: 1 });
    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.getByRole("menuitem", { name: "Open" })).toHaveFocus();
    fireEvent.click(document.querySelector("[data-context-backdrop]")!);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(row).toHaveFocus();

    const trigger = screen.getByRole("button", { name: "More actions for a.md" });
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(onClose).not.toHaveBeenCalled();
    expect(onFileSelect).not.toHaveBeenCalled();
});

it("offers Duplicate, Copy path, and Reveal in folder and duplicates files cleanly", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd === "list_directory_files") return listings[(args as { directory: string }).directory] ?? [];
        if (cmd === "read_file") return { content: "# Hello copy", encoding: "utf-8" };
        if (cmd === "get_file_info") throw new Error("not found");
        if (cmd === "save_file") return 1234;
        return null;
    });
    const onNotify = vi.fn();
    const onClose = vi.fn();
    const { container } = render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={onClose} onFileSelect={vi.fn()} onNotify={onNotify} />);
    fireEvent.click(await screen.findByRole("button", { name: "More actions for a.md" }));
    const menu = screen.getByRole("menu");
    // Rendered via portal onto document.body so sidebar transform + overflow-hidden cannot clip it.
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.body.contains(menu)).toBe(true);
    expect(screen.getByRole("menuitem", { name: "Copy path" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "Reveal in folder" })).toBeDefined();
    // Escape dismisses the menu without closing the explorer panel.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "More actions for a.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    await waitFor(() =>
        expect(vi.mocked(invoke)).toHaveBeenCalledWith(
            "save_file",
            expect.objectContaining({ path: "C:/notes/a (copy).md", content: "# Hello copy", createOnly: true }),
        ),
    );
    expect(onNotify).toHaveBeenCalledWith('Created "a (copy).md"', "success");
});

it("keeps expansion and row focus separate and ignores a collapsed folder's late response", async () => {
    let resolve!: (entries: unknown) => void;
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd !== "list_directory_files") return null;
        if ((args as { directory: string }).directory === "C:/notes") return listings["C:/notes"];
        return new Promise((done) => { resolve = done; });
    });
    render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={vi.fn()} />);
    const folder = await screen.findByRole("button", { name: "sub" });
    fireEvent.keyDown(folder, { key: "ArrowDown" });
    expect(screen.getByRole("button", { name: "a.md" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Expand sub" }));
    fireEvent.click(screen.getByRole("button", { name: "Collapse sub" }));
    await act(async () => resolve(listings["C:/notes/sub"]));
    expect(screen.queryByRole("button", { name: "b.md" })).toBeNull();
});

it("duplicates a draft with a create-only retry on concurrent name collision", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd === "list_directory_files") return listings["C:/notes"];
        if (cmd === "save_file" && (args as { path: string }).path.endsWith("(copy).md")) {
            throw new Error("File already exists");
        }
        return 1234;
    });
    const getOpenBuffer = (path: string) => path === "C:/notes/a.md" ? "draft" : null;
    render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={vi.fn()} getOpenBuffer={getOpenBuffer} />);
    fireEvent.click(await screen.findByRole("button", { name: "More actions for a.md" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("save_file",
        expect.objectContaining({ path: "C:/notes/a (copy 2).md", createOnly: true, content: "draft" })));
    expect(invoke).not.toHaveBeenCalledWith("read_file", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("get_file_info", expect.anything());
});

it("never creates a nested path or overwrites an existing note", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => {
        if (cmd === "save_file") throw new Error("File already exists");
        return listings["C:/notes"];
    });
    const onFileSelect = vi.fn();
    const onNotify = vi.fn();
    render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={onFileSelect} onNotify={onNotify} />);
    await screen.findByRole("button", { name: "a.md" });
    fireEvent.click(screen.getByRole("button", { name: "New note in this folder" }));
    const input = screen.getByRole("textbox", { name: "Note name" });
    fireEvent.change(input, { target: { value: "../escape" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.any(String), "error"));
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onFileSelect).toHaveBeenCalledWith("C:/notes/a.md"));
    expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({ path: "C:/notes/a.md", createOnly: true }));
});

it("retries the system picker independently of a failed Notes lookup", () => {
    platform.IS_MOBILE = true;
    const retryNotes = vi.fn();
    const openDocument = vi.fn().mockImplementationOnce(() => { throw new Error("detached"); });
    vi.stubGlobal("PaperlingAndroid", { openDocument });
    try {
        render(<FileExplorer isOpen currentFilePath={null} notesUnavailable onRetryNotes={retryNotes}
            onFileSelect={vi.fn()} onClose={vi.fn()} />);
        const picker = screen.getByRole("button", { name: /Open from device/ });
        fireEvent.click(picker);
        expect(picker).toHaveAccessibleDescription("System file picker isn't available in this build");
        expect(picker).toHaveTextContent("Try Again");
        expect(screen.getByText("Could not open the notes folder")).toBeInTheDocument();
        fireEvent.click(picker);
        expect(openDocument).toHaveBeenCalledTimes(2);
        expect(picker).not.toHaveAttribute("aria-describedby");
        expect(retryNotes).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
        expect(retryNotes).toHaveBeenCalledOnce();
        expect(invoke).not.toHaveBeenCalledWith("list_directory_files", expect.anything());
    } finally {
        vi.unstubAllGlobals();
    }
});

it("does not expose the system document cache while waiting for the mobile notes root", async () => {
    platform.IS_MOBILE = true;
    vi.mocked(invoke).mockResolvedValue([]);
    const props = { isOpen: true, currentFilePath: "/data/cache/open/2/doc.md", onFileSelect: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<FileExplorer {...props} />);
    expect(screen.getByRole("button", { name: "New note in this folder" })).toBeDisabled();
    expect(invoke).not.toHaveBeenCalledWith("list_directory_files", expect.anything());
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByText("Folder is empty")).toBeNull();
    const retry = vi.fn();
    rerender(<FileExplorer {...props} notesUnavailable />);
    expect(screen.queryByRole("button", { name: "Try Again" })).toBeNull();
    rerender(<FileExplorer {...props} notesUnavailable onRetryNotes={retry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not open the notes folder");
    fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith("list_directory_files", expect.anything());
    rerender(<FileExplorer {...props} rootDirectory="/data/notes" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("list_directory_files", { directory: "/data/notes" }));
});

it("rejects hidden, reserved and nonportable names before creating a file", () => {
    for (const invalid of [".hidden.md", "NUL.md", "com1.TXT", "LPT2", "foo/bar", "test:ads", "end.", 'a"b', "bad|name", "字".repeat(86)]) {
        expect(validEntryName(invalid)).toBe(false);
    }
    for (const valid of ["notes.md", "Fun.com.md", "CONcert.txt", "字".repeat(80) + ".md"]) {
        expect(validEntryName(valid)).toBe(true);
    }
});

async function renameRow(name: string, newName: string) {
    fireEvent.keyDown(await screen.findByRole("button", { name }), { key: "F2" });
    const input = screen.getByRole("textbox", { name: "New name" });
    fireEvent.change(input, { target: { value: newName } });
    fireEvent.keyDown(input, { key: "Enter" });
}

describe("Explorer paths with literal POSIX backslashes (FILES-32)", () => {
    const root = "/notes/drafts\\2026";

    it("keeps new notes, duplicates and rename reservations in the selected folder", async () => {
        const source = root + "/a.md";
        const onFileSelect = vi.fn();
        const onNotify = vi.fn();
        vi.mocked(invoke).mockImplementation(async (cmd) => cmd === "save_file" ? 1234
            : [{ name: "a.md", path: source, is_dir: false }]);
        render(<FileExplorer isOpen currentFilePath={source} onClose={vi.fn()} onFileSelect={onFileSelect}
            getOpenBuffer={(path) => path === source ? "draft" : null}
            isPathInUse={(path) => path === root + "/pending.md"} onNotify={onNotify} />);
        await screen.findByRole("button", { name: "a.md" });
        fireEvent.click(screen.getByRole("button", { name: "New note in this folder" }));
        const input = screen.getByRole("textbox", { name: "Note name" });
        fireEvent.change(input, { target: { value: "new" } });
        fireEvent.keyDown(input, { key: "Enter" });
        await waitFor(() => expect(onFileSelect).toHaveBeenCalledWith(root + "/new.md"));
        expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({
            path: root + "/new.md", content: "", createOnly: true,
        }));

        fireEvent.click(screen.getByRole("button", { name: "More actions for a.md" }));
        fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith('Created "a (copy).md"', "success"));
        expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({
            path: root + "/a (copy).md", content: "draft", createOnly: true,
        }));

        await renameRow("a.md", "pending");
        expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("pending save"), "error");
        expect(invoke).not.toHaveBeenCalledWith("rename_path", expect.anything());
    });

    it("preserves nested folder names when refreshing a renamed branch", async () => {
        let parent = "sub";
        const child = "archive\\old";
        vi.mocked(invoke).mockImplementation(async (cmd, args) => {
            if (cmd === "rename_path") { parent = "work"; return root + "/work"; }
            const { directory } = args as { directory: string };
            const path = root + "/" + parent;
            if (directory === root) return [{ name: parent, path, is_dir: true }];
            if (directory === path) return [{ name: child, path: path + "/" + child, is_dir: true }];
            return [];
        });
        render(<FileExplorer isOpen rootDirectory={root} currentFilePath={null} onClose={vi.fn()} onFileSelect={vi.fn()} />);
        fireEvent.click(await screen.findByRole("button", { name: "Expand sub" }));
        fireEvent.click(await screen.findByRole("button", { name: "Expand " + child }));
        await screen.findByRole("button", { name: "Collapse " + child });
        await renameRow("sub", "work");
        await screen.findByRole("button", { name: "Collapse work" });
        await screen.findByRole("button", { name: "Collapse " + child });
        expect(invoke).toHaveBeenCalledWith("list_directory_files", { directory: root + "/work/" + child });
    });
});

describe("Explorer path ownership (FILES-17/18)", () => {
    it.each([
        ["a.md", "b", "C:/notes/b.md", false],
        ["sub", "work", "C:/notes/work/unsaved.md", false],
        ["sub", "work", "C:/notes/work/queued.md", true],
        ["sub", "work", "C:/notes/sub/saving.md", true],
    ] as const)("blocks %s to %s when %s is in use", async (name, next, claimed, pending) => {
        vi.mocked(invoke).mockResolvedValue(listings["C:/notes"]);
        const onNotify = vi.fn();
        const isPathInUse = (path: string, includeOpen: boolean) => (pending || includeOpen) && isPathWithin(claimed, path);
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={vi.fn()}
            isPathInUse={isPathInUse} onNotify={onNotify} />);
        await renameRow(name, next);
        expect(invoke).not.toHaveBeenCalledWith("rename_path", expect.anything());
        expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("pending save"), "error");
        expect(screen.getByRole("textbox", { name: "New name" })).toHaveValue(next);
    });

    it("keeps case-only Windows renames for the open source", async () => {
        const from = "C:/notes/a.md";
        const to = "C:/notes/A.md";
        vi.mocked(invoke).mockImplementation(async (cmd) => cmd === "rename_path" ? to : listings["C:/notes"]);
        const onPathChanged = vi.fn();
        const isPathInUse = vi.fn((_path: string, includeOpen: boolean) => includeOpen);
        render(<FileExplorer isOpen currentFilePath={from} onClose={vi.fn()} onFileSelect={vi.fn()}
            onPathChanged={onPathChanged} isPathInUse={isPathInUse} />);
        await renameRow("a.md", "A");
        await waitFor(() => expect(onPathChanged).toHaveBeenCalledWith(from, to));
        expect(isPathInUse).toHaveBeenCalledWith(from, false);
        expect(isPathInUse).not.toHaveBeenCalledWith(to, true);
    });

    it("respects Save As reservations during new-note creation and duplication", async () => {
        vi.mocked(invoke).mockImplementation(async (cmd) => cmd === "save_file" ? 1234 : listings["C:/notes"]);
        const onNotify = vi.fn();
        const isPathInUse = (path: string) => path === "C:/notes/new.md" || path === "C:/notes/a (copy).md";
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={vi.fn()}
            getOpenBuffer={(path) => path === "C:/notes/a.md" ? "draft" : null}
            isPathInUse={isPathInUse} onNotify={onNotify} />);
        await screen.findByRole("button", { name: "a.md" });
        fireEvent.click(screen.getByRole("button", { name: "New note in this folder" }));
        const input = screen.getByRole("textbox", { name: "Note name" });
        fireEvent.change(input, { target: { value: "new" } });
        fireEvent.keyDown(input, { key: "Enter" });
        expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("pending save"), "error");
        expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
        fireEvent.keyDown(input, { key: "Escape" });
        fireEvent.click(screen.getByRole("button", { name: "More actions for a.md" }));
        fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("save_file",
            expect.objectContaining({ path: "C:/notes/a (copy 2).md", createOnly: true })));
    });

    it("honors Cancel in the native confirmation without asking again", async () => {
        vi.mocked(invoke).mockResolvedValue(listings["C:/notes"]);
        vi.mocked(ask).mockResolvedValueOnce(false);
        const fallback = vi.spyOn(window, "confirm").mockReturnValue(true);
        try {
            render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={vi.fn()} />);
            fireEvent.keyDown(await screen.findByRole("button", { name: "a.md" }), { key: "Delete" });
            await waitFor(() => expect(ask).toHaveBeenCalledOnce());
            expect(fallback).not.toHaveBeenCalled();
            expect(invoke).not.toHaveBeenCalledWith("trash_path", expect.anything());
        } finally {
            fallback.mockRestore();
        }
    });

    it("rechecks a pending save after the system trash confirmation", async () => {
        vi.mocked(invoke).mockResolvedValue(listings["C:/notes"]);
        let pending = false;
        vi.mocked(ask).mockImplementationOnce(async () => { pending = true; return true; });
        const onNotify = vi.fn();
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={vi.fn()}
            isPathInUse={() => pending} onNotify={onNotify} />);
        fireEvent.keyDown(await screen.findByRole("button", { name: "a.md" }), { key: "Delete" });
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("pending save"), "error"));
        expect(invoke).not.toHaveBeenCalledWith("trash_path", expect.anything());
    });

    it("keeps both Undo paths and the real trash filename after a parent rename", async () => {
        let removed = false;
        let renamed = false;
        let reserved = false;
        const target = "C:\\notes\\work";
        vi.mocked(ask).mockResolvedValueOnce(true);
        vi.mocked(invoke).mockImplementation(async (cmd, args) => {
            if (cmd === "trash_path") { removed = true; return "C:\\notes\\sub\\.trash\\b (1).md"; }
            if (cmd === "rename_path") { renamed = true; return target; }
            if (cmd === "restore_path") { removed = false; return null; }
            const { directory } = args as { directory: string };
            if (directory === "C:/notes") return renamed
                ? [{ name: "work", path: target, is_dir: true }, listings["C:/notes"][1]]
                : listings[directory];
            if (removed) return [];
            return [{ name: "b.md", path: directory + "/b.md", is_dir: false }];
        });
        const onNotify = vi.fn();
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={vi.fn()}
            isPathInUse={() => reserved} onNotify={onNotify} />);
        fireEvent.click(await screen.findByRole("button", { name: "Expand sub" }));
        fireEvent.keyDown(await screen.findByRole("button", { name: "b.md" }), { key: "Delete" });
        await screen.findByRole("button", { name: "Undo" });
        await renameRow("sub", "work");
        await screen.findByRole("button", { name: "Collapse work" });
        reserved = true;
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        expect(invoke).not.toHaveBeenCalledWith("restore_path", expect.anything());
        expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("pending save"), "error");
        reserved = false;
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("restore_path", {
            original: target + "\\b.md", trashed: target + "\\.trash\\b (1).md",
        }));
        expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });
});

describe("Explorer creation and navigation (FILES-19)", () => {
    it.each(["file click", "tab switch", "menu button", "context menu", "keyboard menu"])("keeps the newer selection when creation on blur finishes after a %s", async (action) => {
        let finish!: (value: number) => void;
        const gate = new Promise<number>((resolve) => { finish = resolve; });
        vi.mocked(invoke).mockImplementation(async (cmd) => cmd === "save_file" ? gate : listings["C:/notes"]);
        const onFileSelect = vi.fn();
        const props = { isOpen: true, onClose: vi.fn(), onFileSelect };
        const { rerender } = render(<FileExplorer {...props} currentFilePath="C:/notes/a.md" />);
        const row = await screen.findByRole("button", { name: "a.md" });
        fireEvent.click(screen.getByRole("button", { name: "New note in this folder" }));
        const input = screen.getByRole("textbox", { name: "Note name" });
        fireEvent.change(input, { target: { value: "new" } });
        fireEvent.blur(input);
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("save_file",
            expect.objectContaining({ path: "C:/notes/new.md", createOnly: true })));
        if (action === "file click") fireEvent.click(row);
        else if (action === "menu button") fireEvent.click(screen.getByRole("button", { name: "More actions for a.md" }));
        else if (action === "context menu") fireEvent.contextMenu(row, { clientX: 20, clientY: 30 });
        else if (action === "keyboard menu") fireEvent.keyDown(row, { key: "F10", shiftKey: true });
        else rerender(<FileExplorer {...props} currentFilePath="C:/notes/other.md" />);
        await act(async () => { finish(1234); await gate; });
        await waitFor(() => expect(screen.queryByRole("textbox", { name: "Note name" })).toBeNull());
        expect(onFileSelect.mock.calls).toEqual(action === "file click" ? [["C:/notes/a.md"]] : []);
        if (action.includes("menu")) expect(screen.getByRole("menu", { name: "More actions for a.md" })).toBeInTheDocument();
    });

    it("does not navigate during a blur into a file row, even before click dispatch", async () => {
        vi.mocked(invoke).mockResolvedValue(listings["C:/notes"]);
        const onFileSelect = vi.fn();
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={onFileSelect}
            getOpenBuffer={() => "existing"} />);
        const row = await screen.findByRole("button", { name: "a.md" });
        fireEvent.click(screen.getByRole("button", { name: "New note in this folder" }));
        const input = screen.getByRole("textbox", { name: "Note name" });
        fireEvent.change(input, { target: { value: "new" } });
        fireEvent.blur(input, { relatedTarget: row });
        await waitFor(() => expect(screen.queryByRole("textbox", { name: "Note name" })).toBeNull());
        expect(onFileSelect).not.toHaveBeenCalled();
    });
});

function panelBack(blur?: HTMLElement) {
    const event = new CustomEvent("paperling:panel-back", { cancelable: true });
    act(() => {
        window.dispatchEvent(event);
        if (blur) fireEvent.blur(blur);
    });
    return event.defaultPrevented;
}

describe("Android Files navigation", () => {
    const many = Array.from({ length: 9 }, (_, n) => ({
        name: `note-${n}.md`, path: `/notes/sub/note-${n}.md`, is_dir: false,
    }));
    const root = [{ name: "sub", path: "/notes/sub", is_dir: true }];
    const mount = () => {
        platform.IS_MOBILE = true;
        const props = { isOpen: true, currentFilePath: null, rootDirectory: "/notes", onClose: vi.fn(), onFileSelect: vi.fn() };
        return { ...render(<FileExplorer {...props} />), props };
    };

    it("cancels editing before blur, clears the filter, returns Up, then lets the shell close Files", async () => {
        vi.mocked(invoke).mockImplementation(async (_cmd, args) =>
            (args as { directory: string }).directory === "/notes" ? root : many);
        const { props, rerender } = mount();
        fireEvent.click(await screen.findByRole("button", { name: "sub" }));
        const filter = await screen.findByRole("textbox", { name: "Filter files in this folder" });
        fireEvent.change(filter, { target: { value: "note-3" } });
        const add = screen.getByRole("button", { name: "New note in this folder" });
        fireEvent.click(add);
        const input = screen.getByRole("textbox", { name: "Note name" });
        fireEvent.change(input, { target: { value: "unwanted" } });
        expect(panelBack(input)).toBe(true);
        expect(add).toHaveFocus();
        const row = screen.getByRole("button", { name: "note-3.md" });
        fireEvent.keyDown(row, { key: "F2" });
        const name = screen.getByRole("textbox", { name: "New name" });
        fireEvent.change(name, { target: { value: "cancelled" } });
        expect(panelBack(name)).toBe(true);
        expect(screen.getByRole("button", { name: "note-3.md" })).toHaveFocus();
        expect(filter).toHaveValue("note-3");
        expect(panelBack()).toBe(true);
        expect(filter).toHaveValue("");
        expect(screen.getByRole("button", { name: "note-4.md" })).toBeInTheDocument();
        expect(panelBack()).toBe(true);
        expect(await screen.findByRole("button", { name: "sub" })).toHaveFocus();
        expect(panelBack()).toBe(false);
        expect(props.onClose).not.toHaveBeenCalled();
        expect(props.onFileSelect).not.toHaveBeenCalled();
        for (const [command, args] of vi.mocked(invoke).mock.calls) {
            expect(command).toBe("list_directory_files");
            expect(["/notes", "/notes/sub"]).toContain((args as { directory: string }).directory);
        }
        fireEvent.click(add);
        rerender(<FileExplorer {...props} isOpen={false} />);
        expect(panelBack()).toBe(false);
    });

    it("keeps Undo for a trashed child after Back returns to the root", async () => {
        vi.mocked(ask).mockResolvedValueOnce(true);
        vi.mocked(invoke).mockImplementation(async (cmd, args) => {
            if (cmd === "trash_path") return "/notes/.trash/note-0.md";
            if (cmd === "restore_path") return null;
            return (args as { directory: string }).directory === "/notes" ? root : many;
        });
        mount();
        fireEvent.click(await screen.findByRole("button", { name: "sub" }));
        fireEvent.keyDown(await screen.findByRole("button", { name: "note-0.md" }), { key: "Delete" });
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("trash_path", { path: many[0].path }));
        await screen.findByRole("button", { name: "Undo" });
        expect(panelBack()).toBe(true);
        await screen.findByRole("button", { name: "sub" });
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("restore_path", {
            original: many[0].path, trashed: "/notes/.trash/note-0.md",
        }));
    });

    it.each(["blur", "pending save"])("leaves the filter usable after a new note's %s", async (mode) => {
        let finish!: (mtime: number) => void;
        const pending = new Promise<number>((resolve) => { finish = resolve; });
        vi.mocked(invoke).mockImplementation(async (cmd, args) => cmd === "save_file" ? pending :
            (args as { directory: string }).directory === "/notes" ? root : many);
        const { props } = mount();
        fireEvent.click(await screen.findByRole("button", { name: "sub" }));
        const filter = await screen.findByRole("textbox", { name: "Filter files in this folder" });
        fireEvent.click(screen.getByRole("button", { name: "New note in this folder" }));
        const name = screen.getByRole("textbox", { name: "Note name" });
        fireEvent.change(name, { target: { value: "keep" } });
        if (mode === "blur") fireEvent.blur(name, { relatedTarget: filter });
        else fireEvent.keyDown(name, { key: "Enter" });
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("save_file",
            expect.objectContaining({ path: "/notes/sub/keep.md", createOnly: true })));
        if (mode === "pending save") filter.focus();
        await act(async () => { finish(1234); await pending; });
        await waitFor(() => expect(screen.queryByRole("textbox", { name: "Note name" })).toBeNull());
        expect(props.onFileSelect).not.toHaveBeenCalled();
        expect(props.onClose).not.toHaveBeenCalled();
    });
});

describe("Explorer location and keyboard controls (FILES-23)", () => {
    const browse = () => vi.mocked(invoke).mockImplementation(async (_command, args) =>
        listings[(args as { directory: string }).directory] ?? []);

    it("returns to a reselected root and clears its filter only after a confirmed visit", async () => {
        const root = "C:/notes";
        const rows = Array.from({ length: 8 }, (_, i) => ({
            name: `note-${i}.md`, path: `${root}/note-${i}.md`, is_dir: false,
        }));
        vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
            const { directory } = args as { directory: string };
            return directory === root ? [...listings[root], ...rows] : listings[directory];
        });
        const props = { isOpen: true, rootDirectory: root, currentFilePath: null, onOpenFolder: vi.fn(), onClose: vi.fn(), onFileSelect: vi.fn() };
        const { rerender } = render(<FileExplorer {...props} rootVisit={1} />);
        fireEvent.click(await screen.findByRole("button", { name: "sub" }));
        await screen.findByRole("button", { name: "b.md" });
        fireEvent.click(screen.getByRole("button", { name: "Open folder…" }));
        rerender(<FileExplorer {...props} rootVisit={1} />);
        expect(screen.getByRole("button", { name: "b.md" })).toBeInTheDocument();
        rerender(<FileExplorer {...props} rootVisit={2} />);
        const field = await screen.findByRole("textbox", { name: "Filter files in this folder" });
        expect(screen.getByRole("button", { name: "Go up one folder" })).toBeDisabled();
        fireEvent.change(field, { target: { value: "note-1" } });
        expect(screen.queryByRole("button", { name: "a.md" })).toBeNull();
        rerender(<FileExplorer {...props} rootVisit={3} />);
        expect(field).toHaveValue("");
        expect(screen.getByRole("button", { name: "a.md" })).toBeInTheDocument();
        expect(props.onFileSelect).not.toHaveBeenCalled();
    });

    it("reveals a hidden current note inside the workspace and returns Up to its folder", async () => {
        browse();
        const props = { isOpen: true, rootDirectory: "C:/notes", onOpenFolder: vi.fn(), onClose: vi.fn(), onFileSelect: vi.fn() };
        const { rerender } = render(<FileExplorer {...props} currentFilePath="C:/notes/sub/b.md" />);
        await screen.findByRole("button", { name: "sub" });
        expect(screen.getByRole("button", { name: "Close file explorer" })).toHaveClass("panel-close");
        const open = screen.getByRole("button", { name: "Open folder…" });
        expect(open).toHaveTextContent("folder_open");
        fireEvent.click(open);
        expect(props.onOpenFolder).toHaveBeenCalledOnce();
        const reveal = screen.getByRole("button", { name: /Reveal in folder.*b\.md/ });
        reveal.focus();
        fireEvent.click(reveal);
        const active = await screen.findByRole("button", { name: "b.md" });
        expect(active).toHaveFocus();
        expect(active).toHaveAttribute("aria-current", "page");
        expect(panelBack()).toBe(false);
        expect(screen.getByTitle("C:/notes/sub")).toHaveTextContent("notes");
        expect(screen.getByTitle("C:/notes/sub")).toHaveTextContent("sub");
        const up = screen.getByRole("button", { name: "Go up one folder" });
        up.focus();
        fireEvent.click(up);
        expect(await screen.findByRole("button", { name: "sub" })).toHaveFocus();
        expect(up).toBeDisabled();
        rerender(<FileExplorer {...props} currentFilePath="C:/other/b.md" />);
        expect(screen.queryByRole("button", { name: /Reveal in folder/ })).toBeNull();
        expect(props.onFileSelect).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalledWith("list_directory_files", { directory: "C:/other" });
    });

    it("keeps the current note and its separate actions reachable four levels down on a phone", async () => {
        platform.IS_MOBILE = true;
        const folders = ["One", "Two", "Three", "Four"];
        vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
            const { directory } = args as { directory: string };
            const child = folders[directory.split("/").length - 2];
            const name = child ?? "Meeting notes.md";
            return [{ name, path: directory + "/" + name, is_dir: !!child }];
        });
        const onFileSelect = vi.fn(), onClose = vi.fn();
        render(<FileExplorer isOpen rootDirectory="/notes" currentFilePath="/notes/One/Two/Three/Four/Meeting notes.md"
            onFileSelect={onFileSelect} onClose={onClose} />);
        for (const folder of folders) fireEvent.click(await screen.findByRole("button", { name: "Expand " + folder }));
        const note = await screen.findByRole("button", { name: "Meeting notes.md" });
        expect(note).toHaveAttribute("aria-current", "page");
        expect(screen.queryByRole("button", { name: /Reveal in folder/ })).toBeNull();
        const name = "More actions for Meeting notes.md";
        fireEvent.click(screen.getByRole("button", { name }));
        expect(screen.getByRole("menu", { name })).toBeInTheDocument();
        expect(onFileSelect).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it("keeps expansion, entry navigation and the row menu independent", async () => {
        browse();
        const onClose = vi.fn();
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onFileSelect={vi.fn()} onClose={onClose} />);
        const parent = await screen.findByRole("button", { name: "sub" });
        expect(parent).toHaveAccessibleDescription("C:/notes/sub");
        parent.focus();
        fireEvent.keyDown(parent, { key: "ArrowRight" });
        const child = await screen.findByRole("button", { name: "b.md" });
        fireEvent.keyDown(parent, { key: "ArrowRight" });
        expect(child).toHaveFocus();
        fireEvent.keyDown(child, { key: "ArrowLeft" });
        expect(parent).toHaveFocus();
        const more = screen.getByRole("button", { name: "More actions for sub" });
        expect(more).toHaveAttribute("aria-haspopup", "menu");
        fireEvent.keyDown(parent, { key: "F10", shiftKey: true });
        expect(screen.getByRole("menu", { name: "More actions for sub" })).toBeInTheDocument();
        expect(more).toHaveAttribute("aria-expanded", "true");
        fireEvent.keyDown(document, { key: "Escape" });
        expect(more).toHaveAttribute("aria-expanded", "false");
        expect(parent).toHaveFocus();
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(parent, { key: "ArrowLeft" });
        expect(child).not.toBeInTheDocument();
        fireEvent.click(parent);
        expect(await screen.findByRole("button", { name: "b.md" })).toHaveFocus();
    });

    it("reveals the current note through a filter without relisting or opening it", async () => {
        const rows = Array.from({ length: 8 }, (_, i) => ({ name: i + ".md", path: "C:/notes/" + i + ".md", is_dir: false }));
        vi.mocked(invoke).mockResolvedValue(rows);
        const onFileSelect = vi.fn();
        render(<FileExplorer isOpen currentFilePath={rows[7].path} onFileSelect={onFileSelect} onClose={vi.fn()} />);
        const field = await screen.findByRole("textbox", { name: "Filter files in this folder" });
        field.focus();
        fireEvent.change(field, { target: { value: "2.md" } });
        fireEvent.keyDown(field, { key: "ArrowDown", shiftKey: true });
        expect(field).toHaveFocus();
        fireEvent.keyDown(field, { key: "ArrowDown" });
        expect(screen.getByRole("button", { name: "2.md" })).toHaveFocus();
        fireEvent.click(screen.getByRole("button", { name: /Reveal in folder.*7\.md/ }));
        expect(field).toHaveValue("");
        expect(screen.getByRole("button", { name: "7.md" })).toHaveFocus();
        expect(screen.queryByRole("button", { name: /Reveal in folder/ })).toBeNull();
        expect(onFileSelect).not.toHaveBeenCalled();
        expect(invoke).toHaveBeenCalledOnce();
    });

    it("does not take focus back from the editor after a delayed listing", async () => {
        let release!: () => void;
        const delayed = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(invoke).mockImplementation(async (_command, args) => {
            const { directory } = args as { directory: string };
            if (directory === "C:/notes/sub") await delayed;
            return listings[directory] ?? [];
        });
        render(<><button>Editor</button><FileExplorer isOpen currentFilePath="C:/notes/a.md" onFileSelect={vi.fn()} onClose={vi.fn()} /></>);
        const parent = await screen.findByRole("button", { name: "sub" });
        parent.focus();
        fireEvent.click(parent);
        const editor = screen.getByRole("button", { name: "Editor" });
        editor.focus();
        await act(async () => { release(); await delayed; });
        await screen.findByRole("button", { name: "b.md" });
        expect(editor).toHaveFocus();
    });
});

describe("Outline location and keyboard controls (TOC-08)", () => {
    const content = "# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six";

    it.each([false, true])("shows all heading levels and jumps by source line (mobile=%s)", (mobile) => {
        platform.IS_MOBILE = mobile;
        const onClose = vi.fn();
        const navigate = vi.fn();
        window.addEventListener("paperling:goto-line", navigate);
        try {
            render(<TableOfContents isOpen content={content} activeLine={6} onClose={onClose} />);
            expect(screen.getByRole("button", { name: "Close outline" })).toHaveClass("panel-close");
            for (const [index, name] of ["One", "Two", "Three", "Four", "Five", "Six"].entries()) {
                const row = screen.getByRole("button", { name });
                expect(row).toHaveTextContent("H" + (index + 1));
                expect(row).toHaveAttribute("aria-description", "Go to line " + (index + 1));
                if (index < 5) expect(row).not.toHaveAttribute("aria-current");
            }
            const last = screen.getByRole("button", { name: "Six" });
            expect(last).toHaveAttribute("aria-current", "location");
            fireEvent.click(last);
            expect(navigate.mock.calls[0][0].detail).toEqual({ line: 6, focus: !mobile });
            expect(onClose).toHaveBeenCalledTimes(mobile ? 1 : 0);
        } finally {
            window.removeEventListener("paperling:goto-line", navigate);
        }
    });

    it("clears a phone Outline filter on Back only when the sheet is on top", () => {
        platform.IS_MOBILE = true;
        const onClose = vi.fn();
        const { container } = render(<TableOfContents isOpen content={content} activeLine={4} onClose={onClose} />);
        const field = screen.getByRole("textbox", { name: "Filter headings" });
        field.focus();
        fireEvent.change(field, { target: { value: "four" } });
        expect(screen.queryByRole("button", { name: "One" })).toBeNull();
        container.setAttribute("inert", "");
        expect(panelBack()).toBe(false);
        expect(field).toHaveValue("four");
        container.removeAttribute("inert");
        field.focus();
        expect(panelBack()).toBe(true);
        expect(field).toHaveValue("");
        expect(field).toHaveFocus();
        expect(screen.getByRole("button", { name: "One" })).toBeInTheDocument();
        expect(panelBack()).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
    });

    it("leaves IME and modified keys alone, then clears the filter before closing", () => {
        const onClose = vi.fn();
        render(<TableOfContents isOpen content={content} activeLine={4} onClose={onClose} />);
        const field = screen.getByRole("textbox", { name: "Filter headings" });
        field.focus();
        fireEvent.change(field, { target: { value: "four" } });
        expect(screen.getByRole("button", { name: "Four" })).toHaveAttribute("aria-current", "location");
        fireEvent.keyDown(field, { key: "Escape", keyCode: 229 });
        fireEvent.keyDown(field, { key: "Escape", isComposing: true });
        expect(field).toHaveValue("four");
        expect(fireEvent.keyDown(field, { key: "Enter", keyCode: 229 })).toBe(true);
        fireEvent.keyDown(field, { key: "ArrowDown", ctrlKey: true });
        expect(field).toHaveFocus();
        fireEvent.keyDown(field, { key: "Escape" });
        expect(field).toHaveValue("");
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(field, { key: "ArrowDown" });
        const first = screen.getByRole("button", { name: "One" });
        expect(first).toHaveFocus();
        fireEvent.keyDown(first, { key: "End", shiftKey: true });
        expect(first).toHaveFocus();
        fireEvent.keyDown(first, { key: "End" });
        const last = screen.getByRole("button", { name: "Six" });
        expect(last).toHaveFocus();
        fireEvent.keyDown(last, { key: "Escape" });
        expect(onClose).toHaveBeenCalledOnce();
    });
});

describe("Explorer recovery (FILES-24/25)", () => {
    it.each(["retry B", "dismiss B"])("respects the newest Undo when restores finish out of order (%s)", async (outcome) => {
        const rows = ["a.md", "b.md"].map((name) => ({ name, path: "C:/notes/" + name, is_dir: false }));
        const deleted = new Set<string>();
        let finishA!: () => void, finishB!: () => void, bAttempts = 0;
        const first = new Promise<void>((resolve) => { finishA = resolve; });
        const second = new Promise<void>((resolve) => { finishB = resolve; });
        vi.mocked(ask).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
        vi.mocked(invoke).mockImplementation(async (cmd, args) => {
            if (cmd === "trash_path") {
                const { path } = args as { path: string };
                deleted.add(path);
                return path.replace("/notes/", "/notes/.trash/");
            }
            if (cmd === "restore_path") {
                const { original } = args as { original: string };
                if (original === rows[0].path) {
                    await first;
                    if (outcome === "dismiss B") throw new Error("already exists");
                } else if (++bAttempts === 1) {
                    await second;
                    throw new Error("already exists");
                }
                deleted.delete(original);
                return null;
            }
            return rows.filter((row) => !deleted.has(row.path));
        });
        const onNotify = vi.fn();
        render(<FileExplorer isOpen rootDirectory="C:/notes" currentFilePath={null}
            onClose={vi.fn()} onFileSelect={vi.fn()} onNotify={onNotify} />);
        const trash = async (name: string) => {
            const row = await screen.findByRole("button", { name });
            fireEvent.keyDown(row, { key: "Delete" });
            await waitFor(() => expect(row).not.toBeInTheDocument());
            return screen.getByRole("button", { name: "Undo" });
        };
        fireEvent.click(await trash("a.md"));
        const undoB = await trash("b.md");
        if (outcome === "dismiss B") {
            fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
            await act(async () => { finishA(); await first; });
            await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.any(String), "error"));
            expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
            return;
        }
        fireEvent.click(undoB);
        await act(async () => { finishA(); await first; });
        await screen.findByRole("button", { name: "a.md" });
        expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
        await act(async () => { finishB(); await second; });
        const retry = await screen.findByRole("button", { name: "Undo" });
        expect(screen.getByRole("status")).toHaveTextContent("b.md");
        fireEvent.click(retry);
        await screen.findByRole("button", { name: "b.md" });
        expect(bAttempts).toBe(2);
        expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("keeps Escape in the panel as Retry disappears, then focuses the recovered list", async () => {
        let finish!: () => void;
        const gate = new Promise<void>((resolve) => { finish = resolve; });
        vi.mocked(invoke).mockImplementation(async () => {
            await gate;
            return listings["C:/notes"];
        }).mockRejectedValueOnce(new Error("offline"));
        const onClose = vi.fn();
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onFileSelect={vi.fn()} onClose={onClose} />);
        const retry = await screen.findByRole("button", { name: "Try Again" });
        retry.focus();
        fireEvent.click(retry);
        expect(retry).not.toBeInTheDocument();
        expect(screen.getByRole("navigation", { name: "File explorer" })).toHaveFocus();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(onClose).toHaveBeenCalledOnce();
        await act(async () => { finish(); await gate; });
        expect(await screen.findByRole("button", { name: "sub" })).toHaveFocus();
    });
});

describe("Explorer operations across native delays (FILES-20/21/22)", () => {
    it("keeps late Trash and Restore updates in the newly opened panel", async () => {
        let deleted = false;
        let finish!: () => void;
        const gate = new Promise<void>((resolve) => { finish = resolve; });
        vi.mocked(ask).mockResolvedValueOnce(true);
        vi.mocked(invoke).mockImplementation(async (cmd) => {
            if (cmd === "trash_path") {
                await gate;
                deleted = true;
                return "C:/notes/.trash/a (2).md";
            }
            if (cmd === "restore_path") { deleted = false; return null; }
            return listings["C:/notes"].filter((entry) => !deleted || entry.is_dir);
        });
        const props = { isOpen: true, rootDirectory: "C:/notes", currentFilePath: null, onClose: vi.fn(), onFileSelect: vi.fn() };
        const { unmount } = render(<FileExplorer {...props} />);
        fireEvent.keyDown(await screen.findByRole("button", { name: "a.md" }), { key: "Delete" });
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("trash_path", { path: "C:/notes/a.md" }));
        unmount();
        render(<FileExplorer {...props} />);
        await screen.findByRole("button", { name: "a.md" });
        await act(async () => { finish(); await gate; });
        const undo = await screen.findByRole("button", { name: "Undo" });
        await waitFor(() => expect(screen.queryByRole("button", { name: "a.md" })).toBeNull());
        fireEvent.click(undo);
        expect(invoke).toHaveBeenCalledWith("restore_path", { trashed: "C:/notes/.trash/a (2).md", original: "C:/notes/a.md" });
        await screen.findByRole("button", { name: "a.md" });
        expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("returns Escape to the renamed row or creation control without committing", async () => {
        vi.mocked(invoke).mockResolvedValue(listings["C:/notes"]);
        const onClose = vi.fn();
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={onClose} onFileSelect={vi.fn()} />);
        const row = await screen.findByRole("button", { name: "a.md" });
        row.focus();
        fireEvent.keyDown(row, { key: "F2" });
        const field = screen.getByRole("textbox", { name: "New name" });
        fireEvent.change(field, { target: { value: "aborted" } });
        fireEvent.keyDown(field, { key: "Escape" });
        expect(screen.getByRole("button", { name: "a.md" })).toHaveFocus();
        expect(invoke).not.toHaveBeenCalledWith("rename_path", expect.anything());
        const add = screen.getByRole("button", { name: "New note in this folder" });
        fireEvent.click(add);
        fireEvent.keyDown(screen.getByRole("textbox", { name: "Note name" }), { key: "Escape" });
        expect(add).toHaveFocus();
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(add, { key: "Escape" });
        expect(onClose).toHaveBeenCalledOnce();
    });

    it("hides the previous folder filter during a new listing and only opens the new match", async () => {
        let finish!: () => void;
        const gate = new Promise<void>((resolve) => { finish = resolve; });
        vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
            const { directory } = args as { directory: string };
            if (directory === "/b") await gate;
            return Array.from({ length: 8 }, (_, index) => {
                const name = index === 0 ? "report.md" : `note-${index}.md`;
                return { path: directory + "/" + name, name, is_dir: false };
            });
        });
        const props = { isOpen: true, currentFilePath: null, onClose: vi.fn(), onFileSelect: vi.fn() };
        const { rerender } = render(<FileExplorer {...props} rootDirectory="/a" />);
        const options = { name: "Filter files in this folder" };
        const first = await screen.findByRole("textbox", options);
        fireEvent.change(first, { target: { value: "report" } });
        rerender(<FileExplorer {...props} rootDirectory="/b" />);
        expect(screen.queryByRole("textbox", options)).toBeNull();
        expect(screen.queryByRole("button", { name: "report.md" })).toBeNull();
        fireEvent.keyDown(first, { key: "Enter" });
        expect(props.onFileSelect).not.toHaveBeenCalled();
        await act(async () => { finish(); await gate; });
        const next = await screen.findByRole("textbox", options);
        expect(next).toHaveValue("");
        fireEvent.change(next, { target: { value: "report" } });
        fireEvent.keyDown(next, { key: "Enter" });
        expect(props.onFileSelect.mock.calls).toEqual([["/b/report.md"]]);
    });

    it("accepts a second note while the first save is pending and activates only the newer request", async () => {
        let finish!: () => void;
        const gate = new Promise<void>((resolve) => { finish = resolve; });
        const paths: string[] = [];
        vi.mocked(invoke).mockImplementation(async (cmd, args) => {
            if (cmd === "save_file") {
                const { path } = args as { path: string };
                paths.push(path);
                if (path.endsWith("/first.md")) await gate;
                return 1234;
            }
            return listings["C:/notes"];
        });
        const onFileSelect = vi.fn();
        render(<FileExplorer isOpen currentFilePath="C:/notes/a.md" onClose={vi.fn()} onFileSelect={onFileSelect} />);
        await screen.findByRole("button", { name: "a.md" });
        const add = screen.getByRole("button", { name: "New note in this folder" });
        const enterName = (value: string) => {
            fireEvent.click(add);
            const input = screen.getByRole("textbox", { name: "Note name" });
            expect(input).toHaveFocus();
            fireEvent.change(input, { target: { value } });
            fireEvent.keyDown(input, { key: "Enter" });
            return input;
        };
        const first = enterName("first");
        expect(first).toHaveAttribute("readonly");
        fireEvent.blur(first);
        enterName("second");
        await waitFor(() => expect(onFileSelect).toHaveBeenCalledWith("C:/notes/second.md"));
        await act(async () => { finish(); await gate; });
        expect(paths).toEqual(["C:/notes/first.md", "C:/notes/second.md"]);
        expect(onFileSelect.mock.calls).toEqual([["C:/notes/second.md"]]);
        expect(screen.queryByRole("textbox", { name: "Note name" })).toBeNull();
    });
});
