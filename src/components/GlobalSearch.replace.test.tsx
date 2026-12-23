import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { GlobalSearch } from "./GlobalSearch";
import { readTextFile, saveTextFile } from "../utils/fileIO";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/fileIO", () => ({ readTextFile: vi.fn(), saveTextFile: vi.fn() }));

const disk: Record<string, string> = {};
const onClose = vi.fn();
const onNotify = vi.fn();
Element.prototype.scrollIntoView = vi.fn(); // jsdom has none
beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(disk)) delete disk[key];
    vi.mocked(readTextFile).mockImplementation(async (path) => ({ content: disk[path] }) as never);
    vi.mocked(saveTextFile).mockImplementation(async (path, text) => { disk[path] = text; return 1; });
    vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
        const { query } = args as { query: string };
        return Object.keys(disk).filter((path) => disk[path].includes(query))
            .map((path) => ({ path, name: path, matches: [{ line: 1, text: disk[path] }] }));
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
    it("searches and replaces the query as typed, spaces included (GS-07)", async () => {
        disk["a.md"] = "* one **bold**";
        await search("* ", "- ");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(disk["a.md"]).toBe("- one **bold**"));
    });

    it("does not confirm itself while Enter is held down", async () => {
        disk["a.md"] = "cat";
        const field = await search("cat", "dog");
        fireEvent.keyDown(field, { key: "Enter" });
        fireEvent.keyDown(field, { key: "Enter", repeat: true });
        expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
        expect(saveTextFile).not.toHaveBeenCalled();
    });

    it("stops at Cancel, stays open, and can undo what was done (GS-08)", async () => {
        for (let i = 0; i < 40; i++) disk[`${i}.md`] = "cat";
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(saveTextFile).mockImplementation(async (path, text) => { await gate; disk[path] = text; return 1; });
        await search("cat", "dog");
        fireEvent.click(screen.getByRole("button", { name: "Replace all in files…" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(saveTextFile).toHaveBeenCalled());
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        expect(onClose).not.toHaveBeenCalled();
        release();
        const undo = await screen.findByRole("button", { name: "Undo replace" });
        const done = Object.values(disk).filter((text) => text === "dog").length;
        expect(done).toBeGreaterThan(0);
        expect(done).toBeLessThan(40);
        await waitFor(() => expect(undo).toBeEnabled());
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
        vi.mocked(saveTextFile).mockImplementation(async (path, text) => { await gate; disk[path] = text; return 1; });
        fireEvent.click(undo);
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
            return { content: disk[path] } as never;
        });
        fireEvent.click(undo);
        await waitFor(() => expect(disk).toEqual({ "a.md": "dog", "b.md": "cat", "c.md": "cat" }));
        expect(await screen.findByRole("button", { name: "Undo replace" })).toBeInTheDocument();
    });
});
