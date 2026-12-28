import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Tour } from "./Tour";

afterEach(cleanup);

const button = (name: string) => screen.getByRole("button", { name });

describe("Tour by keyboard (TOUR-03)", () => {
    it("keeps Tab inside the card", () => {
        render(<Tour onClose={vi.fn()} />);
        const last = button("Show me around");
        expect(document.activeElement).toBe(last);
        fireEvent.keyDown(last, { key: "Tab" });
        expect(document.activeElement).toBe(button("Just start writing"));
    });

    it("leaves Enter to the focused button, so Skip skips", () => {
        const onClose = vi.fn();
        render(<Tour onClose={onClose} />);
        fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
        const skip = button("Skip tour");
        skip.focus();
        // Not prevented: the browser turns this Enter into a click on Skip.
        expect(fireEvent.keyDown(skip, { key: "Enter" })).toBe(true);
        expect(button("Skip tour")).toBe(skip);
        fireEvent.click(skip);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("keeps Back focused across steps, then returns to the primary action when Back disappears", () => {
        render(<Tour onClose={vi.fn()} />);
        fireEvent.click(button("Show me around"));
        fireEvent.click(button("Next"));
        const back = button("Back");
        back.focus();
        expect(fireEvent.keyDown(back, { key: "Enter" })).toBe(true);
        fireEvent.click(back);
        expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/Step 2 of 6/);
        expect(button("Back")).toHaveFocus();
        expect(fireEvent.keyDown(back, { key: "Enter" })).toBe(true);
        fireEvent.click(back);
        expect(button("Show me around")).toHaveFocus();
    });

    it("still advances on Enter from the main button and closes on Escape at every step", () => {
        const onClose = vi.fn();
        render(<Tour onClose={onClose} />);
        for (let step = 1; step <= 6; step++) {
            fireEvent.keyDown(document.activeElement!, { key: "Escape" });
            expect(onClose).toHaveBeenCalledTimes(step);
            if (step < 6) fireEvent.keyDown(document.activeElement!, { key: "Enter" });
        }
        expect(button("Open the guide")).toBeTruthy();
    });

    it("announces step progress and ignores held, composing and modified shortcuts", () => {
        render(<Tour onClose={vi.fn()} />);
        const card = screen.getByRole("dialog", { name: "Welcome tour" });
        expect(card).toHaveAccessibleDescription(/Step 1 of 6/);
        const start = button("Show me around");
        fireEvent.keyDown(start, { key: "ArrowRight", ctrlKey: true });
        fireEvent.keyDown(start, { key: "Enter", repeat: true });
        fireEvent.keyDown(start, { key: "Enter", isComposing: true });
        expect(card).toHaveAccessibleDescription(/Step 1 of 6/);
        fireEvent.click(start);
        expect(card).toHaveAccessibleDescription(/Step 2 of 6.*Read it, or edit it/);
        expect(button("Next")).toHaveFocus();
        expect(card.querySelector('[aria-live="polite"]')).toHaveAttribute("aria-atomic", "true");
    });
});
