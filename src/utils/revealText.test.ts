import { describe, it, expect } from "vitest";
import { locateText, readerCue, readerRange } from "./revealText";

describe("verified Reader selections (MODE-08)", () => {
    const cue = (run: string, offset = 0) => ({ run, offset, endLine: 1 });

    it("selects the requested occurrence in a run, counting UTF-16 offsets", () => {
        const run = "📝 draft and draft";
        const from = run.lastIndexOf("draft");
        expect(readerRange(run, "draft", cue(run, from))).toEqual({ from, to: from + 5 });
    });

    it("finds a unique emphasis run even when another part of the line has a wikilink", () => {
        const block = "Use a **fake disk** in [[Notes]].";
        const from = block.indexOf("fake disk");
        expect(readerRange(block, "fake disk", cue("fake disk"))).toEqual({ from, to: from + 9 });
    });

    it.each([
        ["[See][draft memo]", "<a>See</a>"],
        ['[See](/notes(v1) "draft memo")', "<a>See</a>"],
        ['[See](/notes "first) draft memo")', "<a>See</a>"],
        ["[See](/notes 'first) draft memo')", "<a>See</a>"],
        ["[See](<123) draft memo>)", "<a>See</a>"],
        ["![a [map] draft memo](map.png)", '<img alt="a [map] draft memo">'],
        ["![a `]` draft memo](map.png)", '<img alt="a ] draft memo">'],
    ])("never redirects a selection in a multiline code span into %s", (link, rendered) => {
        const block = "`draft\nmemo` " + link;
        const paragraph = document.createElement("p");
        paragraph.dataset.sourceLine = "1";
        paragraph.innerHTML = "<code>draft memo</code> " + rendered;
        const node = paragraph.querySelector("code")!.firstChild!;
        const range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, 5);
        const selection = readerCue(range, "draft", 2);
        expect(selection).toEqual({ run: "draft memo", offset: 0, endLine: 2 });
        expect(readerRange(block, "draft", selection)).toEqual({ from: 0, to: 0 });
    });

    it("never places the selection inside a target when a whole run looks like a link", () => {
        const run = '[See](draft "memo")';
        const block = '`[See](draft\n"memo")` ' + run;
        expect(readerRange(block, "draft", cue(run, run.indexOf("draft")))).toEqual({ from: 0, to: 0 });
    });

    it.each([
        "![map](map.png) [See][id] [draft][note]",
        "[See](/notes) [[Wiki]] [draft](/edit) [[Other]]",
        '[See](/notes(v1) "first) version") [draft](/edit)',
    ])("still selects a visible link label in %s", (block) => {
        const from = block.indexOf("draft");
        expect(readerRange(block, "draft", cue("draft"))).toEqual({ from, to: from + 5 });
    });

    it.each(["%%draft%% draft", "**draft** and **draft**", "[[draft|Label]]", "[Label](draft)", "dr&#97;ft", "changed"])(
        "does not expose an unverified replacement in %s", (block) => {
            expect(readerRange(block, "draft", cue("draft"))).toEqual({ from: 0, to: 0 });
        },
    );

    it("refuses a unique literal after an escaped occurrence with the same visible text", () => {
        const block = "**a\\!b** and **a!b**";
        expect(readerRange(block, "a!b", cue("a!b"))).toEqual({ from: 0, to: 0 });
        expect(readerRange(block, "a!b", null)).toEqual({ from: 0, to: 0 });
    });

    it("never selects a fuzzy navigation result or an invalid offset", () => {
        const hit = readerRange("Some **bold** word", "bold word", null);
        expect(hit).toEqual({ from: 7, to: 7 });
        expect(readerRange("draft", "draft", cue("draft", 1))).toEqual({ from: 0, to: 0 });
    });
});

describe("locateText (MODE-03)", () => {
    const doc = ["# Title", "", "The word here.", "", "## Later", "", "Some **bold** word and the word again."].join("\n");
    const at = (r: { from: number; to: number } | null) => (r ? doc.slice(r.from, r.to) : null);

    it("finds an exact selection starting at the block's source line", () => {
        const r = locateText(doc, 7, "word");
        // The occurrence in the paragraph at line 7, not the one on line 3.
        expect(r!.from).toBe(doc.indexOf("word and"));
        expect(at(r)).toBe("word");
    });

    it("matches across markdown syntax the reader doesn't show", () => {
        expect(at(locateText(doc, 7, "bold word"))).toBe("bold** word");
        expect(at(locateText(doc, 7, "Some bold"))).toBe("Some **bold");
    });

    it("uses only the first line of a multi-line selection and falls back to the longest word", () => {
        expect(at(locateText(doc, 7, "Some bold\nsecond paragraph"))).toBe("Some **bold");
        expect(at(locateText(doc, 5, "Later heading missing"))).toBe("Later");
    });

    it("returns null when nothing matches or the selection is blank", () => {
        expect(locateText(doc, 1, "absent text")).toBeNull();
        expect(locateText(doc, 1, "   ")).toBeNull();
    });
});
