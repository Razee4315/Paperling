import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SettingsModal } from "./SettingsModal";
import { ThemeProvider } from "../context/ThemeContext";
import en from "../i18n/en";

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
