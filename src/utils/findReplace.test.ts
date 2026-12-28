import { describe, it, expect } from "vitest";
import { findAll, findAllMatches, matchLength, expandReplacement, replaceOne, replaceAllMatches, isValidPattern } from "./findReplace";

describe("findAll", () => {
    it("returns no matches for an empty needle", () => {
        expect(findAll("abc", "", false, false)).toEqual([]);
        expect(findAll("abc", "", false, true)).toEqual([]);
    });

    it("finds all plain, non-overlapping matches", () => {
        expect(findAll("the cat sat", "at", false, false)).toEqual([5, 9]);
        // Non-overlapping: "aa" in "aaaa" steps past each hit.
        expect(findAll("aaaa", "aa", false, false)).toEqual([0, 2]);
    });

    it("is case-insensitive by default and case-sensitive when asked", () => {
        expect(findAll("Foo foo FOO", "foo", false, false)).toEqual([0, 4, 8]);
        expect(findAll("Foo foo FOO", "foo", true, false)).toEqual([4]);
    });

    it("finds regex matches", () => {
        expect(findAll("a1 b2 c3", "[a-z]\\d", false, true)).toEqual([0, 3, 6]);
    });

    it("respects the regex case-sensitivity flag", () => {
        expect(findAll("Ab ab AB", "ab", true, true)).toEqual([3]);
        expect(findAll("Ab ab AB", "ab", false, true)).toEqual([0, 3, 6]);
    });

    it("advances past zero-width regex matches instead of looping forever", () => {
        // `x*` matches the empty string at every position (4 in "abc").
        expect(findAll("abc", "x*", false, true)).toEqual([0, 1, 2, 3]);
    });

    it("returns [] for an invalid regex instead of throwing", () => {
        expect(findAll("abc", "(", false, true)).toEqual([]);
    });
});

describe("matchLength", () => {
    it("returns the needle length in plain mode", () => {
        expect(matchLength("hello", 0, "hel", false, false)).toBe(3);
    });

    it("returns the matched length for a regex anchored at the index", () => {
        expect(matchLength("aaa123", 3, "\\d+", false, true)).toBe(3);
    });

    it("returns 0 when the regex does not match at the given index", () => {
        expect(matchLength("aaa123", 0, "\\d+", false, true)).toBe(0);
    });

    it("returns 0 for an invalid regex", () => {
        expect(matchLength("abc", 0, "(", false, true)).toBe(0);
    });
});

describe("expandReplacement", () => {
    const exec = (pattern: string, input: string): RegExpExecArray => {
        const m = new RegExp(pattern).exec(input);
        if (!m) throw new Error("pattern did not match the test input");
        return m;
    };

    it("reads every template the way JavaScript's own replace does (FIND-13)", () => {
        const cases: Array<[string, string]> = [["(abc)", "x abc"], ["(?<w>a)(b)?", "ab a"], ["abc", "abc"]];
        for (const [pattern, input] of cases) {
            for (const template of [
                "$1", "$12", "$01", "$0", "$00", "$2", "$21", "$<w>", "$<no>", "$$1", "$&$&", "$`|$'", "$", "$<w",
                "$<$1>", "$<name$&>", "$<$$>", "$<missing$1", "$<w>$<$1>",
            ]) {
                const re = new RegExp(pattern);
                const m = re.exec(input)!;
                const mine = input.slice(0, m.index) + expandReplacement(m, template) + input.slice(m.index + m[0].length);
                expect(mine, `${pattern} ${template}`).toBe(input.replace(re, template));
            }
        }
    });

    it("checks the size of an inner substitution even inside a literal named reference", () => {
        const capture = exec("(abc)", "abc");
        expect(expandReplacement(capture, "$<$1>")).toBe("$<abc>");
        expect(() => expandReplacement(capture, "$<$1>", 5)).toThrow(RangeError);
        expect(expandReplacement(exec("(?<w>abc)", "abc"), "$<$1>")).toBe("");
    });

    it("expands numbered capture groups", () => {
        const m = exec("(\\w+)@(\\w+)", "user@host");
        expect(expandReplacement(m, "$2/$1")).toBe("host/user");
    });

    it("expands $& to the whole match", () => {
        const m = exec("\\d+", "abc123");
        expect(expandReplacement(m, "[$&]")).toBe("[123]");
    });

    it("treats $$ as a literal dollar sign", () => {
        const m = exec("\\d+", "5");
        expect(expandReplacement(m, "$$$&")).toBe("$5");
    });

    it("leaves an out-of-range group reference verbatim", () => {
        const m = exec("(\\d)", "7");
        expect(expandReplacement(m, "$2")).toBe("$2");
    });
});

