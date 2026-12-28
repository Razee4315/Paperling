import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, fireEvent, screen } from "@testing-library/react";
import { useGlobalShortcuts, type ShortcutHandlers } from "./useGlobalShortcuts";
import { disableBinding, resetAllBindings, setBindingOverride } from "../config/keybindings";
import { CommandPalette } from "../components/CommandPalette";
import { TabContextMenu } from "../components/TabContextMenu";

const platform = vi.hoisted(() => ({ IS_MOBILE: false, IS_TOUCH: false }));
vi.mock("../utils/platform", () => platform);

// Unmount between tests so each harness's window keydown listener is removed
// (auto-cleanup isn't configured globally); otherwise listeners stack up.
afterEach(() => {
    cleanup();
    platform.IS_MOBILE = false;
    resetAllBindings();
});

function makeHandlers(over: Partial<ShortcutHandlers> = {}): ShortcutHandlers {
    return {
        handleOpenFile: vi.fn(),
        handleSaveFile: vi.fn(),
        handleSaveAs: vi.fn(),
        handleNewFile: vi.fn(),
        handleToggleMode: vi.fn(),
        handleToggleSplit: vi.fn(),
        toggleFullscreen: vi.fn(),
        toggleZen: vi.fn(),
        zoomBy: vi.fn(),
        resetZoom: vi.fn(),
        handleToggleFileExplorer: vi.fn(),
        handleToggleTOC: vi.fn(),
        openCheatsheet: vi.fn(),
        openPalette: vi.fn(),
        openSettings: vi.fn(),
        openFind: vi.fn(),
        hasFile: true,
        content: "hello",
        ...over,
    };
}

function Harness({ handlers }: { handlers: ShortcutHandlers }) {
    useGlobalShortcuts(handlers);
    return null;
}

function press(init: KeyboardEventInit) {
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
}

describe("useGlobalShortcuts", () => {
    let h: ShortcutHandlers;
    beforeEach(() => {
        h = makeHandlers();
        render(<Harness handlers={h} />);
    });

    it("Ctrl+S saves", () => {
        press({ key: "s", ctrlKey: true });
        expect(h.handleSaveFile).toHaveBeenCalledTimes(1);
    });

    it("Ctrl+S still saves with CapsLock on (key reports 'S')", () => {
        // The regression this guards: an unshifted Ctrl+S under CapsLock reports
        // e.key === "S" and used to fall through to nothing.
        press({ key: "S", ctrlKey: true, shiftKey: false });
        expect(h.handleSaveFile).toHaveBeenCalledTimes(1);
        expect(h.handleSaveAs).not.toHaveBeenCalled();
    });

    it("Ctrl+Shift+S triggers Save As, not Save", () => {
        press({ key: "S", ctrlKey: true, shiftKey: true });
        expect(h.handleSaveAs).toHaveBeenCalledTimes(1);
        expect(h.handleSaveFile).not.toHaveBeenCalled();
    });

    it("Ctrl+O / Ctrl+N work case-insensitively", () => {
        press({ key: "O", ctrlKey: true });
        press({ key: "n", ctrlKey: true });
        expect(h.handleOpenFile).toHaveBeenCalledTimes(1);
        expect(h.handleNewFile).toHaveBeenCalledTimes(1);
    });

    it("Ctrl+E toggles mode only when a file is open", () => {
        press({ key: "e", ctrlKey: true });
        expect(h.handleToggleMode).toHaveBeenCalledTimes(1);
    });

    it("Ctrl+P opens the palette and Ctrl+, opens settings", () => {
        press({ key: "p", ctrlKey: true });
        press({ key: ",", ctrlKey: true });
        expect(h.openPalette).toHaveBeenCalledTimes(1);
        expect(h.openSettings).toHaveBeenCalledTimes(1);
    });

    it("F11 toggles fullscreen", () => {
        press({ key: "F11" });
        expect(h.toggleFullscreen).toHaveBeenCalledTimes(1);
    });

    it("F9 toggles Zen mode, with or without a file open", () => {
        press({ key: "F9" });
        expect(h.toggleZen).toHaveBeenCalledTimes(1);
    });

    it("Alt+J dispatches the AI-assist event", () => {
        const onAi = vi.fn();
        window.addEventListener("paperling:ai-assist", onAi);
        press({ key: "j", altKey: true });
        window.removeEventListener("paperling:ai-assist", onAi);
        expect(onAi).toHaveBeenCalledTimes(1);
    });

    it("ignores events another layer already handled (defaultPrevented, SHC-01)", () => {
        // The editor/vim/menus preventDefault the keys they own; the window
        // handler used to fire on top of them (e.g. vim's Ctrl+W delete-word
        // also closed the tab, macOS Alt+Arrows moved the caret AND switched
        // tabs).
        const h = makeHandlers();
        render(<Harness handlers={h} />);
        const event = new KeyboardEvent("keydown", {
            key: "s",
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
        });
        event.preventDefault(); // simulate the editor having handled it
        window.dispatchEvent(event);
        expect(h.handleSaveFile).not.toHaveBeenCalled();
    });
});

