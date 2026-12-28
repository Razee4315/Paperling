import { describe, expect, it, vi } from "vitest";
import { applyReaderChange, applyReaderEdit, computeLineStarts, preloadReaderConverter, readerChange, readerEditRange, readerHtmlToMarkdown, readerIslands, rememberReaderHistory, trimReaderUndo, READER_HISTORY_UNITS } from "./readerEdits";
import { stripNoteComments } from "./remarkNoteSyntax";

const splitPercent = "<p>50% <span>%</span><span>%</span> visible <code>%%</code></p>";
const visiblePercent = "50% &#37;&#37; visible `%%`";

// Never let a previous test's asynchronous preload turn a fallback test
// into a second assertion against the warm converter.
async function coldReader() {
    vi.resetModules();
    return import("./readerEdits");
}

describe("Reader block edits (READ-02)", () => {
    it("keeps split percentages literal before loading the converter (READ-10)", async () => {
        const { readerHtmlToMarkdown } = await coldReader();
        expect(readerHtmlToMarkdown(splitPercent, false)).toBe(visiblePercent);
    });
    it("changes only the selected duplicate paragraph, preserving CRLF, frontmatter and diagrams", () => {
        const original = "---\r\ntitle: Keep\r\n---\r\n\r\nsame **text**\r\n\r\nsame **text**\r\n\r\n```mermaid\r\ngraph TD; A-->B\r\n```\r\n";
        const range = readerEditRange(original, 7, 7, "P")!;
        expect(range.source).toBe("same **text**");
        const updated = applyReaderEdit(original, range, readerHtmlToMarkdown("<p>updated <strong>text</strong></p>", true));
        expect(updated).toBe(original.replace("\r\nsame **text**\r\n\r\n```", "\r\nupdated **text**\r\n\r\n```"));
    });
    it("refuses extended syntax rather than silently flattening it", () => {
        for (const source of ["text %%secret%%", "![[embed.png]]", "$$x^2$$", "[label][ref]", "![picture](a.png)", "note[^1]", "> [!tip] note", "# Heading {#id}", "[id]: /note", "<b>raw</b>", "x~sub~"]) {
            expect(readerEditRange(source, 1, 1, "P")).toBeNull();
        }
        expect(readerEditRange("table", 1, 1, "TABLE")).toBeNull();
        expect(readerEditRange("> ```mermaid\n> graph TD; A-->B\n> ```", 1, 3, "BLOCKQUOTE")).toBeNull();
        expect(readerEditRange("- item\n  | a | b |\n  | --- | --- |", 1, 3, "UL")).toBeNull();
        expect(readerEditRange("a", NaN, 1, "P")).toBeNull();
    });
    it("preserves headings, inline code, bold, italic, links, strike and nested lists in an edited block", () => {
        expect(readerHtmlToMarkdown('<h2>Title <strong>bold</strong></h2>', false)).toBe("## Title **bold**");
        expect(readerHtmlToMarkdown('<p><em>italic</em> <code>x</code> <del>old</del> <a href="https://example.com">link</a></p>', false)).toBe("*italic* `x` ~~old~~ [link](https://example.com)");
        expect(readerHtmlToMarkdown('<ul><li>first<ul><li>nested</li></ul></li><li>second</li></ul>', false)).toContain("nested");
    });
    it("writes single-space list markers so an edit does not respace the list (READ-04)", () => {
        expect(readerHtmlToMarkdown("<ol><li>one more</li><li>inserted</li><li>two</li></ol>", false)).toBe("1. one more\n2. inserted\n3. two");
        expect(readerHtmlToMarkdown('<ol start="4"><li>four</li><li>five</li></ol>', false)).toBe("4. four\n5. five");
        expect(readerHtmlToMarkdown("<ul><li>first<ul><li>nested</li></ul></li><li>second</li></ul>", false)).toBe("- first\n  - nested\n- second");
    });
    it("finds wikilinks, tags, highlights, inline math and task boxes as islands, in source order (READ-05)", () => {
        const source = "- [ ] ship [[Roadmap|the plan]] #work\n- [X] $a+b$ then ==done==";
        expect(readerIslands(source).map((island) => [island.kind, island.text])).toEqual([
            ["task", "[ ]"], ["wikilink", "[[Roadmap|the plan]]"], ["tag", "#work"],
            ["task", "[X]"], ["math", "$a+b$"], ["highlight", "==done=="],
        ]);
        expect(readerEditRange(source, 1, 2, "UL")?.source).toBe(source);
        // Code spans, escapes, embeds and math keep their contents out of the list.
        expect(readerIslands("`[[code]]` \\#nope ![[img.png]] $[[x]]$ a#b").map((island) => island.text)).toEqual(["$[[x]]$"]);
        expect(readerIslands("# Heading\n\nA price of $5 and $6.")).toEqual([]);
    });
    it("writes an island back as its exact source while the text around it changes (READ-05)", () => {
        const html = '<p>See <a data-wikilink="Roadmap" data-md-src="[[Roadmap|the plan]]" contenteditable="false">the plan</a> today <span class="md-tag" data-md-src="#work">#work</span></p>';
        expect(readerHtmlToMarkdown(html, false)).toBe("See [[Roadmap|the plan]] today #work");
        const list = '<ul><li><input type="checkbox" data-md-src="[X]"> shipped <mark data-md-src="==fast==">fast</mark></li><li>plain</li></ul>';
        expect(readerHtmlToMarkdown(list, false)).toBe("- [X] shipped ==fast==\n- plain");
        // A box the browser left glued to its text still saves as a task.
        expect(readerHtmlToMarkdown('<ul><li><input type="checkbox" data-md-src="[ ]">new one</li></ul>', false)).toBe("- [ ] new one");
    });
    it("rejects stale ranges and supports deletion without touching neighbors", () => {
        const range = readerEditRange("before\n\ntext\n\nafter", 3, 3, "P")!;
        expect(applyReaderEdit("a different document", range, "new")).toBeNull();
        expect(applyReaderEdit("before\n\ntext\n\nafter", range, "")).toBe("before\n\n\n\nafter");
    });
    it("allows literal punctuation in real code spans and escapes, retaining extension protection", () => {
        for (const source of ["Compare `x < y` and `$literal`.", "Use ``a ` < b`` here.", "A price of $5.", "A plain x < y comparison.", "Escaped \\<b> text."]) {
            expect(readerEditRange(source, 1, 1, "P")?.source).toBe(source);
        }
        for (const source of ["Real <b>HTML</b>", "Display $$x^2$$ math.", "![[Embed]] next to `safe`", "%%hidden%% next to `<code>`"]) {
            expect(readerEditRange(source, 1, 1, "P")).toBeNull();
        }
    });
    it("retains the newest large Reader change for guarded Undo and Redo (READ-15)", () => {
        // Exercise the real threshold without parsing a megabyte of Markdown.
        const before = "a".repeat(500_001), after = "b".repeat(500_001);
        const latest = { change: readerChange(before, after)! };
        const stack = [{ change: readerChange("a", "b")! }, latest];
        expect(trimReaderUndo(stack)).toBe(1_000_002);
        expect(stack).toHaveLength(1);
        expect(stack[0]).toBe(latest);
        expect(applyReaderChange(after, stack[0].change, true)).toBe(before);
        expect(applyReaderChange(before, stack[0].change)).toBe(after);
        expect(applyReaderChange("stale", stack[0].change, true)).toBeNull();
    });

    it("still limits ordinary undo to 200 steps and one million units", () => {
        const small = { change: readerChange("", "x")! };
        const big = { change: readerChange("", "y".repeat(999_999))! };
        const stack = [small, small, big];
        expect(trimReaderUndo(stack)).toBe(1_000_000);
        expect(stack).toEqual([small, big]);
        const many = Array.from({ length: 201 }, () => ({ ...small }));
        const second = many[1];
        expect(trimReaderUndo(many)).toBe(200);
        expect(many[0]).toBe(second);
    });

    it("evicts the least recently edited tab while accounting for borrowed space", () => {
        const tabs = new Map<number, { units: number }>();
        for (let i = 0; i < 20; i++) rememberReaderHistory(tabs, i, { units: 1 });
        const recent = tabs.get(0)!;
        rememberReaderHistory(tabs, 0, recent);
        rememberReaderHistory(tabs, 20, { units: 1 });
        expect(tabs.size).toBe(20);
        expect(tabs.has(1)).toBe(false);
        expect(tabs.get(0)).toBe(recent);
        rememberReaderHistory(tabs, 20, { units: READER_HISTORY_UNITS - 19 });
        expect(tabs.size).toBe(20);
        // One unit past the aggregate ceiling requires one more eviction,
        // even when there are only twenty tabs.
        rememberReaderHistory(tabs, 20, { units: READER_HISTORY_UNITS - 18 });
        expect(tabs.size).toBe(19);
        expect(tabs.has(2)).toBe(false);
        expect(tabs.get(0)).toBe(recent);
        expect(READER_HISTORY_UNITS).toBe(20_000_000);
    });

    it("stores a small guarded undo diff and restores CRLF without touching neighboring blocks", () => {
        const before = "---\r\ntitle: Keep\r\n---\r\n\r\n# Heading\r\n\r\nSame text\r\n\r\n```mermaid\r\ngraph TD; A-->B\r\n```";
        const after = before.replace("Same text", "Same changed text");
        const change = readerChange(before, after)!;
        expect(change.before.length + change.after.length).toBeLessThan(20);
        expect(applyReaderChange(before, change)).toBe(after);
        expect(applyReaderChange(after, change, true)).toBe(before);
        expect(applyReaderChange(after.replace("changed", "external"), change, true)).toBeNull();
        expect(readerChange(before, before)).toBeNull();
    });

    it("computeLineStarts matches single-call readerEditRange across LF and CRLF (PERF-A3)", () => {
        for (const eol of ["\n", "\r\n"]) {
            const doc = ["# Title", "", "Alpha **one**", "", "- [ ] task [[Link]] #tag", "- [x] done", ""].join(eol);
            const starts = computeLineStarts(doc);
            for (const [s, e, tag] of [
                [1, 1, "H1"],
                [3, 3, "P"],
                [5, 6, "UL"],
            ] as const) {
                const withTable = readerEditRange(doc, s, e, tag, starts);
                const withoutTable = readerEditRange(doc, s, e, tag);
                expect(withTable).toEqual(withoutTable);
                expect(withTable).not.toBeNull();
            }
            expect(readerEditRange(doc, 99, 99, "P", starts)).toBeNull();
        }
    });

    it("produces matching Markdown before and after lazy-loading Turndown (PERF-A3)", async () => {
        const { readerHtmlToMarkdown, preloadReaderConverter } = await coldReader();
        const samples = [
            "<p>Hello <strong>world</strong> and <em>italic</em> <code>code</code> <del>old</del></p>",
            '<h3>Heading <a href="https://example.com">link</a></h3>',
            '<ol start="3"><li>third</li><li>fourth</li></ol>',
            '<ul><li><input type="checkbox" data-md-src="[X]"> ship <mark data-md-src="==fast==">fast</mark></li></ul>',
        ];
        const before = samples.map((html) => readerHtmlToMarkdown(html, false));
        await preloadReaderConverter();
        const after = samples.map((html) => readerHtmlToMarkdown(html, false));
        expect(before).toEqual(after);
    });

    it("keeps loose paragraphs distinct and indented before and after loading Turndown (READ-12)", async () => {
        const reader = await coldReader();
        const html = '<ol start="10"><li>\n<p>First</p>\n<p>Second <em>paragraph</em></p>\n</li><li><p>Next</p></li></ol>';
        const expected = "10. First\r\n\r\n    Second *paragraph*\r\n\r\n11. Next";
        expect(reader.readerHtmlToMarkdown(html, true)).toBe(expected);
        await reader.preloadReaderConverter();
        expect(reader.readerHtmlToMarkdown(html, true)).toBe(expected);
    });
});

