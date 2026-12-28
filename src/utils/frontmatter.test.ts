import { describe, it, expect } from "vitest";
import { parseFrontmatter, serializeFrontmatter, updateFrontmatterKey } from "./frontmatter";

describe("parseFrontmatter", () => {
    it("returns the source unchanged when there is no frontmatter", () => {
        const r = parseFrontmatter("# Just a heading");
        expect(r.hasFrontmatter).toBe(false);
        expect(r.body).toBe("# Just a heading");
        expect(r.data).toEqual({});
    });

    it("parses scalars, inline arrays, block arrays, booleans, and numbers", () => {
        const src = [
            "---",
            "title: Hello",
            "count: 3",
            "ratio: 1.5",
            "published: true",
            "tags: [a, b]",
            "list:",
            "  - x",
            "  - y",
            "---",
            "body text",
        ].join("\n");
        const r = parseFrontmatter(src);
        expect(r.hasFrontmatter).toBe(true);
        expect(r.data.title).toBe("Hello");
        expect(r.data.count).toBe(3);
        expect(r.data.ratio).toBe(1.5);
        expect(r.data.published).toBe(true);
        expect(r.data.tags).toEqual(["a", "b"]);
        expect(r.data.list).toEqual(["x", "y"]);
        expect(r.body).toBe("body text");
    });
});

describe("serializeFrontmatter round-trip", () => {
    it("re-parses to the same data", () => {
        const data = { title: "Hello", tags: ["a", "b"], count: 3, published: true };
        const serialized = serializeFrontmatter(data, "body");
        const reparsed = parseFrontmatter(serialized);
        expect(reparsed.data).toEqual(data);
    });

    it("returns the body unchanged when there is no data", () => {
        expect(serializeFrontmatter({}, "hello")).toBe("hello");
    });

    it("does not mistake horizontal-rule markdown chapters for frontmatter and supports ...", () => {
        expect(parseFrontmatter("---\nFirst paragraph.\n\nSecond paragraph.\n---\nMore text").hasFrontmatter).toBe(false);
        const dotted = parseFrontmatter("---\ntitle: Doc\n...\nBody");
        expect(dotted.hasFrontmatter).toBe(true);
        expect(dotted.data.title).toBe("Doc");
        expect(dotted.body).toBe("Body");
    });

    it("updateFrontmatterKey preserves comments, nested maps, and multiline values", () => {
        const src = [
            "---",
            "# Header comment",
            "title: Old",
            "author:",
            "  name: Alice",
            "published: false",
            "---",
            "Body",
        ].join("\n");
        const parsed = parseFrontmatter(src);
        expect(parsed.complexKeys).toContain("author");
        const next = updateFrontmatterKey(src, "published", true);
        expect(next).toContain("# Header comment");
        expect(next).toContain("author:\n  name: Alice");
        expect(next).toContain("published: true");
    });
});

it("keeps the comments and blank lines after the changed value (FM-06)", () => {
    const note = "---\ntitle: Old\n# about status\n\nstatus: draft\ntags:\n  - a\n\n  - b\n# end\n---\nBody";
    expect(updateFrontmatterKey(note, "title", "New")).toBe(note.replace("Old", "New"));
    expect(updateFrontmatterKey(note, "tags", ["c"])).toBe("---\ntitle: Old\n# about status\n\nstatus: draft\ntags: [c]\n# end\n---\nBody");
});

describe("conservative property updates (FM-07)", () => {
    it.each([
        "|+\n  keep\n  blank", ">2- # wrapped\n  keep", "first\n  continuation",
        "title # inline comment", "{ name: Jane }", "[a, [b, c]]", "[a, true]",
        "\n  - item\n  # annotation\n  - other", "\n  - name: Jane", "\n  - [nested]",
        "01", "9007199254740993", "null", "first\nfield: second", "&key anchored", "*alias",
    ])("retains unsupported YAML verbatim: %s", (value) => {
        const source = "---\nfield: " + value + "\nother: ok\n---\nBody";
        expect(parseFrontmatter(source).complexKeys).toContain("field");
        expect(updateFrontmatterKey(source, "field", "oops")).toBe(source);
        expect(updateFrontmatterKey(source, "other", "updated")).toBe(source.replace("other: ok", "other: updated"));
    });

    it("leaves adjacent comments, mixed endings, keys beginning with a dash and the closer intact", () => {
        const note = "---\r\nname: old\n  # keep\r\n-name: mine\r\nvalues:\n- item\n...\r\nBody";
        expect(updateFrontmatterKey(note, "name", "new")).toBe(note.replace("old", "new"));
        expect(updateFrontmatterKey(note, "values", ["a", "b"])).toBe(note.replace("values:\n- item", "values: [a, b]"));
    });

    it("round-trips strings that could otherwise change YAML type and empty list entries", () => {
        const values = ["", "null", "true", "123", "[one]", " a ", "- text", "#tag", "2026-11-03", 'a,"b"', "it's fine"];
        const note = "---\ntext: x\ntags: []\n---\n";
        for (const value of values) {
            expect(parseFrontmatter(updateFrontmatterKey(note, "text", value)).data.text).toBe(value);
        }
        expect(parseFrontmatter(updateFrontmatterKey(note, "tags", values)).data.tags).toEqual(values);
    });

    it("retains separate names with apostrophes and commas in quoted tags when appending (FM-08)", () => {
        const src = "---\ntags: [O'Brien, D'Angelo, 'O''Neil, Jo', 12\" high, \"A, B\"]\n---\nBody";
        const expected = ["O'Brien", "D'Angelo", "O'Neil, Jo", '12" high', "A, B"];
        const parsed = parseFrontmatter(src);
        expect(parsed.complexKeys).toEqual([]);
        expect(parsed.data.tags).toEqual(expected);
        const updated = updateFrontmatterKey(src, "tags", [...expected, "added"]);
        expect(parseFrontmatter(updated).data.tags).toEqual([...expected, "added"]);
    });

    it("escapes backspace and other control characters after editing a list (FM-08)", () => {
        const src = '---\ntags: ["A\\bB", "C\\u0085D"]\n---\nBody';
        const tags = parseFrontmatter(src).data.tags as string[];
        expect(tags).toEqual(["A\bB", "C\u0085D"]);
        const updated = updateFrontmatterKey(src, "tags", [...tags, "added"]);
        expect(updated).toBe(src.replace("]", ", added]"));
        expect(parseFrontmatter(updated).data.tags).toEqual([...tags, "added"]);
    });

    it("treats __proto__ as an ordinary property", () => {
        expect(parseFrontmatter("---\n__proto__: ok\n---").data.__proto__).toBe("ok");
    });
});
