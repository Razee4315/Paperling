import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { GlobalSearch } from "./GlobalSearch";
import { readTextFile, saveTextFile, type SaveOptions } from "../utils/fileIO";
import { isMac } from "../config/keybindings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/fileIO", () => ({ readTextFile: vi.fn(), saveTextFile: vi.fn() }));

const disk: Record<string, string> = {};
function writeDisk(path: string, content: string, options?: SaveOptions): number {
    disk[path] = content;
    options?.onSavedRevision?.(content + "-r");
    return 1;
}
const onClose = vi.fn();
const onNotify = vi.fn();
Element.prototype.scrollIntoView = vi.fn(); // jsdom has none
beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(disk)) delete disk[key];
    vi.mocked(readTextFile).mockImplementation(async (path) => ({ content: disk[path], revision: disk[path] + '-r' }) as never);
    vi.mocked(saveTextFile).mockImplementation(async (...args) => writeDisk(...args));
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd === "validate_search_paths") return (args as { paths: string[] }).paths;
        const { query } = args as { query: string };
        return Object.keys(disk).filter((path) => disk[path].includes(query))
            .map((path) => ({ path, name: path, revision: disk[path] + "-r", matches: [{ line: 1, text: disk[path] }] }));
    });
});
afterEach(cleanup);

const search = async (query: string, replacement: string) => {
    render(<GlobalSearch isOpen directory="/n" onClose={onClose} onOpenResult={vi.fn()} onNotify={onNotify} />);
    fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: query } });
    const field = await screen.findByRole("textbox", { name: "Replace across files" });
    fireEvent.change(field, { target: { value: replacement } });
    return field;
};

