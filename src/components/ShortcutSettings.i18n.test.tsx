/**
 * Settings → Shortcuts speaks the UI language (I18N-01).
 *
 * The panel used to hard-code its headings and row names in English, so the
 * dictionary entries under `shortcuts.*` were dead and the panel stayed English
 * while the rest of the app followed the language setting. These tests pin the
 * wiring: the panel renders from the dictionary, re-renders on a switch, and
 * the search still finds a command by either its English or translated name.
 */
import { describe, it, expect, beforeAll, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { changeLocale, ensureAllLocalesLoaded } from "../i18n";
import { __reloadBindingOverrides, disableBinding, getBinding, resetAllBindings, setBindingOverride } from "../config/keybindings";
import { getDirectionChordEnabled } from "../utils/persistence";
import { shortcutMatches, ShortcutSettings } from "./ShortcutSettings";

beforeAll(async () => {
    await ensureAllLocalesLoaded();
});

afterEach(() => {
    cleanup();
    changeLocale("system");
    resetAllBindings();
    try { localStorage.clear(); } catch { /* no storage */ }
});

beforeEach(() => {
    try { localStorage.clear(); } catch { /* no storage */ }
    resetAllBindings();
});

function renderPanel(filter = "") {
    return render(<ShortcutSettings filter={filter} />);
}

describe("Settings → Shortcuts translations", () => {
    it("renders English by default", () => {
        renderPanel();

        expect(screen.getByText("Click a shortcut, then press the new combination. Esc cancels.")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Reset all" })).toBeInTheDocument();
        expect(screen.getByText("File & tabs")).toBeInTheDocument();
        expect(screen.getByText("View & navigation")).toBeInTheDocument();
        expect(screen.getByText("Editing")).toBeInTheDocument();
        expect(screen.getByText("New file")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Ctrl+N — Change shortcut for New file" })).toBeInTheDocument();
    });

    it("renders Chinese once the locale switches, without a reload", async () => {
        renderPanel();
        changeLocale("zh-CN");

        await waitFor(() => expect(
            screen.getByText("点一下某个快捷键，然后按下新的组合键。按 Esc 取消。"),
        ).toBeInTheDocument());

        expect(screen.getByRole("button", { name: "全部恢复默认" })).toBeInTheDocument();
        expect(screen.getByText("文件与标签页")).toBeInTheDocument();
        expect(screen.getByText("视图与导航")).toBeInTheDocument();
        expect(screen.getByText("编辑")).toBeInTheDocument();
        expect(screen.getByText("新建文件")).toBeInTheDocument();
        expect(screen.getByText("加粗")).toBeInTheDocument();
        // The aria label is translated too, so a screen reader follows the UI.
        expect(screen.getByRole("button", { name: "Ctrl+N — 修改“新建文件”的快捷键" })).toBeInTheDocument();
    });

    it("filters by the translated label", () => {
        changeLocale("zh-CN");
        renderPanel("加粗");

        expect(screen.getByText("加粗")).toBeInTheDocument();
        expect(screen.queryByText("新建文件")).not.toBeInTheDocument();
        // The group with no match disappears entirely.
        expect(screen.queryByText("文件与标签页")).not.toBeInTheDocument();
    });

    it("still finds a command by its English name while the UI is Chinese", () => {
        // Settings search matches the English label AND the translated one
        // (SET-05); the shortcut rows must not regress that.
        changeLocale("zh-CN");
        renderPanel("bold");

        expect(screen.getByText("加粗")).toBeInTheDocument();
        expect(screen.queryByText("新建文件")).not.toBeInTheDocument();
    });

    it("shows a translated conflict message that relabels on a language switch", async () => {
        renderPanel();
        fireEvent.click(screen.getByRole("button", { name: "Ctrl+N — Change shortcut for New file" }));
        // Ctrl+S is already taken by Save.
        fireEvent.keyDown(window, { key: "s", code: "KeyS", ctrlKey: true });

        expect(await screen.findByRole("alert")).toHaveTextContent('Ctrl+S is already used by "Save"');

        // Switching mid-recording must not leave the message in the old language.
        changeLocale("zh-CN");
        await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Ctrl+S 已被“保存”占用"));
    });

    it("asks for a modifier in the active language", async () => {
        changeLocale("zh-CN");
        renderPanel();
        fireEvent.click(screen.getByRole("button", { name: "Ctrl+N — 修改“新建文件”的快捷键" }));
        fireEvent.keyDown(window, { key: "a", code: "KeyA" });

        expect(await screen.findByRole("alert")).toHaveTextContent("请使用修饰键");
    });

    it("lets users bind, disable, and restore toggleTextDirection and toggle the Ctrl+Shift chord (#293)", async () => {
        const events: boolean[] = [];
        const onChord = (e: Event) => events.push(!!(e as CustomEvent).detail?.enabled);
        window.addEventListener("paperling:direction-chord-toggle", onChord);
        try {
            renderPanel();

            const dirBtn = screen.getByRole("button", { name: "Disabled — Change shortcut for Switch text direction (Auto / RTL / LTR)" });
            expect(dirBtn).toHaveTextContent("Disabled");

            fireEvent.click(dirBtn);
            fireEvent.keyDown(window, { key: "r", code: "KeyR", ctrlKey: true, altKey: true });
            expect(dirBtn).toHaveTextContent("Ctrl+Alt+R");
            expect(getBinding("toggleTextDirection")).toEqual({ key: "r", mod: true, alt: true });

            fireEvent.click(screen.getByRole("button", { name: "Disable shortcut for Switch text direction (Auto / RTL / LTR)" }));
            expect(dirBtn).toHaveTextContent("Disabled");
            expect(getBinding("toggleTextDirection")).toBeNull();

            const chordSwitch = screen.getByRole("switch", { name: /Ctrl\+Right\/Left Shift/i });
            expect(chordSwitch).toHaveAttribute("aria-checked", "true");
            fireEvent.click(chordSwitch);
            expect(chordSwitch).toHaveAttribute("aria-checked", "false");
            expect(getDirectionChordEnabled()).toBe(false);
            expect(events).toEqual([false]);

            changeLocale("zh-CN");
            await waitFor(() =>
                expect(screen.getByRole("switch", { name: /Ctrl\+右\/左 Shift/ })).toHaveAttribute("aria-checked", "false"),
            );
        } finally {
            window.removeEventListener("paperling:direction-chord-toggle", onChord);
        }
    });
});

it("uses the visible rows for Settings search in either language", () => {
    changeLocale("zh-CN");
    expect(shortcutMatches("加粗")).toBe(true);
    expect(shortcutMatches("bold")).toBe(true);
    expect(shortcutMatches("Ctrl+B")).toBe(true);
    expect(shortcutMatches("unrelated text")).toBe(false);
});

it("finds disabled shortcuts by the visible translation and by English", () => {
    changeLocale("zh-CN");
    disableBinding("newFile");
    expect(shortcutMatches("已禁用")).toBe(true);
    const { rerender } = renderPanel("已禁用");
    expect(screen.getByText("新建文件")).toBeInTheDocument();
    expect(screen.queryByText("加粗")).toBeNull();
    rerender(<ShortcutSettings filter="disabled" />);
    expect(screen.getByText("新建文件")).toBeInTheDocument();
    expect(screen.queryByText("加粗")).toBeNull();
});

it("announces a filtered-out reset and keeps Reset all focusable without a disabled hover", () => {
    disableBinding("newFile");
    renderPanel("bold");
    const all = screen.getByRole("button", { name: "Reset all" });
    all.focus();
    fireEvent.click(all);
    expect(all).toHaveFocus();
    expect(all).toHaveAttribute("aria-disabled", "true");
    expect(all.className).not.toContain("hover:");
    expect(screen.getByRole("status")).toHaveTextContent("Reset all — New file — Ctrl+N");
    expect(screen.queryByText("New file")).toBeNull();
    expect(screen.getByText("Bold")).toBeInTheDocument();
});

it("offers a visible reset for a stored tab alias even with no primary override", () => {
    localStorage.setItem("paperling:keybindings", JSON.stringify({ nextTabPage: false }));
    __reloadBindingOverrides();
    renderPanel("Next tab");
    const all = screen.getByRole("button", { name: "Reset all" });
    expect(all).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(screen.getByRole("button", { name: "Reset — Next tab" }));
    expect(getBinding("nextTabPage")?.key).toBe("PageDown");
    expect(all).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Ctrl+Tab — Change shortcut for Next tab" })).toHaveFocus();
});

it("explains a restored palette alias conflict and removes the extra reset when F1 is released", () => {
    localStorage.setItem("paperling:keybindings", JSON.stringify({
        palette: { key: "k", mod: true, shift: true }, newFile: { key: "F1" },
    }));
    __reloadBindingOverrides();
    renderPanel();
    expect(screen.getByRole("button", { name: "Ctrl+P — Change shortcut for Command palette" })).toBeInTheDocument();
    const reset = screen.getByRole("button", { name: "Reset — Command palette" });
    fireEvent.click(reset);
    expect(screen.getByRole("alert")).toHaveTextContent('F1 is already used by "New file"');
    expect(screen.getByRole("button", { name: "F1 — Change shortcut for New file" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset — New file" }));
    expect(reset).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Reset all" })).toHaveAttribute("aria-disabled", "true");
});

it("checks F1 when recording the palette default and keeps the conflicting assignment", () => {
    disableBinding("palette");
    setBindingOverride("newFile", { key: "F1" });
    renderPanel("Command palette");
    const change = screen.getByRole("button", { name: "Disabled — Change shortcut for Command palette" });
    fireEvent.click(change);
    fireEvent.keyDown(window, { key: "p", ctrlKey: true });
    expect(screen.getByRole("alert")).toHaveTextContent('F1 is already used by "New file"');
    expect(getBinding("newFile")?.key).toBe("F1");
    expect(getBinding("palette")).toBeNull();
    expect(change).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(window, { key: "F8" });
    expect(change).toHaveTextContent("F8");
    expect(screen.queryByRole("alert")).toBeNull();
});

it("focuses the persistent control and describes and announces its new binding after Disable and Reset", () => {
    renderPanel();
    const change = screen.getByRole("button", { name: "Ctrl+N — Change shortcut for New file" });
    const disable = screen.getByRole("button", { name: "Disable shortcut for New file" });
    disable.focus();
    fireEvent.click(disable);
    expect(change).toHaveFocus();
    expect(change).toHaveAccessibleName("Disabled — Change shortcut for New file");
    expect(screen.getByRole("status")).toHaveTextContent("New file — Disabled");
    const reset = screen.getByRole("button", { name: "Reset — New file" });
    reset.focus();
    fireEvent.click(reset);
    expect(change).toHaveFocus();
    expect(change).toHaveAccessibleName("Ctrl+N — Change shortcut for New file");
    expect(screen.getByRole("status")).toHaveTextContent("New file — Ctrl+N");
    fireEvent.click(change);
    fireEvent.keyDown(window, { key: "F8" });
    expect(screen.getByRole("status")).toHaveTextContent("New file — F8");
    const all = screen.getByRole("button", { name: "Reset all" });
    all.focus();
    fireEvent.click(all);
    expect(change).toHaveFocus();
    expect(change).toHaveAccessibleName("Ctrl+N — Change shortcut for New file");
});

it("labels hidden tab aliases and rejects app-reserved keys without changing the binding", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Ctrl+N — Change shortcut for New file" }));
    fireEvent.keyDown(window, { key: "PageDown", ctrlKey: true });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Next tab");
    expect(alert).not.toHaveTextContent("nextTabPage");
    fireEvent.keyDown(window, { key: "2", code: "Digit2", ctrlKey: true });
    expect(alert).toHaveTextContent(/reserved/i);
    expect(getBinding("newFile")?.key).toBe("n");
});

it("leaves shortcut recording on Tab or blur without stealing the next shortcut", () => {
    renderPanel();
    const button = screen.getByRole("button", { name: "Ctrl+N — Change shortcut for New file" });
    fireEvent.click(button);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(fireEvent.keyDown(button, { key: "Tab" })).toBe(true);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(button);
    fireEvent.blur(button);
    fireEvent.keyDown(window, { key: "F8" });
    expect(getBinding("newFile")?.key).toBe("n");
});

it("shows the logical punctuation conflict when recording across layouts", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Ctrl+N — Change shortcut for New file" }));
    fireEvent.keyDown(window, { key: ",", code: "KeyW", ctrlKey: true });
    expect(screen.getByRole("alert")).toHaveTextContent('Ctrl+, is already used by "Settings"');
    fireEvent.keyDown(window, { key: "=", code: "Digit0", shiftKey: true, ctrlKey: true });
    expect(screen.getByRole("alert")).toHaveTextContent('Ctrl+= is already used by "Zoom in"');
    expect(getBinding("newFile")?.key).toBe("n");
});
