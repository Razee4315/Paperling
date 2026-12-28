import { describe, it, expect } from "vitest";
import {
    handleTab,
    handleTableTab,
    handleEnter,
    toggleLinePrefix,
    wrapSelection,
    insertLink,
    toggleTask,
    type EditorState,
} from "./editorActions";

const st = (text: string, selStart: number, selEnd: number = selStart): EditorState => ({ text, selStart, selEnd });

describe("wrapSelection", () => {
    it("wraps a selection with markers", () => {
        expect(wrapSelection(st("bold", 0, 4), "**", "**")).toEqual({ text: "**bold**", selStart: 2, selEnd: 6 });
    });
    it("toggles (unwraps) an already-wrapped selection", () => {
        // selecting "bold" inside "**bold**"
        expect(wrapSelection(st("**bold**", 2, 6), "**", "**")).toEqual({ text: "bold", selStart: 0, selEnd: 4 });
    });
});

describe("insertLink", () => {
    it("uses a pasted-looking URL as the href and puts caret in the text slot", () => {
        const r = insertLink(st("https://x.com", 0, 13));
        expect(r.text).toBe("[](https://x.com)");
        expect(r.selStart).toBe(1);
    });
    it("treats plain selection as link text and selects the url placeholder", () => {
        const r = insertLink(st("click", 0, 5));
        expect(r.text).toBe("[click](url)");
        expect(r.text.slice(r.selStart, r.selEnd)).toBe("url");
    });
    it("escapes label delimiters and still selects just the URL placeholder", () => {
        const label = "a]b\\";
        const r = insertLink(st(label, 0, label.length));
        expect(r.text).toBe(String.raw`[a\]b\\](url)`);
        expect(r.text.slice(r.selStart, r.selEnd)).toBe("url");
    });
    it("delimits a selected URL containing parentheses", () => {
        const url = "https://example.org/one_(two)/three)";
        expect(insertLink(st(url, 0, url.length))).toEqual({
            text: "[](<" + url + ">)", selStart: 1, selEnd: 1,
        });
    });
});

describe("handleEnter", () => {
    it("continues a bullet list", () => {
        expect(handleEnter(st("- a", 3))?.text).toBe("- a\n- ");
    });
    it("increments a numbered list", () => {
        expect(handleEnter(st("1. a", 4))?.text).toBe("1. a\n2. ");
    });
    it("terminates an empty list item", () => {
        expect(handleEnter(st("- ", 2))?.text).toBe("\n");
    });
    it("continues a blockquote", () => {
        expect(handleEnter(st("> hi", 4))?.text).toBe("> hi\n> ");
    });
    it("returns null on a plain line", () => {
        expect(handleEnter(st("plain", 5))).toBeNull();
    });
});

describe("handleTab", () => {
    it("inserts indent on a single line", () => {
        expect(handleTab(st("abc", 0), false)).toEqual({ text: "  abc", selStart: 2, selEnd: 2 });
    });
    it("indents every line of a multi-line selection", () => {
        const r = handleTab(st("a\nb", 0, 3), false);
        expect(r?.text).toBe("  a\n  b");
    });
    it("outdents with shift", () => {
        const r = handleTab(st("  abc", 2), true);
        expect(r?.text).toBe("abc");
    });
    it("moves to the next table cell", () => {
        // "| a | b |" — caret in first cell -> jumps into second cell
        const r = handleTab(st("| a | b |", 2), false);
        expect(r?.selStart).toBe(6);
    });
});

