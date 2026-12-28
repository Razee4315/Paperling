import { describe, expect, it } from "vitest";
import { isTocMarker, tocMarkdown, TOC_END, TOC_START, upsertToc } from "./tableOfContents";

describe("tocMarkdown (TOC-05)", () => {
    it("nests by level and leaves out a lone title", () => {
        expect(tocMarkdown("# Title\n\n## One\n\n### Deep\n\n## Two\n")).toBe("- [One](#one)\n  - [Deep](#deep)\n- [Two](#two)");
    });

    it("keeps several H1s, since none of them is the title", () => {
        expect(tocMarkdown("# A\n\n# B\n")).toBe("- [A](#a)\n- [B](#b)");
    });

    it("keeps a document's only heading", () => {
        expect(tocMarkdown("# Only\n\ntext")).toBe("- [Only](#only)");
    });

    it("numbers repeated headings the way the preview does", () => {
        expect(tocMarkdown("## Setup\n\n## Setup\n\n## Setup\n")).toBe("- [Setup](#setup)\n- [Setup](#setup-1)\n- [Setup](#setup-2)");
    });

    it("uses a custom id and escapes brackets in labels", () => {
        expect(tocMarkdown("## Install {#get-started}\n\n## Use [beta]\n")).toBe("- [Install](#get-started)\n- [Use \\[beta\\]](#use-beta)");
    });

    it("ignores # lines in code", () => {
        expect(tocMarkdown("## Real\n\n```\n## Fake\n```\n")).toBe("- [Real](#real)");
    });

    it("is empty without headings", () => {
        expect(tocMarkdown("just text")).toBe("");
    });
});

describe("[TOC] markers", () => {
    it("recognises the marker in any case", () => {
        expect(isTocMarker("[TOC]")).toBe(true);
        expect(isTocMarker("  [toc]  ")).toBe(true);
        expect(isTocMarker("see [TOC] here")).toBe(false);
    });
});

describe("upsertToc", () => {
    it("inserts at the caret between markers", () => {
        const doc = "# T\n\n\n\n## A\n";
        const edit = upsertToc(doc, 5)!;
        expect(edit).toMatchObject({ from: 5, to: 5 });
        expect(edit.insert).toBe(`${TOC_START}\n\n- [A](#a)\n\n${TOC_END}`);
    });

    it("refreshes an existing list in place, wherever the caret is", () => {
        const doc = `# T\n\n${TOC_START}\n\n- [Old](#old)\n\n${TOC_END}\n\n## New\n`;
        const edit = upsertToc(doc, doc.length)!;
        const next = doc.slice(0, edit.from) + edit.insert + doc.slice(edit.to);
        expect(next).toBe(`# T\n\n${TOC_START}\n\n- [New](#new)\n\n${TOC_END}\n\n## New\n`);
    });

    it("does nothing without headings", () => {
        expect(upsertToc("text", 0)).toBeNull();
    });
});

describe("safe table refresh (TOC-06)", () => {
    it.each([
        [TOC_START, "handwritten text", TOC_END],
        [TOC_START, "- [keep](https://example.com)", TOC_END],
        [TOC_START, TOC_START, TOC_END],
        [TOC_START, TOC_END, TOC_START, TOC_END],
        [TOC_START], [TOC_END], [TOC_END, TOC_START],
    ])("does not claim an ambiguous or manually edited region beginning %s", (...rows) => {
        const note = ["# Heading", "", ...rows].join("\n");
        expect(upsertToc(note, note.length)).toBeNull();
    });

    it("ignores marker examples and respects line endings and escaped labels", () => {
        const note = ["# Title", "", "~~~", TOC_START, "example", TOC_END, "~~~", "",
            "inline " + TOC_START, "", TOC_START, "", "- [A \\[test\\]](#a-test)", "", TOC_END, "", "## Next"].join("\r\n");
        const edit = upsertToc(note, 0)!;
        expect(edit.from).toBe(note.lastIndexOf(TOC_START));
        expect(note.slice(0, edit.from) + edit.insert + note.slice(edit.to)).toBe(note.replace("- [A \\[test\\]](#a-test)", "- [Next](#next)"));
    });

    it("does not insert into YAML or a fenced block", () => {
        const note = "---\ntitle: doc\n---\n# Title\n~~~\nsample\n~~~";
        expect(upsertToc(note, 2)).toBeNull();
        expect(upsertToc(note, note.indexOf("sample"))).toBeNull();
    });

    it("leaves prose around an insertion intact and permits a second refresh", () => {
        const note = "# Title\n\nBeforeAfter";
        const edit = upsertToc(note, note.indexOf("After"))!;
        const next = note.slice(0, edit.from) + edit.insert + note.slice(edit.to);
        expect(next).toContain("Before\n\n" + TOC_START);
        expect(next).toContain(TOC_END + "\n\nAfter");
        expect(upsertToc(next, 0)?.from).toBe(next.indexOf(TOC_START));
    });

    it("keeps links unique when a natural suffix is also a heading", () => {
        expect(tocMarkdown("## A\n## A\n## A-1\n## A\n## Last {#a}")).toBe(
            "- [A](#a)\n- [A](#a-1)\n- [A-1](#a-1-1)\n- [A](#a-2)\n- [Last](#a-3)");
    });
});