describe("nothing gets lost in a Reader edit", () => {
    it("leaves a block with an address the page can't show to the editor (READ-06)", () => {
        for (const link of ["obsidian://open?vault=x", "tel:+123", "file:///a.md", "C:/a.md"]) {
            expect(readerEditRange(`see [here](${link}) now`, 1, 1, "P")).toBeNull();
        }
        expect(readerEditRange("see [here](https://a.b/c) and [this](note.md)", 1, 1, "P")).not.toBeNull();
    });

    it("keeps text that looks like HTML or math as text, with both converters (READ-07)", async () => {
        const { readerHtmlToMarkdown, preloadReaderConverter } = await coldReader();
        const page = "<p>Vec&lt;String&gt; &amp;lt; costs $5 to $10, a &lt; b</p><ol start=\"0\"><li>zero</li></ol>";
        const expected = "Vec\\<String> \\&lt; costs \\$5 to \\$10, a < b\n\n0. zero";
        const before = readerHtmlToMarkdown(page, false);
        await preloadReaderConverter();
        expect(readerHtmlToMarkdown(page, false)).toBe(expected);
        expect([expected]).toContain(before);
        // Counted over the whole block: the second sign is in bold (READ-08).
        expect(readerHtmlToMarkdown("<p>$5 and <strong>$10</strong></p>", false)).toBe("\\$5 and **\\$10**");
        expect(readerHtmlToMarkdown("<p>only $5</p>", false)).toBe("only $5");
    });
});