describe("audit regression fixes", () => {
    it("Tab with a single-line selection indents the line and KEEPS the selection (SHC-04)", () => {
        const r = handleTab(st("hello world", 6, 11), false);
        expect(r?.text).toBe("  hello world");
        expect(r?.selStart).toBe(8);
        expect(r?.selEnd).toBe(13);
    });

    it("Tab on the last cell of a table that ends the document creates a new row (SHC-05)", () => {
        const doc = "| a | b |\n| --- | --- |\n| 1 | 2 |";
        // caret on the "2" — inside the LAST cell (between the last two pipes)
        const r = handleTab(st(doc, doc.length - 3), false);
        expect(r?.text).toBe(doc + "\n|  |  |");
        expect(r?.selStart).toBe(doc.length + 3);
    });

    it("Tab on the last cell before a trailing newline appends a row before it (SHC-05)", () => {
        const doc = "| a | b |\n| --- | --- |\n| 1 | 2 |\n";
        const r = handleTab(st(doc, doc.length - 4), false);
        expect(r?.text).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |\n|  |  |\n");
    });

    it("Enter on a numbered list renumbers the items below (SHC-06)", () => {
        const r = handleEnter(st("1. one\n2. two\n3. three", 6));
        expect(r?.text).toBe("1. one\n2. \n3. two\n4. three");
    });

    it("Enter renumbering stops at a broken chain (SHC-06)", () => {
        const r = handleEnter(st("1. one\n2. two\n\n9. nine", 6));
        expect(r?.text).toBe("1. one\n2. \n3. two\n\n9. nine");
    });

    it("Enter on a numbered list at EOF adds no stray trailing newline (SHC-06)", () => {
        expect(handleEnter(st("1. one", 6))?.text).toBe("1. one\n2. ");
        expect(handleEnter(st("1. one\n", 6))?.text).toBe("1. one\n2. \n");
    });

    it("Enter on a numbered list mid-line renumbers following items and preserves later prose/indents", () => {
        const doc = "1. hello world\n2. second\n  1. nested\n3. third\nplain tail\n";
        const r = handleEnter(st(doc, 8)); // split between "hello" and " world"
        expect(r?.text).toBe("1. hello\n2.  world\n3. second\n  1. nested\n3. third\nplain tail\n");
        expect(r?.selStart).toBe(12);
    });

    it("wrapSelection unwraps markers INSIDE the selection (SHC-07)", () => {
        const r = wrapSelection(st("**bold**", 0, 8), "**");
        expect(r.text).toBe("bold");
        expect(r.selStart).toBe(0);
        expect(r.selEnd).toBe(4);
    });

    it("wrapSelection still unwraps markers OUTSIDE the selection", () => {
        const r = wrapSelection(st("**bold**", 2, 6), "**");
        expect(r.text).toBe("bold");
    });

    it("handleTableTab: shift-tab from the first body cell skips the separator to the header row", () => {
        const doc = "| a | b |\n| --- | --- |\n| 1 | 2 |";
        // caret on the "1" (first cell of the body row)
        const r = handleTab(st(doc, 26), true);
        expect(r?.selStart).toBe(6); // second cell of the header row
    });
});

