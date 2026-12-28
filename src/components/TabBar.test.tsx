import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TabBar, tabIndexAtX, tabShiftFor } from "./TabBar";
import { Modal } from "./Modal";
import { TabContextMenu } from "./TabContextMenu";

const platform = vi.hoisted(() => ({ IS_TOUCH: false, IS_MOBILE: false }));
vi.mock("../utils/platform", () => platform);

// jsdom doesn't implement scrollIntoView; TabBar's active-tab effect calls it.
beforeAll(() => {
    Element.prototype.scrollIntoView = vi.fn();
});
// Vitest globals are off, so testing-library doesn't auto-unmount between tests.
afterEach(() => {
    cleanup();
    platform.IS_MOBILE = false;
    platform.IS_TOUCH = false;
});

const fileGroup = () => screen.getByRole("group", { name: "Open files" });
const documentButtons = () => screen.getAllByRole("button").filter((el) => el.hasAttribute("data-tab-select"));

function renderTabs(dirtyStates: { name: string; dirty: boolean }[]) {
    return render(
        <TabBar
            tabs={dirtyStates.map((t, i) => ({
                id: `tab-${i}`,
                name: t.name,
                label: t.name,
                dirty: t.dirty,
            }))}
            activeId="tab-0"
            onSelect={vi.fn()}
            onClose={vi.fn()}
            onNewTab={vi.fn()}
        />,
    );
}

describe("TabBar unsaved indicator", () => {
    it("marks dirty tabs with a bullet next to the name and in the accessible name", () => {
        renderTabs([
            { name: "notes.md", dirty: true },
            { name: "other.md", dirty: false },
        ]);

        // A fixed, geometric marker reserves the same space on clean tabs.
        const bullet = (name: string) =>
            screen.getByRole("button", { name: new RegExp(`^${name.replace(".", "\\.")}`) }).querySelector("[data-tab-dirty]")!;
        expect(bullet("notes.md")).toHaveAttribute("aria-hidden", "true");
        expect(bullet("notes.md").className).not.toContain("invisible");
        expect(bullet("other.md").className).toContain("invisible");
        const close = screen.getByRole("button", { name: "Close notes.md" });
        expect(close.querySelector("[data-dot]")).toBeNull();
        expect(close.querySelector('svg[aria-hidden="true"]')).toHaveAttribute("viewBox", "0 0 16 16");
        expect(close).toHaveAccessibleName("Close notes.md");
        expect(screen.getByText("notes.md")).toBeInTheDocument();

        // Accessible name exposes unsaved state for screen readers.
        expect(screen.getByRole("button", { name: "notes.md (unsaved changes)" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "other.md" })).toBeInTheDocument();
    });
});

describe("tabIndexAtX", () => {
    const rects = [{ left: 0, right: 100 }, { left: 100, right: 200 }, { left: 200, right: 300 }];
    it("finds the tab under the pointer and clamps past either end. TABS-24", () => {
        expect(tabIndexAtX(rects, -20)).toBe(0);
        expect(tabIndexAtX(rects, 50)).toBe(0);
        expect(tabIndexAtX(rects, 150)).toBe(1);
        expect(tabIndexAtX(rects, 299)).toBe(2);
        expect(tabIndexAtX(rects, 900)).toBe(2);
        expect(tabIndexAtX([], 10)).toBe(-1);
    });
});

describe("tabShiftFor", () => {
    it("slides the tabs between origin and slot toward the origin. TABS-24", () => {
        // Dragging tab 0 right to slot 2: tabs 1 and 2 move left one width.
        expect([0, 1, 2, 3].map((i) => tabShiftFor(i, 0, 2, 100))).toEqual([0, -100, -100, 0]);
        // Dragging tab 3 left to slot 1: tabs 1 and 2 move right.
        expect([0, 1, 2, 3].map((i) => tabShiftFor(i, 3, 1, 100))).toEqual([0, 100, 100, 0]);
        // Not moved yet: nothing shifts.
        expect([0, 1, 2].map((i) => tabShiftFor(i, 1, 1, 100))).toEqual([0, 0, 0]);
    });
});

