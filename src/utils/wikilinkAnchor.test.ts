import { describe, it, expect } from "vitest";
import {
    findAnchorLine, matchOpenTabForWikilink, matchWorkspaceNote, splitWikilinkTarget,
    wikilinkCandidates, wikilinkLabel,
} from "./wikilinkAnchor";

describe("reader and editor anchors (NAV-15)", () => {
    it("uses visible outline text, custom IDs, setext, and allocated duplicate slugs", () => {
        const note = "---\ntitle: A\n---\n%%\n# Hidden\n%%\n\nGo **here**\n===\n# Go here\n# Label {#custom-id}";
        expect(findAnchorLine(note, "Hidden")).toBeNull();
        expect(findAnchorLine(note, "Go here")).toBe(8);
        expect(findAnchorLine(note, "go-here-1")).toBe(10);
        expect(findAnchorLine(note, "custom-id")).toBe(11);
        expect(findAnchorLine(note, "Parent#label")).toBe(11);
    });

    it("skips fake anchors in long fences, comments and frontmatter", () => {
        const note = "---\ntitle: A ^ref\n---\n~~~~\n~~~\n# Inside\ncode ^ref\n~~~~\n%%\ntext ^ref\n%%\nactual ^ref";
        expect(findAnchorLine(note, "Inside")).toBeNull();
        expect(findAnchorLine(note, "^ref")).toBe(12);
    });

    it("keeps supported names intact and never probes unrelated files", () => {
        expect(wikilinkCandidates("Projects/Roadmap")).toEqual(["Projects/Roadmap.md", "Projects/Roadmap.markdown"]);
        for (const file of ["notes.md", "Name.mkd", "plan.MDX", "Draft.mdown", "Ref.txt", "a.text", "page.htm"]) {
            expect(wikilinkCandidates(file)).toEqual([file]);
            expect(matchOpenTabForWikilink([{ filePath: "/" + file }], file.split(".")[0])).toBe("/" + file);
        }
        expect(wikilinkCandidates(".env")).toEqual([".env.md", ".env.markdown"]);
        for (const path of ["../B", "/tmp/F", "foo:bar", ".. /x", "sub/../x", "C:\\foo", "bad\nline"]) {
            expect(wikilinkCandidates(path)).toEqual([]);
        }
    });
});

it("prefers the exact case in a workspace or open tabs, independently of listing order", () => {
    const notes = ["team/guide.md", "Team/Guide.md", "Guide.md"].map(name => ({ name, path: "/root/" + name }));
    for (const order of [notes, [...notes].reverse()]) {
        expect(matchWorkspaceNote(order, "Team/Guide")).toBe("/root/Team/Guide.md");
        expect(matchWorkspaceNote(order, "Guide")).toBe("/root/Guide.md");
        expect(matchWorkspaceNote(order, "guide")).toBe("/root/team/guide.md");
        expect(matchWorkspaceNote(order, "Other/Guide")).toBeNull();
        expect(matchOpenTabForWikilink(order.map(n => ({ filePath: n.path })), "team/guide")).toBe("/root/team/guide.md");
    }
});

describe("matchOpenTabForWikilink (WIKI-02)", () => {
    const tabs = [
        { filePath: null },
        { filePath: "C:\\Vault\\Welcome.md" },
        { filePath: "C:\\Vault\\Welcome2.md" },
        { filePath: "C:\\Vault\\Projects\\Roadmap.markdown" },
    ];

    it("resolves bare note names against open parent tabs", () => {
        expect(matchOpenTabForWikilink(tabs, "Welcome")).toBe("C:\\Vault\\Welcome.md");
        expect(matchOpenTabForWikilink(tabs, "welcome.md")).toBe("C:\\Vault\\Welcome.md");
        expect(matchOpenTabForWikilink(tabs, "Roadmap")).toBe("C:\\Vault\\Projects\\Roadmap.markdown");
    });

    it("resolves subfolder relative paths against open tabs", () => {
        expect(matchOpenTabForWikilink(tabs, "Projects/Roadmap")).toBe("C:\\Vault\\Projects\\Roadmap.markdown");
        expect(matchOpenTabForWikilink(tabs, "projects\\roadmap.markdown")).toBe("C:\\Vault\\Projects\\Roadmap.markdown");
    });

    it("ignores partial substring matches and empty targets", () => {
        expect(matchOpenTabForWikilink(tabs, "Welc")).toBeNull();
        expect(matchOpenTabForWikilink(tabs, "")).toBeNull();
        expect(matchOpenTabForWikilink(tabs, "Missing")).toBeNull();
    });
});

describe("exact wikilink destinations (WIKI-04)", () => {
    it("never resolves an explicit extension through the stem of a second extension", () => {
        const notes = [{ name: "Foo.md.md", path: "/notes/Foo.md.md" }];
        expect(matchWorkspaceNote(notes, "Foo.md")).toBeNull();
        expect(matchOpenTabForWikilink([{ filePath: notes[0].path }], "FOO.MD")).toBeNull();
        notes.push({ name: "foo.md", path: "/notes/foo.md" });
        expect(matchWorkspaceNote(notes, "Foo.md")).toBe("/notes/foo.md");
        expect(matchWorkspaceNote(notes, "Foo.md.md")).toBe("/notes/Foo.md.md");
    });

    it("resolves an encoded # as part of the heading before trying a nested path", () => {
        const note = "# Basics\n# C# basics\n# C#\n# 50%\n# %23";
        const { file, anchor } = splitWikilinkTarget("C%23.md#C%23%20basics");
        expect(file).toBe("C#.md");
        expect(anchor).toBe("C# basics");
        expect(findAnchorLine(note, anchor!)).toBe(2);
        expect(findAnchorLine(note, "C#")).toBe(3);
        expect(findAnchorLine(note, splitWikilinkTarget("#Languages#C%23").anchor!)).toBe(3);
        expect(splitWikilinkTarget("#C%23 at 50%").anchor).toBe("C# at 50%");
        expect(findAnchorLine(note, "Parent#Basics")).toBe(1);
        expect(findAnchorLine(note, splitWikilinkTarget("#50%").anchor!)).toBe(4);
        expect(findAnchorLine(note, splitWikilinkTarget("#%2523").anchor!)).toBe(5);
    });

    it("does not decode filename separators or reinterpret Markdown in labels", () => {
        expect(splitWikilinkTarget("%2e%2e%2fA%20B%23%2523").file).toBe("%2e%2e%2fA%20B#%23");
        expect(wikilinkLabel("C%23#C%23 basics")).toBe("C# › C# basics");
        expect(wikilinkLabel("Parent#First#Last")).toBe("Parent › Last");
        expect(wikilinkLabel("A%5D#B%5D")).toBe("A%5D › B%5D");
    });
});
