import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StatsDialog } from "./StatsDialog";

afterEach(cleanup);

it("keeps the same focus trap across parent renders and respects composing Escape", () => {
    const onClose = vi.fn();
    const { rerender } = render(<StatsDialog isOpen content="Hello" onClose={vi.fn()} />);
    const close = screen.getByRole("button", { name: "Close statistics" });
    expect(close).toHaveFocus();
    rerender(<StatsDialog isOpen content="Hello again" onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "Document statistics" });
    expect(dialog).toHaveAccessibleDescription(/Reading time assumes/);
    expect(screen.getByText("Characters (no spaces)").nextElementSibling).toHaveTextContent(/^10$/);
    expect(fireEvent.keyDown(close, { key: "Tab" })).toBe(false);
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
});

it("rounds near-hour reading times without showing 60 minutes after an hour", () => {
    render(<StatsDialog isOpen content={"a ".repeat(23990)} onClose={vi.fn()} />);
    expect(screen.getByText("2h")).toBeInTheDocument();
});