describe("TabBar mouse drag reorder", () => {
    // Pointer events instead of HTML5 drag-and-drop, which Tauri's file-drop
    // handler swallows in the macOS webview. TABS-24.
    function renderDraggable() {
        const onReorder = vi.fn();
        const onSelect = vi.fn();
        const items = ["a.md", "b.md", "c.md"].map((name, i) => ({ id: `t${i}`, name, label: name, dirty: false }));
        const props = { activeId: "t0", onSelect, onClose: vi.fn(), onNewTab: vi.fn(), onReorder };
        const { rerender } = render(<TabBar tabs={items} {...props} />);
        const reorderExternally = () => rerender(<TabBar tabs={[items[0], items[2], items[1]]} {...props} />);
        const tabs = documentButtons();
        tabs.forEach((el, i) => {
            el.parentElement!.getBoundingClientRect = () => ({ left: i * 100, right: (i + 1) * 100, top: 0, bottom: 36, width: 100, height: 36, x: i * 100, y: 0, toJSON: () => ({}) });
            el.setPointerCapture = vi.fn();
        });
        return { tabs, onReorder, onSelect, reorderExternally };
    }
    const ptr = (clientX: number) => ({ pointerId: 1, pointerType: "mouse", button: 0, clientX });

    it("moves the dragged tab to the tab it is released over", () => {
        const { tabs, onReorder, onSelect } = renderDraggable();
        fireEvent.pointerDown(tabs[0], ptr(50));
        fireEvent.pointerMove(tabs[0], ptr(120));
        fireEvent.pointerMove(tabs[0], ptr(250));
        // The tab follows the pointer while the one it passed slides aside.
        expect(tabs[0].parentElement!.style.transform).toBe("translateX(200px)");
        expect(tabs[1].parentElement!.style.transform).toBe("translateX(-100px)");
        fireEvent.pointerUp(tabs[0], ptr(250));
        fireEvent.click(tabs[0], { detail: 1 });
        expect(tabs[0].parentElement!.style.transform).toBe("");
        expect(onReorder).toHaveBeenCalledWith(0, 2);
        // The release isn't also a click on the tab.
        expect(onSelect).not.toHaveBeenCalled();
    });

    it.each([[0, 0], [2, 440]])("can move a wide tab all the way to slot %i past narrow tabs", (slot, x) => {
        const { tabs, onReorder } = renderDraggable();
        const edges = [0, 110, 330, 440];
        tabs.forEach((el, i) => {
            el.parentElement!.getBoundingClientRect = () => ({ left: edges[i], right: edges[i + 1] }) as DOMRect;
        });
        fireEvent.pointerDown(tabs[1], ptr(220));
        fireEvent.pointerMove(tabs[1], ptr(x));
        fireEvent.pointerUp(tabs[1], ptr(x));
        expect(onReorder).toHaveBeenCalledExactlyOnceWith(1, slot);
    });

    it("cancels an in-flight drop when the destination alone has changed", () => {
        const { tabs, onReorder, onSelect, reorderExternally } = renderDraggable();
        fireEvent.pointerDown(tabs[0], ptr(50));
        fireEvent.pointerMove(tabs[0], ptr(250));
        reorderExternally();
        for (const tab of tabs) expect(tab.parentElement!.style.transform).toBe("");
        fireEvent.pointerUp(tabs[0], ptr(250));
        fireEvent.click(tabs[0], { detail: 1 });
        expect(onReorder).not.toHaveBeenCalled();
        expect(onSelect).not.toHaveBeenCalled();
    });

    it("treats a press without real movement as a click", () => {
        const { tabs, onReorder, onSelect } = renderDraggable();
        fireEvent.pointerDown(tabs[1], ptr(150));
        fireEvent.pointerMove(tabs[1], ptr(152));
        fireEvent.pointerUp(tabs[1], ptr(152));
        fireEvent.click(tabs[1], { detail: 1 });
        expect(onReorder).not.toHaveBeenCalled();
        expect(onSelect).toHaveBeenCalledWith("t1");
    });

    it("does not reorder when the drag is cancelled", () => {
        const { tabs, onReorder } = renderDraggable();
        fireEvent.pointerDown(tabs[0], ptr(50));
        fireEvent.pointerMove(tabs[0], ptr(250));
        fireEvent.pointerCancel(tabs[0], ptr(250));
        expect(onReorder).not.toHaveBeenCalled();
    });
});

