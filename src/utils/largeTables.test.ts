import { describe, expect, it } from "vitest";
import { splitLargeTable } from "./largeTables";
import { splitMarkdownBlocks } from "./markdownBlocks";

const table = (rows: number, line = (i: number) => `| ${i} | b | c | d |`) =>
    ["| A | B | C | D |", "| --- | :-: | --- | --- |", ...Array.from({ length: rows }, (_, i) => line(i))].join("\n");

describe("splitLargeTable (PERF-D2)", () => {
    it("batches a long table and loses no row", () => {
        const source = table(1050);
        const split = splitLargeTable(source)!;
        expect(split.lineCount).toBe(1052);
        expect(split.parts.length).toBeGreaterThan(5);
        const rows = split.parts.flatMap((part) => part.split("\n").slice(2));
        expect(rows).toEqual(source.split("\n").slice(2));
        for (const part of split.parts) expect(part.startsWith("| A | B | C | D |\n| --- | :-: | --- | --- |\n")).toBe(true);
    });

    it("finds the table wherever it sits in a note, also at the very end of a saved file", () => {
        const body = table(1000);
        for (const note of [`# T\n\n${body}\n`, `# T\n\n${body}\n\n\n`, `# T\n\n${body}\n\nafter\n`]) {
            const block = splitMarkdownBlocks(note)!.find((b) => b.text.includes("|"))!;
            expect(splitLargeTable(block.text)?.parts.length).toBeGreaterThan(1);
        }
    });

    it("gives every batch the reference definitions that follow the table", () => {
        const split = splitLargeTable(`${table(500)}\n\n[id]: https://example.com`)!;
        expect(split.parts.length).toBeGreaterThan(1);
        for (const part of split.parts) expect(part.endsWith("\n\n[id]: https://example.com")).toBe(true);
    });

    it("counts every column when a large table omits the final pipe", () => {
        const text = table(200).replace(/\|$/gm, "");
        const split = splitLargeTable(text)!;
        expect(split.lineCount).toBe(202);
        expect(split.parts.map((part) => part.split("\n").length)).toEqual([102, 102]);
        expect(split.parts.flatMap((part) => part.split("\n").slice(2))).toEqual(text.split("\n").slice(2));
    });

    it("never batches a bare pipe or mismatched delimiter as a GFM table", () => {
        const [header, , ...rows] = table(850).split("\n");
        for (const delimiter of ["|", "|  ", "| --- | --- | --- |", "| - | - | - | - | - |"]) {
            expect(splitLargeTable([header, delimiter, ...rows].join("\n"))).toBeNull();
        }
    });

    it("leaves small tables, prose and mixed blocks alone", () => {
        expect(splitLargeTable(table(20))).toBeNull();
        expect(splitLargeTable("text\n" + table(500))).toBeNull();
        expect(splitLargeTable(table(500, (i) => (i === 300 ? "> quote | x" : `| ${i} | b | c | d |`)))).toBeNull();
        expect(splitLargeTable(table(500).replace("| --- |", "| abc |"))).toBeNull();
    });

    it("puts a long table in a render block of its own", () => {
        const blocks = splitMarkdownBlocks(`# T\n\nintro\n\n${table(500)}\n\nafter`)!;
        expect(blocks.map((b) => [b.lineOffset, b.text.split("\n")[0]])).toEqual([[0, "# T"], [4, "| A | B | C | D |"], [507, "after"]]);
    });
});