describe("replace in folder", () => {
    it("focuses the Close button when no search folder is available", async () => {
        render(<GlobalSearch isOpen directory={null} onClose={onClose} onOpenResult={vi.fn()} />);
        await waitFor(() => expect(screen.getByRole("dialog").querySelector("button:not(:disabled)")).toHaveFocus());
    });

    it("searches and replaces the query as typed, spaces included (GS-07)", async () => {
        disk["a.md"] = "* one **bold**";
        await search("* ", "- ");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(disk["a.md"]).toBe("- one **bold**"));
        expect(saveTextFile).toHaveBeenCalledWith("a.md", "- one **bold**",
            expect.objectContaining({ expectedRevision: "* one **bold**-r", isCurrent: expect.any(Function) }));
    });

    it("does not confirm itself while Enter is held down", async () => {
        disk["a.md"] = "cat";
        const field = await search("cat", "dog");
        fireEvent.keyDown(field, { key: "Enter" });
        fireEvent.keyDown(field, { key: "Enter", repeat: true });
        expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it.each(["Escape", "Back"])("stops on %s, stays open, and can undo what was done (GS-08)", async (method) => {
        for (let i = 0; i < 40; i++) disk[`${i}.md`] = "cat";
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(saveTextFile).mockImplementation(async (...args) => { await gate; return writeDisk(...args); });
        await search("cat", "dog");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(saveTextFile).toHaveBeenCalled());
        if (method === "Escape") fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        else fireEvent(window, new CustomEvent("paperling:search-back", { cancelable: true }));
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
        release();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        const done = Object.values(disk).filter((text) => text === "dog").length;
        expect(done).toBeGreaterThan(0);
        expect(done).toBeLessThan(40);
        await waitFor(() => expect(undo).toBeEnabled());
        if (method === "Escape") {
            fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape", repeat: true });
            fireEvent.keyDown(undo, { key: "Escape", repeat: true });
            expect(onClose).not.toHaveBeenCalled();
        }
        fireEvent.click(undo);
        await waitFor(() => expect(Object.values(disk).every((text) => text === "cat")).toBe(true));
    });

    it("can be stopped while undoing, and keeps the rest to undo (GS-10)", async () => {
        Object.assign(disk, { "a.md": "cat", "b.md": "cat", "c.md": "cat" });
        await search("cat", "dog");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        await waitFor(() => expect(undo).toBeEnabled());
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(saveTextFile).mockImplementation(async (...args) => { await gate; return writeDisk(...args); });
        fireEvent.click(undo);
        await waitFor(() => expect(saveTextFile).toHaveBeenCalledTimes(4));
        fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
        release();
        await waitFor(() => expect(screen.getByRole("button", { name: "Undo replace" })).toBeEnabled());
        expect(Object.values(disk).filter((text) => text === "cat")).toHaveLength(1);
    });

    it("undoes the rest when one file can't be restored, and offers that one again (GS-09)", async () => {
        Object.assign(disk, { "a.md": "cat", "b.md": "cat", "c.md": "cat" });
        await search("cat", "dog");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        await waitFor(() => expect(undo).toBeEnabled());
        vi.mocked(readTextFile).mockImplementation(async (path) => {
            if (path === "a.md") throw new Error("locked");
            return { content: disk[path], revision: disk[path] + '-r' } as never;
        });
        fireEvent.click(undo);
        await waitFor(() => expect(disk).toEqual({ "a.md": "dog", "b.md": "cat", "c.md": "cat" }));
        expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("locked"), "error");
        expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("Undid the replace in 2 files"), "error");
        expect(await screen.findByRole("button", { name: "Undo replace" })).toBeInTheDocument();
    });

    it("rechecks path safety at confirmation and writes no files after a link swap", async () => {
        Object.assign(disk, { "/n/a.md": "cat", "/n/b.md": "cat" });
        const field = await search("cat", "dog");
        fireEvent.keyDown(field, { key: "Enter" });
        vi.mocked(invoke).mockResolvedValueOnce(["/n/b.md"]);
        fireEvent.keyDown(field, { key: "Enter" });
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("a.md"), "error"));
        expect(readTextFile).not.toHaveBeenCalled();
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it("rejects a changed target before replacing any member of a batch", async () => {
        Object.assign(disk, { "a.md": "cat", "b.md": "cat" });
        const field = await search("cat", "dog");
        disk["b.md"] += " changed";
        fireEvent.keyDown(field, { key: "Enter" });
        fireEvent.keyDown(field, { key: "Enter" });
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("b.md"), "error"));
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it("will not write a disk replacement without a revision", async () => {
        disk["a.md"] = "cat";
        const field = await search("cat", "dog");
        vi.mocked(readTextFile).mockResolvedValueOnce({ content: "cat" });
        fireEvent.keyDown(field, { key: "Enter" });
        fireEvent.keyDown(field, { key: "Enter" });
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.any(String), "error"));
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it("compares live tab snapshots, including edits after confirmation", async () => {
        disk["a.md"] = "cat";
        let buffer = "cat cat";
        const setOpenBuffer = vi.fn();
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            onNotify={onNotify} getOpenBuffer={() => buffer} setOpenBuffer={setOpenBuffer} />);
        expect(await screen.findByText("2 matches in 1 file")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        buffer += "!";
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.any(String), "error"));
        expect(saveTextFile).not.toHaveBeenCalled();
        expect(setOpenBuffer).not.toHaveBeenCalled();
    });

    it("restores only unchanged, still closed files under the current revision guard", async () => {
        Object.assign(disk, { "a.md": "cat", "b.md": "cat" });
        let open = false;
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            onNotify={onNotify} getOpenBuffer={(path) => open && path === "a.md" ? "user draft" : null} />);
        fireEvent.change(await screen.findByRole("textbox", { name: "Replace across files" }), { target: { value: "dog" } });
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        open = true;
        fireEvent.click(undo);
        await waitFor(() => expect(saveTextFile).toHaveBeenCalledWith("b.md", "cat",
            expect.objectContaining({ expectedRevision: "dog-r", isCurrent: expect.any(Function) })));
        expect(disk["a.md"]).toBe("dog");
        // Keep the skipped target when a later edit or temporary lock
        // blocks Undo. A retry after closing that tab can restore it.
        await waitFor(() => expect(screen.getByRole("button", { name: "Undo replace" })).toBeEnabled());
        open = false;
        fireEvent.click(screen.getByRole("button", { name: "Undo replace" }));
        await waitFor(() => expect(disk["a.md"]).toBe("cat"));
        expect(saveTextFile).toHaveBeenCalledTimes(4);
    });

    it("undoes a disk replacement in the now-open matching buffer after inspecting it", async () => {
        const path = "/n/a.md";
        disk[path] = "cat";
        let buffer: string | null = null;
        const apply = vi.fn((_target: string, text: string) => { buffer = text; return true; });
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose}
            onOpenResult={() => { buffer = disk[path]; }} getOpenBuffer={() => buffer}
            setOpenBuffer={apply} onNotify={onNotify} />);
        fireEvent.change(await screen.findByRole("textbox", { name: "Replace across files" }), { target: { value: "dog" } });
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await screen.findByRole("button", { name: "Undo replace" });
        fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "dog" } });
        fireEvent.click(await screen.findByRole("button", { name: /Open .*a.md at line 1/ }));
        fireEvent.click(screen.getByRole("button", { name: "Back to search results" }));
        fireEvent.click(screen.getByRole("button", { name: "Undo replace" }));
        await waitFor(() => expect(apply).toHaveBeenCalledWith(path, "cat"));
        expect(buffer).toBe("cat");
        expect(disk[path]).toBe("dog");
        expect(saveTextFile).toHaveBeenCalledTimes(1);
        expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("unsaved"), "success");
    });

    it("retains Undo until the original search path can be validated again", async () => {
        disk["/n/a.md"] = "cat";
        await search("cat", "dog");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        vi.mocked(invoke).mockResolvedValueOnce([]);
        fireEvent.click(undo);
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("left as is"), "info"));
        expect(invoke).toHaveBeenCalledWith("validate_search_paths", {
            directory: "/n", paths: ["/n/a.md"], forUndo: true,
        });
        expect(disk["/n/a.md"]).toBe("dog");
        fireEvent.click(screen.getByRole("button", { name: "Undo replace" }));
        await waitFor(() => expect(disk["/n/a.md"]).toBe("cat"));
    });

    it("offers and undoes a draft-only hit without touching disk", async () => {
        const path = "/n/sub/draft.md";
        disk[path] = "nothing here";
        let buffer = "title\ncat cat";
        const setOpenBuffer = vi.fn((target: string, text: string) => {
            if (target !== path) return false;
            buffer = text;
            return true;
        });
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            getDirtyPaths={() => [path]} getOpenBuffer={(target) => target === path ? buffer : null}
            setOpenBuffer={setOpenBuffer} />);
        expect(await screen.findByText("2 matches in 1 file")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /Open sub\/draft.md at line 2/ })).toBeInTheDocument();
        fireEvent.change(screen.getByRole("textbox", { name: "Replace across files" }), { target: { value: "dog" } });
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        expect(buffer).toBe("title\ndog dog");
        fireEvent.click(undo);
        await waitFor(() => expect(buffer).toBe("title\ncat cat"));
        expect(setOpenBuffer).toHaveBeenCalledTimes(2);
        expect(readTextFile).not.toHaveBeenCalled();
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it("samples new drafts when IPC returns and again after editing outside the panel", async () => {
        let resolve!: (value: unknown) => void;
        vi.mocked(invoke).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
        const first = "/n/a.md";
        const second = "/n/b.md";
        const props = {
            isOpen: true, initialQuery: "cat", onClose, onOpenResult: vi.fn(),
            getOpenBuffer: (path: string) => path === first || path === second ? "cat" : null,
        };
        const { rerender } = render(<GlobalSearch {...props} directory="/n" getDirtyPaths={() => []} />);
        await waitFor(() => expect(invoke).toHaveBeenCalled());
        rerender(<GlobalSearch {...props} directory="/n" getDirtyPaths={() => [first]} />);
        await act(async () => resolve([]));
        fireEvent.click(await screen.findByRole("button", { name: /Open a.md at line 1/ }));
        rerender(<GlobalSearch {...props} directory="/n/sub" getDirtyPaths={() => [first, second]} />);
        fireEvent.keyDown(window, { key: "f", ctrlKey: !isMac, metaKey: isMac, shiftKey: true });
        expect(await screen.findByText("2 matches in 2 files")).toBeInTheDocument();
        expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "search_files")).toHaveLength(2);
        expect(invoke).toHaveBeenLastCalledWith("validate_search_paths", { directory: "/n", paths: [first, second] });
    });

    it("refreshes when a newly saved, clean note gains a hit while browsing", async () => {
        Object.assign(disk, { "/n/a.md": "cat", "/n/b.md": "nothing here" });
        render(<GlobalSearch isOpen directory="/n" initialQuery="cat" onClose={onClose}
            getDirtyPaths={() => []} onOpenResult={vi.fn()} getOpenBuffer={(path) => disk[path]} />);
        fireEvent.click(await screen.findByRole("button", { name: /Open .*a.md at line 1/ }));
        disk["/n/b.md"] = "cat";
        fireEvent.click(screen.getByRole("button", { name: "Back to search results" }));
        expect(await screen.findByText("2 matches in 2 files")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /Open .*b.md at line 1/ })).toBeInTheDocument();
    });

    it("drops an outstanding result when the query is cleared", async () => {
        let resolve!: (value: unknown) => void;
        vi.mocked(invoke).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
        const getDirtyPaths = vi.fn(() => ["/n/draft.md"]);
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            getDirtyPaths={getDirtyPaths} getOpenBuffer={() => "cat"} />);
        await waitFor(() => expect(invoke).toHaveBeenCalled());
        expect(getDirtyPaths).toHaveBeenCalledOnce(); // opening snapshot only
        getDirtyPaths.mockClear();
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
        expect(invoke).toHaveBeenLastCalledWith("search_files", expect.objectContaining({ directory: "/n", query: "" }));
        await act(async () => resolve([{ name: "stale", path: "stale", matches: [{ line: 1, text: "cat" }] }]));
        expect(getDirtyPaths).not.toHaveBeenCalled();
        expect(screen.queryByText("stale")).toBeNull();
        expect(screen.queryByRole("textbox", { name: "Replace across files" })).toBeNull();
    });

    it("reveals the note, keeps the search scope and returns by shortcut", async () => {
        Object.assign(disk, { "a.md": "cat", "b.md": "cat" });
        const onOpenResult = vi.fn();
        const props = { isOpen: true, initialQuery: "cat", onClose, onOpenResult };
        const { rerender } = render(<GlobalSearch {...props} directory="/n" />);
        fireEvent.click(await screen.findByRole("button", { name: /Open a.md at line 1/ }));
        expect(screen.queryByRole("dialog")).toBeNull();
        rerender(<GlobalSearch {...props} directory="/n/sub" />);
        fireEvent.click(screen.getByRole("button", { name: "Next match" }));
        expect(onOpenResult).toHaveBeenLastCalledWith("b.md", 1);
        fireEvent.keyDown(window, { key: "f", ctrlKey: !isMac, metaKey: isMac, shiftKey: true });
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        expect(screen.getByText("/n")).toBeInTheDocument();
        const current = await screen.findByRole("button", { name: /Open b.md at line 1/ });
        expect(current).toHaveAttribute("aria-current", "true");
        expect(invoke).toHaveBeenCalledTimes(2);
        expect(invoke).toHaveBeenLastCalledWith("search_files", expect.objectContaining({ directory: "/n" }));
    });
});