describe("tab strip accessibility", () => {
    const tabs = ["A", "B"].map((id) => ({ id, name: "notes.md", label: "notes.md · " + id, dirty: false }));
    function setup() {
        const props = { tabs, activeId: "A", onSelect: vi.fn(), onPointerFocus: vi.fn(), onClose: vi.fn(), onNewTab: vi.fn(), onContextMenu: vi.fn() };
        return { ...render(<TabBar {...props} />), props, first: documentButtons()[0] };
    }
    it("distinguishes duplicate names, keeps Close independent and New outside the scroller", () => {
        const { first, props } = setup();
        expect(first).toHaveAccessibleName("notes.md · A");
        expect(first).toHaveAttribute("title", "notes.md · A");
        const close = screen.getByRole("button", { name: "Close notes.md · A" });
        expect(close.tabIndex).toBe(0);
        expect(close.parentElement).toBe(first.parentElement);
        expect(fileGroup()).toContainElement(close);
        expect(fileGroup()).not.toContainElement(screen.getByRole("button", { name: "New tab" }));
        expect(screen.getByRole("button", { current: "page" })).toBe(first);
        expect(fileGroup()).toHaveAccessibleDescription(/arrow keys/i);
        fireEvent.click(close);
        expect(props.onClose).toHaveBeenCalledWith("A");
        expect(props.onSelect).not.toHaveBeenCalled();
    });
    it("moves focus off the previous Close button when a shortcut switches files", () => {
        const { props, rerender } = setup();
        screen.getByRole("button", { name: "Close notes.md · A" }).focus();
        rerender(<TabBar {...props} activeId="B" />);
        expect(screen.getByRole("button", { current: "page" })).toHaveFocus();
        expect(documentButtons()[1]).toHaveFocus();
    });

    it("moves focus to the document only on pointer clicks", () => {
        const { props, first } = setup();
        fireEvent.click(first, { detail: 0 });
        expect(props.onSelect).toHaveBeenCalledExactlyOnceWith("A");
        expect(props.onPointerFocus).not.toHaveBeenCalled();
        fireEvent.click(first, { detail: 1 });
        expect(props.onPointerFocus).toHaveBeenCalledTimes(1);
    });

    it("reveals the whole selected tab when a docked panel changes the strip width", () => {
        let resize!: () => void;
        const disconnect = vi.fn();
        const observe = vi.fn();
        vi.stubGlobal("ResizeObserver", class {
            constructor(callback: () => void) { resize = callback; }
            observe = observe;
            disconnect = disconnect;
        });
        try {
            const { first, unmount } = setup();
            const item = first.parentElement!;
            item.scrollIntoView = vi.fn();
            expect(observe).toHaveBeenCalledWith(fileGroup());
            resize();
            expect(item.scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
            expect(item).toHaveClass("max-w-[min(220px,100%)]");
            unmount();
            expect(disconnect).toHaveBeenCalled();
        } finally { vi.unstubAllGlobals(); }
    });
    it("focuses the successor after closing the focused tab and supports keyboard menus", () => {
        const { first, props, rerender } = setup();
        first.focus();
        fireEvent.keyDown(first, { key: "F10", shiftKey: true });
        expect(props.onContextMenu).toHaveBeenCalledWith("A", 0, 0);
        fireEvent.keyDown(first, { key: "Delete", repeat: true });
        expect(props.onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(first, { key: "Delete" });
        expect(props.onClose).toHaveBeenCalledWith("A");
        rerender(<TabBar {...props} activeId="B" tabs={tabs.slice(1)} />);
        expect(screen.getByRole("button", { current: "page" })).toHaveFocus();
    });
    it.each(["Enter", " "])("activates with %j without leaving the strip or stealing a modified key", (key) => {
        const { props } = setup();
        const second = documentButtons()[1];
        second.focus();
        expect(fireEvent.keyDown(second, { key, ctrlKey: true })).toBe(true);
        fireEvent.click(second, { detail: 0, ctrlKey: true });
        fireEvent.keyDown(second, { key, isComposing: true, keyCode: 229 });
        expect(props.onSelect).not.toHaveBeenCalled();
        expect(fireEvent.keyDown(second, { key })).toBe(false);
        expect(props.onSelect).toHaveBeenCalledExactlyOnceWith("B");
        expect(second).toHaveFocus();
    });

    it("dismisses mobile tab actions without selecting a tab or acting on the release of a hold", () => {
        platform.IS_MOBILE = true;
        const onSelect = vi.fn();
        const onClose = vi.fn();
        function Shell() {
            const [menuId, setMenuId] = useState<string>();
            return <>
                <TabBar activeId="A" menuId={menuId} tabs={tabs} onSelect={onSelect}
                    onClose={onClose} onNewTab={vi.fn()} onContextMenu={(id) => setMenuId(id)} />
                {menuId && <TabContextMenu x={220} y={48} onClose={() => setMenuId(undefined)}
                    actions={[{ label: "Close", icon: "close", onClick: () => onClose(menuId) }]} />}
            </>;
        }
        render(<Shell />);
        const other = documentButtons()[1];
        fireEvent.contextMenu(other);
        const action = screen.getByRole("menuitem", { name: "Close" });
        expect(action).toHaveFocus();
        fireEvent.click(action, { detail: 1 });
        expect(onClose).not.toHaveBeenCalled();
        const outside = document.querySelector("[data-context-backdrop]")!;
        fireEvent.pointerDown(outside, { pointerType: "touch" });
        fireEvent.mouseDown(outside);
        expect(action).toBeInTheDocument();
        fireEvent.click(outside, { detail: 1 });
        expect(action).not.toBeInTheDocument();
        expect(other).toHaveFocus();
        expect(onSelect).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.contextMenu(other);
        const close = screen.getByRole("menuitem", { name: "Close" });
        fireEvent.pointerDown(close, { pointerType: "touch" });
        fireEvent.click(close, { detail: 1 });
        expect(onClose).toHaveBeenCalledExactlyOnceWith("B");
    });

    it.each([false, true])("restores a menu trigger or its successor on Close (dirty=%s, TABS-27)", (dirty) => {
        function Shell() {
            const [menuId, setMenuId] = useState<string>();
            const [asking, setAsking] = useState(false);
            const [closed, setClosed] = useState(false);
            return <>
                <TabBar activeId={closed ? "B" : "A"} menuId={menuId} closingId={asking ? "A" : undefined}
                    tabs={closed ? [tabs[1]] : [{ ...tabs[0], dirty }, tabs[1]]}
                    onSelect={vi.fn()} onClose={vi.fn()} onNewTab={vi.fn()} onContextMenu={(id) => setMenuId(id)} />
                {menuId && <TabContextMenu x={10} y={10} onClose={() => setMenuId(undefined)}
                    actions={[{ label: "Close", icon: "close", onClick: () => dirty ? setAsking(true) : setClosed(true) }]} />}
                <Modal isOpen={asking} onClose={() => setAsking(false)} ariaLabel="Close tab">
                    <button onClick={() => { setClosed(true); setAsking(false); }}>Discard</button>
                </Modal>
            </>;
        }
        render(<Shell />);
        const tab = documentButtons()[0];
        tab.focus();
        fireEvent.keyDown(tab, { key: "F10", shiftKey: true });
        expect(tab).toHaveAttribute("aria-expanded", "true");
        const close = screen.getByRole("menuitem");
        expect(close).toHaveFocus();
        fireEvent.keyDown(close, { key: "Escape" });
        expect(tab).toHaveFocus();
        expect(tab).toHaveAttribute("aria-expanded", "false");
        fireEvent.keyDown(tab, { key: "ContextMenu" });
        fireEvent.click(screen.getByRole("menuitem"));
        if (dirty) {
            expect(screen.getByText("Discard")).toHaveFocus();
            fireEvent.click(screen.getByText("Discard"));
        }
        expect(screen.getByRole("button", { current: "page" })).toHaveFocus();
    });

    function dirtyPrompt() {
        const props = { onSelect: vi.fn(), onClose: vi.fn(), onNewTab: vi.fn() };
        const dirty = [{ ...tabs[0], dirty: true }, tabs[1]];
        const shell = (phase: "before" | "prompt" | "switched" | "cancelled" | "closed") => <>
            <TabBar {...props} activeId={phase === "prompt" || phase === "before" ? "A" : "B"}
                tabs={phase === "closed" ? tabs.slice(1) : dirty}
                closingId={phase === "prompt" || phase === "switched" ? "A" : undefined} />
            <input aria-label="Editor" />
            <Modal isOpen={phase === "prompt" || phase === "switched"} onClose={vi.fn()} ariaLabel="Close tab">
                <button>Discard</button>
            </Modal>
        </>;
        const { rerender } = render(shell("before"));
        return { props, show: (phase: Parameters<typeof shell>[0]) => rerender(shell(phase)) };
    }
    it("returns to the precise control on Cancel, then focuses the successor on Discard", () => {
        const { props, show } = dirtyPrompt();
        const close = screen.getByRole("button", { name: "Close notes.md · A" });
        close.focus();
        fireEvent.click(close);
        expect(props.onClose).toHaveBeenCalledWith("A");
        show("prompt");
        expect(screen.getByText("Discard")).toHaveFocus();
        show("before");
        expect(close).toHaveFocus();

        const tab = documentButtons()[0];
        tab.focus();
        fireEvent.keyDown(tab, { key: "Delete" });
        show("prompt");
        expect(screen.getByText("Discard")).toHaveFocus();
        show("closed");
        expect(screen.getByRole("button", { current: "page" })).toHaveFocus();
    });
    it("returns to the current file if a new file opened during a close confirmation", () => {
        const { show } = dirtyPrompt();
        const close = screen.getByRole("button", { name: "Close notes.md · A" });
        close.focus();
        show("prompt");
        show("switched");
        expect(screen.getByText("Discard")).toHaveFocus();
        show("cancelled");
        expect(screen.getByRole("button", { current: "page" })).toHaveFocus();
    });
    it("leaves focus in the editor after closing a tab from outside the strip", () => {
        const { show } = dirtyPrompt();
        const editor = screen.getByRole("textbox");
        editor.focus();
        show("prompt");
        expect(screen.getByText("Discard")).toHaveFocus();
        show("closed");
        expect(editor).toHaveFocus();
    });
    it.each(["IS_MOBILE", "IS_TOUCH"] as const)("fits 44px close buttons without clipping on %s", (mode) => {
        platform[mode] = true;
        setup();
        expect(fileGroup()).toHaveClass("h-11");
        expect(screen.getByRole("button", { name: "Close notes.md · B" })).toHaveClass("w-11", "h-11");
        expect(screen.getByRole("button", { name: "New tab" })).toHaveClass("w-11");
    });
    it.each(["timer", "native"])("opens one touch menu and ignores a late release when %s fires first", (source) => {
        platform.IS_MOBILE = true;
        vi.useFakeTimers();
        try {
            const { first, props } = setup();
            const pointer = { pointerId: 1, pointerType: "touch", clientX: 5, clientY: 1 };
            fireEvent.pointerDown(first, pointer);
            if (source === "native") fireEvent.contextMenu(first, pointer);
            vi.advanceTimersByTime(1400);
            expect(props.onContextMenu).toHaveBeenCalledExactlyOnceWith("A", 5, 1);
            fireEvent.pointerUp(first, pointer);
            vi.advanceTimersByTime(750);
            // Some WebViews dispatch contextmenu on release even though the
            // hold timer already opened the menu. Either event can come last.
            if (source === "timer") fireEvent.contextMenu(first, pointer);
            fireEvent.click(first, { detail: 1 });
            if (source === "native") fireEvent.contextMenu(first, pointer);
            expect(props.onContextMenu).toHaveBeenCalledOnce();
            expect(props.onSelect).not.toHaveBeenCalled();
            expect(props.onPointerFocus).not.toHaveBeenCalled();

            fireEvent.click(first, { detail: 0 });
            expect(props.onSelect).toHaveBeenCalledExactlyOnceWith("A");
            fireEvent.click(documentButtons()[1], { detail: 1 });
            expect(props.onSelect).toHaveBeenLastCalledWith("B");
            fireEvent.pointerDown(first, pointer);
            fireEvent.pointerUp(first, pointer);
            fireEvent.click(first, { detail: 1 });
            expect(props.onSelect).toHaveBeenLastCalledWith("A");
            expect(props.onSelect).toHaveBeenCalledTimes(3);
            expect(props.onPointerFocus).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([true, false])("keeps a native tab menu opened after touch release without activating the tab (mobile=%s)", (mobile) => {
        platform.IS_MOBILE = mobile;
        platform.IS_TOUCH = true;
        const opened = vi.fn(), selected = vi.fn(), action = vi.fn();
        function Shell() {
            const [menuId, setMenuId] = useState<string>();
            return <>
                <TabBar activeId="A" menuId={menuId} tabs={tabs} onSelect={selected}
                    onClose={vi.fn()} onNewTab={vi.fn()} onContextMenu={(id) => { opened(id); setMenuId(id); }} />
                {menuId && <TabContextMenu x={70} y={24} onClose={() => setMenuId(undefined)}
                    actions={[{ label: "Close", icon: "close", onClick: () => action(menuId) }]} />}
            </>;
        }
        vi.useFakeTimers();
        try {
            render(<Shell />);
            const other = documentButtons()[1];
            const touch = { pointerType: "touch", pointerId: 1, clientX: 70, clientY: 24 };
            fireEvent.pointerDown(other, touch);
            vi.advanceTimersByTime(450);
            fireEvent.pointerUp(other, touch);
            fireEvent(other, new Event("lostpointercapture", { bubbles: true }));
            expect(opened).not.toHaveBeenCalled();
            fireEvent.contextMenu(other, touch);
            vi.advanceTimersByTime(750);
            fireEvent.mouseDown(other, { button: 0 });
            fireEvent.click(other, { detail: 1 });
            expect(opened).toHaveBeenCalledExactlyOnceWith("B");
            expect(selected).not.toHaveBeenCalled();
            const close = screen.getByRole("menuitem", { name: "Close" });
            expect(close).toHaveFocus();
            fireEvent.click(close, { detail: 1 });
            expect(action).not.toHaveBeenCalled();
            fireEvent.pointerDown(close, touch);
            fireEvent.pointerUp(close, touch);
            fireEvent.click(close, { detail: 1 });
            expect(action).toHaveBeenCalledExactlyOnceWith("B");
            expect(other).toHaveFocus();
            fireEvent.pointerDown(other, touch);
            fireEvent.pointerUp(other, touch);
            fireEvent.click(other, { detail: 1 });
            expect(selected).toHaveBeenCalledExactlyOnceWith("B");
        } finally {
            vi.useRealTimers();
        }
    });

    it("cancels an abandoned hold on unmount", () => {
        vi.useFakeTimers();
        try {
            const { first, props, unmount } = setup();
            fireEvent.pointerDown(first, { pointerId: 1, pointerType: "touch" });
            unmount();
            vi.advanceTimersByTime(550);
            expect(props.onContextMenu).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});
