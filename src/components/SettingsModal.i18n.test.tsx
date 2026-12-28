/**
 * The language switcher, end to end through the real Settings modal (I18N-01):
 * the row exists, picking 简体中文 re-renders the whole panel without a reload,
 * the choice is persists, and settings search works in Chinese.
 */
import { describe, it, expect, beforeAll, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { ThemeProvider } from "../context/ThemeContext";
import { changeLocale, ensureAllLocalesLoaded, getLocale } from "../i18n";
import { getAutoCloseBrackets, getLocalePreference } from "../utils/persistence";
import { SettingsModal } from "./SettingsModal";

beforeAll(async () => {
    await ensureAllLocalesLoaded();
});

afterEach(() => {
    cleanup();
    changeLocale("system");
    try { localStorage.clear(); } catch { /* no storage */ }
});

beforeEach(() => {
    try { localStorage.clear(); } catch { /* no storage */ }
});

function openSettings() {
    return render(
        <ThemeProvider>
            <SettingsModal isOpen onClose={() => { }} />
        </ThemeProvider>,
    );
}

const languageRow = () => screen.getByRole("radiogroup", { name: /language|语言|語言/i });

describe("Settings → Appearance → Language", () => {
    it("offers follow-system plus all 9 languages in their own script", () => {
        openSettings();
        const row = languageRow();
        const buttons = Array.from(row.querySelectorAll("button")).map((b) => b.textContent);

        expect(buttons[0]).toMatch(/^Follow system \(/);   // system locale is en-US in jsdom
        for (const endonym of ["English", "简体中文", "繁體中文", "Español", "Français", "Deutsch", "日本語", "한국어", "Português"]) {
            expect(buttons).toContain(endonym);
        }
        expect(buttons).toHaveLength(10);
        expect(row.querySelector('[aria-checked="true"]')!.textContent).toBe(buttons[0]);
    });

    it("uses a single tab stop and arrow selection for the language group", async () => {
        openSettings();
        const system = screen.getByRole("radio", { name: /^Follow system/ });
        const english = screen.getByRole("radio", { name: "English" });
        expect(system).toHaveAttribute("tabindex", "0");
        expect(english).toHaveAttribute("tabindex", "-1");
        expect(english).toHaveAttribute("lang", "en");
        system.focus();
        fireEvent.keyDown(system, { key: "ArrowRight" });
        expect(english).toHaveFocus();
        await waitFor(() => expect(english).toHaveAttribute("tabindex", "0"));
        fireEvent.keyDown(english, { key: "Home" });
        expect(system).toHaveFocus();
    });

    it("updates active state when toggling between Follow system and English", async () => {
        openSettings();
        const row = languageRow();
        const enRadio = screen.getByRole("radio", { name: "English" });
        const sysRadio = screen.getByRole("radio", { name: /^Follow system \(/ });
        expect(sysRadio).toHaveAttribute("aria-checked", "true");
        expect(enRadio).toHaveAttribute("aria-checked", "false");

        fireEvent.click(enRadio);
        await waitFor(() => expect(enRadio).toHaveAttribute("aria-checked", "true"));
        expect(sysRadio).toHaveAttribute("aria-checked", "false");
        expect(getLocalePreference()).toBe("en");

        fireEvent.click(sysRadio);
        await waitFor(() => expect(row.querySelector('[aria-checked="true"]')).toBe(sysRadio));
        expect(getLocalePreference()).toBe("system");
    });

    it("switches live across newly added global languages (Español, 日本語, Deutsch)", async () => {
        openSettings();

        fireEvent.click(screen.getByRole("radio", { name: "Español" }));
        await waitFor(() => expect(screen.getByRole("dialog", { name: "Configuración" })).toBeInTheDocument());
        expect(screen.getByText("Tema")).toBeInTheDocument();
        expect(getLocalePreference()).toBe("es");

        fireEvent.click(screen.getByRole("radio", { name: "日本語" }));
        await waitFor(() => expect(screen.getByRole("dialog", { name: "設定" })).toBeInTheDocument());
        expect(screen.getByText("テーマ")).toBeInTheDocument();
        expect(getLocalePreference()).toBe("ja");

        fireEvent.click(screen.getByRole("radio", { name: "Deutsch" }));
        await waitFor(() => expect(screen.getByRole("dialog", { name: "Einstellungen" })).toBeInTheDocument());
        expect(screen.getByText("Design")).toBeInTheDocument();
        expect(getLocalePreference()).toBe("de");
    });

    it("switches the whole panel to Chinese and persists the choice", async () => {
        openSettings();
        fireEvent.click(screen.getByRole("radio", { name: "简体中文" }));

        // Sidebar + header + dialog label, not just the row itself.
        await waitFor(() => expect(screen.getByRole("dialog", { name: "设置" })).toBeInTheDocument());
        expect(screen.getByRole("button", { name: /外观/ })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /编辑器/ })).toBeInTheDocument();
        expect(screen.getByText("主题")).toBeInTheDocument();
        expect(screen.getByRole("radio", { name: "English" })).toBeInTheDocument();
        expect(getLocalePreference()).toBe("zh-CN");
        expect(getLocale()).toBe("zh-CN");
    });

    it("switches the whole panel to Traditional Chinese and persists the choice", async () => {
        openSettings();
        fireEvent.click(screen.getByRole("radio", { name: "繁體中文" }));

        await waitFor(() => expect(screen.getByRole("dialog", { name: "設定" })).toBeInTheDocument());
        expect(screen.getByRole("button", { name: /外觀/ })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /編輯器/ })).toBeInTheDocument();
        expect(screen.getByText("主題")).toBeInTheDocument();
        expect(getLocalePreference()).toBe("zh-TW");
        expect(getLocale()).toBe("zh-TW");
    });

    it("switches back to English", async () => {
        changeLocale("zh-CN");
        openSettings();
        fireEvent.click(screen.getByRole("radio", { name: "English" }));

        await waitFor(() => expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument());
        expect(screen.getByText("Theme")).toBeInTheDocument();
        expect(getLocalePreference()).toBe("en");
    });

    it("keeps focus on the language radio when a localized search brought us from another section", async () => {
        changeLocale("zh-CN");
        openSettings();
        fireEvent.click(screen.getByRole("button", { name: /编辑器/ }));
        const search = screen.getByPlaceholderText("搜索…");
        fireEvent.change(search, { target: { value: "语言" } });
        const current = screen.getByRole("radio", { name: "简体中文" });
        current.focus();
        fireEvent.keyDown(current, { key: "ArrowLeft" });
        await waitFor(() => expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument());
        expect(search).toHaveValue("");
        expect(screen.getByRole("radio", { name: "English" })).toHaveFocus();
        expect(screen.getByText("Theme")).toBeInTheDocument();
    });

    it("finds settings by their Chinese label, not just the English keywords", async () => {
        changeLocale("zh-CN");
        openSettings();
        fireEvent.click(screen.getByRole("button", { name: /编辑器/ }));

        const search = screen.getByPlaceholderText("搜索…");
        fireEvent.change(search, { target: { value: "拼写" } });

        // The row is labelled 拼写检查 in Chinese; searching its own label has to
        // match it (the English keyword list alone would not).
        await waitFor(() => expect(screen.getByText("拼写检查")).toBeInTheDocument());
        expect(screen.queryByText("打字机模式")).not.toBeInTheDocument();
    });

    it("still matches the English keywords while the UI is Chinese", async () => {
        changeLocale("zh-CN");
        openSettings();
        fireEvent.click(screen.getByRole("button", { name: /编辑器/ }));
        const input = screen.getByPlaceholderText("搜索…");
        fireEvent.change(input, { target: { value: "vim" } });
        await waitFor(() => expect(screen.getByText("Vim 模式")).toBeInTheDocument());
        fireEvent.change(input, { target: { value: "Autosave" } });
        expect(screen.getByText("自动保存")).toBeInTheDocument();
    });
});

describe("Settings → Editor → Auto-close brackets (#313)", () => {
    it("toggles auto-closing brackets in English and Chinese and broadcasts the change", async () => {
        const events: boolean[] = [];
        const onToggle = (e: Event) => events.push(!!(e as CustomEvent).detail?.enabled);
        window.addEventListener("paperling:auto-close-brackets-toggle", onToggle);
        try {
            openSettings();
            fireEvent.click(screen.getByRole("button", { name: /Editor/ }));
            const toggle = await screen.findByRole("switch", { name: /Auto-close brackets and quotes/i });
            expect(toggle).toHaveAttribute("aria-checked", "true");

            fireEvent.click(toggle);
            expect(toggle).toHaveAttribute("aria-checked", "false");
            expect(getAutoCloseBrackets()).toBe(false);
            expect(events).toEqual([false]);

            changeLocale("zh-CN");
            const zhToggle = await screen.findByRole("switch", { name: /自动补全括号和引号/ });
            expect(zhToggle).toHaveAttribute("aria-checked", "false");
        } finally {
            window.removeEventListener("paperling:auto-close-brackets-toggle", onToggle);
        }
    });
});