it("reports full occurrence counts and flags limited snippets independently", async () => {
    vi.mocked(invoke).mockResolvedValueOnce([{
        path: "/n/a.md", name: "a.md", matches: [{ line: 1, text: "cat" }],
        match_count: 123, truncated: true, revision: "snapshot",
    }]);
    render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()} />);
    expect(await screen.findByText("123 matches in 1 file")).toBeInTheDocument();
    expect(screen.getByText("123 …")).toBeInTheDocument();
});

describe("search coverage and cancellation (GS-19)", () => {
    it.each([true, false])("discloses partial results, even without matches (hit=%s)", async (hit) => {
        const file = { path: "/n/a.md", name: "a.md", matches: [{ line: 1, text: "cat" }], revision: "a" };
        vi.mocked(invoke).mockResolvedValueOnce({ files: hit ? [file] : [], partial: true });
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()} />);
        expect(await screen.findByText(/Results may be incomplete/)).toHaveAttribute("role", "status");
        expect(invoke).toHaveBeenCalledWith("search_files", expect.objectContaining({ includeCoverage: true }));
        expect(screen.queryByText("No matches.")).not.toBeInTheDocument();
        expect(!!screen.queryByText("a.md")).toBe(hit);
        fireEvent.change(screen.getByRole("textbox", { name: "Search in files" }), { target: { value: "new" } });
        expect(screen.queryByText(/Results may be incomplete/)).toBeNull();
    });

    it("cancels a live walk at close and ignores its late result", async () => {
        let finish!: (value: unknown) => void;
        vi.mocked(invoke).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        const getDirtyPaths = vi.fn(() => ["/n/late.md"]);
        const view = render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose}
            onOpenResult={vi.fn()} getDirtyPaths={getDirtyPaths} />);
        await waitFor(() => expect(invoke).toHaveBeenCalledOnce());
        expect(getDirtyPaths).toHaveBeenCalledOnce(); // opening snapshot only
        getDirtyPaths.mockClear();
        fireEvent.click(screen.getByRole("button", { name: "Close search" }));
        expect(onClose).toHaveBeenCalledOnce();
        expect(invoke).toHaveBeenLastCalledWith("search_files", expect.objectContaining({ query: "" }));
        await act(async () => finish({ files: [], partial: true }));
        expect(getDirtyPaths).not.toHaveBeenCalled();
        expect(screen.queryByText(/Results may be incomplete/)).toBeNull();
        view.unmount();
        expect(invoke).toHaveBeenCalledTimes(2);
    });

    it("validates newly dirty notes added while an earlier validation was pending", async () => {
        const first = "/n/a.md";
        const next = "/n/sub/b.md";
        const paths = [first];
        let finish!: (value: string[]) => void;
        vi.mocked(invoke).mockResolvedValueOnce({ files: [], partial: false })
            .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        const read = vi.fn(() => "cat");
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            getDirtyPaths={() => [...paths]} getOpenBuffer={read} />);
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("validate_search_paths", { directory: "/n", paths: [first] }));
        paths.push(next, "/n/.private.md");
        expect(read).not.toHaveBeenCalled();
        await act(async () => finish([first]));
        expect(await screen.findByText("2 matches in 2 files")).toBeInTheDocument();
        expect(invoke).toHaveBeenLastCalledWith("validate_search_paths", { directory: "/n", paths: [next] });
        expect(read.mock.calls).toEqual([[first], [next]]);
    });
});

