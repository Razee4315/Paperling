import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ConflictDialog } from "./ConflictDialog";
import { SettingsModal } from "./SettingsModal";
import { ThemeProvider } from "../context/ThemeContext";
import en from "../i18n/en";
import { t } from "../i18n";
import { isMac, resetAllBindings } from "../config/keybindings";
import { getRemoteImages, setRemoteImages, syncRemoteImageStorage } from "../utils/persistence";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const search = (query: string) =>
    fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: query } });

/** Everything in the right-hand pane under its title. */
const paneText = (container: HTMLElement) =>
    container.querySelector('[role="region"][aria-labelledby]')?.textContent ?? "";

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
            const pane = container.querySelector('[role="region"][aria-labelledby]');
            const text = pane?.textContent?.trim();
            return !text || text.includes(t("settings.noResults", { query: word }))
                || !pane?.querySelector("button, input, textarea, select");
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

    it("refreshes the open switch on storage changes and keeps an erased opt-out blocked", () => {
        const stop = syncRemoteImageStorage();
        const key = "paperling:remoteImages";
        try {
            render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
            search("Load remote images");
            const toggle = screen.getByRole("switch", { name: "Load remote images" });
            expect(toggle).toHaveAttribute("aria-checked", "true");
            localStorage.setItem(key, "false");
            fireEvent(window, new StorageEvent("storage", { key, newValue: "false", storageArea: localStorage }));
            expect(toggle).toHaveAttribute("aria-checked", "false");
            localStorage.removeItem(key);
            fireEvent(window, new StorageEvent("storage", { key, newValue: null, storageArea: localStorage }));
            expect(getRemoteImages()).toBe(false);
            fireEvent.click(toggle);
            expect(toggle).toHaveAttribute("aria-checked", "true");
            expect(getRemoteImages()).toBe(true);
        } finally {
            stop();
            setRemoteImages(true);
        }
    });

    it("accepts a fresh cross-window opt-in only after verifying the stored choice", () => {
        const key = "paperling:remoteImages";
        const stop = syncRemoteImageStorage();
        const change = (newValue: string | null) => fireEvent(window, new StorageEvent("storage", { key, newValue, storageArea: localStorage }));
        try {
            render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
            search("Load remote images");
            const toggle = screen.getByRole("switch", { name: "Load remote images" });
            localStorage.setItem(key, "true");
            change("false");
            expect(toggle).toHaveAttribute("aria-checked", "false");
            localStorage.removeItem(key);
            change(null);
            change("true");
            expect(getRemoteImages()).toBe(false);
            localStorage.setItem(key, "true");
            change("true");
            expect(toggle).toHaveAttribute("aria-checked", "true");
        } finally {
            stop();
            setRemoteImages(true);
        }
    });

    it("does not release a failed local opt-out on storage events from another window", () => {
        const key = "paperling:remoteImages";
        const stop = syncRemoteImageStorage();
        try {
            setRemoteImages(true);
            const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
            try { setRemoteImages(false); } finally { write.mockRestore(); }
            for (const value of ["false", "true"]) {
                localStorage.setItem(key, value);
                fireEvent(window, new StorageEvent("storage", { key, newValue: value, storageArea: localStorage }));
                expect(getRemoteImages()).toBe(false);
            }
        } finally {
            stop();
            setRemoteImages(true);
        }
        expect(getRemoteImages()).toBe(true);
    });

    it("keeps an unverified opt-in off even when storage becomes readable again", () => {
        setRemoteImages(false);
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        search("Load remote images");
        const toggle = screen.getByRole("switch", { name: "Load remote images" });
        const warnings: string[] = [];
        const warned = (event: Event) => warnings.push((event as CustomEvent).detail.messageKey);
        window.addEventListener("paperling:notify", warned);
        try {
            const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
            try {
                fireEvent.click(toggle);
            } finally {
                read.mockRestore();
            }
            expect(warnings).toContain("settings.saveFailed");
            expect(warnings).not.toContain("settings.remoteImagesSession");
            expect(toggle).toHaveAttribute("aria-checked", "false");
            expect(getRemoteImages()).toBe(false);
            fireEvent.click(toggle);
            expect(getRemoteImages()).toBe(true);
        } finally {
            window.removeEventListener("paperling:notify", warned);
            setRemoteImages(true);
        }
    });

    it.each([false, true])("blocks remote requests for this session if storage rejects an opt-out (stored=%s)", (stored) => {
        if (stored) setRemoteImages(true);
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        search("Load remote images");
        const toggle = screen.getByRole("switch", { name: "Load remote images" });
        const permissions: boolean[] = [];
        const warnings: string[] = [];
        const warned = (event: Event) => warnings.push((event as CustomEvent).detail.messageKey);
        window.addEventListener("paperling:notify", warned);
        const changed = () => permissions.push(getRemoteImages());
        window.addEventListener("paperling:remote-images-toggle", changed);
        const save = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
        try {
            fireEvent.click(toggle);
            expect(toggle).toHaveAttribute("aria-checked", "false");
            expect(localStorage.getItem("paperling:remoteImages")).toBe(stored ? "true" : null);
            expect(getRemoteImages()).toBe(false);
            expect(warnings).toContain("settings.remoteImagesSession");
            fireEvent.click(toggle);
            expect(toggle).toHaveAttribute("aria-checked", "false");
            expect(permissions).toEqual([false, false]);
        } finally {
            save.mockRestore();
            window.removeEventListener("paperling:remote-images-toggle", changed);
            window.removeEventListener("paperling:notify", warned);
            setRemoteImages(true);
        }
        expect(getRemoteImages()).toBe(true);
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
            expect(screen.getByRole("button", { name: "Disabled — Change shortcut for Bold" })).toHaveFocus();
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

describe("finding a settings group", () => {
    it("jumps from Appearance to the requested Editor heading and resumes Tab there", () => {
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        for (const [name, role, first] of [
            ["Reading", "radio", "Default"],
            ["Saving and files", "switch", "Autosave"],
            ["Writing", "switch", "Show formatting toolbar"],
        ]) {
            const jump = screen.getByRole("button", { name });
            fireEvent.click(jump);
            const heading = screen.getByRole("heading", { name });
            expect(heading).toHaveFocus();
            expect(jump).toHaveAttribute("aria-controls", heading.id);
            expect(screen.getByRole("button", { name: "Editor" })).toHaveAttribute("aria-current", "true");
            fireEvent.keyDown(heading, { key: "Tab" });
            expect(screen.getByRole(role, { name: first })).toHaveFocus();
        }
    });

    it("distinguishes a whole section, a group and words from a setting's explanation", () => {
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        search("Editor");
        expect(screen.getByRole("heading", { name: "Writing" })).toBeInTheDocument();
        expect(screen.getByRole("heading", { name: "Reading" })).toBeInTheDocument();
        search("Saving");
        expect(screen.getByRole("switch", { name: "Autosave" })).toBeInTheDocument();
        expect(screen.queryByRole("heading", { name: "Reading" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Reading" })).toBeNull();
        search("IP address");
        expect(screen.getByRole("switch", { name: "Load remote images" })).toBeInTheDocument();
        expect(screen.queryByRole("switch", { name: "Autosave" })).toBeNull();
    });

    it("combines group prefixes with row matches and isolates only the exact group", () => {
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        search("read");
        expect(screen.getByRole("switch", { name: "Open files in reader mode" })).toBeInTheDocument();
        expect(screen.getByRole("switch", { name: "Load remote images" })).toBeInTheDocument();
        expect(screen.queryByRole("switch", { name: "Autosave" })).toBeNull();
        search("Reading");
        expect(screen.getByRole("switch", { name: "Load remote images" })).toBeInTheDocument();
        expect(screen.queryByRole("heading", { name: "Saving and files" })).toBeNull();
        search("Saving and files");
        expect(screen.getByRole("switch", { name: "Open files in reader mode" })).toBeInTheDocument();
        expect(screen.getByRole("switch", { name: "Autosave" })).toBeInTheDocument();
        expect(screen.queryByRole("heading", { name: "Reading" })).toBeNull();
    });

    it("finds the AI icon setting only while it is available", () => {
        render(<ThemeProvider><SettingsModal isOpen initialSection="ai" onClose={vi.fn()} /></ThemeProvider>);
        const name = t("settings.aiAnimateIcon");
        for (const query of [name, t("settings.aiAnimateIconHint")]) {
            search(query);
            expect(screen.getByRole("status")).toHaveTextContent(t("settings.noResults", { query }));
        }
        search("");
        const enable = () => screen.getByRole("switch", { name: t("settings.aiEnable") });
        fireEvent.click(enable());
        search(name);
        expect(screen.getByRole("switch", { name })).toBeInTheDocument();
        enable().focus();
        fireEvent.click(enable());
        expect(screen.getByRole("status")).toHaveTextContent(t("settings.noResults", { query: name }));
        expect(screen.getByRole("searchbox")).toHaveFocus();
    });

    it("reveals the active section without moving focus and identifies other results", () => {
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>);
        const input = screen.getByRole("searchbox");
        const editor = screen.getByRole("button", { name: "Editor" });
        editor.scrollIntoView = vi.fn();
        search("Autosave");
        expect(editor).toHaveAttribute("aria-current", "true");
        expect(editor.scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
        expect(input).toHaveFocus();
        search("theme");
        expect(editor).not.toHaveAttribute("aria-current");
        expect(editor).toHaveAccessibleDescription(t("settings.moreMatches"));
        fireEvent.click(editor);
        expect(input).toHaveValue("theme");
        expect(screen.getByRole("textbox", { name: /Custom CSS/ })).toBeInTheDocument();
        const pane = screen.getByRole("region", { name: "Editor" });
        input.focus();
        pane.scrollTop = 200;
        search("Editor");
        expect(pane.scrollTop).toBe(0);
        pane.scrollTop = 200;
        fireEvent.keyDown(input, { key: "Escape" });
        expect(pane.scrollTop).toBe(0);
        expect(input).toHaveFocus();
        pane.scrollTop = 200;
        fireEvent.click(editor);
        expect(pane.scrollTop).toBe(0);
    });

    it("persists the shared zoom level and its reset across openings", () => {
        const modal = () => <ThemeProvider><SettingsModal isOpen onClose={vi.fn()} /></ThemeProvider>;
        const first = render(modal());
        expect(screen.getByRole("heading", { name: "Zoom" })).toBeInTheDocument();
        search("Zoom");
        expect(screen.getByText(t("settings.zoomHint"))).toBeInTheDocument();
        const field = screen.getByRole("searchbox");
        const mod = { ctrlKey: !isMac, metaKey: isMac };
        expect(fireEvent.keyDown(field, { key: "-", ...mod })).toBe(false);
        expect(screen.getByText("90%")).toBeInTheDocument();
        fireEvent.keyDown(field, { key: "0", ...mod });
        expect(screen.getByText("100%")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
        expect(localStorage.getItem("paperling-zoom")).toBe("1.1");
        fireEvent.click(screen.getByText("110%"));
        expect(localStorage.getItem("paperling-zoom")).toBe("1");
        fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
        expect(localStorage.getItem("paperling-zoom")).toBe("0.9");
        first.unmount();
        const second = render(modal());
        fireEvent.click(screen.getByText("90%"));
        expect(screen.getByText("100%")).toBeInTheDocument();
        expect(localStorage.getItem("paperling-zoom")).toBe("1");
        second.unmount();
        render(modal());
        expect(screen.getByText("100%")).toBeInTheDocument();
        expect(localStorage.getItem("paperling-zoom")).toBe("1");
    });
});

describe("settings opened for a reason (SET-12)", () => {
    it("starts on the section that was asked for", () => {
        render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} initialSection="ai" /></ThemeProvider>);
        expect(screen.getByRole("heading", { name: "AI" })).toBeInTheDocument();
    });
});

it("captures the Settings opener before making it inert, even when a disk conflict opens first", () => {
    render(<button>Open preferences</button>);
    const opener = screen.getByRole("button", { name: "Open preferences" });
    opener.focus();
    const onReady = () => {
        opener.setAttribute("inert", "");
        // jsdom doesn't blur a focused trigger when it becomes inert.
        opener.blur();
    };
    const close = vi.fn();
    const resolve = vi.fn();
    const layers = (covered: boolean) => (
        <ThemeProvider>
            <ConflictDialog isOpen={covered} fileName="draft.md" onClose={resolve}
                onKeepMine={resolve} onLoadFromDisk={resolve} onSaveCopy={resolve} />
            <SettingsModal isOpen coveredByConflict={covered} onReady={onReady} onClose={close} />
        </ThemeProvider>
    );
    const { rerender, unmount } = render(layers(true));
    expect(screen.getByRole("alertdialog")).toHaveFocus();
    expect(opener).not.toHaveAttribute("inert");

    rerender(layers(false));
    const input = screen.getByRole("searchbox");
    expect(input).toHaveFocus();
    expect(opener).toHaveAttribute("inert");
    input.blur();
    rerender(layers(true));
    expect(screen.getByRole("alertdialog")).toHaveFocus();
    rerender(layers(false));
    expect(input).toHaveFocus();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(close).toHaveBeenCalled();
    opener.removeAttribute("inert");
    unmount();
    expect(opener).toHaveFocus();
});

it("keeps a disk conflict above phone Settings and resumes the interrupted field and its original opener (DLG-07)", async () => {
    const url = window.location.href;
    window.history.replaceState(window.history.state, "", "?mobile=1");
    vi.resetModules();
    try {
        const { SettingsModal: PhoneSettings } = await import("./SettingsModal");
        const { ConflictDialog } = await import("./ConflictDialog");
        const { ThemeProvider: PhoneTheme } = await import("../context/ThemeContext");
        const { t } = await import("../i18n");
        const close = vi.fn();
        const defer = vi.fn();
        const resolve = vi.fn();
        const layers = (settings: boolean, conflict: boolean) => (
            <PhoneTheme>
                <button>Open preferences</button>
                {conflict && <ConflictDialog isOpen fileName="draft.md" onClose={() => {}}
                    onDefer={defer} onKeepMine={resolve} onLoadFromDisk={resolve} onSaveCopy={resolve} />}
                {settings && <PhoneSettings isOpen coveredByConflict={conflict} onClose={close} />}
            </PhoneTheme>
        );
        const { rerender } = render(layers(false, false));
        const opener = screen.getByRole("button", { name: "Open preferences" });
        opener.focus();
        rerender(layers(true, false));
        const sheet = screen.getByRole("dialog");
        const input = screen.getByRole("searchbox");
        input.focus();
        fireEvent.change(input, { target: { value: "reading" } });
        // Simulate the WebView blurring the field as the sheet becomes inert.
        input.blur();

        rerender(layers(true, true));
        const prompt = screen.getByRole("alertdialog");
        expect(sheet).toHaveClass("z-[99]");
        expect(sheet).toHaveAttribute("inert");
        expect(prompt.parentElement).toHaveClass("z-[100]");
        expect(prompt).toHaveFocus();
        fireEvent.keyDown(prompt, { key: "Tab" });
        const edit = screen.getByRole("button", { name: t("conflict.keepEditing") });
        expect(edit).toHaveFocus();
        fireEvent.keyDown(edit, { key: "Escape" });
        expect(edit).toHaveFocus();
        expect(close).not.toHaveBeenCalled();
        expect(resolve).not.toHaveBeenCalled();
        expect(defer).not.toHaveBeenCalled();
        fireEvent.click(edit);
        expect(defer).toHaveBeenCalledOnce();
        rerender(layers(true, false));
        expect(sheet).not.toHaveAttribute("inert");
        expect(input).toHaveValue("reading");
        expect(input).toHaveFocus();
        expect(fireEvent(window, new Event("paperling:settings-back", { cancelable: true }))).toBe(false);
        expect(input).toHaveValue("");
        rerender(layers(false, false));
        expect(opener).toHaveFocus();

        // The lazy Settings import can also finish after the conflict.
        rerender(layers(false, true));
        const first = screen.getByRole("alertdialog");
        rerender(layers(true, true));
        expect(first).toHaveFocus();
        fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
        expect(screen.getByRole("button", { name: t("conflict.keepMine") })).toHaveFocus();
        rerender(layers(true, false));
        expect(screen.getByRole("button", { name: t("settings.sectionAppearance") })).toHaveFocus();
    } finally {
        cleanup();
        window.history.replaceState(window.history.state, "", url);
        vi.resetModules();
    }
});

it("uses phone Back for confirmation and licences before clearing search and returning to the chosen section", async () => {
    const url = window.location.href;
    window.history.replaceState(window.history.state, "", "?mobile=1");
    vi.resetModules();
    try {
        const { SettingsModal: PhoneSettings } = await import("./SettingsModal");
        const { ThemeProvider: PhoneTheme } = await import("../context/ThemeContext");
        const { t } = await import("../i18n");
        const onClose = vi.fn();
        const back = () => !fireEvent(window, new CustomEvent("paperling:settings-back", { cancelable: true }));
        render(<PhoneTheme><PhoneSettings isOpen onClose={onClose} initialSection="editor" /></PhoneTheme>);
        const editor = screen.getByRole("button", { name: t("settings.sectionEditor") });
        const input = screen.getByRole("searchbox");
        const history = t("settings.clearHistory");
        input.focus();
        fireEvent.change(input, { target: { value: history } });
        const clear = screen.getByRole("button", { name: history });
        // Simulate a tap that leaves focus in the search field.
        fireEvent.click(clear);
        expect(clear).toHaveAccessibleName(`${t("search.confirm")}: ${history}`);
        // SET-18. Assertions after fireEvent alone miss stale state at
        // the exact instant assistive technology receives the focus event.
        const returned: (string | null)[] = [];
        clear.addEventListener("focus", () => returned.push(clear.getAttribute("aria-label")), { once: true });
        expect(back()).toBe(true);
        expect(returned).toEqual([history]);
        expect(clear).toHaveAccessibleName(history);
        expect(clear).toHaveFocus();
        expect(input).toHaveValue(history);
        expect(back()).toBe(true);
        expect(input).toHaveValue("");
        expect(editor).toHaveFocus();

        const licences = t("settings.aboutLicences");
        input.focus();
        fireEvent.change(input, { target: { value: licences } });
        const disclosure = screen.getByRole("button", { name: licences });
        fireEvent.click(disclosure);
        screen.getByRole("region", { name: licences }).focus();
        disclosure.addEventListener("focus", () => returned.push(disclosure.getAttribute("aria-expanded")), { once: true });
        expect(back()).toBe(true);
        expect(returned).toEqual([history, "false"]);
        expect(disclosure).toHaveAttribute("aria-expanded", "false");
        expect(disclosure).toHaveFocus();
        expect(input).toHaveValue(licences);
        editor.addEventListener("focus", () => returned.push(editor.getAttribute("aria-current")), { once: true });
        expect(back()).toBe(true);
        expect(returned).toEqual([history, "false", "true"]);
        expect(input).toHaveValue("");
        expect(editor).toHaveAttribute("aria-current", "true");
        expect(editor).toHaveFocus();
        expect(back()).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
    } finally {
        cleanup();
        window.history.replaceState(window.history.state, "", url);
        vi.resetModules();
    }
});

it("searches visible translated explanations and English aliases on the phone", async () => {
    // The phone shell and its available rows are both decided at import time.
    const url = window.location.href;
    window.history.replaceState(window.history.state, "", "?mobile=1");
    vi.resetModules();
    try {
        const { SettingsModal: PhoneSettings } = await import("./SettingsModal");
        const { ThemeProvider: PhoneTheme } = await import("../context/ThemeContext");
        const { changeLocale, ensureLocaleLoaded, t } = await import("../i18n");
        await ensureLocaleLoaded("zh-CN");
        changeLocale("zh-CN");
        try {
            render(<PhoneTheme><PhoneSettings isOpen onClose={vi.fn()} initialSection="ai" /></PhoneTheme>);
            expect(screen.getByRole("button", { name: "外观" })).toHaveFocus();
            expect(screen.queryByRole("button", { name: t("settings.sectionAi") })).toBeNull();
            fireEvent.click(screen.getByRole("button", { name: "编辑器" }));
            fireEvent.click(screen.getByRole("button", { name: "阅读" }));
            expect(screen.getByRole("heading", { name: "阅读" })).toHaveFocus();
            const input = screen.getByRole("searchbox");
            fireEvent.change(input, { target: { value: "保存" } });
            expect(screen.getByRole("switch", { name: t("settings.openInReader") })).toBeInTheDocument();
            fireEvent.change(input, { target: { value: "read" } });
            expect(screen.getByRole("switch", { name: t("settings.openInReader") })).toBeInTheDocument();
            expect(screen.getByRole("switch", { name: t("settings.remoteImages") })).toBeInTheDocument();
            for (const value of ["IP 地址", "badges"]) {
                fireEvent.change(input, { target: { value } });
                expect(screen.getByRole("switch", { name: "加载远程图片" })).toBeInTheDocument();
            }
            fireEvent.change(input, { target: { value: "恢复草稿" } });
            expect(screen.getByRole("switch", { name: "启动时恢复上次会话" })).toBeInTheDocument();
            for (const value of ["guide", "tour", "update", "引导", t("settings.typewriterHint"), t("settings.toolbar"), t("settings.aboutReplayTour"), t("settings.aiAnimateIcon")]) {
                fireEvent.change(input, { target: { value } });
                expect(screen.getByRole("status")).toHaveTextContent(t("settings.noResults", { query: value }));
            }
        } finally {
            cleanup();
            changeLocale("system");
        }
    } finally {
        window.history.replaceState(window.history.state, "", url);
        vi.resetModules();
    }
});
