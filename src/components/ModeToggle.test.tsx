import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { disableBinding, formatShortcut, setBindingOverride } from "../config/keybindings";
import { ModeToggle } from "./ModeToggle";

const platform = vi.hoisted(() => ({ IS_TOUCH: false }));
vi.mock("../utils/platform", async (original) => ({
    ...await original<typeof import("../utils/platform")>(),
    get IS_TOUCH() { return platform.IS_TOUCH; },
}));

afterEach(cleanup);

describe("mode selection (#232)", () => {
    it("refreshes the split hint when a shortcut changes without changing views", () => {
        render(<ModeToggle mode="preview" onSetMode={vi.fn()} />);
        const split = screen.getByRole("button", { name: "Split view" });
        const before = split.title;
        try {
            act(() => setBindingOverride("toggleSplit", { key: "u", mod: true, shift: true }));
            expect(split.title).not.toBe(before);
            expect(split.title).toContain(formatShortcut("toggleSplit"));
            act(() => disableBinding("toggleSplit"));
            expect(split.title).toBe("Split view");
        } finally {
            act(() => setBindingOverride("toggleSplit", null));
        }
    });

    it("exposes the active mode and changes mode on click", () => {
        const onSetMode = vi.fn();
        const { rerender } = render(<ModeToggle mode="code" onSetMode={onSetMode} />);
        expect(screen.getByRole("button", { name: "Edit mode" })).toHaveAttribute("aria-pressed", "true");
        fireEvent.click(screen.getByRole("button", { name: "Reader mode" }));
        expect(onSetMode).toHaveBeenCalledWith("preview");
        rerender(<ModeToggle mode="preview" onSetMode={onSetMode} />);
        expect(screen.getByRole("button", { name: "Reader mode" })).toHaveAttribute("aria-pressed", "true");
        expect(screen.getByRole("button", { name: "Edit mode" })).toHaveAttribute("aria-pressed", "false");
    });

    it("names every view, not just the active one (MODE-04)", () => {
        render(<ModeToggle mode="preview" onSetMode={vi.fn()} />);
        for (const label of ["Reader", "Split", "Edit"]) expect(screen.getByText(label)).toBeInTheDocument();
    });

    it("fits into the tab row without covering the editor", () => {
        render(<ModeToggle mode="split" onSetMode={vi.fn()} />);
        const group = screen.getByRole("group", { name: "View mode toggle" });
        expect(group).not.toHaveClass("fixed");
        expect(group.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
    });

    it("fills the taller tab row on a touch desktop", () => {
        platform.IS_TOUCH = true;
        try {
            render(<ModeToggle mode="split" onSetMode={vi.fn()} />);
            expect(screen.getByRole("group")).toHaveClass("self-stretch");
            for (const button of screen.getAllByRole("button")) expect(button).toHaveClass("h-11");
            const active = screen.getByRole("group").querySelector('[aria-pressed="true"]');
            expect(active).toHaveClass("inset-ring-1", "focus-visible:-outline-offset-4");
            expect(active).not.toHaveClass("ring-1");
        } finally { platform.IS_TOUCH = false; }
    });
});
