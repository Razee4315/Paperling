import { describe, expect, it } from "vitest";
import { FIRST_RENDER_CHARS, FIRST_STEP_CHARS, FIRST_WINDOW, WHOLE_NOTE, nextStepChars, visibleBlockCount, widerWindow } from "./progressiveBlocks";

const blocks = (count: number, chars = 1000) => Array.from({ length: count }, (_, i) => ({ text: "x".repeat(chars), lineOffset: i * 10 }));
const perScreen = FIRST_RENDER_CHARS / 1000;

describe("progressive rendering (PERF-D1)", () => {
    it("renders ordinary notes at once", () => {
        expect(visibleBlockCount(blocks(10), FIRST_WINDOW)).toBe(10);
        expect(visibleBlockCount(blocks(perScreen * 2), FIRST_WINDOW)).toBe(perScreen * 2);
        expect(visibleBlockCount([], FIRST_WINDOW)).toBe(0);
    });

    it("starts a long note with its first screens", () => {
        expect(visibleBlockCount(blocks(2000), FIRST_WINDOW)).toBe(perScreen);
    });

    it("reaches past a restored line", () => {
        const count = visibleBlockCount(blocks(2000), { ...FIRST_WINDOW, line: 5000 });
        expect(count).toBeGreaterThan(500);
        expect(count).toBeLessThan(560);
    });

    it("always shows at least one block, however large", () => {
        expect(visibleBlockCount(blocks(5, 500_000), FIRST_WINDOW)).toBe(1);
    });

    it("always gets to the end, with smaller steps on a slower machine", () => {
        const list = blocks(6000);
        const run = (tookMs: number) => {
            let shown = visibleBlockCount(list, FIRST_WINDOW);
            let step = FIRST_STEP_CHARS;
            let steps = 0;
            while (shown < list.length) {
                const next = visibleBlockCount(list, widerWindow(list, shown, step));
                expect(next).toBeGreaterThan(shown);
                shown = next;
                step = nextStepChars(step, tookMs);
                steps++;
            }
            return steps;
        };
        expect(run(20)).toBeLessThan(25);
        expect(run(5000)).toBeGreaterThan(300);
        expect(visibleBlockCount(list, WHOLE_NOTE)).toBe(6000);
    });
});
