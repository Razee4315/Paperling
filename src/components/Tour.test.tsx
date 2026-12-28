import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { disableBinding, resetAllBindings, setBindingOverride } from "../config/keybindings";
import { changeLocale, DICTS, ensureAllLocalesLoaded, ensureLocaleLoaded, LOCALES, t } from "../i18n";
import { setAutoSave } from "../utils/persistence";
import guide from "../assets/tutorial.md?raw";
import { Tour } from "./Tour";

afterEach(() => {
    cleanup();
    changeLocale("system");
    resetAllBindings();
    setAutoSave(true);
});

const button = (name: string) => screen.getByRole("button", { name });

describe("Welcome tour instructions", () => {
    it("updates the current step when the selected dictionary arrives", async () => {
        changeLocale("en");
        delete DICTS.de;
        render(<Tour onClose={vi.fn()} />);
        act(() => { changeLocale("de"); });
        await act(async () => { await ensureLocaleLoaded("de"); });
        expect(screen.getByRole("heading", { name: "Hallo, willkommen bei Paperling!" })).toBeInTheDocument();
        expect(screen.getByText(t("tour.stepWelcomeBody"))).toBeInTheDocument();
        expect(button(t("tour.showMeAround"))).toHaveFocus();
    });

    it("remeasures a resized card and keeps the focused action visible after translation", async () => {
        let resize!: () => void;
        vi.stubGlobal("ResizeObserver", class {
            constructor(callback: () => void) { resize = callback; }
            observe() {}
            disconnect() {}
        });
        try {
            const { container } = render(<><div data-tour="mode" /><Tour onClose={vi.fn()} /></>);
            let top = 40;
            const target = container.querySelector<HTMLElement>('[data-tour="mode"]')!;
            vi.spyOn(target, "getBoundingClientRect").mockImplementation(() => ({ left: 80, top, width: 120, height: 20 } as DOMRect));
            fireEvent.click(button("Show me around"));
            act(() => { resize(); });
            const frame = screen.getByRole("dialog").lastElementChild as HTMLElement;
            const card = frame.firstElementChild as HTMLElement;
            const initial = Number.parseFloat(frame.style.top);
            top += 40;
            act(() => { resize(); });
            expect(Number.parseFloat(frame.style.top)).toBe(initial + 40);
            const back = button("Back");
            back.focus();
            vi.spyOn(card, "getBoundingClientRect").mockReturnValue({ bottom: 80 } as DOMRect);
            vi.spyOn(back, "getBoundingClientRect").mockReturnValue({ bottom: 105 } as DOMRect);
            top += 40;
            await act(async () => {
                changeLocale("de");
                await ensureLocaleLoaded("de");
            });
            await waitFor(() => expect(Number.parseFloat(frame.style.top)).toBe(initial + 80));
            expect(back).toHaveFocus();
            expect(card.scrollTop).toBeGreaterThan(0);
        } finally {
            vi.unstubAllGlobals();
            vi.restoreAllMocks();
        }
    });

    it("uses the visible phone actions in every language without promising export", async () => {
        await ensureAllLocalesLoaded();
        for (const locale of LOCALES) {
            changeLocale(locale);
            const more = t("tour.stepMoreBodyMobile");
            for (const label of [t("mobileNav.files"), t("mobileNav.outline"), t("moreMenu.find"), t("mobileBar.menu")]) {
                expect(more, locale).toContain(label);
            }
        }
        expect(DICTS.en!.tour.stepMoreTitle).not.toMatch(/export/i);
        expect(DICTS.en!.tour.stepMoreBodyMobile).toContain("Menu");
    });

    it("shows the actual Split shortcut, omits disabled shortcuts and offers the guide", () => {
        setBindingOverride("toggleSplit", { key: "F8" });
        disableBinding("toggleMode");
        disableBinding("palette");
        disableBinding("save");
        disableBinding("zoomIn");
        disableBinding("zoomOut");
        setAutoSave(false);
        const open = vi.fn();
        const close = vi.fn();
        render(<Tour onClose={close} onOpenTutorial={open} />);
        fireEvent.click(button("Show me around"));
        expect(screen.getByText(/Reader and Edit in the tab row/)).toHaveTextContent("Choose Split (F8)");
        fireEvent.click(button("Next"));
        expect(screen.getByText(/choose Save\. Turn on Autosave/)).toBeInTheDocument();
        fireEvent.click(button("Next"));
        expect(screen.getByText(/zoom the text\./)).toBeInTheDocument();
        fireEvent.click(button("Next"));
        expect(screen.getByText(/Use the command palette to find/)).toHaveTextContent("Export in the title bar");
        fireEvent.click(button("Next"));
        fireEvent.click(button("Open the guide"));
        expect(open).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        expect(guide).toContain("On desktop, choose **Split**");
        expect(guide).toContain("On Android, tap **Edit**");
        expect(guide).not.toMatch(/switch at the bottom right|Ctrl\+/);
    });
});

