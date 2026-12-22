import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ModeToggle } from "./ModeToggle";

afterEach(cleanup);

describe("mode selection (#232)", () => {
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
});
