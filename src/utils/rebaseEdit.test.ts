import { describe, expect, it } from "vitest";
import { minimalDiff, rebaseEdit } from "./rebaseEdit";

describe("rebaseEdit (TASK-03)", () => {
    const shown = "# Plan\n- [ ] one\n- [ ] two\n";
    const ticked = "# Plan\n- [ ] one\n- [x] two\n";

    it("keeps what was typed since the preview was drawn, before or after the edit", () => {
        expect(rebaseEdit(shown, ticked, shown)).toBe(ticked);
        expect(rebaseEdit(shown, ticked, `${shown}last words`)).toBe(`${ticked}last words`);
        expect(rebaseEdit(shown, ticked, "# My plan\n- [ ] zero\n- [ ] one\n- [ ] two\n")).toBe("# My plan\n- [ ] zero\n- [ ] one\n- [x] two\n");
    });

    it("refuses when that very place changed", () => {
        expect(rebaseEdit(shown, ticked, "# Plan\n- [ ] one\n")).toBeNull();
    });
});

it("minimalDiff finds the one changed span", () => {
    expect(minimalDiff("abcd", "abXcd")).toEqual({ from: 2, to: 2, insert: "X" });
    expect(minimalDiff("aaa", "aa")).toEqual({ from: 2, to: 3, insert: "" });
});

it("keeps exact UTF-16 offsets around long shared prefixes and suffixes", () => {
    for (const length of [4095, 4096, 4097, 8192]) {
        const prefix = "a".repeat(length);
        const suffix = "文".repeat(length);
        expect(minimalDiff(prefix + "\u{10400}" + suffix, prefix + "\u{10401}x" + suffix))
            .toEqual({ from: length + 1, to: length + 2, insert: "\uDC01x" });
        expect(minimalDiff(prefix + suffix, prefix + "x" + suffix))
            .toEqual({ from: length, to: length, insert: "x" });
        expect(minimalDiff(prefix + "a", prefix))
            .toEqual({ from: length, to: length + 1, insert: "" });
    }
});
