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

it("reads the alias Obsidian writes in tables", () => {
    expect(rewriteWikilinksOutsideCode("| [[Note\\|alias]] |")).toBe("| [alias](wikilink:Note) |");
});

it("tracks comment, fence and math boundaries on lines without links (PERF-E5)", () => {
    const note = [
        "start %%hidden", "plain text", "`code`", "%%tail", "~~~", "[[literal]]", "~~~",
        "$$", "[[math]]", "$$", "plain", "see [[Ideas]]",
    ];
    const stripped = stripNoteComments(note.join("\n"));
    expect(stripped).toBe(["start ", "", "", "tail", ...note.slice(4)].join("\n"));
    expect(rewriteWikilinksOutsideCode(stripped)).toBe(stripped.replace("[[Ideas]]", "[Ideas](wikilink:Ideas)"));
});
