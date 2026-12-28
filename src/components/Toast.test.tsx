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

it.each(["error", "info"] as const)("keeps a refreshed %s and its focus when the stack fills", (type) => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useToast());
    act(() => {
        result.current.showToast("A", type);
        result.current.showToast("B", type === "error" ? "error" : "success");
        result.current.showToast("C", "error");
    });
    const original = result.current.toasts;
    const display = () => <ToastStack toasts={result.current.toasts} onDismiss={result.current.dismissToast} />;
    const { rerender } = render(display());
    const button = screen.getByRole("button", { name: "Dismiss", description: "A" });
    act(() => button.focus());
    act(() => result.current.showToast("A", type));
    rerender(display());
    act(() => result.current.showToast("D", "error"));
    rerender(display());
    expect(result.current.toasts.map((item) => item.message)).toEqual(["A", "C", "D"]);
    expect(result.current.toasts[0].id).toBe(original[0].id);
    expect(result.current.toasts[1]).toBe(original[2]);
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(result.current.toasts.map((item) => item.message)).toEqual(["C", "D"]);
});

it("keeps the existing stack when a confirmation cannot displace any error", () => {
    const { result } = renderHook(() => useToast());
    act(() => { for (const label of ["A", "B", "C"]) result.current.showToast(label, "error"); });
    const errors = result.current.toasts;
    act(() => result.current.showToast("Copied"));
    expect(result.current.toasts).toBe(errors);
});

it.each(["saved", "failed", "cancelled"])("retires only the pending notice when a conflict copy is %s (TOAST-03)", (outcome) => {
    const { result } = renderHook(() => useToast());
    const copy = Symbol();
    act(() => {
        result.current.showToast("Another notice", "info");
        result.current.showToast("Other file", "success");
        result.current.showToast("Save in progress", "info", copy);
    });
    act(() => {
        result.current.showToast("Save in progress", "info", copy);
        result.current.dismissInfo(copy);
        if (outcome === "saved") result.current.showToast("Copy saved", "success");
        if (outcome === "failed") result.current.showToast("Copy failed", "error");
    });
    const expected = ["Another notice", "Other file"];
    if (outcome !== "cancelled") expected.push(outcome === "saved" ? "Copy saved" : "Copy failed");
    expect(result.current.toasts.map((item) => item.message)).toEqual(expected);
});

it("keeps a save warning renewed by a different operation before the copy finishes", () => {
    const { result } = renderHook(() => useToast());
    const copy = Symbol();
    act(() => result.current.showToast("Save in progress", "info", copy));
    const original = result.current.toasts;
    act(() => {
        result.current.showToast("Save in progress", "info");
        result.current.dismissInfo(copy);
    });
    expect(result.current.toasts).toHaveLength(1);
    expect(result.current.toasts[0].id).toBe(original[0].id);
});

it("ignores a queued expiry in the same batch as a refresh, then expires the latest message", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useToast());
    const notify = () => result.current.showToast("Saved");
    act(notify);
    const dismiss = vi.fn(result.current.dismissToast);
    const display = () => <ToastStack toasts={result.current.toasts} onDismiss={dismiss} />;
    const { rerender } = render(display());
    const { id, duration } = result.current.toasts[0];
    for (let i = 0; i < 2; i++) {
        const current = result.current.toasts[0];
        act(() => { vi.advanceTimersByTime(duration + 199); });
        expect(dismiss).not.toHaveBeenCalled();
        act(() => {
            notify();
            vi.advanceTimersByTime(1);
        });
        expect(dismiss).toHaveBeenCalledExactlyOnceWith(id, current.refreshed ?? id);
        expect(result.current.toasts[0]?.id).toBe(id);
        dismiss.mockClear();
        rerender(display());
    }
    act(() => { vi.advanceTimersByTime(duration + 200); });
    expect(result.current.toasts).toEqual([]);
});

it("renews a repeated message without replacing its focused dismissal control", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useToast());
    act(() => result.current.showToast("Save failed", "error"));
    const display = () => <ToastStack toasts={result.current.toasts} onDismiss={result.current.dismissToast} />;
    const { rerender } = render(display());
    const button = screen.getByRole("button", { name: "Dismiss" });
    act(() => button.focus());
    act(() => result.current.showToast("Save failed", "error"));
    rerender(display());
    act(() => { vi.advanceTimersByTime(6000); });
    expect(button).toHaveFocus();
    expect(result.current.toasts).toHaveLength(1);
    act(() => button.blur());
    act(() => { vi.advanceTimersByTime(6000); });
    expect(result.current.toasts).toHaveLength(0);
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

it("reveals a save error when the keyboard reduces the stack to one row without stealing focus", () => {
    vi.useFakeTimers();
    const dismiss = vi.fn();
    render(<><input aria-label="Name" /><ToastStack toasts={[
        { id: 1, type: "info", message: "Checking", duration: 2600 },
        { id: 2, type: "error", message: "Save failed", duration: 5000 },
        { id: 3, type: "success", message: "Copied", duration: 2000 },
    ]} onDismiss={dismiss} /></>);
    const field = screen.getByRole("textbox");
    field.focus();
    const alert = screen.getByRole("alert");
    const stack = alert.closest<HTMLElement>("[data-toast-stack]")!;
    // jsdom has no layout. Model three rows clipped to one visible row.
    Object.defineProperties(stack, { clientHeight: { value: 56 }, scrollHeight: { value: 184 } });
    Object.defineProperty(stack.children[1], "offsetTop", { value: 64 });
    fireEvent(window, new Event("paperling:keyboard-resize"));
    expect(stack.scrollTop).toBe(64);
    expect(field).toHaveFocus();
    expect(alert).toHaveTextContent("Save failed");
    const controls = screen.getAllByRole("button", { name: "Dismiss" });
    expect(controls[1]).toHaveAccessibleDescription("Save failed");
    act(() => controls[0].focus());
    stack.scrollTop = 64; // simulate a layout change with the control focused
    fireEvent(window, new Event("paperling:keyboard-resize"));
    expect(stack.scrollTop).toBe(0);
    expect(stack.style.pointerEvents).toBe("auto");
    act(() => field.focus());
    expect(stack.scrollTop).toBe(64);
    fireEvent.click(controls[1]);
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
    expect(dismiss).toHaveBeenCalledExactlyOnceWith(4, 4);
});