describe("useGlobalShortcuts gating", () => {
    it("does not save when there is no file and no content", () => {
        const h = makeHandlers({ hasFile: false, content: "" });
        render(<Harness handlers={h} />);
        press({ key: "s", ctrlKey: true });
        expect(h.handleSaveFile).not.toHaveBeenCalled();
    });

    it("does not route Find to an empty workspace", () => {
        const h = makeHandlers({ hasFile: false, content: "" });
        render(<Harness handlers={h} />);
        press({ key: "f", ctrlKey: true });
        expect(h.openFind).not.toHaveBeenCalled();
    });

    it("routes unhandled Find to the shell once and respects a focused editor's choice", () => {
        const h = makeHandlers();
        render(<Harness handlers={h} />);
        const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
        event.preventDefault();
        window.dispatchEvent(event);
        expect(h.openFind).not.toHaveBeenCalled();
        expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true })).toBe(false);
        expect(h.openFind).toHaveBeenCalledOnce();
    });

    it("lets an available workspace handle Find in Files before the first tab opens", () => {
        const openSearch = vi.fn();
        const h = makeHandlers({ hasFile: false, content: "", openSearch });
        render(<Harness handlers={h} />);
        expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true, shiftKey: true })).toBe(false);
        expect(openSearch).toHaveBeenCalledOnce();
    });

    it("moves Find from a tab into the document without also opening folder search (FIND-10)", () => {
        const h = makeHandlers({ openSearch: vi.fn() });
        render(<><Harness handlers={h} /><button role="tab">Notes.md</button></>);
        const tab = screen.getByRole("tab");
        tab.focus();
        expect(fireEvent.keyDown(tab, { key: "f", ctrlKey: true })).toBe(false);
        expect(h.openFind).toHaveBeenCalledOnce();
        expect(h.openSearch).not.toHaveBeenCalled();
        expect(fireEvent.keyDown(tab, { key: "f", ctrlKey: true, shiftKey: true })).toBe(false);
        expect(h.openSearch).toHaveBeenCalledOnce();
        expect(h.openFind).toHaveBeenCalledOnce();
    });

    it("triggers cycleTextDirection when bound and ignores disabled shortcuts (#293)", () => {
        const cycleTextDirection = vi.fn();
        const h = makeHandlers({ cycleTextDirection });
        render(<Harness handlers={h} />);

        setBindingOverride("toggleTextDirection", { key: "r", mod: true, alt: true });
        press({ key: "r", ctrlKey: true, altKey: true });
        expect(cycleTextDirection).toHaveBeenCalledTimes(1);

        disableBinding("save");
        press({ key: "s", ctrlKey: true });
        expect(h.handleSaveFile).not.toHaveBeenCalled();
    });

    it("routes global replace and ignores ? inside editors or contenteditable elements (SHC-13)", () => {
        const openReplace = vi.fn();
        const h = makeHandlers({ openReplace });
        render(
            <div>
                <Harness handlers={h} />
                <div className="cm-editor"><div className="cm-content">code</div></div>
                <p contentEditable suppressContentEditableWarning data-testid="ce">reader</p>
            </div>,
        );
        press({ key: "h", ctrlKey: true });
        expect(openReplace).toHaveBeenCalledTimes(1);

        const cm = document.querySelector(".cm-content")!;
        cm.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
        const ce = document.querySelector("[data-testid='ce']")!;
        ce.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
        expect(h.openCheatsheet).not.toHaveBeenCalled();
    });
});