describe("Tour by keyboard (TOUR-03)", () => {
    it("keeps Tab inside the card", () => {
        render(<Tour onClose={vi.fn()} />);
        const last = button("Show me around");
        expect(document.activeElement).toBe(last);
        fireEvent.keyDown(last, { key: "Tab" });
        expect(document.activeElement).toBe(button("Just start writing"));
    });

    it("leaves Enter to the focused button, so Skip skips", () => {
        const onClose = vi.fn();
        render(<Tour onClose={onClose} />);
        fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
        const skip = button("Skip tour");
        skip.focus();
        // Not prevented: the browser turns this Enter into a click on Skip.
        expect(fireEvent.keyDown(skip, { key: "Enter" })).toBe(true);
        expect(button("Skip tour")).toBe(skip);
        fireEvent.click(skip);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("keeps Back focused across steps, then returns to the primary action when Back disappears", () => {
        render(<Tour onClose={vi.fn()} />);
        fireEvent.click(button("Show me around"));
        fireEvent.click(button("Next"));
        const back = button("Back");
        back.focus();
        expect(fireEvent.keyDown(back, { key: "Enter" })).toBe(true);
        fireEvent.click(back);
        expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/Step 2 of 6/);
        expect(button("Back")).toHaveFocus();
        expect(fireEvent.keyDown(back, { key: "Enter" })).toBe(true);
        fireEvent.click(back);
        expect(button("Show me around")).toHaveFocus();
    });

    it("still advances on Enter from the main button and closes on Escape at every step", () => {
        const onClose = vi.fn();
        render(<Tour onClose={onClose} />);
        for (let step = 1; step <= 6; step++) {
            fireEvent.keyDown(document.activeElement!, { key: "Escape" });
            expect(onClose).toHaveBeenCalledTimes(step);
            if (step < 6) fireEvent.keyDown(document.activeElement!, { key: "Enter" });
        }
        expect(button("Open the guide")).toBeTruthy();
    });

    it("announces step progress and ignores held, composing and modified shortcuts", () => {
        render(<Tour onClose={vi.fn()} />);
        const card = screen.getByRole("dialog", { name: "Welcome tour" });
        expect(card).toHaveAccessibleDescription(/Step 1 of 6/);
        const start = button("Show me around");
        fireEvent.keyDown(start, { key: "ArrowRight", ctrlKey: true });
        fireEvent.keyDown(start, { key: "Enter", repeat: true });
        fireEvent.keyDown(start, { key: "Enter", isComposing: true });
        expect(card).toHaveAccessibleDescription(/Step 1 of 6/);
        fireEvent.click(start);
        expect(card).toHaveAccessibleDescription(/Step 2 of 6.*Read it, or edit it/);
        expect(button("Next")).toHaveFocus();
        expect(card.querySelector('[aria-live="polite"]')).toHaveAttribute("aria-atomic", "true");
    });
});
