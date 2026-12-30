import { describe, it, expect } from "vitest";
import { splitMarkdownBlocks } from "./markdownBlocks";

const texts = (body: string) => splitMarkdownBlocks(body, 0)?.map((b) => b.text);

describe("splitMarkdownBlocks (PERF-02)", () => {
    it("splits top-level blocks at blank lines and records each block's line offset", () => {
        const blocks = splitMarkdownBlocks("# Title\n\nPara one\nstill one\n\n\nPara two", 0)!;
        expect(blocks.map((b) => b.text)).toEqual(["# Title", "Para one\nstill one", "Para two"]);
        expect(blocks.map((b) => b.lineOffset)).toEqual([0, 2, 6]);
    });

    it("never splits inside fenced code, even across blank lines", () => {
        const md = "```js\nconst a = 1;\n\n\nconst b = 2;\n```\n\nafter";
        expect(texts(md)).toEqual(["```js\nconst a = 1;\n\n\nconst b = 2;\n```", "after"]);
        // A longer fence is only closed by a fence at least as long.
        expect(texts("````\n```\n\nx\n````\n\ny")).toEqual(["````\n```\n\nx\n````", "y"]);
        expect(texts("~~~\n\n~~~\n\nz")).toEqual(["~~~\n\n~~~", "z"]);
    });

    it("keeps $$ math blocks and HTML comments whole", () => {
        expect(texts("$$\na\n\nb\n$$\n\nnext")).toEqual(["$$\na\n\nb\n$$", "next"]);
        expect(texts("$$x$$\n\nnext")).toEqual(["$$x$$", "next"]);
        expect(texts("<!-- one\n\ntwo -->\n\nnext")).toEqual(["<!-- one\n\ntwo -->", "next"]);
    });

    it("keeps raw-HTML containers like <details> together with their markdown body", () => {
        const md = "<details>\n<summary>More</summary>\n\n- hidden item\n\n</details>\n\nafter";
        expect(texts(md)).toEqual(["<details>\n<summary>More</summary>\n\n- hidden item\n\n</details>", "after"]);
    });

    it("does not split lists (loose items, nested continuations) or definition lists", () => {
        expect(texts("- a\n\n- b\n\n  more b\n\nend")).toEqual(["- a\n\n- b\n\n  more b", "end"]);
        expect(texts("1. a\n\n2. b")).toEqual(["1. a\n\n2. b"]);
        expect(texts("Term\n\n: definition")).toEqual(["Term\n\n: definition"]);
        // Indented code after a paragraph stays attached.
        expect(texts("para\n\n    code\n\nnext")).toEqual(["para\n\n    code", "next"]);
    });

    it("keeps long blank runs within continuations and counts them in later offsets", () => {
        const gap = " \t\n".repeat(1000);
        for (const next of ["- item", "1. item", "    code", ": definition"]) {
            const first = "intro\n" + gap + next;
            const blocks = splitMarkdownBlocks(first + "\n\n## End", 0)!;
            expect(blocks.map((b) => b.text)).toEqual([first, "## End"]);
            expect(blocks[1].lineOffset).toBe(1003);
        }
    });

    it("gives unchanged blocks the same key when blocks above them change", () => {
        const before = splitMarkdownBlocks("intro\n\n## Keep\n\nbody", 0)!;
        const after = splitMarkdownBlocks("intro edited\nwith a new line\n\n## Keep\n\nbody", 0)!;
        expect(after[1].key).toBe(before[1].key);
        expect(after[2].key).toBe(before[2].key);
        expect(after[0].key).not.toBe(before[0].key);
        expect(after[1].lineOffset).toBe(before[1].lineOffset + 1);
    });

    it("keys identical blocks by occurrence so React keys stay unique", () => {
        const keys = splitMarkdownBlocks("---\n\ntext\n\n---", 0)!.map((b) => b.key);
        expect(new Set(keys).size).toBe(3);
    });

    it("renders footnote documents whole (footnotes number across the document)", () => {
        expect(splitMarkdownBlocks("See[^1].\n\n[^1]: note")).toBeNull();
    });

    it.each(["```", "~~~"])("splits around literal footnotes inside %s fences (PERF-D4)", (marker) => {
        const fence = marker + marker[0];
        const example = [fence + "md", marker, "", "[^1]: literal", fence].join("\n");
        const note = "Intro\n\n" + example + "\n\n# End";
        const parts = splitMarkdownBlocks(note, 0)!;
        expect(parts.map((block) => block.text)).toEqual(["Intro", example, "# End"]);
        expect(parts.map((block) => block.lineOffset)).toEqual([0, 2, 8]);
        expect(splitMarkdownBlocks(note + "\n\nLive[^2]\n\n  [^2]: real")).toBeNull();
    });

    it("keeps the whole document for invalid fences and ambiguous container boundaries", () => {
        expect(splitMarkdownBlocks("Live[^x]\n\n```info`here\n\n[^x]: real")).toBeNull();
        expect(splitMarkdownBlocks("- item\n  ```\n[^x]: real")).toBeNull();
        expect(splitMarkdownBlocks("<pre>\n```\n</pre>\n\nLive[^x]\n\n[^x]: real")).toBeNull();
    });

    it("keeps a cross-section footnote after a literal fence inside raw HTML", () => {
        const intro = "Read[^x]\n\n# Example\n\n<p>\n~~~\n</p>\n\n";
        expect(splitMarkdownBlocks(intro + "[^x]: real")).toBeNull();
        expect(splitMarkdownBlocks("Read[^x]\n\n   <p>\n~~~\n   </p>\n\n[^x]: real")).toBeNull();
        expect(splitMarkdownBlocks(intro + "~~~\n\n~~~\n\n[^x]: real")).toBeNull();
        const example = "Code:\n~~~\n[^x]: literal\n~~~";
        expect(texts("<p>Intro</p>\n\n" + example)).toEqual(["<p>Intro</p>", example]);
    });

    it.each(["<p>\n~~~\n</p>", "<p>Intro</p>\n~~~", '<span title=">">\n~~~\n</span>', "<pre>\n\n~~~\n</pre>"])(
        "finds link definitions after a literal fence in %s", (html) => {
            const read = "Read [a][d].", definition = "[d]: https://example.com";
            const parts = texts([read, html, definition].join("\n\n"))!;
            expect(parts[0]).toBe(read + "\n\n" + definition);
            expect(parts[1]).toBe(html);
        },
    );

    it.each(["# Heading", "Heading\n===", "***", "~~~\n~~~"])(
        "allows a complete tag after %s without a blank line", (prefix) => {
            expect(splitMarkdownBlocks("Read[^x]\n\n" + prefix + "\n<span>\n~~~\n</span>\n\n[^x]: real")).toBeNull();
        },
    );

    it.each(["    code", "\tcode", "  \tcode\n    second"])(
        "keeps cross-section footnotes when HTML follows indented code %j (PERF-D6)", (code) => {
            const note = "Read[^x]\n\n# H\n\n" + code + "\n<span>\n~~~\n</span>\n\n[^x]: real";
            expect(splitMarkdownBlocks(note)).toBeNull();
        },
    );

    it.each(["</span extra>", "</span/>", "text\n    continuation\n<span>", "text\n\tcontinuation\n<span>"])(
        "keeps a fenced heading literal after %j with default grouping (PERF-D6)", (prefix) => {
            const example = prefix + "\n~~~\n\n# literal\n\n~~~";
            expect(splitMarkdownBlocks(example)?.map((block) => block.text)).toEqual([example]);
        },
    );

    it("allows whitespace after the name of a complete closing tag", () => {
        expect(splitMarkdownBlocks("Read[^x]\n\n# H\n</span  >\n~~~\n\n[^x]: real")).toBeNull();
    });

    it("leaves a tag after an ambiguous loose-list continuation to the full parser", () => {
        const note = "- item\n\n    continuation\n  <span>\n~~~\n\n# literal\n\n~~~";
        expect(splitMarkdownBlocks(note)).toBeNull();
        expect(splitMarkdownBlocks(note, 0)).toBeNull();
        expect(texts("- item\n\n    continuation\n\n# Real")).toEqual(["- item\n\n    continuation", "# Real"]);
    });

    it.each(["<https://example.com>", "<name@example.com>", "<span>inline</span>", "text\n<span>"])(
        "recognizes a real fence after %s", (text) => {
            const example = text + "\n~~~\n\n[^x]: literal\n~~~";
            expect(texts(example + "\n\nafter")).toEqual([example, "after"]);
        },
    );

    it("appends link reference definitions to blocks that might use them", () => {
        const blocks = splitMarkdownBlocks("Read [the docs][d].\n\nNo links here.\n\n[d]: https://example.com", 0)!;
        expect(blocks[0].text).toBe("Read [the docs][d].\n\n[d]: https://example.com");
        expect(blocks[1].text).toBe("No links here.");
    });

    it("groups blocks into section chunks that start at headings", () => {
        const md = "intro\n\nmore intro\n\n## A\n\na1\n\na2\n\n## B\n\nb1";
        const chunks = splitMarkdownBlocks(md)!;
        expect(chunks.map((c) => c.text)).toEqual(["intro\n\nmore intro", "## A\n\na1\n\na2", "## B\n\nb1"]);
        expect(chunks.map((c) => c.lineOffset)).toEqual([0, 4, 10]);
    });

    it("caps a long section so an edit re-renders a bounded chunk, without shifting other chunks", () => {
        const para = (i: number) => `para ${i} ${"x".repeat(400)}`;
        const body = Array.from({ length: 30 }, (_, i) => para(i)).join("\n\n");
        const chunks = splitMarkdownBlocks(body)!;
        expect(chunks.length).toBeGreaterThan(3);
        // Editing the last paragraph leaves every earlier chunk's key alone.
        const edited = splitMarkdownBlocks(body.replace(para(29), `${para(29)} edited`))!;
        expect(edited.slice(0, -1).map((c) => c.key)).toEqual(chunks.slice(0, -1).map((c) => c.key));
    });

    it("handles an empty body and trailing blank lines", () => {
        expect(splitMarkdownBlocks("")).toEqual([]);
        expect(texts("only\n\n\n")).toEqual(["only"]);
    });
});
