import { createRef } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { changeLocale, ensureAllLocalesLoaded } from "../i18n";
import { SlashMenu } from "./SlashMenu";

beforeAll(async () => { await ensureAllLocalesLoaded(); });
afterEach(() => { cleanup(); changeLocale("system"); });

const open = (query: string, onSelect = vi.fn(), onClose = vi.fn()) => {
    const ownerRef = createRef<HTMLDivElement>();
    render(<>
        <div ref={ownerRef} className="cm-content" data-testid="editor" />
        <SlashMenu ownerRef={ownerRef} isOpen position={{ x: 0, y: 0 }} query={query} onSelect={onSelect} onClose={onClose} />
    </>);
    return onSelect;
};
const options = () => screen.getAllByRole("option").map((el) => el.textContent);

describe("SlashMenu", () => {
    it("shows and finds items by their name in the app's language, and in English", () => {
        changeLocale("de");
        open("tab");
        expect(options()[0]).toContain("Tabelle");
        cleanup();
        open("überschrift");
        expect(options()).toHaveLength(3);
        cleanup();
        open("heading");
        expect(options()).toHaveLength(3);
        expect(options()[0]).toContain("Überschrift 1");
    });

    it("tells a screen reader which item is highlighted, since focus stays in the text", () => {
        const onSelect = open("heading");
        expect(screen.getByRole("status").textContent).toBe("Heading 1, 1 of 3");
        const editor = screen.getByTestId("editor");
        fireEvent.keyDown(editor, { key: "ArrowDown" });
        expect(screen.getByRole("status").textContent).toBe("Heading 2, 2 of 3");
        fireEvent.keyDown(editor, { key: "Enter" });
        expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "h2" }));
    });
});

it("takes no keys meant for another field, or for a shortcut (SLASH-03)", () => {
    const onSelect = open("heading");
    const field = document.body.appendChild(document.createElement("input"));
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.keyDown(document, { key: "Tab", ctrlKey: true });
    expect(onSelect).not.toHaveBeenCalled();
    field.remove();
});

it("does not hijack modified or composing editor keys, and dismisses on plain Escape", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    open("heading", onSelect, onClose);
    const editor = screen.getByTestId("editor");
    fireEvent.keyDown(editor, { key: "Tab", shiftKey: true });
    fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(editor, { key: "Enter", isComposing: true, keyCode: 229 });
    fireEvent.keyDown(editor, { key: "Escape", isComposing: true, keyCode: 229 });
    fireEvent.keyDown(document, { key: "Enter" });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
});

it("leaves Back and Escape alone for an empty result and respects an already handled Back", () => {
    const onClose = vi.fn();
    const back = () => new Event("paperling:overlay-back", { cancelable: true });
    open("zzzz_no_match", vi.fn(), onClose);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(fireEvent(window, back())).toBe(true);
    expect(fireEvent.keyDown(screen.getByTestId("editor"), { key: "Escape" })).toBe(true);
    cleanup();
    open("heading", vi.fn(), onClose);
    const handled = back();
    handled.preventDefault();
    fireEvent(window, handled);
    expect(onClose).not.toHaveBeenCalled();
    expect(fireEvent(window, back())).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
});

it("keeps the list within the available viewport and closes on pointer input elsewhere", () => {
    const onClose = vi.fn();
    render(<SlashMenu ownerRef={{ current: null }} isOpen position={{ x: 3000, y: 3000 }} query="heading" onSelect={vi.fn()} onClose={onClose} />);
    const list = screen.getByRole("listbox");
    const menu = list.parentElement!;
    expect(parseFloat(menu.style.left)).toBeLessThan(window.innerWidth);
    expect(parseFloat(menu.style.top)).toBeLessThan(window.innerHeight);
    fireEvent.pointerDown(list);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledOnce();
});

it("ignores keys and dismisses when focus moves into a separate file-history editor", () => {
    const onClose = vi.fn();
    const onSelect = open("heading", vi.fn(), onClose);
    render(<div className="cm-content" aria-readonly="true" tabIndex={0}><span>History</span></div>);
    const other = screen.getByText("History");
    expect(fireEvent.keyDown(other, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(other, { key: "Tab" })).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.focusIn(other);
    expect(onClose).toHaveBeenCalledOnce();
});
