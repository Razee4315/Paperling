import { beforeEach, describe, expect, it, vi } from "vitest";
import { filterEntries } from "../components/FileExplorer";
import { addRecentFolder, getRecentFolders, removeRecentFolder } from "./persistence";

beforeEach(() => localStorage.clear());

describe("recent folders (FILES-11)", () => {
    it("lists newest first without duplicates", () => {
        addRecentFolder("/a");
        addRecentFolder("/b");
        addRecentFolder("/a");
        expect(getRecentFolders()).toEqual(["/a", "/b"]);
    });
    it("keeps the list short", () => {
        for (let i = 0; i < 12; i++) addRecentFolder(`/f${i}`);
        expect(getRecentFolders()).toHaveLength(8);
        expect(getRecentFolders()[0]).toBe("/f11");
    });
    it("drops a folder", () => {
        addRecentFolder("/a");
        removeRecentFolder("/a");
        expect(getRecentFolders()).toEqual([]);
    });
    it.each(["add", "remove"])("keeps all saved folders if reading fails during %s", (action) => {
        addRecentFolder("/first");
        addRecentFolder("/second");
        const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
        const write = vi.spyOn(Storage.prototype, "setItem");
        try {
            if (action === "add") addRecentFolder("/third");
            else removeRecentFolder("/second");
            expect(write).not.toHaveBeenCalled();
        } finally {
            read.mockRestore();
            write.mockRestore();
        }
        expect(getRecentFolders()).toEqual(["/second", "/first"]);
    });
    it("does not replace an unreadable history with a single new entry", () => {
        localStorage.setItem("paperling:recentFolders", "[");
        addRecentFolder("/third");
        expect(localStorage.getItem("paperling:recentFolders")).toBe("[");
    });
    it("survives junk in storage", () => {
        localStorage.setItem("paperling:recentFolders", JSON.stringify({ not: "a list" }));
        expect(getRecentFolders()).toEqual([]);
        localStorage.setItem("paperling:recentFolders", JSON.stringify(["/ok", 3, null]));
        expect(getRecentFolders()).toEqual(["/ok"]);
    });
});

describe("filterEntries (FILES-12)", () => {
    const entries = [{ name: "Ideas.md" }, { name: "Journal.md" }, { name: "projects" }];
    it("matches anywhere in the name, ignoring case", () => {
        expect(filterEntries(entries, "JOUR")).toEqual([{ name: "Journal.md" }]);
        expect(filterEntries(entries, ".md")).toHaveLength(2);
    });
    it("shows everything for an empty filter", () => {
        expect(filterEntries(entries, "   ")).toBe(entries);
    });
    it("can match nothing", () => {
        expect(filterEntries(entries, "zzz")).toEqual([]);
    });
});