it("routes editor shortcuts through the shell when supplied", () => {
    const h = makeHandlers({ openFind: vi.fn(), openAiAssist: vi.fn() });
    render(<Harness handlers={h} />);
    press({ key: "f", ctrlKey: true });
    press({ key: "j", altKey: true });
    expect(h.openFind).toHaveBeenCalledTimes(1);
    expect(h.openAiAssist).toHaveBeenCalledTimes(1);
});

it("keeps composition and logical non-J keypresses out of shortcuts", () => {
    const h = makeHandlers({ openAiAssist: vi.fn() });
    render(<Harness handlers={h} />);
    press({ key: "s", ctrlKey: true, isComposing: true });
    press({ key: "s", ctrlKey: true, keyCode: 229 });
    press({ key: "p", code: "KeyJ", altKey: true });
    expect(h.handleSaveFile).not.toHaveBeenCalled();
    expect(h.openAiAssist).not.toHaveBeenCalled();
});

it("opens Files from the welcome screen and follows every zoom action", () => {
    const h = makeHandlers({ hasFile: false, content: "" });
    render(<Harness handlers={h} />);
    press({ key: "e", ctrlKey: true, shiftKey: true });
    press({ key: "+", ctrlKey: true, shiftKey: true });
    press({ key: "-", ctrlKey: true });
    press({ key: "0", ctrlKey: true });
    expect(h.handleToggleFileExplorer).toHaveBeenCalled();
    expect(h.zoomBy).toHaveBeenNthCalledWith(1, 1);
    expect(h.zoomBy).toHaveBeenNthCalledWith(2, -1);
    expect(h.resetZoom).toHaveBeenCalled();
});

it("resolves punctuation before physical close/AI shortcuts and ignores dead-key tab jumps", () => {
    const h = makeHandlers({ closeActiveTab: vi.fn(), openAiAssist: vi.fn(), gotoTab: vi.fn() });
    render(<Harness handlers={h} />);
    press({ key: ",", code: "KeyW", ctrlKey: true });
    press({ key: ",", code: "KeyJ", altKey: true });
    press({ key: "Unidentified", code: "KeyW", ctrlKey: true });
    press({ key: "Dead", code: "Digit1", ctrlKey: true });
    press({ key: "Process", code: "KeyJ", altKey: true });
    expect(h.closeActiveTab).not.toHaveBeenCalled();
    expect(h.openAiAssist).not.toHaveBeenCalled();
    expect(h.gotoTab).not.toHaveBeenCalled();
    expect(h.openSettings).toHaveBeenCalledOnce();
    press({ key: "&", code: "Digit1", ctrlKey: true });
    expect(h.gotoTab).toHaveBeenCalledWith(0);
});

it("respects disabled or reassigned tab moves for all their secondary keys", () => {
    const h = makeHandlers({ nextTab: vi.fn(), prevTab: vi.fn() });
    render(<Harness handlers={h} />);
    disableBinding("nextTab");
    setBindingOverride("prevTab", { key: "F8" });
    setBindingOverride("openFile", { key: "PageDown", mod: true });
    press({ key: "PageDown", ctrlKey: true });
    press({ key: "ArrowRight", altKey: true });
    press({ key: "PageUp", ctrlKey: true });
    press({ key: "ArrowLeft", altKey: true });
    expect(h.handleOpenFile).toHaveBeenCalledOnce();
    expect(h.nextTab).not.toHaveBeenCalled();
    expect(h.prevTab).not.toHaveBeenCalled();
    press({ key: "F8" });
    expect(h.prevTab).toHaveBeenCalledOnce();
    resetAllBindings();
    press({ key: "PageDown", ctrlKey: true });
    press({ key: "ArrowRight", altKey: true });
    expect(h.nextTab).toHaveBeenCalledTimes(2);
});

