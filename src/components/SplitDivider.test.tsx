import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SplitDivider } from "./SplitDivider";

afterEach(cleanup);

it("announces the actual percentage and supports nudging, extremes and reset", () => {
    const onDrag = vi.fn();
    render(<SplitDivider ratio={0.6} onDrag={onDrag} containerRef={{ current: null }} />);
    const handle = screen.getByRole("separator");
    expect(handle).toHaveAttribute("aria-valuenow", "60");
    expect(handle).toHaveAttribute("aria-valuemin", "20");
    expect(handle).toHaveAttribute("aria-valuemax", "80");
    for (const [key, value] of [["ArrowLeft", 0.58], ["ArrowRight", 0.62], ["Home", 0.2], ["End", 0.8], ["Enter", 0.5]] as const) {
        fireEvent.keyDown(handle, { key });
        expect(onDrag.mock.lastCall?.[0]).toBeCloseTo(value);
    }
    fireEvent.keyDown(handle, { key: "ArrowLeft", altKey: true });
    expect(onDrag).toHaveBeenCalledTimes(5);
});

it("uses the padded pane width, ignores other pointers and resets the cursor on cancellation", () => {
    const pane = document.createElement("div");
    pane.style.padding = "0 100px";
    pane.getBoundingClientRect = () => ({ left: 0, width: 1000 } as DOMRect);
    const onDrag = vi.fn();
    render(<SplitDivider onDrag={onDrag} ratio={0.5} containerRef={{ current: pane }} />);
    const handle = screen.getByRole("separator");
    handle.setPointerCapture = vi.fn();
    handle.getBoundingClientRect = () => ({ left: 500, width: 4 } as DOMRect);
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 500 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 500 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 700 });
    expect(onDrag).toHaveBeenCalledExactlyOnceWith(0.75);
    fireEvent.pointerCancel(handle, { pointerId: 1 });
    expect(document.body.style.cursor).toBe("");
});

it("keeps the panes steady when a finger lands near the far edge of the wider touch target", () => {
    const pane = document.createElement("div");
    pane.getBoundingClientRect = () => ({ left: 0, width: 1000 } as DOMRect);
    const onDrag = vi.fn();
    render(<SplitDivider onDrag={onDrag} ratio={0.5} containerRef={{ current: pane }} />);
    const handle = screen.getByRole("separator");
    expect(handle).toHaveClass("any-pointer-coarse:w-6");
    handle.getBoundingClientRect = () => ({ left: 500, width: 24 } as DOMRect);
    handle.setPointerCapture = vi.fn();
    const pointer = { pointerId: 1, pointerType: "touch", button: 0, clientX: 522 };
    fireEvent.pointerDown(handle, pointer);
    fireEvent.pointerMove(handle, pointer);
    expect(onDrag).toHaveBeenLastCalledWith(0.5);
    fireEvent.pointerMove(handle, { ...pointer, clientX: 622 });
    expect(onDrag).toHaveBeenLastCalledWith(0.6);
    fireEvent.pointerUp(handle, pointer);
    fireEvent.pointerMove(handle, pointer);
    expect(onDrag).toHaveBeenCalledTimes(2);
});