const confirmReplacement = async (replacement = "dog") => {
    fireEvent.change(await screen.findByRole("textbox", { name: "Replace across files" }), { target: { value: replacement } });
    fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
};

describe("replacement ownership and cancellation (GS-20)", () => {
    it.each([true, false])("checks every owner again after another file's slow read (initially open=%s)", async (open) => {
        const a = "/n/a.md";
        const b = "/n/b.md";
        disk[a] = disk[b] = "cat";
        let draft: string | null = open ? "cat" : null;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(readTextFile).mockImplementation(async (path) => {
            if (path === b) await gate;
            return { content: disk[path], revision: "cat-r" } as never;
        });
        const edit = vi.fn(() => true);
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            onNotify={onNotify} getOpenBuffer={(path) => path === a ? draft : null} setOpenBuffer={edit} />);
        await confirmReplacement();
        await waitFor(() => expect(readTextFile).toHaveBeenCalledWith(b));
        draft = "changed while reading";
        release();
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("a.md"), "error"));
        expect(edit).not.toHaveBeenCalled();
        expect(saveTextFile).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull();
    });

    it("stops on a folder change and keeps the original directory and successful writes for Undo", async () => {
        for (let i = 0; i < 24; i++) disk[`/n/${i}.md`] = "cat";
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(saveTextFile).mockImplementation(async (...args) => {
            await gate;
            return writeDisk(...args);
        });
        const props = { isOpen: true, initialQuery: "cat", onClose, onOpenResult: vi.fn(), onNotify };
        const { rerender } = render(<GlobalSearch {...props} directory="/n" />);
        await confirmReplacement();
        await waitFor(() => expect(saveTextFile).toHaveBeenCalled());
        const submitted = vi.mocked(saveTextFile).mock.calls.length;
        const guard = vi.mocked(saveTextFile).mock.calls[0][2]!.isCurrent!;
        expect(guard()).toBe(true);
        rerender(<GlobalSearch {...props} directory="/other" />);
        expect(guard()).toBe(false);
        release();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        expect(screen.getByText("/n")).toBeInTheDocument();
        expect(saveTextFile).toHaveBeenCalledTimes(submitted);
        expect(submitted).toBeLessThan(24);
        expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("Stopped after"), "info");
        fireEvent.click(undo);
        await waitFor(() => expect(Object.values(disk).every((value) => value === "cat")).toBe(true));
        expect(invoke).toHaveBeenCalledWith("validate_search_paths", expect.objectContaining({
            directory: "/n", forUndo: true,
        }));
    });

    it.each(["dog", "cat"])("yields to Back during all-open replace or undo (stop at %s)", async (stopOn) => {
        const buffers: Record<string, string> = {};
        for (let i = 0; i < 32; i++) {
            const path = `/n/${i}.md`;
            buffers[path] = disk[path] = "cat";
        }
        let sent = false;
        const edit = (path: string, content: string) => {
            buffers[path] = content;
            if (!sent && content === stopOn) {
                sent = true;
                window.setTimeout(() => {
                    window.dispatchEvent(new CustomEvent("paperling:search-back", { cancelable: true }));
                }, 0);
            }
            return true;
        };
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            getOpenBuffer={(path) => buffers[path]} setOpenBuffer={edit} />);
        await confirmReplacement();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        if (stopOn === "cat") {
            expect(Object.values(buffers).every((value) => value === "dog")).toBe(true);
            fireEvent.click(undo);
            await waitFor(() => expect(screen.getByRole("button", { name: "Undo replace" })).toBeEnabled());
        }
        const changed = Object.values(buffers).filter((value) => value === "dog").length;
        expect(changed).toBeGreaterThan(0);
        expect(changed).toBeLessThan(32);
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Undo replace" }));
        await waitFor(() => expect(Object.values(buffers).every((value) => value === "cat")).toBe(true));
        expect(saveTextFile).not.toHaveBeenCalled();
    });
});