describe("replaceOne", () => {
    it("replaces a plain match at the given index and positions the caret after it", () => {
        // "the cat sat" → replace "at" at index 5 with "X".
        expect(replaceOne("the cat sat", 5, "at", "X", false, false)).toEqual({
            content: "the cX sat",
            cursor: 6,
        });
    });

    it("expands regex backreferences in the replacement", () => {
        expect(replaceOne("user@host", 0, "(\\w+)@(\\w+)", "$2/$1", false, true)).toEqual({
            content: "host/user",
            cursor: 9,
        });
    });

    it("returns null when the regex does not match at the index", () => {
        expect(replaceOne("abc 123", 0, "\\d+", "#", false, true)).toBeNull();
    });

    it("returns null for an invalid regex", () => {
        expect(replaceOne("abc", 0, "(", "x", false, true)).toBeNull();
    });

    it("returns null for an empty plain query (zero-length match)", () => {
        expect(replaceOne("abc", 0, "", "x", false, false)).toBeNull();
    });
});

describe("replaceAllMatches", () => {
    it("replaces every plain match, keeping the caret near the first one", () => {
        const matches = findAll("the cat sat", "at", false, false); // [5, 9]
        expect(replaceAllMatches("the cat sat", matches, "at", "X", false, false)).toEqual({
            content: "the cX sX",
            cursor: 6,
        });
    });

    it("handles a multi-character replacement that shifts later indices", () => {
        const matches = findAll("a a a", "a", false, false); // [0, 2, 4]
        expect(replaceAllMatches("a a a", matches, "a", "bb", false, false)).toEqual({
            content: "bb bb bb",
            cursor: 2,
        });
    });

    it("uses native regex replacement with backreferences", () => {
        const matches = findAll("a1 b2", "([a-z])(\\d)", false, true); // [0, 3]
        // The caret follows the expanded replacement, not its template.
        expect(replaceAllMatches("a1 b2", matches, "([a-z])(\\d)", "$2$1", false, true)).toEqual({
            content: "1a 2b",
            cursor: 2,
        });
    });

    it("returns null when there are no matches", () => {
        expect(replaceAllMatches("abc", [], "x", "y", false, false)).toBeNull();
    });

    it("returns null for an invalid regex", () => {
        expect(replaceAllMatches("abc", [0], "(", "y", false, true)).toBeNull();
    });
});

