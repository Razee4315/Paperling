import { describe, expect, it } from "vitest";
import { scoreItem } from "./CommandPalette";

const rank = (query: string, labels: string[]) =>
    labels
        .map((label) => ({ label, score: scoreItem(query, [label]) }))
        .filter((item) => item.score !== -1)
        .sort((a, b) => a.score - b.score)
        .map((item) => item.label);

describe("scoreItem", () => {
    const sorts = ["Sort lines A to Z", "Sort lines Z to A"];

    it("ranks the label typed word for word first. EDIT-04", () => {
        expect(rank("Sort lines Z to A", sorts)[0]).toBe("Sort lines Z to A");
        expect(rank("sort lines z to a", sorts)[0]).toBe("Sort lines Z to A");
        expect(rank("Z to A", sorts)[0]).toBe("Sort lines Z to A");
    });

    it("keeps matching multi-word queries in any order", () => {
        expect(scoreItem("fil new", ["New file"])).not.toBe(-1);
    });

    it("does not treat a single word as a phrase, so better matches still win", () => {
        expect(rank("file", ["Profile picture", "File history"])[0]).toBe("File history");
    });

    it("returns -1 when a term matches nothing", () => {
        expect(scoreItem("zzz", ["New file"])).toBe(-1);
    });
});

describe("CommandPalette visual-order execution", () => {
    it("runs the highlighted item in grouped visual order on Enter and ignores IME composing Enter", async () => {
        const React = await import("react");
        const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
        const { CommandPalette } = await import("./CommandPalette");
        const ran: string[] = [];
        const items = [
            { id: "a", label: "open", section: "Sec A", run: () => ran.push("a") },
            { id: "b", label: "xxopen", section: "Sec B", run: () => ran.push("b") },
            { id: "c", label: "xxxopen", section: "Sec A", run: () => ran.push("c") },
        ];
        render(React.createElement(CommandPalette, { isOpen: true, items, onClose: () => {} }));
        const input = screen.getByRole("combobox");
        fireEvent.change(input, { target: { value: "open" } });
        // ranked is [a, b, c], but grouped visual order is Sec A: [a, c], Sec B: [b]
        fireEvent.keyDown(input, { key: "ArrowDown" });
        // IME Enter during composition must not execute
        fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
        expect(ran).toEqual([]);
        // Real Enter executes visual index 1 = "c" (not ranked[1] = "b")
        fireEvent.keyDown(input, { key: "Enter" });
        expect(ran).toEqual(["c"]);
        cleanup();
    });
});

describe("Go to line in the command palette", () => {
    it("keeps malformed input open, then navigates to the last line if a valid number is past the end", async () => {
        const { createElement } = await import("react");
        const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
        const { CommandPalette } = await import("./CommandPalette");
        const lines: number[] = [];
        let closed = 0;
        const go = (line: number) => { expect(closed).toBe(1); lines.push(line); };
        try {
            render(createElement(CommandPalette, {
                isOpen: true, items: [], initialQuery: ":", lineCount: 9, onGoToLine: go, onClose: () => closed++,
            }));
            const input = screen.getByRole("combobox");
            for (const value of [":", ":0", ":-3", ":3.4", ":3abc", ":1e3", ":9007199254740992"]) {
                fireEvent.change(input, { target: { value } });
                const hint = screen.getByRole("option");
                expect(hint.getAttribute("aria-disabled")).toBe("true");
                fireEvent.click(hint);
                fireEvent.keyDown(input, { key: "Enter" });
            }
            expect(closed).toBe(0);
            expect(lines).toEqual([]);
            fireEvent.change(input, { target: { value: ": 12 " } });
            fireEvent.keyDown(input, { key: "Enter" });
            expect(closed).toBe(1);
            expect(lines).toEqual([9]);
        } finally {
            cleanup();
        }
    });

    it("leaves a line jump disabled without an open note", async () => {
        const { createElement } = await import("react");
        const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
        const { CommandPalette } = await import("./CommandPalette");
        let closed = false;
        try {
            render(createElement(CommandPalette, { isOpen: true, items: [], initialQuery: ":1", onClose: () => { closed = true; } }));
            expect(screen.getByRole("option").getAttribute("aria-disabled")).toBe("true");
            fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
            expect(closed).toBe(false);
        } finally {
            cleanup();
        }
    });

    it("keeps focus when the parent rerenders and ignores Escape while composing", async () => {
        const { createElement } = await import("react");
        const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
        const { CommandPalette } = await import("./CommandPalette");
        let closed = 0;
        const palette = () => createElement(CommandPalette, { isOpen: true, items: [], onClose: () => closed++ });
        const { rerender } = render(palette());
        try {
            const input = screen.getByRole("combobox");
            const close = screen.getByRole("button", { name: "Close" });
            close.focus();
            rerender(palette());
            expect(document.activeElement).toBe(close);
            fireEvent.keyDown(input, { key: "Escape", isComposing: true, keyCode: 229 });
            expect(closed).toBe(0);
            fireEvent.keyDown(input, { key: "Escape" });
            expect(closed).toBe(1);
        } finally {
            cleanup();
        }
    });
});