describe("case normalization (GS-18)", () => {
    it.each([
        ["cat", "CAT", "CAT CAT CAT"],
        ["CAT", "CAT", "CAT CAT CAT"],
        ["cat", "cat", "cat cat cat"],
    ])("normalizes %s to %s and counts only real edits", async (query, replacement, expected) => {
        disk["a.md"] = "cat Cat CAT";
        disk["b.md"] = replacement;
        await search(query, replacement);
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith("Replaced 2 matches in 1 file", "success"));
        expect(disk["a.md"]).toBe(expected);
        expect(disk["b.md"]).toBe(replacement);
        expect(saveTextFile).toHaveBeenCalledOnce();
    });

    it("writes nothing if every spelling already matches", async () => {
        disk["a.md"] = "cat cat";
        await search("cat", "cat");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith("Replacement equals the search", "info"));
        expect(saveTextFile).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull();
    });
});

describe("live search across a native walk (GS-21)", () => {
    it("keeps a draft saved during the walk and one edited and saved entirely during it", async () => {
        let finish!: (value: unknown) => void;
        vi.mocked(invoke).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        const first = "/n/first.md";
        const second = "/n/second.md";
        const dirty = [first];
        const open = [second];
        const buffers: Record<string, string> = { [first]: "cat", [second]: "dog" };
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            getDirtyPaths={() => dirty} getOpenPaths={() => open} getOpenBuffer={(path) => buffers[path]} />);
        await waitFor(() => expect(invoke).toHaveBeenCalledOnce());
        dirty.pop();
        buffers[second] = "cat cat";
        await act(async () => finish({ files: [], partial: false }));
        expect(await screen.findByText("3 matches in 2 files")).toBeInTheDocument();
        expect(invoke).toHaveBeenLastCalledWith("validate_search_paths", { directory: "/n", paths: [second, first] });
    });
});

