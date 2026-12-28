import { describe, it, expect } from "vitest";
import { pasteUrlOnSelection, pasteUrlAutolink, pasteTsvAsTable } from "./smartPaste";
import type { EditorState } from "./editorActions";

const st = (text: string, selStart: number, selEnd: number = selStart): EditorState => ({ text, selStart, selEnd });

describe("pasteUrlOnSelection", () => {
    it("wraps the selection as a markdown link when a URL is pasted", () => {
        const r = pasteUrlOnSelection(st("click", 0, 5), "https://x.com");
        expect(r?.text).toBe("[click](https://x.com)");
    });
    it("returns null with no selection", () => {
        expect(pasteUrlOnSelection(st("click", 0, 0), "https://x.com")).toBeNull();
    });
    it("returns null when the paste is not a URL", () => {
        expect(pasteUrlOnSelection(st("click", 0, 5), "not a url")).toBeNull();
    });
});

describe("pasteUrlAutolink", () => {
    it("autolinks a pasted URL on an empty selection", () => {
        const r = pasteUrlAutolink(st("", 0), "https://x.com");
        expect(r?.text).toBe("<https://x.com>");
    });
    it("returns null when there is a selection", () => {
        expect(pasteUrlAutolink(st("ab", 0, 2), "https://x.com")).toBeNull();
    });
});

describe("pasteTsvAsTable", () => {
    it("converts tab-separated rows into a GFM table", () => {
        const r = pasteTsvAsTable(st("", 0), "a\tb\nc\td");
        expect(r?.text).toContain("| a | b |");
        expect(r?.text).toContain("| --- | --- |");
        expect(r?.text).toContain("| c | d |");
    });
    it("returns null without tabs", () => {
        expect(pasteTsvAsTable(st("", 0), "no tabs here")).toBeNull();
    });
    it("returns null for a single column", () => {
        expect(pasteTsvAsTable(st("", 0), "onlyonecol")).toBeNull();
    });
    it("ignores single tab-indented code lines and multi-line leading-tab indentation", () => {
        expect(pasteTsvAsTable(st("", 0), "\treturn x;")).toBeNull();
        expect(pasteTsvAsTable(st("", 0), "\tif (ok) {\n\t\treturn;\n")).toBeNull();
    });
});

it("leaves code with an indented body alone (PASTE-06)", () => {
    expect(pasteTsvAsTable(st("", 0), "func main() {\n\tfmt.Println()\n}")).toBeNull();
    expect(pasteTsvAsTable(st("", 0), "all: build\n\tgo build")).toBeNull();
});

it("protects Markdown label and destination delimiters without changing the pasted address", () => {
    const url = "https://example.org/wiki/Item_(A)";
    const edit = pasteUrlOnSelection(st("item [1]", 0, 8), url);
    expect(edit?.text).toBe("[item \\[1\\]](<" + url + ">)");
    expect(pasteUrlAutolink(st("", 0), "HTTPS://EXAMPLE.ORG")?.text).toBe("<HTTPS://EXAMPLE.ORG>");
    expect(pasteUrlAutolink(st("", 0), "https://example.org/<broken>")).toBeNull();
});

it("keeps literal TSV backslashes and pipes in one cell and preserves blank-line boundaries", () => {
    const edit = pasteTsvAsTable(st("", 0), "a\tb\r\nc\\|x\td\r\n");
    expect(edit?.text).toContain(String.raw`| c\\\|x | d |`);
    expect(pasteTsvAsTable(st("", 0), "a\tb\n\nc\td")).toBeNull();
    expect(pasteTsvAsTable(st("", 0), "a\tb\n".repeat(100001))).toBeNull();
});

it("protects trailing backslashes in an existing Markdown label", () => {
    const label = "a]b\\";
    const edit = pasteUrlOnSelection(st(label, 0, label.length), "https://example.org/end)");
    expect(edit?.text).toBe(String.raw`[a\]b\\](<https://example.org/end)>)`);
    expect(edit?.selStart).toBe(edit?.text.length);
});

it("does not turn a tab-delimited URL with empty neighbors into a link", () => {
    const text = "\thttps://example.org\t";
    expect(pasteUrlOnSelection(st("title", 0, 5), text)).toBeNull();
    expect(pasteUrlAutolink(st("", 0), text)).toBeNull();
});

it("keeps tabbed Markdown tables and fenced samples intact", () => {
    expect(pasteTsvAsTable(st("", 0), "| A\t| B |\n| ---\t| --- |\n| c\t| d |")).toBeNull();
    expect(pasteTsvAsTable(st("", 0), "~~~\tts\nvalue\t42\n~~~\t")).toBeNull();
});

it("retains empty TSV cells and recognizes CR line endings", () => {
    const text = "a\tb\t\r\n\t2\t3\r\n";
    const table = "| a | b |  |\n| --- | --- | --- |\n|  | 2 | 3 |";
    for (const source of [text, text.replace(/\n/g, "")]) {
        expect(pasteTsvAsTable(st("", 0), source)?.text).toContain(table);
    }
});

describe("TSV paste boundaries (TABLE-09)", () => {
    const tsv = "名前\t数\r\n猫\t1\r\n";
    const table = "| 名前 | 数 |\n| --- | --- |\n| 猫 | 1 |";

    it("protects a following pipe paragraph even at the start of a document", () => {
        const result = pasteTsvAsTable(st("備考 | 保留", 0), tsv)!;
        expect(result.text).toBe(table + "\n\n備考 | 保留");
        expect(result.selStart).toBe(table.length + 1);
        expect(result.selEnd).toBe(result.selStart);
    });

    it.each(["", "\n", "\n\n"])("uses existing line breaks around a replaced selection (%j)", (gap) => {
        const before = "前 | 文" + gap;
        const after = gap + "後 | 文";
        const result = pasteTsvAsTable(st(before + "selected" + after, before.length, before.length + 8), tsv)!;
        expect(result.text).toBe("前 | 文\n\n" + table + "\n\n後 | 文");
        expect(result.text.slice(result.selStart)).toBe("\n後 | 文");
    });

    it("keeps ambiguous, even rectangular, spreadsheet quoting as source", () => {
        expect(pasteTsvAsTable(st("", 0), '"a\tb"\tc\nd\te\tf')).toBeNull();
        expect(pasteTsvAsTable(st("", 0), 'a\tb\r\n"first\trow\r\nlast"\tcell')).toBeNull();
        expect(pasteTsvAsTable(st("", 0), '"a""b\tc\nd"\te')).toBeNull();
        expect(pasteTsvAsTable(st("", 0), '"simple"\tcell\nc\td')).not.toBeNull();
    });
});