describe("list editing (EDIT-03/04/05)", () => {
    it("Enter right after the marker of a non-empty item splits instead of deleting the marker (EDIT-03)", () => {
        expect(handleEnter(st("- a", 2))).toEqual({ text: "- \n- a", selStart: 5, selEnd: 5 });
        expect(handleEnter(st("- [ ] task", 6))?.text).toBe("- [ ] \n- [ ] task");
        expect(handleEnter(st("1. a", 3))?.text).toBe("1. \n2. a");
        expect(handleEnter(st("> quoted", 2))?.text).toBe("> \n> quoted");
    });

    it("Enter on an empty top-level item still ends the list", () => {
        expect(handleEnter(st("- a\n- ", 6))).toEqual({ text: "- a\n\n", selStart: 5, selEnd: 5 });
        expect(handleEnter(st("> a\n> ", 6))?.text).toBe("> a\n\n");
    });

    it("Enter on an empty NESTED item steps out one level (EDIT-05)", () => {
        expect(handleEnter(st("- a\n  - ", 8))).toEqual({ text: "- a\n- ", selStart: 6, selEnd: 6 });
        // Under a numbered parent the item continues the parent's numbering.
        expect(handleEnter(st("1. a\n   - ", 10))?.text).toBe("1. a\n2. ");
        // A nested task keeps its checkbox when it steps out.
        expect(handleEnter(st("- [ ] a\n  - [ ] ", 16))?.text).toBe("- [ ] a\n- [ ] ");
    });

    it("Tab nests the whole list item, wherever the caret is (EDIT-04)", () => {
        expect(handleTab(st("- a\n- b", 7), false)).toEqual({ text: "- a\n  - b", selStart: 9, selEnd: 9 });
        expect(handleTab(st("- a\n- bc", 7), false)?.text).toBe("- a\n  - bc");
        // Under "1. " a child needs 3 spaces to nest, and restarts at 1.
        expect(handleTab(st("1. a\n2. b", 9), false)?.text).toBe("1. a\n   1. b");
        // Continues the numbering of an existing nested list.
        expect(handleTab(st("1. a\n   1. x\n2. b", 16), false)?.text).toBe("1. a\n   1. x\n   2. b");
    });

    it("Tab on the first item (nothing to nest under) leaves the text alone", () => {
        expect(handleTab(st("- a", 3), false)).toEqual({ text: "- a", selStart: 3, selEnd: 3 });
    });

    it("Shift+Tab un-nests to the parent's level (EDIT-04)", () => {
        expect(handleTab(st("- a\n  - b", 9), true)).toEqual({ text: "- a\n- b", selStart: 7, selEnd: 7 });
        expect(handleTab(st("1. a\n   1. b", 12), true)?.text).toBe("1. a\n2. b");
        expect(handleTab(st("- a", 3), true)).toEqual({ text: "- a", selStart: 3, selEnd: 3 });
    });

    it("Tab outside a list inserts spaces at a mid-line caret", () => {
        expect(handleTab(st("abc", 1), false)).toEqual({ text: "a  bc", selStart: 3, selEnd: 3 });
    });
});

describe("toggleTask (TASK-01)", () => {
    it("ticks and unticks a task, keeping the caret on the same text", () => {
        expect(toggleTask(st("- [ ] milk", 8))).toEqual({ text: "- [x] milk", selStart: 8, selEnd: 8 });
        expect(toggleTask(st("- [x] milk", 8)).text).toBe("- [ ] milk");
    });

    it("turns a list item or a plain line into a task", () => {
        expect(toggleTask(st("- milk", 4))).toEqual({ text: "- [ ] milk", selStart: 8, selEnd: 8 });
        expect(toggleTask(st("  1. step", 9)).text).toBe("  1. [ ] step");
        expect(toggleTask(st("call mom", 0))).toEqual({ text: "- [ ] call mom", selStart: 6, selEnd: 6 });
    });

    it("applies one direction to every selected line, skipping blanks", () => {
        const doc = "- [ ] a\n\n- [x] b\nc";
        expect(toggleTask(st(doc, 0, doc.length)).text).toBe("- [x] a\n\n- [x] b\n- [ ] c");
        const done = "- [x] a\n- [ ] b";
        expect(toggleTask(st(done, 0, done.length)).text).toBe("- [ ] a\n- [ ] b");
    });

    it("toggles line prefix safely on empty doc or leading newline and ignores escaped pipes in tables", () => {
        expect(toggleLinePrefix(st("", 0), "> ").text).toBe("> ");
        expect(toggleLinePrefix(st("\nbody", 0), "> ").text).toBe("> \nbody");
        expect(toggleLinePrefix(st("> quote", 0), "> ").text).toBe("quote");

        // Escaped pipe inside a table cell should stay one cell on Tab
        const row = "| a \\| b | c |";
        const res = handleTableTab(st(row, 3), false);
        expect(res).not.toBeNull();
        expect(row.slice(res!.selStart, res!.selStart + 1)).toBe("c");

        // Single-space and tab outdent in Shift+Tab
        expect(handleTab(st(" x", 2), true, { inCodeBlock: true })?.text).toBe("x");
        expect(handleTab(st("\tx", 2), true, { inCodeBlock: true })?.text).toBe("x");

        // wrapSelection should not confuse **bold** closing with *italic*
        const bold = "**hi**";
        expect(wrapSelection(st(bold, 2, 4), "*").text).toBe("***hi***");
        // Disjoint italic words should wrap outer selection rather than stripping inner delimiters
        const twoItalics = "*a* and *b*";
        expect(wrapSelection(st(twoItalics, 0, twoItalics.length), "*").text).toBe("**a* and *b**");
    });
});

