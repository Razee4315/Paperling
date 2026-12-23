import { describe, expect, it } from "vitest";
import { setShownTask, setTaskAtLine } from "./taskToggle";

describe("setTaskAtLine (TASK-02)", () => {
    it.each([
        ["- [ ] a", "- [x] a"],
        ["* [ ] a", "* [x] a"],
        ["1. [ ] a", "1. [x] a"],
        ["12) [ ] a", "12) [x] a"],
        ["    3. [ ] nested", "    3. [x] nested"],
        ["> - [ ] quoted", "> - [x] quoted"],
        ["> > 1. [ ] deep", "> > 1. [x] deep"],
        [">- [ ] tight", ">- [x] tight"],
        ["- 1. [ ] item in item", "- 1. [x] item in item"],
    ])("ticks %j", (before, after) => {
        expect(setTaskAtLine(`x\n${before}\ny`, 2, true)).toBe(`x\n${after}\ny`);
        expect(setTaskAtLine(`x\n${after}\ny`, 2, false)).toBe(`x\n${before}\ny`);
    });

    it("keeps CRLF line endings and every other byte", () => {
        expect(setTaskAtLine("a\r\n1. [ ] b\r\n- [ ] c\r\n", 2, true)).toBe("a\r\n1. [x] b\r\n- [ ] c\r\n");
    });

    it.each(["plain", "> [ ] not a task", "[ ] not a task", "- [link](x)", "- [ ]no space", ""])("refuses %j", (line) => {
        expect(setTaskAtLine(line, 1, true)).toBeNull();
    });

    it("refuses a line outside the document", () => {
        expect(setTaskAtLine("- [ ] a", 2, true)).toBeNull();
        expect(setTaskAtLine("- [ ] a", 0, true)).toBeNull();
    });
});

describe("setShownTask (TASK-04)", () => {
    it("takes a tick back before the preview has caught up", () => {
        expect(setShownTask("- [ ] a\n- [ ] b", "- [x] a\n- [ ] b", 1, false)).toBe("- [ ] a\n- [ ] b");
    });

    it("writes nothing when another task moved into that line", () => {
        expect(setShownTask("- [ ] a", "- [x] new\n- [ ] a", 1, false)).toBeNull();
    });

    it("ticks the task that was clicked, not a new one above or below it (TASK-05)", () => {
        expect(setShownTask("- [ ] A", "- [ ] B\n- [ ] A", 1, true)).toBe("- [ ] B\n- [x] A");
        expect(setShownTask("- [ ] A\n- [ ] C", "- [ ] A\n- [ ] B\n- [ ] C", 2, true)).toBe("- [ ] A\n- [ ] B\n- [x] C");
        expect(setShownTask("- [ ] A\n- [ ] C", "- [ ] A\n- [ ] B\n- [ ] C", 1, true)).toBe("- [x] A\n- [ ] B\n- [ ] C");
        expect(setShownTask("- [ ] A", "- [ ] A and more", 1, true)).toBe("- [x] A and more");
        // The clicked one was deleted, its neighbour looks alike.
        expect(setShownTask("- [ ] A\n- [ ] B", "- [ ] B", 1, true)).toBeNull();
    });

    it("keeps what was typed elsewhere in the meantime", () => {
        expect(setShownTask("- [ ] a\n\ntext", "- [ ] a\n\ntext and more", 1, true)).toBe("- [x] a\n\ntext and more");
    });
});
