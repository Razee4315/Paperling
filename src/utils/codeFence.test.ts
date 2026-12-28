import { expect, it } from "vitest";
import { createFenceTracker } from "./codeFence";
import { stripNoteComments } from "./remarkNoteSyntax";
import { rewriteWikilinksOutsideCode } from "../components/MarkdownPreview";

it("follows fences by character and length (FENCE-01)", () => {
    const inFence = createFenceTracker();
    const lines = ["````md", "```mermaid", "%% note", "```", "~~~", "````", "text", "```inline```", "text"];
    expect(lines.map(inFence)).toEqual([true, true, true, true, true, true, false, false, false]);
});

it("keeps a sample inside a longer fence, and the note after it", () => {
    const note = "````md\n```mermaid\n%% comment\n[[x]]\n```\n````\nafter %%gone%% [[Ideas]]";
    expect(stripNoteComments(note)).toBe("````md\n```mermaid\n%% comment\n[[x]]\n```\n````\nafter  [[Ideas]]");
    expect(rewriteWikilinksOutsideCode(note)).toContain("%% comment\n[[x]]\n```");
    expect(rewriteWikilinksOutsideCode("```a``` b\n[[Ideas]]")).toContain("wikilink:Ideas");
});

it("ignores fences in HTML comments without consuming subsequent notes or links", () => {
    const note = ["  <!--", "```", "-->", "%%", "<!--", "%%", "## B", "[[Public]]"].join("\r\n");
    const stripped = stripNoteComments(note);
    expect(stripped.split("\n")).toHaveLength(8);
    expect(stripped.match(/<!--/g)).toHaveLength(1);
    expect(rewriteWikilinksOutsideCode(stripped)).toContain("[Public](wikilink:Public)");
    expect(stripNoteComments("<!--\n--> %%hidden%%\nnext")).toBe("<!--\n--> \nnext");
});

it("reads the alias Obsidian writes in tables", () => {
    expect(rewriteWikilinksOutsideCode("| [[Note\\|alias]] |")).toBe("| [alias](wikilink:Note) |");
});

it("recognises CRLF fences without stripping literal hidden-note syntax", () => {
    const note = "~~~md\r\n%% keep %%\r\n~~~\r\nafter %%hidden%%";
    expect(stripNoteComments(note)).toBe("~~~md\r\n%% keep %%\r\n~~~\r\nafter ");
});