describe("line prefix selection mapping (LIST-09)", () => {
    const text = "- [ ] 甲\n- [ ] 乙\n保留";
    it.each([
        [0, 15, 0, 3],
        [0, 16, 0, 4],
        [1, 11, 0, 2],
        [6, 14, 0, 2],
    ])("remaps [%i, %i) without selecting later prose", (start, end, selStart, selEnd) => {
        expect(toggleLinePrefix(st(text, start, end), "- [ ] ")).toEqual({ text: "甲\n乙\n保留", selStart, selEnd });
    });

    it("preserves the surrounding text and skipped blank lines", () => {
        const source = "head\n> a\n\n> b\ntail";
        const r = toggleLinePrefix(st(source, 5, source.indexOf("\ntail")), "> ");
        expect(r.text).toBe("head\na\n\nb\ntail");
        expect(r.text.slice(r.selStart, r.selEnd)).toBe("a\n\nb");
    });
});

describe("list slips (LIST-08)", () => {
    it("Tab on whole lines leaves the line after the selection alone", () => {
        const text = "a\nb\nc";
        expect(handleTab({ text, selStart: 0, selEnd: 4 }, false)?.text).toBe("  a\n  b\nc");
    });
    it("Enter after a rule does not start a list", () => {
        for (const rule of ["* * *", "- - -"]) {
            expect(handleEnter({ text: rule, selStart: rule.length, selEnd: rule.length })?.text ?? "").not.toContain("\n*");
            expect(handleEnter({ text: rule, selStart: rule.length, selEnd: rule.length })?.text ?? "").not.toContain("\n-");
        }
    });
});

describe("table navigation (TABLE-08)", () => {
    it("adds a first body row after the separator, preserving indentation and following text", () => {
        const header = "  | a | b |\n  | - | - |";
        const doc = header + "\n\nnext";
        const result = handleTableTab(st(doc, doc.indexOf("b")), false)!;
        expect(result.text).toBe(header + "\n  |  |  |\n\nnext");
        expect(result.selStart).toBe(header.length + 5);
    });

    it("supports optional outer pipes in both directions without treating prose as a table", () => {
        const doc = "Left | Right\n:- | -:\nx \\| y | z";
        expect(handleTableTab(st(doc, 1), false)?.selStart).toBe(doc.indexOf("Right"));
        expect(handleTableTab(st(doc, doc.indexOf("x")), true)?.selStart).toBe(doc.indexOf("Right"));
        expect(handleTableTab(st(doc, doc.indexOf("x")), false)?.selStart).toBe(doc.indexOf("z"));
        expect(handleTableTab(st("one | two", 2), false)).toBeNull();
    });

    it("does not append rows to a header with a mismatched delimiter", () => {
        for (const separator of ["| - |", "| - | - | - |", "|"]) {
            const text = "| a | b |\n" + separator;
            expect(handleTableTab(st(text, text.indexOf("b")), false)).toBeNull();
        }
    });

    it("appends before a hidden comment instead of tabbing into its text", () => {
        const table = "| a | b |\n| - | - |\n| 1 | 2 |";
        const tail = "\n%% draft | keep %%\nSummary | important";
        const text = table + tail;
        expect(handleTableTab(st(text, text.indexOf("2")), false)?.text).toBe(table + "\n|  |  |" + tail);
        expect(handleTableTab(st(text, text.indexOf("draft")), false)).toBeNull();
        expect(handleTableTab(st(text, text.indexOf("Summary")), false)).toBeNull();
    });

    it("adds a row before a heading instead of moving into its pipe text", () => {
        const table = "| a | b |\n| - | - |\n| 1 | 2 |";
        const heading = "# 次章 | 消さない";
        const text = table + "\n" + heading;
        expect(handleTableTab(st(text, text.indexOf("2")), false)?.text).toBe(table + "\n|  |  |\n" + heading);
        expect(handleTableTab(st(text, text.indexOf("次章")), false)).toBeNull();
    });
});

