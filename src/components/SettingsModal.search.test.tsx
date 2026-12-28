import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SettingsModal } from "./SettingsModal";
import { ThemeProvider } from "../context/ThemeContext";
import en from "../i18n/en";
import { t } from "../i18n";
import { resetAllBindings } from "../config/keybindings";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const search = (query: string) =>
    fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: query } });

/** Everything in the right-hand pane under its title. */
const paneText = (container: HTMLElement) =>
    container.querySelector(".settings-shell > div:last-child > div")?.textContent ?? "";

describe("settings search (SET-07)", () => {
    it("finds a setting by the name printed on it", () => {
        const { container } = render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        for (const name of ["Reading width", "Hide Markdown symbols", "Autosave", "Accent color", "Keep file history", "Load remote images"]) {
            search(name);
            expect(paneText(container), name).toContain(name);
            expect(paneText(container), name).not.toContain("No settings match");
        }
    });

    it("never answers a known keyword with an empty pane", () => {
        const { container } = render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        const words = `${en.settings.keywords.appearance} ${en.settings.keywords.editor}`.split(" ");
        const empty = [...new Set(words)].filter((word) => {
            search(word);
            return paneText(container).trim() === "";
        });
        expect(empty).toEqual([]);
    });

    it("searches actual rows, sections and assigned shortcuts through the same index", () => {
        const { container } = render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        for (const [query, result] of [
            ["Fira Sans", "Fira Sans"],
            ["Editor", "Autosave"],
            ["Delete all AI chats", "Delete all AI chats"],
            ["Open-source licences", "Open-source licences"],
            ["Strikethrough", "Strikethrough"],
        ]) {
            search(query);
            expect(paneText(container), query).toContain(result);
        }
        fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
        expect(screen.getByLabelText("Search settings")).toHaveValue("");
        expect(screen.getByText("Theme")).toBeInTheDocument();
    });

    it("keeps the focused control across parent renders and only activates a custom font after editing", () => {
        const modal = () => <ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>;
        const { rerender } = render(modal());
        const field = screen.getByLabelText("Custom system font family");
        field.focus();
        rerender(modal());
        expect(field).toHaveFocus();
        const choice = screen.getByRole("button", { name: /Custom.*System font/ });
        expect(choice).toHaveAttribute("aria-pressed", "false");
        fireEvent.change(field, { target: { value: "Aptos" } });
        expect(choice).toHaveAttribute("aria-pressed", "true");
    });

    it("limits custom CSS in the visible field as well as storage", () => {
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        search("CSS");
        const field = screen.getByRole("textbox", { name: /Custom CSS/ });
        fireEvent.change(field, { target: { value: "x".repeat(100_001) } });
        fireEvent.blur(field);
        expect(field).toHaveValue("x".repeat(100_000));
        expect(screen.getByRole("status")).toHaveTextContent(t("settings.cssLimit", { count: 100_000 }));
    });

    it("clears the search before closing the dialog on Escape", () => {
        const close = vi.fn();
        render(<ThemeProvider><SettingsModal isOpen onClose={close} /></ThemeProvider>);
        const input = screen.getByLabelText("Search settings");
        search("vim");
        fireEvent.keyDown(input, { key: "Escape" });
        expect(input).toHaveValue("");
        expect(close).not.toHaveBeenCalled();
        fireEvent.keyDown(input, { key: "Escape" });
        expect(close).toHaveBeenCalledOnce();
    });

    it("requires a separate press to confirm clearing file history", () => {
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        search("Clear file history");
        const button = screen.getByRole("button", { name: "Clear file history" });
        button.focus();
        fireEvent.click(button, { detail: 0 });
        expect(button).toHaveAccessibleName("Confirm: Clear file history");
        for (const key of ["Enter", " "]) {
            expect(fireEvent.keyDown(button, { key, repeat: true })).toBe(false);
            expect(fireEvent.keyDown(button, { key, repeat: false })).toBe(true);
        }
        fireEvent.click(button, { detail: 2 });
        expect(button).toHaveAccessibleName("Confirm: Clear file history");
        fireEvent.blur(button);
        expect(button).toHaveAccessibleName("Clear file history");
    });

    it("keeps a failed deletion visible and requires confirmation again (HIST-07)", async () => {
        vi.stubGlobal("indexedDB", undefined);
        try {
            render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
            search("Clear file history");
            const button = screen.getByRole("button", { name: "Clear file history" });
            fireEvent.click(button);
            fireEvent.click(button);
            expect(await screen.findByRole("alert")).toHaveTextContent(t("settings.clearHistoryFailed"));
            expect(button).toHaveAccessibleDescription(t("settings.clearHistoryFailed"));
            expect(screen.queryByText(t("settings.cleared"))).toBeNull();
            fireEvent.click(button);
            expect(button).toHaveAccessibleName("Confirm: Clear file history");
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("does not show recording as disabled when the preference could not be saved", () => {
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        search("Keep file history");
        const toggle = screen.getByRole("switch", { name: "Keep file history" });
        const save = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
        try {
            fireEvent.click(toggle);
            expect(save).toHaveBeenCalled();
            expect(toggle).toHaveAttribute("aria-checked", "true");
        } finally {
            save.mockRestore();
        }
    });

    it("keeps a shortcut reachable when disabling the searched combination", () => {
        try {
            render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
            search("Ctrl+B");
            const button = screen.getByRole("button", { name: "Disable shortcut for Bold" });
            button.focus();
            fireEvent.click(button);
            expect(screen.getByLabelText("Search settings")).toHaveValue("");
            expect(screen.getByRole("button", { name: "Change shortcut for Bold" })).toHaveFocus();
        } finally {
            cleanup();
            resetAllBindings();
        }
    });

    it("shows only the message when nothing matches", () => {
        const { container } = render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        fireEvent.click(screen.getByRole("button", { name: /AI$/ }));
        search("zzzqq");
        expect(paneText(container)).toBe("No settings match “zzzqq”.");
    });
});

describe("settings opened for a reason (SET-12)", () => {
    it("starts on the section that was asked for", () => {
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} initialSection="ai" /></ThemeProvider>);
        expect(screen.getByRole("heading", { name: "AI" })).toBeInTheDocument();
    });
});