describe("Undo owns a committed revision and a single panel (GS-22)", () => {
    it.each([true, false])("skips a differently encoded version of identical text (open=%s)", async (open) => {
        const path = "/n/encoding.md";
        disk[path] = "cat";
        let buffer: string | null = null;
        const setOpenBuffer = vi.fn(() => true);
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            onNotify={onNotify} getOpenBuffer={() => buffer} setOpenBuffer={setOpenBuffer} />);
        await confirmReplacement();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        if (open) buffer = "dog";
        vi.mocked(readTextFile).mockResolvedValueOnce({ content: "dog", revision: "same-text-new-bom" });
        fireEvent.click(undo);
        await waitFor(() => expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("left as is"), "info"));
        expect(saveTextFile).toHaveBeenCalledOnce();
        expect(setOpenBuffer).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Undo replace" })).toBeEnabled();
        expect(disk[path]).toBe("dog");
    });

    it("does not authorize Undo using a later read when the write has no receipt", async () => {
        disk["/n/a.md"] = "cat";
        vi.mocked(saveTextFile).mockImplementationOnce(async (path, text) => writeDisk(path, text));
        await search("cat", "dog");
        await confirmReplacement();
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("Undo failed"), "error"));
        expect(disk["/n/a.md"]).toBe("dog");
        expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull();
    });

    it("reports a failed in-flight restore even after the user stops the remainder", async () => {
        Object.assign(disk, { "/n/a.md": "cat", "/n/b.md": "cat" });
        await search("cat", "dog");
        await confirmReplacement();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        let reject!: (reason: Error) => void;
        vi.mocked(saveTextFile).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
        fireEvent.click(undo);
        await waitFor(() => expect(saveTextFile).toHaveBeenCalledTimes(3));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await act(async () => reject(new Error("storage unavailable")));
        await waitFor(() => expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("storage unavailable"), "error"));
        expect(screen.getByText("Replaced in 2 files.")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Undo replace" })).toBeEnabled();
    });

    it("uses and identifies the original folder even if the next search has a new root", async () => {
        const path = "/n/a.md";
        disk[path] = "cat";
        const props = { isOpen: true, initialQuery: "cat", onClose, onOpenResult: vi.fn(), onNotify };
        const { rerender } = render(<GlobalSearch {...props} directory="/n" />);
        await confirmReplacement();
        await screen.findByRole("button", { name: "Undo replace" });
        rerender(<GlobalSearch {...props} directory="/other" />);
        expect(screen.getByText("/other")).toBeInTheDocument();
        const undo = screen.getByRole("button", { name: "Undo replace" });
        expect(undo).toHaveAccessibleDescription(/Replaced in 1 file.*\/n/);
        fireEvent.click(undo);
        await waitFor(() => expect(disk[path]).toBe("cat"));
        expect(invoke).toHaveBeenCalledWith("validate_search_paths", { directory: "/n", paths: [path], forUndo: true });
    });

    it("ignores the late completion of a batch after the owner closes and reopens the panel", async () => {
        disk["/n/a.md"] = "cat";
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(saveTextFile).mockImplementationOnce(async (...args) => {
            await gate;
            return writeDisk(...args);
        });
        const props = { initialQuery: "cat", directory: "/n", onClose, onOpenResult: vi.fn(), onNotify };
        const { rerender } = render(<GlobalSearch {...props} isOpen />);
        await confirmReplacement();
        await waitFor(() => expect(saveTextFile).toHaveBeenCalledOnce());
        rerender(<GlobalSearch {...props} isOpen={false} />);
        rerender(<GlobalSearch {...props} isOpen directory="/other" />);
        expect(vi.mocked(saveTextFile).mock.calls[0][2]?.isCurrent?.()).toBe(false);
        await act(async () => release());
        await screen.findByText("No matches.");
        expect(onNotify).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull();
        expect(screen.getByText("/other")).toBeInTheDocument();
    });
});
