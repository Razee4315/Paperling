import { describe, it, expect } from "vitest";
import { extractHeadings } from "./outline";

describe("extractHeadings (TOC-03)", () => {
    it("reads ATX headings with clean text and source lines", () => {
        const md = "# Title\n\n## **Setup** for [Windows](https://x.com) {#win} ##\n\n### snake_case_name";
        expect(extractHeadings(md)).toEqual([
            { text: "Title", level: 1, line: 1 },
            { text: "Setup for Windows", level: 2, line: 3, customId: "win" },
            { text: "snake_case_name", level: 3, line: 5 },
        ]);
    });

    it("reads setext headings, including multi-line ones", () => {
        const md = "Big Title\n=========\n\nSection\nspans two\n---\n\ntext";
        expect(extractHeadings(md)).toEqual([
            { text: "Big Title", level: 1, line: 1 },
            { text: "Section spans two", level: 2, line: 4 },
        ]);
    });

    it("does not treat thematic breaks, list items or code as headings", () => {
        const md = "para\n\n---\n\n- item\n---\n\n    # indented code\n\n```bash\n# comment\n```\n\n~~~\n# also code\n~~~";
        expect(extractHeadings(md)).toEqual([]);
    });

    it("skips frontmatter and keeps content-relative line numbers", () => {
        const md = "---\ntitle: x\n# not a heading\n---\n# Real";
        expect(extractHeadings(md)).toEqual([{ text: "Real", level: 1, line: 5 }]);
    });

    it("ignores empty ATX headings", () => {
        expect(extractHeadings("#\n\n## \n\n## ok")).toEqual([{ text: "ok", level: 2, line: 5 }]);
    });

    it("matches CRLF and LF identically and keeps backwards setext scan bounded by fences and blocks", () => {
        const lf = [
            "   # Indented Three",
            "    # Indented Four Code",
            "```",
            "fenced text",
            "```",
            "---",
            "> quote",
            "---",
            "Real Setext",
            "second line",
            "---",
            "---",
        ].join("\n");
        const crlf = lf.replace(/\n/g, "\r\n");
        const expected = [
            { text: "Indented Three", level: 1, line: 1 },
            { text: "Real Setext second line", level: 2, line: 9 },
        ];
        expect(extractHeadings(lf)).toEqual(expected);
        expect(extractHeadings(crlf)).toEqual(expected);
    });
});

it("uses the same YAML, hidden comment and custom heading rules as Reader", () => {
    const note = "---\n# Actual\n\n---\n%%\n# Private\n%%\n\nName {#custom}\n===\n\n# Bad {#2bad}";
    expect(extractHeadings(note)).toEqual([
        { text: "Actual", line: 2, level: 1 },
        { text: "Name", line: 9, level: 1, customId: "custom" },
        { text: "Bad {#2bad}", line: 12, level: 1 },
    ]);
});

describe("HTML comment blocks (TOC-07)", () => {
    it("omits hidden ATX and setext headings and keeps source lines after the comment", () => {
        const note = [
            "---", "name: note", "---", "# A", "  <!--", "# hidden", "Hidden", "===",
            "```", "-->", "Real", "---", "%%", "<!--", "%%", "## B",
        ].join("\r\n");
        expect(extractHeadings(note)).toEqual([
            { text: "A", level: 1, line: 4 },
            { text: "Real", level: 2, line: 11 },
            { text: "B", level: 2, line: 16 },
        ]);
    });

    it("keeps comment openers in code literal and handles single-line and unclosed comments", () => {
        const note = [
            "~~~html", "<!--", "~~~", "    <!--", "`<!--`", "<!-- toc -->", "## Real",
            "<!-- unfinished", "# private",
        ].join("\n");
        expect(extractHeadings(note)).toEqual([{ text: "Real", level: 2, line: 7 }]);
    });
});