describe("guarded Reader updates (READ-09)", () => {
    it("rejects empty stale insertion offsets instead of appending or slicing from the end", () => {
        for (const start of [-1, 9, 1.5, NaN]) {
            expect(applyReaderEdit("note", { start, end: start, source: "" }, "!")).toBeNull();
        }
    });

    it("does not rewrite substituted emoji names or hide subsequent prose", async () => {
        expect(readerEditRange("Ship :rocket: now", 1, 1, "P")).toBeNull();
        expect(readerEditRange("Use `:rocket:` here", 1, 1, "P")).not.toBeNull();
        const { readerHtmlToMarkdown, preloadReaderConverter } = await coldReader();
        const literal = "<p>Keep %% visible</p>";
        expect(readerHtmlToMarkdown(literal, false)).toBe("Keep &#37;&#37; visible");
        await preloadReaderConverter();
        expect(readerHtmlToMarkdown(literal, true)).toBe("Keep &#37;&#37; visible");
    });

    it("protects percentages split across transparent spans after loading the converter (READ-10)", async () => {
        await preloadReaderConverter();
        const output = readerHtmlToMarkdown(splitPercent, true);
        expect(output).toBe(visiblePercent);
        expect(stripNoteComments(output + "\r\n\r\nNext page")).toBe(output + "\r\n\r\nNext page");
    });
});