describe("keyboard ownership across layers (SHC-19)", () => {
    it.each(["palette", "menu", "popover", "prompt"])("keeps document commands behind a %s dormant", (kind) => {
        const h = makeHandlers({ closeActiveTab: vi.fn(), nextTab: vi.fn(), openAiAssist: vi.fn() });
        const layer = {
            palette: <CommandPalette isOpen items={[]} onClose={vi.fn()} />,
            menu: <TabContextMenu x={0} y={0} onClose={vi.fn()} actions={[{ label: "Move", icon: "arrow_forward", onClick: vi.fn() }]} />,
            popover: <div role="dialog"><input aria-label="Font" /></div>,
            prompt: <div role="alertdialog" aria-modal="true"><button>Cancel</button></div>,
        }[kind];
        const { rerender } = render(<><Harness handlers={h} />{layer}</>);
        const field = document.querySelector("input") ?? document.querySelector("button")!;
        field.focus();
        expect(fireEvent.keyDown(field, { key: "w", ctrlKey: true })).toBe(false);
        expect(fireEvent.keyDown(field, { key: "p", ctrlKey: true })).toBe(false);
        expect(fireEvent.keyDown(field, { key: "a", ctrlKey: true })).toBe(true);
        expect(fireEvent.keyDown(field, { key: "z", ctrlKey: true })).toBe(true);
        field.blur(); // disabled menu item or a button removed while working
        press({ key: "s", ctrlKey: true });
        press({ key: "Tab", ctrlKey: true });
        press({ key: "j", altKey: true });
        press({ key: "F11" });
        expect(h.handleSaveFile).not.toHaveBeenCalled();
        expect(h.nextTab).not.toHaveBeenCalled();
        expect(h.closeActiveTab).not.toHaveBeenCalled();
        expect(h.openPalette).not.toHaveBeenCalled();
        expect(h.openAiAssist).not.toHaveBeenCalled();
        expect(h.toggleFullscreen).toHaveBeenCalledOnce();
        rerender(<><Harness handlers={h} /></>);
        press({ key: "s", ctrlKey: true });
        expect(h.handleSaveFile).toHaveBeenCalledOnce();
    });

    it("protects sidebar text entry and keeps shortcuts in a docked editor and inline Find", () => {
        const h = makeHandlers({ closeActiveTab: vi.fn(), openFind: vi.fn() });
        render(<>
            <Harness handlers={h} />
            <nav data-panel="left"><input aria-label="New file" /><button>Files</button></nav>
            <aside data-panel="right"><textarea aria-label="Assistant draft" /></aside>
            <div role="dialog" className="find-bar"><input aria-label="Find" /></div>
            <div className="cm-editor"><div className="cm-content">Note</div></div>
        </>);
        for (const name of ["New file", "Assistant draft"]) {
            const field = screen.getByLabelText(name);
            fireEvent.keyDown(field, { key: "w", ctrlKey: true });
            fireEvent.keyDown(field, { key: "p", ctrlKey: true });
            expect(fireEvent.keyDown(field, { key: "z", ctrlKey: true })).toBe(true);
        }
        expect(h.closeActiveTab).not.toHaveBeenCalled();
        expect(h.openPalette).not.toHaveBeenCalled();
        fireEvent.keyDown(screen.getByText("Note"), { key: "s", ctrlKey: true });
        fireEvent.keyDown(screen.getByLabelText("Find"), { key: "f", ctrlKey: true });
        fireEvent.keyDown(screen.getByText("Files"), { key: "e", ctrlKey: true, shiftKey: true });
        expect(h.handleSaveFile).toHaveBeenCalledOnce();
        expect(h.openFind).toHaveBeenCalledOnce();
        expect(h.handleToggleFileExplorer).toHaveBeenCalledOnce();
    });

    it("protects the document covered by a mobile sheet even when its focus drops", () => {
        platform.IS_MOBILE = true;
        const h = makeHandlers({ closeActiveTab: vi.fn() });
        render(<><Harness handlers={h} /><nav data-panel="left"><button>Files</button></nav></>);
        press({ key: "w", ctrlKey: true });
        fireEvent.keyDown(screen.getByText("Files"), { key: "p", ctrlKey: true });
        press({ key: "F11" });
        expect(h.toggleFullscreen).not.toHaveBeenCalled();
        expect(h.closeActiveTab).not.toHaveBeenCalled();
        expect(h.openPalette).not.toHaveBeenCalled();
    });
});