describe("palette focus hand-off (PAL-08)", () => {
    it.each(["keyboard", "pointer"])("releases the trap before a %s command moves focus", async (mode) => {
        const { createElement, useState } = await import("react");
        const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
        const { CommandPalette } = await import("./CommandPalette");
        let visibleAtRun = false;
        function Shell() {
            const [open, setOpen] = useState(false);
            const [covered, setCovered] = useState(true);
            const run = () => {
                visibleAtRun = !!screen.queryByRole("dialog") || !!screen.queryByText("Files");
                screen.getByLabelText("Destination").focus();
            };
            return createElement("div", null,
                createElement("button", { onClick: () => setOpen(true) }, "Commands"),
                covered && createElement("aside", null, "Files"),
                createElement("input", { "aria-label": "Destination" }),
                open && createElement(CommandPalette, {
                    isOpen: true, items: [{ id: "jump", label: "Jump", section: "Notes", run }],
                    onClose: () => setOpen(false),
                    onBeforeRun: (id: string) => { if (id === "jump") setCovered(false); },
                }),
            );
        }
        try {
            render(createElement(Shell));
            const trigger = screen.getByText("Commands");
            trigger.focus();
            fireEvent.click(trigger);
            fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
            expect(trigger).toHaveFocus();
            expect(screen.getByText("Files")).toBeInTheDocument();
            fireEvent.click(trigger);
            if (mode === "keyboard") fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
            else fireEvent.click(screen.getByRole("option", { name: "Jump" }));
            expect(visibleAtRun).toBe(false);
            expect(screen.getByLabelText("Destination")).toHaveFocus();
        } finally {
            cleanup();
        }
    });
});

describe("palette identity across translations and loading (PAL-06/07)", () => {
    it("updates open command labels once the active dictionary arrives", async () => {
        const { createElement } = await import("react");
        const { act, cleanup, render, screen } = await import("@testing-library/react");
        const { changeLocale, DICTS, ensureLocaleLoaded } = await import("../i18n");
        const { CommandPalette } = await import("./CommandPalette");
        changeLocale("en");
        delete DICTS.de;
        const items = [{ id: "file.history", label: "File history", section: "File", run: () => {} }];
        try {
            render(createElement(CommandPalette, { isOpen: true, items, onClose: () => {} }));
            expect(screen.getByRole("option")).toHaveTextContent("File history");
            act(() => { changeLocale("de"); });
            await act(async () => { await ensureLocaleLoaded("de"); });
            expect(screen.getByRole("option")).toHaveTextContent("Dateiverlauf");
        } finally {
            cleanup();
            changeLocale("system");
        }
    });

    it("ranks the English sort direction correctly in a translated palette", async () => {
        const { createElement } = await import("react");
        const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
        const { changeLocale, ensureAllLocalesLoaded } = await import("../i18n");
        const { CommandPalette } = await import("./CommandPalette");
        await ensureAllLocalesLoaded();
        changeLocale("de");
        const ran: string[] = [];
        const items = [
            { id: "edit.sortAsc", label: "Sort lines A to Z", section: "Edit", keywords: "sort ascending order", run: () => ran.push("asc") },
            { id: "edit.sortDesc", label: "Sort lines Z to A", section: "Edit", keywords: "sort descending reverse order", run: () => ran.push("desc") },
        ];
        try {
            render(createElement(CommandPalette, { isOpen: true, items, onClose: () => {} }));
            const input = screen.getByRole("combobox");
            for (const value of ["Sort lines Z to A", "Z to A", "Sort lines A to Z"]) {
                fireEvent.change(input, { target: { value } });
                fireEvent.keyDown(input, { key: "Enter" });
            }
            expect(ran).toEqual(["desc", "desc", "asc"]);
        } finally {
            cleanup();
            changeLocale("system");
        }
    });

    it.each(["keyboard", "pointer"])("keeps a %s choice on async reorder and never runs a replacement", async (mode) => {
        const { createElement } = await import("react");
        const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
        const { CommandPalette } = await import("./CommandPalette");
        const ran: string[] = [];
        const palette = (ids: string[]) => createElement(CommandPalette, {
            isOpen: true,
            items: ids.map((id) => ({ id, label: id, section: "Headings", run: () => ran.push(id) })),
            onClose: () => {},
        });
        const { rerender } = render(palette(["alpha", "beta", "gamma"]));
        try {
            const input = screen.getByRole("combobox");
            if (mode === "keyboard") fireEvent.keyDown(input, { key: "ArrowDown" });
            else fireEvent.mouseEnter(screen.getByRole("option", { name: "beta" }));
            rerender(palette(["arrival", "alpha", "beta", "gamma"]));
            expect(screen.getByRole("option", { selected: true }).textContent).toContain("beta");
            expect(input.getAttribute("aria-activedescendant")).toBe("palette-option-2");
            fireEvent.keyDown(input, { key: "Enter" });
            expect(ran).toEqual(["beta"]);

            rerender(palette(["arrival", "alpha", "gamma"]));
            expect(input.hasAttribute("aria-activedescendant")).toBe(false);
            fireEvent.keyDown(input, { key: "Enter" });
            expect(ran).toEqual(["beta"]);
            fireEvent.keyDown(input, { key: "ArrowUp" });
            fireEvent.keyDown(input, { key: "Enter" });
            fireEvent.change(input, { target: { value: "alpha" } });
            fireEvent.keyDown(input, { key: "Enter" });
            expect(ran).toEqual(["beta", "gamma", "alpha"]);
        } finally {
            cleanup();
        }
    });
});
