import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useScrollSync } from "./useScrollSync";

afterEach(() => {
    cleanup();
    document.body.replaceChildren();
});

describe("split-pane gestures (SYNC-03)", () => {
    it.each(["wheel", "pointerdown", "touchstart", "keydown"])("accepts %s from the pane that just followed a scroll", (type) => {
        const { result } = renderHook(() => useScrollSync("split"));
        const code = vi.fn(), preview = vi.fn(), cancelPendingScroll = vi.fn();
        result.current.registerCodeScroller({ setFraction: code });
        result.current.registerPreviewScroller({ setFraction: preview, cancelPendingScroll });
        document.body.insertAdjacentHTML("beforeend",
            '<main data-preview-pane><p>Reader</p></main><div class="cm-editor"><div></div></div>');
        const reader = document.querySelector("main p")!;
        const editor = document.querySelector(".cm-editor div")!;
        const gesture = (target: Element) => fireEvent(target, type === "keydown"
            ? new KeyboardEvent("keydown", { bubbles: true, key: "PageDown" })
            : new Event(type, { bubbles: true }));
        result.current.onCodeScrollFraction(0.7);
        expect(preview).toHaveBeenCalledWith(0.7);
        gesture(document.body);
        fireEvent.keyDown(reader, { key: "Control" });
        fireEvent.wheel(reader, { ctrlKey: true });
        result.current.onPreviewScrollFraction(0.69);
        expect(code).not.toHaveBeenCalled();
        expect(cancelPendingScroll).not.toHaveBeenCalled();
        gesture(reader);
        result.current.onPreviewScrollFraction(0.6);
        expect(cancelPendingScroll).toHaveBeenCalledOnce();
        expect(code).toHaveBeenCalledWith(0.6);
        gesture(editor);
        result.current.onCodeScrollFraction(0.5);
        expect(preview).toHaveBeenLastCalledWith(0.5);
    });
});
