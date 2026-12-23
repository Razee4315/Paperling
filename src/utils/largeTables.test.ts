import { describe, expect, it } from "vitest";
import { splitLargeTable } from "./largeTables";
import { splitMarkdownBlocks } from "./markdownBlocks";

const table = (rows: number, line = (i: number) => `| ${i} | b | c | d |`) =>
    ["| A | B | C | D |", "| --- | :-: | --- | --- |", ...Array.from({ length: rows }, (_, i) => line(i))].join("\n");

describe("splitLargeTable (PERF-D2)", () => {
    it("batches a long table and loses no row", () => {
        const split = splitLargeTable(table(1050))!;
        expect(split.lineCount).toBe(1052);
        expect(split.parts.length).toBeGreaterThan(5);
        const rows = split.parts.flatMap((part) => part.split("\n").slice(2));
        expect(rows).toEqual(table(1050).split("\n").slice(2));
        for (const part of split.parts) expect(part.startsWith("| A | B | C | D |\n| --- | :-: | --- | --- |\n")).toBe(true);
    });

    it("gives every batch the reference definitions that follow the table", () => {
        const split = splitLargeTable(`${table(500)}\n\n[id]: https://example.com`)!;
        for (const part of split.parts) expect(part.endsWith("\n\n[id]: https://example.com")).toBe(true);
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
