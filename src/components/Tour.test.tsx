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
});
