import { describe, it, expect } from "vitest";
import { linkAt } from "./editorLinks";

describe("linkAt (NAV-11)", () => {
    it("finds wikilinks, with or without alias and anchor", () => {
        const line = "See [[Ideas]] and [[Journal#Monday|monday]].";
        expect(linkAt(line, 7)).toEqual({ kind: "wikilink", target: "Ideas" });
        expect(linkAt(line, 25)).toEqual({ kind: "wikilink", target: "Journal#Monday" });
        expect(linkAt(line, 1)).toBeNull();
    });

    it("classifies markdown links by target", () => {
        const line = "[site](https://example.com) [note](sub/other.md) [top](#setup) [x](javascript:alert(1))";
        expect(linkAt(line, 2)).toEqual({ kind: "url", target: "https://example.com" });
        expect(linkAt(line, 32)).toEqual({ kind: "relative", target: "sub/other.md" });
        expect(linkAt(line, 52)).toEqual({ kind: "anchor", target: "setup" });
        expect(linkAt(line, 68)).toBeNull();
    });

    it("finds autolinks and bare URLs without trailing punctuation", () => {
        expect(linkAt("go to <https://a.b/c> now", 10)).toEqual({ kind: "url", target: "https://a.b/c" });
        expect(linkAt("visit https://example.com/page.", 12)).toEqual({ kind: "url", target: "https://example.com/page" });
        expect(linkAt("or www.example.com today", 6)).toEqual({ kind: "url", target: "https://www.example.com" });
    });

    it("handles image links like links", () => {
        expect(linkAt("![diagram](img/d.png)", 3)).toEqual({ kind: "relative", target: "img/d.png" });
    });

    it("finds links accurately within a bounded window on very long lines", () => {
        const prefix = "[".repeat(10_000);
        const link = "[docs](https://example.com/long)";
        const line = `${prefix}${link}${"x".repeat(10_000)}`;
        expect(linkAt(line, 10_000 + 3)).toEqual({ kind: "url", target: "https://example.com/long" });
        expect(linkAt(line, 500)).toBeNull();
    });
});

it("follows an anchor that is not valid percent-encoding", () => {
    expect(linkAt("[x](#50%)", 2)).toEqual({ kind: "anchor", target: "50%" });
});

it("keeps balanced parentheses, labels with brackets and spaces in angle destinations", () => {
    const url = "https://example.org/wiki/Topic_(A_(B))";
    expect(linkAt("[Topic](" + url + ")", 2)).toEqual({ kind: "url", target: url });
    expect(linkAt("[item \\[1\\]](<" + url + ">)", 3)).toEqual({ kind: "url", target: url });
    expect(linkAt("(See " + url + ").", 13)).toEqual({ kind: "url", target: url });
    expect(linkAt("[note](<folder/my note.md> \"open\")", 2)).toEqual({ kind: "relative", target: "folder/my note.md" });
});

it("does not follow a URL cut off by the mouse-move window", () => {
    expect(linkAt("https://example.org/" + "a".repeat(1500), 8)).toBeNull();
});

describe("link boundaries (NAV-18)", () => {
    it("keeps explicit www destinations local and only expands a bare address", () => {
        const target = "www.example.org/manual.md";
        for (const line of ["[guide](" + target + ")", "[guide](<" + target + ">)"]) {
            for (const pos of [2, line.indexOf("www"), line.indexOf("manual")]) {
                expect(linkAt(line, pos)).toEqual({ kind: "relative", target });
            }
        }
        expect(linkAt("Look at " + target, 10)).toEqual({ kind: "url", target: "https://" + target });
        expect(linkAt("docs/" + target, 10)).toBeNull();
    });

    it("does not attach a checkbox or bracketed aside to a later link", () => {
        const line = "- [ ] Review the [guide](https://example.org)";
        for (let col = 0; col < line.indexOf("[guide]"); col++) expect(linkAt(line, col)).toBeNull();
        expect(linkAt(line, line.indexOf("guide"))).toEqual({ kind: "url", target: "https://example.org" });
        expect(linkAt("[aside] first [second](second.md)", 3)).toBeNull();
        expect(linkAt("[a](a.md)[b](b.md)", 9)).toEqual({ kind: "relative", target: "b.md" });
    });

    it("balances nested and escaped label brackets, preserving linked image destinations", () => {
        const label = String.raw`[guide [v2] with \] and \\](folder/file.md)`;
        expect(linkAt(label, label.indexOf("v2"))).toEqual({ kind: "relative", target: "folder/file.md" });
        const line = "[![preview](docs/tile_(v1).png)](https://example.org/guide)";
        for (const pos of [0, line.indexOf("preview"), line.indexOf("tile"), line.indexOf("guide")]) {
            expect(linkAt(line, pos)).toEqual({ kind: "url", target: "https://example.org/guide" });
        }
        expect(linkAt("[![preview](image.png)](javascript:alert(1))", 4)).toBeNull();
        expect(linkAt(String.raw`\[literal](ignored.md)`, 2)).toBeNull();
    });
});

it("does not follow local paths or labels as websites when long Markdown is clipped", () => {
    const long = "text ".repeat(150);
    for (const line of [
        `![${long}](<www.example.org/image.png>)`,
        `[${long}](   www.example.org/manual.md)`,
        `[${long}www.example.org](manual.md)`,
        `[www.example.org ${long}](manual.md)`,
    ]) {
        expect(linkAt(line, line.indexOf("www") + 4)).toBeNull();
    }
});

it("does not route escaped wikilinks or image embeds to note creation", () => {
    for (const line of ["![[image.png]]", "![[www.example.org/photo.png|240]]", "\\[[Example]]", "\\[[https://example.org]]"]) {
        for (let col = 0; col <= line.length; col++) expect(linkAt(line, col)).toBeNull();
    }
    expect(linkAt("\\\\[[Note]]", 6)).toEqual({ kind: "wikilink", target: "Note" });
    expect(linkAt("| [[Note\\|label]] |", 6)).toEqual({ kind: "wikilink", target: "Note" });
});
