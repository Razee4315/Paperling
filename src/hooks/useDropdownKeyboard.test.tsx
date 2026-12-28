import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useDropdownKeyboard } from "./useDropdownKeyboard";

function Menu({ close }: { close: () => void }) {
    const panel = useRef<HTMLDivElement>(null);
    const keyDown = useDropdownKeyboard(true, panel, close);
    return <div ref={panel} onKeyDown={keyDown}>
        <button hidden>Hidden</button>
        <button>Start</button>
        <input aria-label="Family" />
        <button>End</button>
    </div>;
}

afterEach(cleanup);

it("preserves text editing, IME and native field navigation inside a dropdown", () => {
    const close = vi.fn();
    render(<Menu close={close} />);
    const start = screen.getByText("Start");
    expect(start).toHaveFocus();
    fireEvent.keyDown(start, { key: "ArrowDown" });
    const field = screen.getByLabelText("Family");
    expect(field).toHaveFocus();
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
        expect(fireEvent.keyDown(field, { key })).toBe(true);
        expect(field).toHaveFocus();
    }
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
});
