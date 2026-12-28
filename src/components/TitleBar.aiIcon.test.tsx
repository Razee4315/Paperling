// The assistant is a localized text button. Its optional feedback
// respects both stored choices and changes made while the bar is mounted.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, act, fireEvent } from "@testing-library/react";

const windowActions = vi.hoisted(() => ({
    minimize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn(), startDragging: vi.fn(),
    isMaximized: vi.fn(async () => false),
}));
vi.mock("@tauri-apps/api/window", () => ({
    Window: { getCurrent: () => windowActions },
}));

import { TitleBar } from "./TitleBar";
import { ThemeProvider } from "../context/ThemeContext";
import { setAIIconAnimation } from "../utils/persistence";
import { disableBinding, formatShortcut, resetAllBindings, setBindingOverride } from "../config/keybindings";

// The title bar hosts SettingsMenu, which reads the theme context. The AI button
// lives in the file-actions cluster, which only renders once a file is open, so
// supply a file too.
const renderTitleBar = (props: Parameters<typeof TitleBar>[0] = {}) =>
    render(
        <ThemeProvider>
            <TitleBar fileName="note.md" filePath="/notes/note.md" onOpenFile={() => {}} {...props} />
        </ThemeProvider>
    );

const aiIcon = () => screen.getByLabelText("AI assistant").querySelector("span");

beforeEach(() => localStorage.clear());
afterEach(() => {
    cleanup();
    resetAllBindings();
    vi.clearAllMocks();
});

it("keeps the command picker in Options and shows a direct Find command", () => {
    const find = vi.fn();
    const palette = vi.fn();
    renderTitleBar({ onFind: find, onReplace: vi.fn(), onFindInFiles: vi.fn(), onAllCommands: palette });
    expect(screen.queryByRole("button", { name: "All commands…" })).toBeNull();
    const trigger = screen.getByRole("button", { name: "Find" });
    act(() => setBindingOverride("find", { key: "F8" }));
    expect(trigger).toHaveAttribute("title", "Find (F8)");
    act(() => disableBinding("find"));
    expect(trigger).toHaveAttribute("title", "Find");
    fireEvent.click(trigger);
    expect(find).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^All commands/ }));
    expect(palette).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
});

it("describes the next stop and never navigates or drags from an unavailable button", () => {
    const back = vi.fn(), forward = vi.fn();
    renderTitleBar({ onNavigateBack: back, onNavigateForward: forward, backTarget: "To read.md:9" });
    const prev = screen.getByRole("button", { name: /Go back/ });
    const next = screen.getByRole("button", { name: "Go forward" });
    expect(prev).toHaveAttribute("aria-description", "To read.md:9");
    expect(prev.title).toContain(formatShortcut("navBack"));
    expect(prev.title).toContain("To read.md:9");
    expect(next).toHaveAttribute("aria-disabled", "true");
    fireEvent.mouseDown(next, { button: 0, detail: 1 });
    fireEvent.click(next);
    fireEvent.click(prev);
    expect(forward).not.toHaveBeenCalled();
    expect(back).toHaveBeenCalledOnce();
    expect(windowActions.startDragging).not.toHaveBeenCalled();
});

it("opens appearance with Down, ignores IME keys, then restores the settings button", () => {
    renderTitleBar();
    const gear = screen.getByRole("button", { name: "Settings" });
    gear.focus();
    fireEvent.keyDown(gear, { key: "ArrowDown", keyCode: 229 });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(gear, { key: "ArrowDown" });
    const link = screen.getByRole("button", { name: "All settings" });
    expect(link).toHaveFocus();
    expect(link.querySelector("kbd")).toHaveAttribute("data-shortcut", formatShortcut("settings"));
    fireEvent.keyDown(link, { key: "Escape" });
    expect(gear).toHaveFocus();
    const opened = vi.fn(() => document.activeElement);
    window.addEventListener("paperling:open-settings", opened);
    try {
        fireEvent.keyDown(gear, { key: "ArrowDown" });
        fireEvent.click(screen.getByRole("button", { name: "All settings" }));
        expect(opened).toHaveReturnedWith(gear);
        expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
        window.removeEventListener("paperling:open-settings", opened);
    }
});

describe("TitleBar AI feedback", () => {
    it("uses plain text without an animated glyph by default", () => {
        renderTitleBar({ onToggleAI: () => {} });
        expect(aiIcon()).toHaveTextContent("AI");
        expect(aiIcon()).not.toHaveClass("material-symbols-outlined");
        expect(aiIcon()).not.toHaveClass("ai-emphasis");
    });

    it("respects a stored opt-out", () => {
        setAIIconAnimation(false);
        renderTitleBar({ onToggleAI: () => {} });
        expect(aiIcon()).not.toHaveClass("ai-emphasis");
    });

    it("retains stored opt-ins and follows live changes", () => {
        setAIIconAnimation(true);
        renderTitleBar({ onToggleAI: () => {}, aiActive: true });
        expect(screen.getByLabelText("AI assistant")).toHaveAttribute("aria-pressed", "true");
        expect(aiIcon()).toHaveClass("ai-emphasis");

        act(() => {
            window.dispatchEvent(
                new CustomEvent("paperling:ai-icon-animation-toggle", { detail: { enabled: false } })
            );
        });
        expect(aiIcon()).not.toHaveClass("ai-emphasis");

        act(() => {
            window.dispatchEvent(
                new CustomEvent("paperling:ai-icon-animation-toggle", { detail: { enabled: true } })
            );
        });
        expect(aiIcon()).toHaveClass("ai-emphasis");
    });

    it("still triggers the AI panel when the animation is off", () => {
        setAIIconAnimation(false);
        const onToggleAI = vi.fn();
        renderTitleBar({ onToggleAI });

        fireEvent.click(screen.getByLabelText("AI assistant"));
        expect(onToggleAI).toHaveBeenCalledTimes(1);
    });

    it("omits the AI button entirely when AI is disabled", () => {
        renderTitleBar();
        expect(screen.queryByLabelText("AI assistant")).toBeNull();
    });
});

it("retains focus after the first save and only accepts a new save after an edit", () => {
    const onSave = vi.fn();
    const shell = (filePath?: string, isDirty = false) => (
        <ThemeProvider>
            <TitleBar fileName="note.md" filePath={filePath} isDirty={isDirty} onSave={onSave} onOpenFile={vi.fn()} />
        </ThemeProvider>
    );
    const { rerender } = render(shell());
    const save = screen.getByRole("button", { name: "Save" });
    save.focus();
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledOnce();
    rerender(shell("/note.md"));
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).toHaveFocus();
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledOnce();
    rerender(shell("/note.md", true));
    expect(save).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledTimes(2);
});

it("limits native window gestures to title-bar content, excluding Quick Settings (CHROME-13)", () => {
    renderTitleBar();
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const popover = screen.getByRole("dialog", { name: "Settings" });
    fireEvent.mouseDown(popover, { button: 0, detail: 1 });
    fireEvent.mouseDown(popover, { button: 0, detail: 2 });
    expect(windowActions.startDragging).not.toHaveBeenCalled();
    expect(windowActions.toggleMaximize).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByText("note.md"), { button: 0, detail: 1 });
    expect(windowActions.startDragging).toHaveBeenCalledOnce();
});
