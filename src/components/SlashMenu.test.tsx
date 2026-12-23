import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { changeLocale, ensureAllLocalesLoaded } from "../i18n";
import { SlashMenu } from "./SlashMenu";

beforeAll(async () => { await ensureAllLocalesLoaded(); });
afterEach(() => { cleanup(); changeLocale("system"); });

const open = (query: string, onSelect = vi.fn()) => {
    render(<SlashMenu isOpen position={{ x: 0, y: 0 }} query={query} onSelect={onSelect} onClose={() => {}} />);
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
        fireEvent.keyDown(document, { key: "ArrowDown" });
        expect(screen.getByRole("status").textContent).toBe("Heading 2, 2 of 3");
        fireEvent.keyDown(document, { key: "Enter" });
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