describe("ordered marker boundaries (LIST-10)", () => {
    it("preserves a ten-digit invoice reference on Enter, Tab and task conversion", () => {
        const invoice = "0000000002. Invoice reference";
        const text = "1. first\n" + invoice;
        expect(handleEnter(st(text, 8))?.text).toBe("1. first\n2. \n" + invoice);
        expect(handleEnter(st(text, text.length))).toBeNull();
        expect(handleTab(st(text, text.length), false)?.text).toBe(text + "  ");
        expect(toggleTask(st(text, text.length)).text).toBe("1. first\n- [ ] " + invoice);
    });

    it("respects the largest legal counter and preserves valid zero padding", () => {
        const max = "999999999. final";
        expect(handleEnter(st(max, max.length))?.text).toBe(max + "\n");
        const above = "999999998. before";
        expect(handleEnter(st(above + "\n" + max, above.length))?.text).toBe(above + "\n999999999. \n" + max);
        expect(handleEnter(st("001. a\n002. b", 6))?.text).toBe("001. a\n002. \n003. b");
        const child = max + "\n           3. child";
        expect(handleTab(st(child, child.length), true)?.text).toBe(max + "\n3. child");
        const nested = "1. main\n   " + max + "\n2. next";
        expect(handleTab(st(nested, nested.length), false)?.text).toBe("1. main\n   " + max + "\n   2. next");
    });
});

describe("literal punctuation and code spans (EDIT-07/08)", () => {
    it("preserves arithmetic, escaped markers and punctuation around the selected words", () => {
        expect(wrapSelection(st("2 * 3 * 4", 3, 6), "*").text).toBe("2 * *3* * 4");
        expect(wrapSelection(st("\\*item*", 2, 6), "*").text).toBe("\\**item**");
        expect(wrapSelection(st("x**(y)**z", 3, 6), "**").text).toBe("x****(y)****z");
        const disjoint = "**one** and **two**";
        expect(wrapSelection(st(disjoint, 2, disjoint.length - 2), "**").text).toBe("**" + disjoint + "**");
    });

    it("keeps nested emphasis toggles working", () => {
        const selection = st("***both***", 3, 7);
        expect(wrapSelection(selection, "*").text).toBe("**both**");
        expect(wrapSelection(selection, "**").text).toBe("*both*");
        expect(wrapSelection(st("~~done~~", 2, 6), "~~").text).toBe("done");
    });

    it.each([
        ["a`b", "``a`b``"],
        ["left``middle`right", "```left``middle`right```"],
        ["`a", "`` `a ``"],
        ["a`", "`` a` ``"],
        ["`", "`` ` ``"],
        [" value ", "`  value  `"],
    ])("wraps %s as one code span and removes exactly its own delimiter", (value, expected) => {
        const result = wrapSelection(st(value, 0, value.length), "`");
        expect(result.text).toBe(expected);
        expect(result.text.slice(result.selStart, result.selEnd)).toBe(value);
        expect(wrapSelection(result, "`")).toEqual(st(value, 0, value.length));
        expect(wrapSelection(st(expected, 0, expected.length), "`").text).toBe(value);
    });
});