describe("isValidPattern", () => {
    it("treats plain text as always valid", () => {
        expect(isValidPattern("(", false)).toBe(true);
        expect(isValidPattern("", false)).toBe(true);
    });

    it("treats an empty regex query as valid (nothing to compile yet)", () => {
        expect(isValidPattern("", true)).toBe(true);
    });

    it("accepts a well-formed regex", () => {
        expect(isValidPattern("\\d+", true)).toBe(true);
    });

    it("rejects an uncompilable regex", () => {
        expect(isValidPattern("(", true)).toBe(false);
        expect(isValidPattern("[", true)).toBe(false);
    });

    it("matches multiline anchors, non-ASCII case-insensitive UTF-16 offsets, and regex capture replacement", () => {
        const ml = findAllMatches("alpha\nbeta\ngamma", "^beta$", false, true);
        expect(ml).toEqual([{ from: 6, to: 10 }]);

        // Non-ASCII case-insensitive match + UTF-16 length safety ("İ".toLowerCase() expands from 1 to 2 code units)
        const trText = "x É end";
        const ci = findAllMatches(trText, "é", false, false);
        expect(ci.length).toBe(1);
        expect(trText.slice(ci[0].from, ci[0].to)).toBe("É");
        const after = findAllMatches("İ end", "end", false, false);
        expect(after).toEqual([{ from: 2, to: 5 }]);
        expect("İ end".slice(after[0].from, after[0].to)).toBe("end");

        const rep = replaceAllMatches("id=42 id=99", [0, 6], "id=(\\d+)", "[$1]", false, true);
        expect(rep?.content).toBe("[42] [99]");
    });

    it("uses the same Unicode folding for Find, Replace and Replace All", () => {
        const source = "Σ σ ς";
        expect(findAll(source, "σ", false, false)).toEqual([0, 2, 4]);
        expect(findAll(source, "σ", true, false)).toEqual([2]);
        expect(replaceOne(source, 4, "Σ", "end", false, false)).toEqual({ content: "Σ σ end", cursor: 7 });
        expect(replaceAllMatches(source, [0, 2, 4], "ς", "x", false, false)?.content).toBe("x x x");
        expect(findAll("s ſ S", "s", false, false)).toEqual([0, 2, 4]);
        expect(findAll("s S", "ſ", false, false)).toEqual([0, 2]);
        expect(replaceOne("a ſ", 2, "s", "x", false, false)?.content).toBe("a x");
        expect(replaceOne("a ſ", 0, "s", "x", false, false)).toBeNull();
    });

    it("keeps UTF-16 offsets in non-ASCII documents with punctuation and emoji", () => {
        const doc = "Café — it’s a café 🚀 and CAFÉ!";
        const hits = findAllMatches(doc, "café", false, false);
        expect(hits).toEqual([
            { from: 0, to: 4 },
            { from: 14, to: 18 },
            { from: 26, to: 30 },
        ]);
        expect(hits.map((m) => doc.slice(m.from, m.to))).toEqual(["Café", "café", "CAFÉ"]);

        const one = replaceOne(doc, 14, "café", "tea", false, false);
        expect(one?.content).toBe("Café — it’s a tea 🚀 and CAFÉ!");

        const all = replaceAllMatches(doc, hits.map((h) => h.from), "café", "tea", false, false);
        expect(all?.content).toBe("tea — it’s a tea 🚀 and tea!");
    });
});

describe("replaceAllMatches replaces what the bar counts (FIND-12)", () => {
    it("leaves empty matches alone", () => {
        expect(replaceAllMatches("id 42", [3], "\\d*", "N", false, true)?.content).toBe("id N");
    });
    it("expands groups and does not stop at the list limit", () => {
        expect(replaceAllMatches("a1 b2", [0], "([a-z])(\\d)", "$2$1", false, true)?.content).toBe("1a 2b");
        expect(replaceAllMatches("a".repeat(10_050), [0], "a", "aa", true, false)?.content).toHaveLength(20_100);
    });
});

it("replaces a million matches without listing them first (FIND-13)", () => {
    const text = "a ".repeat(1_000_000);
    const result = replaceAllMatches(text, [0], "a", "bb", false, false)!;
    expect(result.content.length).toBe(3_000_000);
    expect(result.content.startsWith("bb bb ")).toBe(true);
});

it("does not replace stale plain offsets or expand beyond the available budget", () => {
    expect(replaceOne("cat", 0, "dog", "new", false, false)).toBeNull();
    expect(replaceOne("cat", -1, "cat", "new", false, false)).toBeNull();
    const match = /b/.exec("abcdef")!;
    expect(() => expandReplacement(match, "$'$'", 6)).toThrow(RangeError);
    expect(findAllMatches("aaa", "a", false, false, 0)).toEqual([]);
});
