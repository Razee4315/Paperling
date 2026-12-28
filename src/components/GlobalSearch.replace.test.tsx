import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { GlobalSearch } from "./GlobalSearch";
import { isDocumentPath } from "../utils/documentPaths";
import { searchBuffer, SEARCH_MAX_RESULTS } from "../utils/folderSearch";
import { readTextFile, saveTextFile, type SaveOptions } from "../utils/fileIO";
import { isMac } from "../config/keybindings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/fileIO", () => ({ readTextFile: vi.fn(), saveTextFile: vi.fn() }));

const disk: Record<string, string> = {};
function writeDisk(path: string, content: string, options?: SaveOptions, receipt = true): number {
    if (options?.expectedRevision !== disk[path] + "-r") throw new Error("File changed since search");
    disk[path] = content;
    if (receipt) options?.onSavedRevision?.(content + "-r");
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
        // POSIX fixture paths. Tests model native link refusals and
        // incomplete walks separately with per-call responses.
        const { directory } = args as { directory: string };
        const prefix = directory.replace(/\/+$/, "") + "/";
        const eligible = (path: string) => typeof disk[path] === "string" && path.startsWith(prefix)
            && isDocumentPath(path) && path.slice(prefix.length).split("/").every((part) =>
                part && !part.startsWith(".") && part !== "node_modules" && part !== "target");
        if (cmd === "validate_search_paths") return (args as { paths: string[] }).paths.filter(eligible);
        if (cmd !== "search_files") throw new Error("Unexpected command " + cmd);
        const { query, caseSensitive, wholeWord, includeCoverage } = args as {
            query: string; caseSensitive: boolean; wholeWord: boolean; includeCoverage: boolean;
        };
        const files = Object.keys(disk).filter(eligible).flatMap((path) => {
            const hits = searchBuffer(disk[path], query, caseSensitive, wholeWord);
            return hits.match_count ? [{ path, name: path.slice(prefix.length), revision: disk[path] + "-r", ...hits }] : [];
        }).slice(0, SEARCH_MAX_RESULTS);
        return includeCoverage ? { files, partial: false } : files;
    });
});
afterEach(cleanup);

type BufferProps = Pick<ComponentProps<typeof GlobalSearch>, "getOpenBuffer" | "getOpenBufferOwner" | "setOpenBuffer" | "getDirtyPaths">;
const search = async (query: string, replacement: string, buffers: BufferProps = {}) => {
    render(<GlobalSearch isOpen directory="/n" onClose={onClose} onOpenResult={vi.fn()} onNotify={onNotify} {...buffers} />);
    // Advance only the first query's timeout. Restore real timers before
    // the IPC promise settles so batching, Cancel, refresh and Undo still
    // use the browser event loop. Date and performance stay on real time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: query } });
        act(() => { vi.advanceTimersByTime(199); });
        expect(invoke).not.toHaveBeenCalled();
        act(() => { vi.advanceTimersByTime(1); });
        expect(invoke).toHaveBeenCalledWith("search_files", expect.objectContaining({ directory: "/n", query }));
    } finally {
        vi.useRealTimers();
    }
    const field = await screen.findByRole("textbox", { name: "Replace across files" });
    fireEvent.change(field, { target: { value: replacement } });
    return field;
};

