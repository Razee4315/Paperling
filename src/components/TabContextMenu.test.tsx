import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TabContextMenu } from "./TabContextMenu";

const platform = vi.hoisted(() => ({ IS_MOBILE: false, IS_TOUCH: false }));
vi.mock("../utils/platform", () => platform);

afterEach(() => {
    cleanup();
    platform.IS_MOBILE = false;
    platform.IS_TOUCH = false;
    vi.restoreAllMocks();
});

it("keeps desktop outside clicks available without a touch backdrop", () => {
    const close = vi.fn();
    const outside = vi.fn();
    render(<>
        <button onClick={outside}>Other</button>
        <TabContextMenu x={12} y={24} onClose={close} actions={[{ label: "Pin", icon: "push_pin", onClick: vi.fn() }]} />
    </>);
    expect(document.querySelector("[data-context-backdrop]")).toBeNull();
    fireEvent.mouseDown(screen.getByRole("menuitem"));
    expect(close).not.toHaveBeenCalled();
    const other = screen.getByRole("button", { name: "Other" });
    fireEvent.mouseDown(other);
    fireEvent.click(other);
    expect(close).toHaveBeenCalledOnce();
    expect(outside).toHaveBeenCalledOnce();
});

it.each(["mouse", "assistive"])("allows a fresh %s action after a cancelled press on a touch desktop", (source) => {
    platform.IS_TOUCH = true;
    const close = vi.fn(), action = vi.fn();
    render(<TabContextMenu x={12} y={24} onClose={close}
        actions={[{ label: "Pin", icon: "push_pin", onClick: action }]} />);
    expect(document.querySelector("[data-context-backdrop]")).toBeNull();
    const pin = screen.getByRole("menuitem", { name: "Pin" });
    fireEvent.pointerDown(pin, { pointerType: "touch" });
    fireEvent.pointerCancel(pin, { pointerType: "touch" });
    fireEvent.click(pin, { detail: 1 });
    expect(action).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    if (source === "mouse") {
        fireEvent.pointerDown(pin, { pointerType: "mouse" });
        fireEvent.mouseDown(pin);
        fireEvent.pointerUp(pin, { pointerType: "mouse" });
        fireEvent.click(pin, { detail: 1 });
    } else fireEvent.click(pin, { detail: 0 });
    expect(action).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
});

it("fits the visible safe area and retains focus across phone keyboard and viewport changes", () => {
    platform.IS_MOBILE = true;
    const viewport = Object.assign(new EventTarget(), { width: 640, height: 160, offsetLeft: 0, offsetTop: 0 });
    const root = document.documentElement;
    const original = root.getAttribute("style");
    const close = vi.fn();
    const actions = Array.from({ length: 7 }, (_, i) => ({ label: "Item " + i, icon: "add", onClick: vi.fn() }));
    vi.stubGlobal("innerWidth", 640);
    vi.stubGlobal("innerHeight", 360);
    vi.stubGlobal("visualViewport", viewport);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(318);
    try {
        root.style.setProperty("--safe-area-left", "40px");
        root.style.setProperty("--safe-area-right", "24px");
        root.style.setProperty("--safe-area-top", "12px");
        root.style.setProperty("--safe-area-bottom", "16px");
        root.style.setProperty("--keyboard-inset", "200px");
        render(<TabContextMenu x={635} y={358} onClose={close} actions={actions} />);
        const menu = screen.getByRole("menu");
        const panel = menu.closest("section")!;
        expect(panel.style.left).toBe("388px");
        expect(panel.style.top).toBe("20px");
        expect(panel.style.maxHeight).toBe("132px");
        fireEvent.keyDown(menu, { key: "End" });
        panel.scrollTop = 36;
        viewport.width = 180;
        viewport.dispatchEvent(new Event("resize"));
        expect(panel.style.left).toBe("48px");
        expect(panel.style.width).toBe("124px");
        expect(panel.scrollTop).toBe(36);
        root.style.setProperty("--keyboard-inset", "0px");
        viewport.height = 360;
        window.dispatchEvent(new Event("resize"));
        expect(panel.style.maxHeight).toBe("316px");
        expect(screen.getByRole("menuitem", { name: "Item 6" })).toHaveFocus();
        expect(close).not.toHaveBeenCalled();
    } finally {
        vi.unstubAllGlobals();
        if (original === null) root.removeAttribute("style");
        else root.setAttribute("style", original);
    }
});

it.each([
    [620, 322, 594, 648], // save confirmation across one edge, room below
    [620, 322, 630, 582], // no room below
    [620, 404, 594, 620], // toast off to the right
    [400, 322, 594, 400], // menu already clear
])("places a menu at y=%i around an existing toast at (%i, %i)", (y, x, toastTop, expected) => {
    const { getByTestId } = render(<div data-testid="toast" data-toast-stack="" />);
    const stack = getByTestId("toast");
    vi.spyOn(stack, "getBoundingClientRect").mockReturnValue(new DOMRect(x, toastTop, 156, 46));
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
    vi.stubGlobal("innerHeight", 720);
    vi.stubGlobal("innerWidth", 800);
    vi.stubGlobal("visualViewport", undefined);
    try {
        const menu = () => <TabContextMenu x={176} y={y} onClose={vi.fn()}
            actions={[{ label: "Pin", icon: "push_pin", onClick: vi.fn() }]} />;
        const { rerender } = render(menu());
        const panel = screen.getByRole("menu").closest("section")!;
        expect(panel.style.top).toBe(expected + "px");
        stack.removeAttribute("data-toast-stack");
        rerender(menu());
        expect(panel.style.top).toBe(expected + "px");
    } finally {
        vi.unstubAllGlobals();
    }
});

it("keeps the last command reachable in a short viewport and consumes Back exactly once", () => {
    const { getByTestId } = render(<div data-testid="toast" data-toast-stack="" />);
    vi.spyOn(getByTestId("toast"), "getBoundingClientRect").mockReturnValue(new DOMRect(110, 249, 156, 46));
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(283);
    vi.stubGlobal("innerHeight", 375);
    vi.stubGlobal("innerWidth", 375);
    vi.stubGlobal("visualViewport", undefined);
    const close = vi.fn();
    const activate = vi.fn();
    const actions = Array.from({ length: 6 }, (_, i) => ({ label: "Item " + i, icon: "add", onClick: activate }));
    try {
        const { unmount } = render(<TabContextMenu x={52} y={44} onClose={close} actions={actions} />);
        const menu = screen.getByRole("menu");
        const panel = menu.closest("section")!;
        expect(panel.style.top).toBe("8px");
        expect(panel.style.maxHeight).toBe("233px");
        fireEvent.keyDown(menu, { key: "End" });
        expect(screen.getByRole("menuitem", { name: "Item 5" })).toHaveFocus();
        const back = () => window.dispatchEvent(new Event("paperling:overlay-back", { cancelable: true }));
        expect(back()).toBe(false);
        unmount();
        expect(back()).toBe(true);
        expect(close).toHaveBeenCalledOnce();
        expect(activate).not.toHaveBeenCalled();
    } finally {
        vi.unstubAllGlobals();
    }
});
