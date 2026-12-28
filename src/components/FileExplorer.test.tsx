import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, cleanup, waitFor, screen, fireEvent } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { isPathWithin } from "../utils/documentPaths";
import { FileExplorer, validEntryName } from "./FileExplorer";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));
const platform = vi.hoisted(() => ({ IS_MOBILE: false }));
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

it("does not expose the system document cache while waiting for the mobile notes root", async () => {
    platform.IS_MOBILE = true;
    vi.mocked(invoke).mockResolvedValue([]);
    const props = { isOpen: true, currentFilePath: "/data/cache/open/2/doc.md", onFileSelect: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<FileExplorer {...props} />);
    expect(screen.getByRole("button", { name: "New note in this folder" })).toBeDisabled();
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
    it.each(["file click", "tab switch"])("keeps the newer selection when creation on blur finishes after a %s", async (action) => {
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
        else rerender(<FileExplorer {...props} currentFilePath="C:/notes/other.md" />);
        await act(async () => { finish(1234); await gate; });
        await waitFor(() => expect(screen.queryByRole("textbox", { name: "Note name" })).toBeNull());
        expect(onFileSelect.mock.calls).toEqual(action === "file click" ? [["C:/notes/a.md"]] : []);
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