describe("replace in folder", () => {
    it("keeps the line and position separate from ellipsized names in compact search", async () => {
        const path = "/n/" + "long-name-".repeat(8) + ".md";
        disk[path] = "cat";
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()} />);
        fireEvent.click(await screen.findByRole("button", { name: /Open .*long-name-.* at line 1/ }));
        const status = screen.getByRole("status");
        expect(status).toHaveAttribute("title", path);
        expect(status).toHaveTextContent(".md:1 (1/1)");
        expect(screen.getByText(":1 (1/1)")).toHaveClass("shrink-0");
        expect(screen.getByRole("button", { name: "Back to search results" })).toHaveFocus();
    });

    it("focuses the Close button when no search folder is available", async () => {
        render(<GlobalSearch isOpen directory={null} onClose={onClose} onOpenResult={vi.fn()} />);
        await waitFor(() => expect(screen.getByRole("dialog").querySelector("button:not(:disabled)")).toHaveFocus());
    });

    it("searches and replaces the query as typed, spaces included (GS-07)", async () => {
        disk["/n/a.md"] = "* one **bold**";
        await search("* ", "- ");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(disk["/n/a.md"]).toBe("- one **bold**"));
        expect(saveTextFile).toHaveBeenCalledWith("/n/a.md", "- one **bold**",
            expect.objectContaining({ expectedRevision: "* one **bold**-r", isCurrent: expect.any(Function) }));
    });

    it("does not confirm itself while Enter is held down", async () => {
        disk["/n/a.md"] = "cat";
        const field = await search("cat", "dog");
        fireEvent.keyDown(field, { key: "Enter" });
        fireEvent.keyDown(field, { key: "Enter", repeat: true });
        expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it.each(["Back", "Escape", "Escape from body", "Cancel", "Backdrop"])("dismisses only the replacement question with %s and preserves the last Undo", async (method) => {
        const path = "/n/a.md";
        disk[path] = "cat";
        await search("cat", "dog");
        const replace = () => screen.getByRole("button", { name: "Replace all in files…" });
        fireEvent.click(replace());
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await screen.findByRole("button", { name: "Undo replace" });
        fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "dog" } });
        fireEvent.change(await screen.findByRole("textbox", { name: "Replace across files" }), { target: { value: "fox" } });
        fireEvent.click(replace());
        const confirm = screen.getByRole("button", { name: "Confirm" });
        confirm.focus();
        if (method === "Back") {
            expect(fireEvent(window, new Event("paperling:search-back", { cancelable: true }))).toBe(false);
        } else if (method === "Escape") fireEvent.keyDown(confirm, { key: "Escape" });
        else if (method === "Escape from body") {
            confirm.blur();
            expect(document.activeElement).toBe(document.body);
            fireEvent.keyDown(document.body, { key: "Escape" });
    } else if (method === "Backdrop") {
      expect(fireEvent.mouseDown(screen.getByRole("dialog").parentElement!)).toBe(false);
    } else fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onClose).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
        expect(replace()).toHaveFocus();
        expect(disk[path]).toBe("dog");
        fireEvent.click(screen.getByRole("button", { name: "Undo replace" }));
        await waitFor(() => expect(disk[path]).toBe("cat"));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull());
        expect(saveTextFile).toHaveBeenCalledTimes(2);
        fireEvent(window, new Event("paperling:search-back", { cancelable: true }));
        expect(onClose).toHaveBeenCalledOnce();
    });

    it.each(["Escape", "Back"])("stops on %s, stays open, and can undo what was done (GS-08)", async (method) => {
        for (let i = 0; i < 40; i++) disk[`/n/${i}.md`] = "cat";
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
        Object.assign(disk, { "/n/a.md": "cat", "/n/b.md": "cat", "/n/c.md": "cat" });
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
        expect(onNotify).toHaveBeenLastCalledWith("Stopped after 1 file.", "info");
        const resume = screen.getByRole("button", { name: "Undo replace" });
        expect(resume).toHaveAccessibleDescription("Undo available for 2 files.");
        fireEvent.click(resume);
        await waitFor(() => expect(onNotify).toHaveBeenLastCalledWith("Undid the replace in 2 files", "success"));
        expect(Object.values(disk)).toEqual(["cat", "cat", "cat"]);
    });

    it("undoes the rest when one file can't be restored, and offers that one again (GS-09)", async () => {
        Object.assign(disk, { "/n/a.md": "cat", "/n/b.md": "cat", "/n/c.md": "cat" });
        await search("cat", "dog");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        await waitFor(() => expect(undo).toBeEnabled());
        vi.mocked(readTextFile).mockImplementation(async (path) => {
            if (path === "/n/a.md") throw new Error("locked");
            return { content: disk[path], revision: disk[path] + '-r' } as never;
        });
        fireEvent.click(undo);
        await waitFor(() => expect(disk).toEqual({ "/n/a.md": "dog", "/n/b.md": "cat", "/n/c.md": "cat" }));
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
        Object.assign(disk, { "/n/a.md": "cat", "/n/b.md": "cat" });
        const field = await search("cat", "dog");
        disk["/n/b.md"] += " changed";
        fireEvent.keyDown(field, { key: "Enter" });
        fireEvent.keyDown(field, { key: "Enter" });
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("b.md"), "error"));
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it.each([true, false])("rejects a missing read revision before any sibling write (search revision=%s)", async (hasSnapshot) => {
        const a = "/n/a.md";
        const b = "/n/b.md";
        disk[a] = disk[b] = "cat";
        if (!hasSnapshot) {
            // Equality alone would accept two absent revisions. The second
            // target is valid, so a check only at dispatch would be too late.
            const row = { matches: [{ line: 1, text: "cat" }], match_count: 1 };
            vi.mocked(invoke).mockResolvedValueOnce({ partial: false, files: [
                { ...row, path: a, name: "a.md" },
                { ...row, path: b, name: "b.md", revision: "cat-r" },
            ] });
        }
        const field = await search("cat", "dog");
        vi.mocked(readTextFile).mockResolvedValueOnce({ content: "cat" });
        fireEvent.keyDown(field, { key: "Enter" });
        fireEvent.keyDown(field, { key: "Enter" });
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("a.md"), "error"));
        expect(readTextFile).toHaveBeenCalledWith(b);
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it.each(["edit", "reopen", "unverified"])("requires the reviewed draft when confirming a replace (%s)", async (change) => {
        disk["/n/a.md"] = "cat";
        let buffer = "cat cat";
        let owner = change === "unverified" ? null : Symbol();
        const setOpenBuffer = vi.fn();
        await search("cat", "dog", { getOpenBuffer: () => buffer, getOpenBufferOwner: () => owner, setOpenBuffer });
        expect(screen.getByText("2 matches in 1 file")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        if (change === "edit") buffer += "!";
        if (change === "reopen") owner = Symbol();
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.any(String), "error"));
        expect(saveTextFile).not.toHaveBeenCalled();
        expect(setOpenBuffer).not.toHaveBeenCalled();
    });

    it("restores only unchanged, still closed files under the current revision guard", async () => {
        Object.assign(disk, { "/n/a.md": "cat", "/n/b.md": "cat" });
        let open = false;
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            onNotify={onNotify} getOpenBuffer={(path) => open && path === "/n/a.md" ? "user draft" : null} />);
        fireEvent.change(await screen.findByRole("textbox", { name: "Replace across files" }), { target: { value: "dog" } });
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        open = true;
        fireEvent.click(undo);
        await waitFor(() => expect(saveTextFile).toHaveBeenCalledWith("/n/b.md", "cat",
            expect.objectContaining({ expectedRevision: "dog-r", isCurrent: expect.any(Function) })));
        expect(disk["/n/a.md"]).toBe("dog");
        // Keep the skipped target when a later edit or temporary lock
        // blocks Undo. A retry after closing that tab can restore it.
        await waitFor(() => expect(screen.getByRole("button", { name: "Undo replace" })).toBeEnabled());
        open = false;
        fireEvent.click(screen.getByRole("button", { name: "Undo replace" }));
        await waitFor(() => expect(disk["/n/a.md"]).toBe("cat"));
        expect(saveTextFile).toHaveBeenCalledTimes(4);
    });

    it("undoes a disk replacement in the now-open matching buffer after inspecting it", async () => {
        const path = "/n/a.md";
        disk[path] = "cat";
        let buffer: string | null = null;
        const apply = vi.fn((_target: string, text: string) => { buffer = text; return true; });
        const panel = (covered: boolean) => <GlobalSearch isOpen compactCovered={covered} initialQuery="cat" directory="/n" onClose={onClose}
            onOpenResult={() => { buffer = disk[path]; }} getOpenBuffer={() => buffer}
            setOpenBuffer={apply} onNotify={onNotify} />;
        const { rerender } = render(panel(false));
        fireEvent.change(await screen.findByRole("textbox", { name: "Replace across files" }), { target: { value: "dog" } });
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await screen.findByRole("button", { name: "Undo replace" });
        fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "dog" } });
        fireEvent.click(await screen.findByRole("button", { name: /Open .*a.md at line 1/ }));
        // Files covers the compact strip. Keep its Back routing marker
        // and the Undo receipt, without a tabbable or clickable control.
        const back = screen.getByRole("button", { name: "Back to search results" });
        rerender(panel(true));
        expect(back).not.toBeVisible();
        expect(back.closest("[data-compact-search]")).toHaveAttribute("inert");
        expect(screen.queryByRole("button", { name: "Back to search results" })).toBeNull();
        fireEvent.keyDown(document.body, { key: "Escape" });
        expect(onClose).not.toHaveBeenCalled();
        rerender(panel(false));
        expect(back).toBeVisible();
        const popup = render(<div role="menu"><button role="menuitem">Options</button></div>);
        const option = screen.getByRole("menuitem");
        const closePopup = vi.fn((event: KeyboardEvent) => { if (!event.defaultPrevented) event.preventDefault(); });
        option.addEventListener("keydown", closePopup);
        fireEvent.keyDown(option, { key: "Escape" });
        expect(closePopup).toHaveBeenCalledOnce();
        fireEvent.keyDown(document.body, { key: "Escape" });
        expect(onClose).not.toHaveBeenCalled();
        popup.unmount();
        const control = render(<input aria-label="Find" onKeyDown={(e) => e.preventDefault()} />);
        fireEvent.keyDown(screen.getByLabelText("Find"), { key: "Escape" });
        expect(onClose).not.toHaveBeenCalled();
        control.unmount();
        expect(screen.getByRole("button", { name: "Back to search results" })).toBeInTheDocument();
        act(() => { window.dispatchEvent(new Event("paperling:show-search-results")); });
        expect(screen.getAllByRole("textbox")[0]).toHaveValue("dog");
        await waitFor(() => expect(screen.getByRole("button", { name: "Undo replace" })).toBeEnabled());
        fireEvent.click(screen.getByRole("button", { name: "Undo replace" }));
        await waitFor(() => expect(apply).toHaveBeenCalledWith(path, "cat"));
        expect(buffer).toBe("cat");
        expect(disk[path]).toBe("dog");
        expect(saveTextFile).toHaveBeenCalledTimes(1);
        expect(onNotify).toHaveBeenLastCalledWith("Undid the replace in 1 file (1 open tab edited without saving)", "success");
    });

    it("retains Undo until the original search path can be validated again", async () => {
        disk["/n/a.md"] = "cat";
        await search("cat", "dog");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        vi.mocked(invoke).mockResolvedValueOnce([]);
        fireEvent.click(undo);
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith("Undid the replace in 0 files — 1 file left as is", "info"));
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
        const owner = Symbol();
        const setOpenBuffer = vi.fn((target: string, text: string) => {
            if (target !== path) return false;
            buffer = text;
            return true;
        });
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()}
            getDirtyPaths={() => [path]} getOpenBuffer={(target) => target === path ? buffer : null}
            getOpenBufferOwner={() => owner} setOpenBuffer={setOpenBuffer} />);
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
        disk[first] = disk[second] = "clean";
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

    it.each(["shortcut", "menu"])("reveals the note, keeps the search scope and returns by %s", async (source) => {
        Object.assign(disk, { "/n/a.md": "cat", "/n/b.md": "cat" });
        const onOpenResult = vi.fn();
        const props = { isOpen: true, initialQuery: "cat", onClose, onOpenResult };
        const { rerender } = render(<GlobalSearch {...props} directory="/n" />);
        fireEvent.click(await screen.findByRole("button", { name: /Open a.md at line 1/ }));
        expect(screen.queryByRole("dialog")).toBeNull();
        rerender(<GlobalSearch {...props} directory="/n/sub" />);
        fireEvent.click(screen.getByRole("button", { name: "Next match" }));
        expect(onOpenResult).toHaveBeenLastCalledWith("/n/b.md", 1);
        if (source === "shortcut") {
            fireEvent.keyDown(window, { key: "f", ctrlKey: !isMac, metaKey: isMac, shiftKey: true });
        } else {
            act(() => { window.dispatchEvent(new Event("paperling:show-search-results")); });
        }
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        await waitFor(() => expect(screen.getAllByRole("textbox")[0]).toHaveFocus());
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
    expect(screen.getByText("123 …")).toHaveAttribute("title", "Only some matching lines are shown.");
    expect(screen.getByRole("button", { name: "Match case (Aa)" })).toHaveTextContent("Aa");
    expect(screen.getByRole("button", { name: "Match whole word (ab)" })).toHaveTextContent("ab");
    fireEvent.click(screen.getByRole("button", { name: /Open a.md at line 1/ }));
    expect(screen.getByRole("status")).toHaveTextContent("(1/1) …");
    expect(screen.getByRole("status")).toHaveTextContent("Only some matching lines are shown.");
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
        disk[first] = disk[next] = "clean";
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
    it.each(["replace", "undo"])("ignores an obsolete validation during cancelled %s", async (operation) => {
        const path = "/n/draft.md";
        disk[path] = "cat";
        await search("cat", "dog");
        if (operation === "undo") {
            await confirmReplacement();
            await screen.findByRole("button", { name: "Undo replace" });
        }
        vi.mocked(saveTextFile).mockClear();
        let finish!: () => void;
        vi.mocked(invoke).mockImplementationOnce(() => new Promise<string[]>((resolve, reject) => {
            finish = () => operation === "undo" ? reject(new Error("late failure")) : resolve([]);
        }));
        if (operation === "undo") fireEvent.click(screen.getByRole("button", { name: "Undo replace" }));
        else await confirmReplacement();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await act(async () => finish());
        await waitFor(() => expect(onNotify).toHaveBeenLastCalledWith("Cancelled. No files changed.", "info"));
        expect(saveTextFile).not.toHaveBeenCalled();
        expect(disk[path]).toBe(operation === "undo" ? "dog" : "cat");
        if (operation === "undo") expect(screen.getByRole("button", { name: "Undo replace" })).toBeEnabled();
    });

    it.each(["edited", "opened", "reloaded"])("checks every owner after another file's slow read (%s)", async (change) => {
        const a = "/n/a.md";
        const b = "/n/b.md";
        disk[a] = disk[b] = "cat";
        let draft: string | null = change === "opened" ? null : "cat";
        let owner = Symbol();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(readTextFile).mockImplementation(async (path) => {
            if (path === b) await gate;
            return { content: disk[path], revision: "cat-r" } as never;
        });
        const edit = vi.fn(() => true);
        await search("cat", "dog", {
            getOpenBuffer: (path) => path === a ? draft : null,
            getOpenBufferOwner: (path) => path === a && draft != null ? owner : null,
            setOpenBuffer: edit,
        });
        await confirmReplacement();
        await waitFor(() => expect(readTextFile).toHaveBeenCalledWith(b));
        if (change === "reloaded") owner = Symbol();
        else draft = "changed while reading";
        release();
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("a.md"), "error"));
        expect(edit).not.toHaveBeenCalled();
        expect(saveTextFile).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull();
    });

    it("rechecks an equal-text draft before the next group of writes", async () => {
        const owners: Record<string, symbol> = {};
        const drafts: Record<string, string> = {};
        const last = "/n/8.md";
        for (let i = 0; i < 9; i++) {
            const path = `/n/${i}.md`;
            disk[path] = drafts[path] = "cat";
            owners[path] = Symbol();
        }
        await search("cat", "dog", {
            getOpenBuffer: (path) => drafts[path],
            getOpenBufferOwner: (path) => owners[path],
            setOpenBuffer: (path, text) => {
                drafts[path] = text;
                if (path === "/n/0.md" && text === "dog") queueMicrotask(() => { owners[last] = Symbol(); });
                return true;
            },
        });
        await confirmReplacement();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("8.md"), "error");
        expect(drafts[last]).toBe("cat");
        expect(drafts["/n/0.md"]).toBe("dog");
        fireEvent.click(undo);
        await waitFor(() => expect(drafts).toEqual(disk));
        expect(saveTextFile).not.toHaveBeenCalled();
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
        expect(onNotify).toHaveBeenCalledWith(`Stopped after ${submitted} file${submitted === 1 ? "" : "s"}.`, "info");
        fireEvent.click(undo);
        await waitFor(() => expect(Object.values(disk).every((value) => value === "cat")).toBe(true));
        expect(invoke).toHaveBeenCalledWith("validate_search_paths", expect.objectContaining({
            directory: "/n", forUndo: true,
        }));
    });

    it.each(["dog", "cat"])("yields to Back during all-open replace or undo (stop at %s)", async (stopOn) => {
        const owners: Record<string, symbol> = {};
        const buffers: Record<string, string> = {};
        for (let i = 0; i < 32; i++) {
            const path = `/n/${i}.md`;
            owners[path] = Symbol();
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
            getOpenBuffer={(path) => buffers[path]} getOpenBufferOwner={(path) => owners[path]} setOpenBuffer={edit} />);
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
    it("uses case and word filters for both search and replace, including nested results", async () => {
        const path = "/n/sub/note.md";
        disk[path] = "Cat cat concat\nCat cat_ a-cat.";
        disk["/n/other.md"] = "Cat concat cat_";
        render(<GlobalSearch isOpen initialQuery="cat" directory="/n" onClose={onClose} onOpenResult={vi.fn()} />);
        fireEvent.click(screen.getByRole("button", { name: "Match case (Aa)" }));
        fireEvent.click(screen.getByRole("button", { name: "Match whole word (ab)" }));
        expect(await screen.findByText("2 matches in 1 file")).toBeInTheDocument();
        // On real timers, both toggles must supersede the initial query.
        expect(invoke).toHaveBeenCalledOnce();
        expect(invoke).toHaveBeenCalledWith("search_files", expect.objectContaining({
            query: "cat", caseSensitive: true, wholeWord: true,
        }));
        expect(screen.getByRole("button", { name: /^Open sub\/note\.md at line 2\./ })).toBeInTheDocument();
        await confirmReplacement();
        await waitFor(() => expect(disk[path]).toBe("Cat dog concat\nCat cat_ a-dog."));
        expect(saveTextFile).toHaveBeenCalledOnce();
    });

    it("rejects a native occurrence count that disagrees with the same revision", async () => {
        const path = "/n/a.md";
        disk[path] = "Cat CAT";
        vi.mocked(invoke).mockResolvedValueOnce({ partial: false, files: [
            { path, name: "a.md", revision: "Cat CAT-r", match_count: 1, matches: [{ line: 1, text: "Cat CAT" }] },
        ] });
        await search("cat", "dog");
        await confirmReplacement();
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("a.md changed"), "error"));
        expect(readTextFile).toHaveBeenCalledWith(path);
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it.each([
        ["cat", "CAT", "CAT CAT CAT"],
        ["CaT", "CAT", "CAT CAT CAT"],
        ["CAT", "CAT", "CAT CAT CAT"],
        ["cat", "cat", "cat cat cat"],
    ])("normalizes %s to %s and counts only real edits", async (query, replacement, expected) => {
        disk["/n/a.md"] = "cat Cat CAT";
        disk["/n/b.md"] = replacement;
        await search(query, replacement);
        expect(screen.getByText("4 matches in 2 files")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        expect(screen.getByText("Rewrite 2 files?")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith("Replaced 2 matches in 1 file", "success"));
        expect(readTextFile).toHaveBeenCalledWith("/n/b.md");
        expect(disk["/n/a.md"]).toBe(expected);
        expect(disk["/n/b.md"]).toBe(replacement);
        expect(saveTextFile).toHaveBeenCalledOnce();
    });

    it("writes nothing if every spelling already matches", async () => {
        disk["/n/a.md"] = "cat cat";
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
        disk[first] = buffers[first];
        disk[second] = buffers[second] = "cat cat";
        await act(async () => finish({ files: [], partial: false }));
        expect(await screen.findByText("3 matches in 2 files")).toBeInTheDocument();
        expect(invoke).toHaveBeenLastCalledWith("validate_search_paths", { directory: "/n", paths: [second, first] });
    });
});

describe("Undo owns a committed revision and a single panel (GS-22)", () => {
    it("does not undo an open draft into a different note reopened at the same path", async () => {
        const path = "/n/reused.md";
        disk[path] = "original on disk";
        let tab = { owner: Symbol(), content: "cat" };
        const edit = vi.fn((_path: string, text: string) => { tab.content = text; return true; });
        await search("cat", "dog", {
            getDirtyPaths: () => tab.content === disk[path] ? [] : [path],
            getOpenBuffer: () => tab.content,
            getOpenBufferOwner: () => tab.owner,
            setOpenBuffer: edit,
        });
        await confirmReplacement();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        expect(tab.content).toBe("dog");
        expect(disk[path]).toBe("original on disk");

        // Close the draft. Another document at that path happens to have
        // exactly the text Replace wrote into the first editor.
        disk[path] = "dog";
        tab = { owner: Symbol(), content: disk[path] };
        fireEvent.click(undo);
        await waitFor(() => expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("1 file left as is"), "info"));
        expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull();
        expect(tab.content).toBe("dog");
        expect(edit).toHaveBeenCalledOnce();
        expect(readTextFile).not.toHaveBeenCalled();
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it.each(["switching", "closed"])("retries an unverified draft only while the tab is still open (%s)", async (state) => {
        const path = "/n/draft.md";
        disk[path] = "cat";
        const original = Symbol();
        let owner: symbol | null = original;
        let buffer: string | null = "cat";
        const edit = vi.fn((_path: string, text: string) => { buffer = text; return true; });
        await search("cat", "dog", {
            getOpenBuffer: () => buffer, getOpenBufferOwner: () => owner, setOpenBuffer: edit,
        });
        await confirmReplacement();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        expect(edit).toHaveBeenCalledExactlyOnceWith(path, "dog");

        owner = null;
        if (state === "closed") buffer = null;
        fireEvent.click(undo);
        await waitFor(() => expect(onNotify).toHaveBeenLastCalledWith(expect.stringContaining("1 file left as is"), "info"));
        expect(edit).toHaveBeenCalledOnce();
        if (state === "closed") {
            expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull();
        } else {
            expect(buffer).toBe("dog");
            owner = original;
            const retry = screen.getByRole("button", { name: "Undo replace" });
            expect(retry).toBeEnabled();
            fireEvent.click(retry);
            await waitFor(() => expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull());
            expect(edit).toHaveBeenLastCalledWith(path, "cat");
            expect(edit).toHaveBeenCalledTimes(2);
            expect(buffer).toBe("cat");
        }
        expect(readTextFile).not.toHaveBeenCalled();
        expect(saveTextFile).not.toHaveBeenCalled();
    });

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

    it.each([false, true])("does not use a later read or a previous batch for Undo without a receipt (prior=%s)", async (prior) => {
        const path = "/n/a.md";
        disk[path] = "cat";
        await search("cat", "dog");
        if (prior) {
            await confirmReplacement();
            await screen.findByRole("button", { name: "Undo replace" });
            fireEvent.change(screen.getByRole("textbox", { name: "Search in files" }), { target: { value: "dog" } });
        }
        vi.mocked(saveTextFile).mockImplementationOnce(async (path, text, options) => writeDisk(path, text, options, false));
        await confirmReplacement(prior ? "fish" : "dog");
        await waitFor(() => expect(onNotify).toHaveBeenCalledWith(`Replaced in 1 file. Undo failed (${path})`, "error"));
        expect(readTextFile).toHaveBeenCalledTimes(prior ? 2 : 1);
        expect(disk[path]).toBe(prior ? "fish" : "dog");
        expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull();
    });

    it.each([false, true])("counts every commit once and keeps only receipted Undo entries (sibling failure=%s)", async (fail) => {
        for (let i = 0; i < 9; i++) disk[`/n/${i}.md`] = "cat";
        vi.mocked(saveTextFile).mockImplementation(async (path, text, options) => {
            if (fail && path === "/n/2.md") throw new Error("storage unavailable");
            return writeDisk(path, text, options, path !== "/n/0.md" && path !== "/n/1.md");
        });
        await search("cat", "dog");
        await confirmReplacement();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        const committed = fail ? 7 : 8;
        expect(onNotify).toHaveBeenCalledOnce();
        const [message, level] = onNotify.mock.calls[0];
        expect(level).toBe("error");
        expect(String(message).match(/Replaced in \d+ files?\./g)).toEqual([`Replaced in ${committed} files.`]);
        expect(message).toContain("Undo failed");
        expect(message).toContain("/n/0.md");
        expect(message).toContain("/n/1.md");
        if (fail) expect(message).toContain("storage unavailable");
        expect(disk["/n/8.md"]).toBe("cat"); // no new group after a missing receipt
        const available = `Undo available for ${committed - 2} files.`;
        expect(screen.getByText(available)).toBeVisible();
        expect(undo).toHaveAccessibleDescription(available);
        fireEvent.click(undo);
        await waitFor(() => expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull());
        expect(Object.keys(disk).filter((path) => disk[path] === "dog")).toEqual(["/n/0.md", "/n/1.md"]);
    });

    it.each([false, true])("keeps Undo after cancelling during a pending read (reject=%s)", async (reject) => {
        const path = "/n/read.md";
        disk[path] = "cat";
        await search("cat", "dog");
        await confirmReplacement();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        let finish!: () => void;
        vi.mocked(readTextFile).mockImplementationOnce(() => new Promise((resolve, fail) => {
            finish = () => reject ? fail(new Error("read cancelled")) : resolve({ content: "dog", revision: "dog-r" } as never);
        }));
        fireEvent.click(undo);
        await waitFor(() => expect(finish).toBeTypeOf("function"));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await act(async () => finish());
        await waitFor(() => expect(onNotify).toHaveBeenLastCalledWith("Cancelled. No files changed.", "info"));
        expect(disk[path]).toBe("dog");
        fireEvent.click(screen.getByRole("button", { name: "Undo replace" }));
        await waitFor(() => expect(disk[path]).toBe("cat"));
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
        expect(screen.getByText("Undo available for 2 files.")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Undo replace" })).toBeEnabled();
    });

    it("uses and identifies the original folder even if the next search has a new root", async () => {
        const path = "/n/a.md";
        disk[path] = "cat";
        const props = { isOpen: true, initialQuery: "cat", onClose, onOpenResult: vi.fn(), onNotify };
        const { rerender } = render(<GlobalSearch {...props} directory="/n" />);
        await confirmReplacement();
        await screen.findByRole("button", { name: "Undo replace" });
        disk["/other/new.md"] = "cat";
        rerender(<GlobalSearch {...props} directory="/other" />);
        expect(screen.getByText("/other")).toBeInTheDocument();
        expect(await screen.findByRole("button", { name: /^Open new\.md at line 1\./ })).toBeInTheDocument();
        const undo = screen.getByRole("button", { name: "Undo replace" });
        expect(undo).toHaveAccessibleDescription(/Undo available for 1 file\..*\/n/);
        fireEvent.click(undo);
        await waitFor(() => expect(disk[path]).toBe("cat"));
        expect(invoke).toHaveBeenCalledWith("validate_search_paths", { directory: "/n", paths: [path], forUndo: true });
        expect(disk["/other/new.md"]).toBe("cat");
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
        disk["/other-sibling/ignored.md"] = "cat";
        rerender(<GlobalSearch {...props} isOpen={false} />);
        rerender(<GlobalSearch {...props} isOpen directory="/other" />);
        expect(vi.mocked(saveTextFile).mock.calls[0][2]?.isCurrent?.()).toBe(false);
        // The original file still matches while the new walk is running.
        await screen.findByText("No matches.");
        expect(invoke).toHaveBeenLastCalledWith("search_files", expect.objectContaining({ directory: "/other", query: "cat" }));
        expect(disk["/n/a.md"]).toBe("cat");
        await act(async () => release());
        expect(disk["/n/a.md"]).toBe("dog");
        expect(onNotify).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Undo replace" })).toBeNull();
        expect(screen.getByText("/other")).toBeInTheDocument();
    });
});
