import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useToast } from "../hooks/useToast";
import { ToastStack } from "./Toast";

afterEach(() => { cleanup(); vi.useRealTimers(); });

it("keeps a failure visible during a burst and merges repeated messages", () => {
    const { result } = renderHook(() => useToast());
    act(() => {
        result.current.showToast("Could not save", "error");
        for (const text of ["A", "B", "C", "C"]) result.current.showToast(text);
    });
    expect(result.current.toasts.map((toast) => toast.message)).toEqual(["Could not save", "B", "C"]);
});

it("pauses a toast for mouse and keyboard users and lets them dismiss it", () => {
    vi.useFakeTimers();
    const dismiss = vi.fn();
    render(<ToastStack toasts={[{ id: 2, type: "error", message: "Not saved", duration: 1000 }]} onDismiss={dismiss} />);
    const alert = screen.getByRole("alert");
    const button = screen.getByRole("button", { name: "Dismiss" });
    fireEvent.mouseEnter(alert);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(dismiss).not.toHaveBeenCalled();
    act(() => button.focus());
    fireEvent.mouseLeave(alert);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(dismiss).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(dismiss).toHaveBeenCalledWith(2);
});

it("resumes automatic dismissal after the reader leaves", () => {
    vi.useFakeTimers();
    const dismiss = vi.fn();
    render(<ToastStack toasts={[{ id: 4, type: "success", message: "Saved", duration: 1000 }]} onDismiss={dismiss} />);
    const status = screen.getByRole("status");
    fireEvent.mouseEnter(status);
    fireEvent.mouseLeave(status);
    act(() => { vi.advanceTimersByTime(1500); });
    expect(dismiss).toHaveBeenCalledWith(4);
});
