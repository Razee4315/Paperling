import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { ThemeProvider } from "../context/ThemeContext";
import { SettingsModal } from "./SettingsModal";
import { getReadingWidthMode, getReadingWidthPx, READING_WIDTH_DEFAULT_PX } from "../utils/persistence";

beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.removeProperty("--reading-width");
    document.documentElement.style.removeProperty("--editor-reading-width");
});

afterEach(() => {
    cleanup();
});

describe("Settings → Editor → Reading width (#320)", () => {
    it("switches between Default, Full, and Custom width and updates CSS variables + storage", () => {
        const events: Array<{ mode?: string; px?: number }> = [];
        const onEvent = (e: Event) => events.push((e as CustomEvent).detail);
        window.addEventListener("paperling:reading-width-change", onEvent);

        try {
            render(
                <ThemeProvider>
                    <SettingsModal isOpen onClose={() => {}} />
                </ThemeProvider>,
            );

            fireEvent.click(screen.getByRole("button", { name: /Editor/i }));

            const defaultBtn = screen.getByRole("radio", { name: /^Default$/i });
            const fullBtn = screen.getByRole("radio", { name: /^Full$/i });
            const customBtn = screen.getByRole("radio", { name: /^Custom$/i });

            expect(defaultBtn).toHaveAttribute("aria-checked", "true");
            expect(screen.queryByRole("slider", { name: /Reading width/i })).toBeNull();

            fireEvent.click(fullBtn);
            expect(fullBtn).toHaveAttribute("aria-checked", "true");
            expect(getReadingWidthMode()).toBe("full");
            expect(document.documentElement.style.getPropertyValue("--reading-width")).toBe("none");
            expect(document.documentElement.style.getPropertyValue("--editor-reading-width")).toBe("none");

            fireEvent.click(customBtn);
            expect(customBtn).toHaveAttribute("aria-checked", "true");
            expect(getReadingWidthMode()).toBe("custom");

            const slider = screen.getByRole("slider", { name: /Reading width/i }) as HTMLInputElement;
            fireEvent.change(slider, { target: { value: "1120" } });
            expect(slider).toHaveAttribute("aria-valuetext", "1120 px");
            expect(document.documentElement.style.getPropertyValue("--reading-width")).toBe("1120px");
            expect(document.documentElement.style.getPropertyValue("--editor-reading-width")).toBe("1140px");

            fireEvent.blur(slider);
            expect(getReadingWidthPx()).toBe(1120);

            const resetBtn = screen.getByRole("button", { name: /^Reset$/i });
            resetBtn.focus();
            fireEvent.click(resetBtn);
            expect(slider).toHaveFocus();
            expect(slider).toHaveAttribute("aria-valuetext", "800 px");
            expect(getReadingWidthPx()).toBe(READING_WIDTH_DEFAULT_PX);
            expect(document.documentElement.style.getPropertyValue("--reading-width")).toBe("800px");
            expect(events.length).toBeGreaterThanOrEqual(3);
        } finally {
            window.removeEventListener("paperling:reading-width-change", onEvent);
        }
    });
});
