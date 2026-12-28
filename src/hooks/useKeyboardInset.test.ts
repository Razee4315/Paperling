import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useKeyboardInset } from "./useKeyboardInset";

vi.mock("../utils/platform", () => ({ IS_MOBILE: true }));

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.getElementById("ime-test")?.remove();
});

it.each([false, true])("reveals the first field even if focus precedes resize (layout resized %s)", (resized) => {
    vi.useFakeTimers();
    const root = document.documentElement;
    const height = vi.spyOn(root, "clientHeight", "get").mockReturnValue(800);
    const visual = Object.assign(new EventTarget(), { height: 800, scale: 1, offsetTop: 0 });
    vi.stubGlobal("visualViewport", visual);
    const field = document.createElement("textarea");
    field.id = "ime-test";
    field.scrollIntoView = vi.fn();
    document.body.appendChild(field);
    const hook = renderHook(() => useKeyboardInset());
    field.focus();
    expect(field.scrollIntoView).not.toHaveBeenCalled();
    visual.height = 500;
    if (resized) height.mockReturnValue(500);
    act(() => {
        visual.dispatchEvent(new Event("resize"));
        vi.advanceTimersByTime(300);
    });
    expect(field.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(root.style.getPropertyValue("--keyboard-inset")).toBe(resized ? "0px" : "300px");
    expect(root).toHaveClass("kb-open");
    hook.unmount();
    expect(root).not.toHaveClass("kb-open");
    expect(root.style.getPropertyValue("--keyboard-inset")).toBe("");
});

it("keeps the same-width baseline across a blur and refocus under adjustResize", () => {
    vi.useFakeTimers();
    const root = document.documentElement;
    const height = vi.spyOn(root, "clientHeight", "get").mockReturnValue(760);
    const width = vi.spyOn(root, "clientWidth", "get").mockReturnValue(375);
    const visual = Object.assign(new EventTarget(), { height: 760, scale: 1, offsetTop: 0 });
    vi.stubGlobal("visualViewport", visual);
    const fields = document.createElement("div");
    fields.id = "ime-test";
    const first = document.createElement("input");
    const second = document.createElement("textarea");
    fields.append(first, second);
    document.body.appendChild(fields);
    const resize = (to: number) => {
        height.mockReturnValue(to);
        visual.height = to;
        visual.dispatchEvent(new Event("resize"));
    };
    const { unmount } = renderHook(() => useKeyboardInset());
    first.focus();
    resize(460);
    expect(root).toHaveClass("kb-open");
    expect(root.style.getPropertyValue("--keyboard-inset")).toBe("0px");

    first.blur();
    resize(460);
    expect(root).toHaveClass("kb-open");
    second.focus();
    vi.advanceTimersByTime(1);
    expect(root).toHaveClass("kb-open");

    second.blur();
    vi.advanceTimersByTime(1);
    expect(root).not.toHaveClass("kb-open");
    resize(460);
    first.focus();
    expect(root).toHaveClass("kb-open");
    resize(760);
    expect(root).not.toHaveClass("kb-open");

    // Rotation establishes a different baseline and must accept a shorter screen.
    width.mockReturnValue(760);
    resize(375);
    expect(root).not.toHaveClass("kb-open");
    resize(255);
    expect(root).toHaveClass("kb-open");
    // Rotate directly to a keyboard-sized frame with no idle resize.
    width.mockReturnValue(375);
    resize(460);
    expect(root).toHaveClass("kb-open");
    expect(root.style.getPropertyValue("--keyboard-inset")).toBe("0px");
    resize(760);
    expect(root).not.toHaveClass("kb-open");
    resize(641);
    expect(root).not.toHaveClass("kb-open");
    resize(640);
    expect(root).toHaveClass("kb-open");
    first.blur();
    unmount();
    vi.runOnlyPendingTimers();
    expect(root).not.toHaveClass("kb-open");
    expect(root.style.getPropertyValue("--keyboard-inset")).toBe("");
});

it("accepts a same-width portrait split-screen resize while no input is focused", () => {
    const root = document.documentElement;
    const height = vi.spyOn(root, "clientHeight", "get").mockReturnValue(800);
    vi.spyOn(root, "clientWidth", "get").mockReturnValue(375);
    const visual = Object.assign(new EventTarget(), { height: 800, scale: 1, offsetTop: 0 });
    vi.stubGlobal("visualViewport", visual);
    const field = document.createElement("textarea");
    field.id = "ime-test";
    document.body.appendChild(field);
    const resize = (to: number) => {
        height.mockReturnValue(to);
        visual.height = to;
        visual.dispatchEvent(new Event("resize"));
    };
    renderHook(() => useKeyboardInset());
    // The visual viewport can report the smaller frame first.
    visual.height = 460;
    visual.dispatchEvent(new Event("resize"));
    resize(460);
    field.focus();
    expect(root).not.toHaveClass("kb-open");
    resize(260);
    expect(root).toHaveClass("kb-open");
    resize(460);
    expect(root).not.toHaveClass("kb-open");
});
