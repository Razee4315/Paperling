import { describe, it, expect, beforeEach, vi } from "vitest";

// isMac/isWindows are evaluated once at module load from navigator.platform, so
// each platform case stubs the platform and re-imports the module fresh.
function setPlatform(platform: string) {
    Object.defineProperty(globalThis.navigator, "platform", { value: platform, configurable: true });
}

async function loadFresh() {
    vi.resetModules();
    return await import("./keybindings");
}

const kev = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

describe("keybindings on macOS", () => {
    beforeEach(() => setPlatform("MacIntel"));

    it("resolves the primary modifier to Cmd (meta), not Ctrl", async () => {
        const kb = await loadFresh();
        expect(kb.isMac).toBe(true);
        expect(kb.matchesBinding(kev({ key: "s", metaKey: true }), "save")).toBe(true);
        // The core bug this fixes: Ctrl+S must NOT save on macOS.
        expect(kb.matchesBinding(kev({ key: "s", ctrlKey: true }), "save")).toBe(false);
    });

    it("keeps tab cycling on a literal Ctrl (⌘Tab is the OS app-switcher)", async () => {
        const kb = await loadFresh();
        expect(kb.matchesBinding(kev({ key: "Tab", ctrlKey: true }), "nextTab")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "Tab", metaKey: true }), "nextTab")).toBe(false);
    });

    it("distinguishes shifted from unshifted combos", async () => {
        const kb = await loadFresh();
        expect(kb.matchesBinding(kev({ key: "s", metaKey: true, shiftKey: true }), "saveAs")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "s", metaKey: true, shiftKey: true }), "save")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "s", metaKey: true }), "saveAs")).toBe(false);
    });

    it("matches keys case-insensitively (CapsLock)", async () => {
        const kb = await loadFresh();
        expect(kb.matchesBinding(kev({ key: "S", metaKey: true }), "save")).toBe(true);
    });

    it("formats shortcuts with macOS glyphs in ⌃⌥⇧⌘ order", async () => {
        const kb = await loadFresh();
        expect(kb.formatShortcut("save")).toBe("⌘S");
        expect(kb.formatShortcut("saveAs")).toBe("⇧⌘S");
        expect(kb.formatShortcut("nextTab")).toBe("⌃Tab");
        expect(kb.formatShortcut("settings")).toBe("⌘,");
        expect(kb.formatShortcut("fullscreen")).toBe("⌃⌘F");
    });

    it("toggles fullscreen on ⌃⌘F, the key every Mac app uses (FULLSCREEN-02, #262)", async () => {
        const kb = await loadFresh();
        const both = kev({ key: "f", ctrlKey: true, metaKey: true });
        expect(kb.matchesBinding(both, "fullscreen")).toBe(true);
        // ...and it is not a ⌘F: Find must not open as well.
        expect(kb.matchesBinding(both, "find")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "f", metaKey: true }), "find")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "f", metaKey: true }), "fullscreen")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "f", ctrlKey: true }), "fullscreen")).toBe(false);
        // F11 is Show Desktop on a Mac and never reaches the app as fullscreen.
        expect(kb.matchesBinding(kev({ key: "F11" }), "fullscreen")).toBe(false);
    });

    it("fires a recorded ⌃⌘ combo instead of only displaying it (SHC-11)", async () => {
        localStorage.clear();
        const kb = await loadFresh();
        const recorded = kb.bindingFromEvent(kev({ key: "k", code: "KeyK", ctrlKey: true, metaKey: true }));
        expect(recorded).toEqual({ key: "k", mod: true, ctrl: true });
        kb.setBindingOverride("palette", recorded);
        expect(kb.matchesBinding(kev({ key: "k", ctrlKey: true, metaKey: true }), "palette")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "k", metaKey: true }), "palette")).toBe(false);
        // ⌘K is still Link, untouched by the ⌃⌘K above.
        expect(kb.matchesBinding(kev({ key: "k", metaKey: true }), "link")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "k", ctrlKey: true, metaKey: true }), "link")).toBe(false);
        kb.resetAllBindings();
    });

    it("produces CodeMirror Mod- keys for editor bindings", async () => {
        const kb = await loadFresh();
        expect(kb.toCmKey("bold")).toBe("Mod-b");
        expect(kb.toCmKey("find")).toBe("Mod-f");
        expect(kb.toCmKey("blockquote")).toBe("Mod-/");
    });
});

describe("alias bindings (#147)", () => {
    beforeEach(() => setPlatform("Win32"));

    it("closes a tab on Ctrl+F4 as well as Ctrl+W", async () => {
        const kb = await loadFresh();
        expect(kb.matchesBinding(kev({ key: "w", ctrlKey: true }), "closeTab")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "F4", ctrlKey: true }), "closeTab")).toBe(true);
        // Bare F4 and Alt+F4 must NOT close the tab — Alt+F4 closes the window.
        expect(kb.matchesBinding(kev({ key: "F4" }), "closeTab")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "F4", altKey: true }), "closeTab")).toBe(false);
    });

    it("opens the command palette on F1 as well as Ctrl+P", async () => {
        const kb = await loadFresh();
        expect(kb.matchesBinding(kev({ key: "p", ctrlKey: true }), "palette")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "F1" }), "palette")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "F1", ctrlKey: true }), "palette")).toBe(false);
    });

    it("keeps aliases scoped to their own action", async () => {
        const kb = await loadFresh();
        expect(kb.matchesBinding(kev({ key: "F1" }), "closeTab")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "F4", ctrlKey: true }), "palette")).toBe(false);
        // F11 (fullscreen) must not be swallowed by the F1 alias.
        expect(kb.matchesBinding(kev({ key: "F11" }), "palette")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "F11" }), "fullscreen")).toBe(true);
    });

    it("displays the primary combo, and exposes aliases separately", async () => {
        const kb = await loadFresh();
        expect(kb.formatShortcut("closeTab")).toBe("Ctrl+W");
        expect(kb.formatShortcut("palette")).toBe("Ctrl+P");
        expect(kb.formatAliases("closeTab")).toEqual(["Ctrl+F4"]);
        expect(kb.formatAliases("palette")).toEqual(["F1"]);
        expect(kb.formatAliases("save")).toEqual([]);
    });
});

describe("keybindings on Windows/Linux", () => {
    beforeEach(() => setPlatform("Win32"));

    it("resolves the primary modifier to Ctrl", async () => {
        const kb = await loadFresh();
        expect(kb.isMac).toBe(false);
        expect(kb.matchesBinding(kev({ key: "s", ctrlKey: true }), "save")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "s", metaKey: true }), "save")).toBe(false);
    });

    it("keeps fullscreen on F11, and Ctrl+Win combos off the Ctrl bindings", async () => {
        const kb = await loadFresh();
        expect(kb.formatShortcut("fullscreen")).toBe("F11");
        expect(kb.matchesBinding(kev({ key: "F11" }), "fullscreen")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "f", ctrlKey: true, metaKey: true }), "fullscreen")).toBe(false);
        // The OS key held with Ctrl is not our Ctrl+F.
        expect(kb.matchesBinding(kev({ key: "f", ctrlKey: true, metaKey: true }), "find")).toBe(false);
    });

    it("formats shortcuts as Ctrl+…", async () => {
        const kb = await loadFresh();
        expect(kb.formatShortcut("saveAs")).toBe("Ctrl+Shift+S");
        expect(kb.formatShortcut("nextTab")).toBe("Ctrl+Tab");
        expect(kb.formatShortcut("settings")).toBe("Ctrl+,");
    });

    it("toggles Zen mode on plain F9", async () => {
        const kb = await loadFresh();
        expect(kb.matchesBinding(kev({ key: "F9" }), "zenMode")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "F9", ctrlKey: true }), "zenMode")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "F9", shiftKey: true }), "zenMode")).toBe(false);
        expect(kb.formatShortcut("zenMode")).toBe("F9");
        // F9 must not collide with the F1 palette alias or F11 fullscreen.
        expect(kb.matchesBinding(kev({ key: "F9" }), "palette")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "F9" }), "fullscreen")).toBe(false);
    });
});

describe("user binding overrides (SHC-10)", () => {
    const press = (key: string, init: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key, ...init });

    it("a rebind replaces the default (and its aliases) everywhere, and reset restores it", async () => {
        const kb = await import("./keybindings");
        const ctrl = kb.isMac ? { metaKey: true } : { ctrlKey: true };
        kb.resetAllBindings();
        kb.setBindingOverride("palette", { key: "m", mod: true, shift: true });
        expect(kb.matchesBinding(press("M", { ...ctrl, shiftKey: true }), "palette")).toBe(true);
        expect(kb.matchesBinding(press("p", ctrl), "palette")).toBe(false);
        expect(kb.matchesBinding(press("F1"), "palette")).toBe(false); // alias off once rebound
        expect(kb.findConflict("save", { key: "m", mod: true, shift: true })).toBe("palette");
        // Survives a reload of the persisted map.
        kb.__reloadBindingOverrides();
        expect(kb.isOverridden("palette")).toBe(true);
        expect(kb.matchesBinding(press("M", { ...ctrl, shiftKey: true }), "palette")).toBe(true);
        kb.setBindingOverride("palette", null);
        expect(kb.matchesBinding(press("p", ctrl), "palette")).toBe(true);
        expect(kb.matchesBinding(press("F1"), "palette")).toBe(true);
    });

    it("supports disabling shortcuts (including aliases) and binding toggleTextDirection (#293)", async () => {
        const kb = await import("./keybindings");
        const ctrl = kb.isMac ? { metaKey: true } : { ctrlKey: true };
        kb.resetAllBindings();

        // toggleTextDirection starts unbound (null) by default.
        expect(kb.getBinding("toggleTextDirection")).toBeNull();
        expect(kb.isDisabled("toggleTextDirection")).toBe(true);
        expect(kb.formatShortcut("toggleTextDirection")).toBe("");

        // Binding it persists across reload and participates in conflict detection.
        kb.setBindingOverride("toggleTextDirection", { key: "r", mod: true, alt: true });
        expect(kb.formatShortcut("toggleTextDirection")).toBe(kb.isMac ? "⌥⌘R" : "Ctrl+Alt+R");
        expect(kb.matchesBinding(press("r", { ...ctrl, altKey: true }), "toggleTextDirection")).toBe(true);
        expect(kb.findConflict("save", { key: "r", mod: true, alt: true })).toBe("toggleTextDirection");
        kb.__reloadBindingOverrides();
        expect(kb.isDisabled("toggleTextDirection")).toBe(false);

        // Disabling a built-in binding (even one with aliases like palette/F1) stops both primary and aliases,
        // clears formatShortcut/toCmKey, and removes it from conflict detection.
        kb.disableBinding("palette");
        expect(kb.getBinding("palette")).toBeNull();
        expect(kb.isDisabled("palette")).toBe(true);
        expect(kb.formatShortcut("palette")).toBe("");
        expect(kb.toCmKey("palette")).toBe("");
        expect(kb.matchesBinding(press("p", ctrl), "palette")).toBe(false);
        expect(kb.matchesBinding(press("F1"), "palette")).toBe(false);
        expect(kb.findConflict("save", { key: "p", mod: true })).toBeNull();

        kb.__reloadBindingOverrides();
        expect(kb.isDisabled("palette")).toBe(true);

        // Restoring default brings back primary + alias; disabling toggleTextDirection unbinds it.
        kb.setBindingOverride("palette", null);
        expect(kb.isDisabled("palette")).toBe(false);
        expect(kb.matchesBinding(press("F1"), "palette")).toBe(true);
        kb.disableBinding("toggleTextDirection");
        expect(kb.isDisabled("toggleTextDirection")).toBe(true);
        kb.resetAllBindings();
    });

    it("records physical keys and refuses unmodified combos", async () => {
        const kb = await import("./keybindings");
        const ctrl = kb.isMac ? { metaKey: true } : { ctrlKey: true };
        expect(kb.bindingFromEvent(press("D", { ...ctrl, shiftKey: true, code: "KeyD" }))).toEqual({ key: "d", mod: true, shift: true });
        expect(kb.bindingFromEvent(press("d", { code: "KeyD" }))).toBeNull();
        expect(kb.bindingFromEvent(press("F7", { code: "F7" }))).toEqual({ key: "F7" });
        expect(kb.bindingFromEvent(press("Control", ctrl))).toBeNull();
    });

    it("avoids macOS reserved combos for replace/inlineCode, detects alias conflicts, and supports non-Latin layouts (SHC-13)", async () => {
        setPlatform("MacIntel");
        const macKb = await loadFresh();
        expect(macKb.formatShortcut("replace")).toBe("⌥⌘F");
        expect(macKb.formatShortcut("inlineCode")).toBe("⌃`");

        setPlatform("Win32");
        const winKb = await loadFresh();
        // Alias collision: binding a command to F1 conflicts with `palette`.
        expect(winKb.findConflict("save", { key: "F1" })).toBe("palette");
        // Non-Latin (Cyrillic) layout reports e.key="ы" on physical KeyS -> falls back to e.code.
        expect(winKb.matchesBinding(new KeyboardEvent("keydown", { key: "ы", code: "KeyS", ctrlKey: true }), "save")).toBe(true);
        // Logical Latin layout (Dvorak) reports ASCII "o" on physical KeyS -> stays logical.
        expect(winKb.matchesBinding(new KeyboardEvent("keydown", { key: "o", code: "KeyS", ctrlKey: true }), "save")).toBe(false);
        expect(winKb.matchesBinding(new KeyboardEvent("keydown", { key: "o", code: "KeyS", ctrlKey: true }), "openFile")).toBe(true);

        // Modifier-first rejection & parity: plain typing keys never match mod/alt bindings,
        // while macOS Option+letter (which emits a symbol in e.key) still matches via e.code.
        expect(winKb.matchesBinding(new KeyboardEvent("keydown", { key: "s", code: "KeyS" }), "save")).toBe(false);
        expect(winKb.matchesBinding(new KeyboardEvent("keydown", { key: "?", shiftKey: true }), "cheatsheet")).toBe(true);
        setPlatform("MacIntel");
        const macAltKb = await loadFresh();
        expect(macAltKb.matchesBinding(new KeyboardEvent("keydown", { key: "Ω", code: "KeyZ", altKey: true }), "toggleWordWrap")).toBe(true);
        expect(macAltKb.matchesBinding(new KeyboardEvent("keydown", { key: "Ω", code: "KeyZ" }), "toggleWordWrap")).toBe(false);
    });
});

describe("shortcut assignment parity (SHC-14/15)", () => {
    it("resolves literal Ctrl collisions and restore-time aliases", async () => {
        setPlatform("Win32");
        const kb = await loadFresh();
        kb.resetAllBindings();
        expect(kb.findConflict("save", { key: "Tab", mod: true })).toBe("nextTab");
        expect(kb.findConflict("save", { key: "PageUp", mod: true })).toBe("prevTabPage");
        kb.disableBinding("palette");
        kb.setBindingOverride("newFile", { key: "F1" });
        expect(kb.defaultConflict("palette")?.conflict).toBe("newFile");
        kb.resetAllBindings();
    });

    it("reserves app-owned chords and matches a logical keyboard while recording", async () => {
        setPlatform("Win32");
        const kb = await loadFresh();
        expect(kb.isReservedCombo({ key: "9", mod: true })).toBe(true);
        expect(kb.isReservedCombo({ key: "J", alt: true })).toBe(true);
        expect(kb.isReservedCombo({ key: "v", mod: true })).toBe(true);
        expect(kb.bindingFromEvent(kev({ key: "o", code: "KeyS", ctrlKey: true }))).toEqual({ key: "o", mod: true });
        expect(kb.bindingFromEvent(kev({ key: "ы", code: "KeyS", ctrlKey: true }))).toEqual({ key: "s", mod: true });
        expect(kb.bindingFromEvent(kev({ key: "s", metaKey: true, ctrlKey: true }))).toBeNull();
        expect(kb.bindingFromEvent(kev({ key: "s", isComposing: true, ctrlKey: true }))).toBeNull();
    });

    it("distinguishes Cmd and Ctrl and ignores inactive alternate tab keys on macOS", async () => {
        setPlatform("MacIntel");
        const kb = await loadFresh();
        expect(kb.findConflict("save", { key: "Tab", mod: true })).toBeNull();
        expect(kb.findConflict("save", { key: "Tab", ctrl: true })).toBe("nextTab");
        expect(kb.findConflict("save", { key: "ArrowLeft", alt: true })).toBeNull();
    });
});

it("records Space as one key in both the UI and CodeMirror map", async () => {
    setPlatform("Win32");
    const kb = await loadFresh();
    const key = kb.bindingFromEvent(kev({ key: " ", code: "Space", ctrlKey: true, shiftKey: true }));
    expect(key).toEqual({ key: " ", mod: true, shift: true });
    kb.setBindingOverride("bold", key);
    expect(kb.formatShortcut("bold")).toBe("Ctrl+Shift+Space");
    expect(kb.toCmKey("bold")).toBe("Mod-Shift-Space");
    kb.resetAllBindings();
});

it("ignores corrupted stored key names that could make CodeMirror parse an invalid modifier", async () => {
    setPlatform("Win32");
    localStorage.setItem("paperling:keybindings", JSON.stringify({ bold: { key: "bad-key-name", mod: true } }));
    const kb = await loadFresh();
    expect(kb.toCmKey("bold")).toBe("Mod-b");
    kb.resetAllBindings();
});

describe("shortcut ownership on different layouts (SHC-17/18)", () => {
    beforeEach(() => {
        setPlatform("Win32");
        localStorage.clear();
    });

    it("uses logical punctuation on Dvorak and the German number row in the recorder and matcher", async () => {
        const kb = await loadFresh();
        const comma = kev({ key: ",", code: "KeyW", ctrlKey: true });
        expect(kb.matchesBinding(comma, "settings")).toBe(true);
        expect(kb.matchesBinding(comma, "closeTab")).toBe(false);
        expect(kb.bindingFromEvent(comma)).toEqual({ key: ",", mod: true });

        const equals = kev({ key: "=", code: "Digit0", ctrlKey: true, shiftKey: true });
        const recorded = kb.bindingFromEvent(equals);
        expect(recorded).toEqual({ key: "=", mod: true });
        expect(kb.findConflict("save", recorded!)).toBe("zoomIn");
        kb.setBindingOverride("save", { key: "0", mod: true, shift: true });
        expect(kb.matchesBinding(equals, "save")).toBe(false);
        expect(kb.matchesBinding(equals, "zoomIn")).toBe(true);
        kb.resetAllBindings();
    });

    it("keeps Option text on editable surfaces and the existing shortcuts elsewhere", async () => {
        setPlatform("MacIntel");
        const kb = await loadFresh();
        for (const element of ["input", "textarea", "div", "article"]) {
            const target = document.createElement(element);
            if (element === "div") target.className = "cm-content";
            if (element === "article") target.setAttribute("contenteditable", "plaintext-only");
            const z = kev({ key: "Ω", code: "KeyZ", altKey: true });
            const j = kev({ key: "∆", code: "KeyJ", altKey: true });
            target.dispatchEvent(z);
            target.dispatchEvent(j);
            expect(kb.matchesBinding(z, "toggleWordWrap")).toBe(false);
            expect(kb.shortcutKey(j)).toBeNull();
            expect(kb.bindingFromEvent(z)).toBeNull();
        }
        expect(kb.shortcutKey(kev({ key: "∆", code: "KeyJ", altKey: true }))).toBe("j");
    });

    it("does not fall back to a destructive shortcut on dead keys or ambiguous IME events", async () => {
        const kb = await loadFresh();
        for (const key of ["Dead", "Process", "Unidentified", ""]) {
            const event = kev({ key, code: "KeyW", ctrlKey: true });
            expect(kb.bindingFromEvent(event)).toBeNull();
            expect(kb.matchesBinding(event, "closeTab")).toBe(false);
        }
    });

    it("rejects persisted reserved bindings at startup without losing other overrides", async () => {
        localStorage.setItem("paperling:keybindings", JSON.stringify({
            closeTab: { key: "1", mod: true },
            palette: { key: "k", mod: true, shift: true },
            zoomOut: false,
            openFile: { key: "F8" },
        }));
        const kb = await loadFresh();
        expect(kb.matchesBinding(kev({ key: "1", ctrlKey: true }), "closeTab")).toBe(false);
        expect(kb.isOverridden("closeTab")).toBe(false);
        expect(kb.formatShortcut("closeTab")).toBe("Ctrl+W");
        expect(kb.formatShortcut("palette")).toBe("Ctrl+P");
        expect(kb.isDisabled("zoomOut")).toBe(true);
        expect(kb.formatShortcut("openFile")).toBe("F8");
        kb.setBindingOverride("palette", { key: "k", mod: true, shift: true });
        expect(kb.isOverridden("palette")).toBe(false);
        kb.resetAllBindings();
    });

    it("keeps the direct F1 assignment when startup rejects a palette shortcut in either storage order", async () => {
        const entries = Object.entries({
            palette: { key: "k", mod: true, shift: true },
            newFile: { key: "F1" },
        });
        for (const order of [entries, entries.slice().reverse()]) {
            const stored = JSON.stringify(Object.fromEntries(order));
            localStorage.setItem("paperling:keybindings", stored);
            const kb = await loadFresh();
            expect(localStorage.getItem("paperling:keybindings")).toBe(stored);
            expect(kb.matchesBinding(kev({ key: "F1" }), "newFile")).toBe(true);
            expect(kb.matchesBinding(kev({ key: "F1" }), "palette")).toBe(false);
            expect(kb.findConflict("newFile", { key: "F1" })).toBeNull();
            expect(kb.formatShortcut("palette")).toBe("Ctrl+P");
            expect(kb.formatAliases("palette")).toEqual([]);
            expect(kb.defaultConflict("palette")?.conflict).toBe("newFile");
            kb.setBindingOverride("palette", null);
            kb.__reloadBindingOverrides();
            expect(kb.formatAliases("palette")).toEqual([]);
            kb.setBindingOverride("newFile", null);
            expect(kb.formatAliases("palette")).toEqual(["F1"]);
            expect(kb.isOverridden("palette")).toBe(false);
        }
    });

    it("protects reassigned close, zoom and tab aliases while retaining other available shortcuts", async () => {
        localStorage.setItem("paperling:keybindings", JSON.stringify({
            closeTab: { key: "1", mod: true }, saveAs: { key: "F4", mod: true },
            zoomIn: { key: "v", mod: true }, openFile: { key: "+", mod: true },
            nextTab: { key: "k", mod: true, shift: true }, newFile: { key: "PageDown", mod: true },
        }));
        const kb = await loadFresh();
        const close = kev({ key: "F4", ctrlKey: true });
        const zoom = kev({ key: "+", ctrlKey: true, shiftKey: true });
        const tab = kev({ key: "PageDown", ctrlKey: true });
        expect(kb.matchesBinding(close, "saveAs")).toBe(true);
        expect(kb.matchesBinding(close, "closeTab")).toBe(false);
        expect(kb.matchesBinding(zoom, "openFile")).toBe(true);
        expect(kb.matchesBinding(zoom, "zoomIn")).toBe(false);
        expect(kb.matchesBinding(tab, "newFile")).toBe(true);
        expect(kb.matchesBinding(tab, "nextTabPage")).toBe(false);
        expect(kb.formatShortcut("closeTab")).toBe("Ctrl+W");
        expect(kb.formatShortcut("zoomIn")).toBe("Ctrl+=");
        expect(kb.formatShortcut("nextTabAlt")).toBe("Alt+→");
        expect(kb.isOverridden("nextTab")).toBe(true);
        kb.disableBinding("newFile");
        expect(kb.matchesBinding(tab, "nextTabPage")).toBe(true);
    });

    it("does not let a hidden legacy tab shortcut claim F1 when the tab primary is taken", async () => {
        localStorage.setItem("paperling:keybindings", JSON.stringify({
            nextTabPage: { key: "F1" }, nextTab: { key: "k", mod: true, shift: true },
            newFile: { key: "Tab", mod: true },
        }));
        const kb = await loadFresh();
        expect(kb.isDisabled("nextTab")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "F1" }), "nextTabPage")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "F1" }), "palette")).toBe(true);
        kb.setBindingOverride("newFile", null);
        expect(kb.isDisabled("nextTab")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "F1" }), "nextTabPage")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "F1" }), "palette")).toBe(false);
    });

    it("keeps a visible assignment when releasing Ctrl+Tab revives a custom tab key", async () => {
        localStorage.setItem("paperling:keybindings", JSON.stringify({
            nextTabPage: { key: "F8" }, newFile: { key: "Tab", mod: true },
        }));
        const kb = await loadFresh();
        const press = kev({ key: "F8" });
        expect(kb.findConflict("openFile", { key: "F8" })).toBeNull();
        kb.setBindingOverride("openFile", { key: "F8" });
        kb.disableBinding("newFile");
        expect(kb.matchesBinding(press, "openFile")).toBe(true);
        expect(kb.matchesBinding(press, "nextTabPage")).toBe(false);
        kb.__reloadBindingOverrides();
        expect(kb.findConflict("openFile", { key: "F8" })).toBeNull();
        expect(kb.formatShortcut("nextTab")).toBe("Ctrl+Tab");
        expect(kb.formatShortcut("nextTabAlt")).toBe("Alt+→");
        kb.setBindingOverride("openFile", null);
        expect(kb.matchesBinding(press, "nextTabPage")).toBe(true);
    });

    it("keeps Save available when a legacy shortcut disables the other tab command", async () => {
        const entries = Object.entries({
            nextTabPage: { key: "s", mod: true }, prevTabPage: { key: "Tab", ctrl: true },
        });
        for (const order of [entries, entries.slice().reverse()]) {
            localStorage.setItem("paperling:keybindings", JSON.stringify(Object.fromEntries(order)));
            const kb = await loadFresh();
            const save = kev({ key: "s", ctrlKey: true });
            expect(kb.matchesBinding(kev({ key: "Tab", ctrlKey: true }), "prevTabPage")).toBe(true);
            expect(kb.isDisabled("nextTab")).toBe(true);
            expect(kb.matchesBinding(save, "nextTabPage")).toBe(false);
            expect(kb.matchesBinding(save, "save")).toBe(true);
            expect(kb.isOverridden("save")).toBe(false);
            kb.setBindingOverride("prevTab", null);
            expect(kb.matchesBinding(save, "nextTabPage")).toBe(true);
            expect(kb.matchesBinding(save, "save")).toBe(false);
            kb.setBindingOverride("nextTab", null);
            expect(kb.matchesBinding(save, "save")).toBe(true);
        }
    });

    it("withholds a conflicting primary and its aliases until released without persisting a disable", async () => {
        localStorage.setItem("paperling:keybindings", JSON.stringify({
            palette: { key: "k", mod: true, shift: true }, newFile: { key: "P", ctrl: true },
        }));
        const kb = await loadFresh();
        expect(kb.formatShortcut("palette")).toBe("");
        expect(kb.formatAliases("palette")).toEqual([]);
        expect(kb.matchesBinding(kev({ key: "p", ctrlKey: true }), "newFile")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "p", ctrlKey: true }), "palette")).toBe(false);
        kb.disableBinding("saveAs");
        expect(JSON.parse(localStorage.getItem("paperling:keybindings")!)).not.toHaveProperty("palette");
        kb.__reloadBindingOverrides();
        expect(kb.isDisabled("palette")).toBe(true);
        kb.setBindingOverride("newFile", null);
        expect(kb.formatShortcut("palette")).toBe("Ctrl+P");
        expect(kb.formatAliases("palette")).toEqual(["F1"]);
    });

    it("keeps secondary shortcuts when the recorder emits a platform-equivalent default", async () => {
        const kb = await loadFresh();
        kb.disableBinding("nextTab");
        const tab = kb.bindingFromEvent(kev({ key: "Tab", ctrlKey: true }));
        expect(tab).toEqual({ key: "Tab", mod: true });
        kb.setBindingOverride("nextTab", tab);
        kb.setBindingOverride("palette", { key: "P", mod: true });
        expect(kb.isOverridden("nextTab")).toBe(false);
        expect(kb.isOverridden("palette")).toBe(false);
        expect(kb.matchesBinding(kev({ key: "PageDown", ctrlKey: true }), "nextTabPage")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "ArrowRight", altKey: true }), "nextTabAlt")).toBe(true);
        expect(kb.matchesBinding(kev({ key: "F1" }), "palette")).toBe(true);
        expect(kb.findConflict("save", { key: "F1" })).toBe("palette");
        expect(JSON.parse(localStorage.getItem("paperling:keybindings")!)).toEqual({});
    });

    it("recovers redundant saved defaults without writing storage or reclaiming reassigned aliases", async () => {
        const stored = JSON.stringify({
            nextTab: { key: "Tab", mod: true }, nextTabPage: { key: "PageDown", mod: true },
            palette: { key: "p", mod: true }, newFile: { key: "F1" },
            closeTab: { key: "w", mod: true }, zoomOut: false,
        });
        localStorage.setItem("paperling:keybindings", stored);
        const kb = await loadFresh();
        expect(localStorage.getItem("paperling:keybindings")).toBe(stored);
        expect(kb.isOverridden("nextTab")).toBe(false);
        expect(kb.formatShortcut("nextTabPage")).toBe("Ctrl+PgDn");
        expect(kb.formatAliases("closeTab")).toEqual(["Ctrl+F4"]);
        expect(kb.formatAliases("palette")).toEqual([]);
        expect(kb.formatShortcut("palette")).toBe("Ctrl+P");
        expect(kb.matchesBinding(kev({ key: "F1" }), "newFile")).toBe(true);
        expect(kb.defaultConflict("palette")?.conflict).toBe("newFile");
        kb.setBindingOverride("newFile", null);
        expect(kb.formatAliases("palette")).toEqual(["F1"]);
        kb.__reloadBindingOverrides();
        expect(kb.formatAliases("palette")).toEqual(["F1"]);
        expect(kb.isDisabled("zoomOut")).toBe(true);
    });

    it("checks the built-in tab alias before clearing a legacy alias override", async () => {
        localStorage.setItem("paperling:keybindings", JSON.stringify({
            nextTabPage: false, openFile: { key: "PageDown", mod: true }, prevTabAlt: { key: "F8" },
        }));
        const kb = await loadFresh();
        expect(kb.isOverridden("nextTab")).toBe(true);
        expect(kb.formatShortcut("nextTabAlt")).toBe("Alt+→");
        expect(kb.defaultConflict("nextTab")).toEqual({ binding: kb.BINDINGS.nextTabPage, conflict: "openFile" });
        kb.setBindingOverride("nextTab", null);
        expect(kb.getBinding("nextTabPage")).toBeNull();
        kb.setBindingOverride("openFile", null);
        kb.setBindingOverride("nextTab", null);
        kb.__reloadBindingOverrides();
        expect(kb.formatShortcut("nextTabPage")).toBe("Ctrl+PgDn");
        expect(kb.isOverridden("nextTab")).toBe(false);
        expect(kb.formatShortcut("prevTabAlt")).toBe("F8");
    });

    it("frees the secondary tab shortcuts when the user disables or rebinds their command", async () => {
        const kb = await loadFresh();
        kb.disableBinding("nextTab");
        kb.setBindingOverride("prevTab", { key: "F8" });
        kb.__reloadBindingOverrides();
        for (const id of ["nextTabPage", "nextTabAlt", "prevTabPage", "prevTabAlt"] as const) {
            expect(kb.formatShortcut(id)).toBe("");
            expect(kb.findConflict("openFile", kb.BINDINGS[id])).toBeNull();
        }
        const down = { key: "PageDown", mod: true };
        kb.setBindingOverride("openFile", down);
        expect(kb.defaultConflict("nextTab")?.conflict).toBe("openFile");
        expect(kb.defaultConflict("prevTab")).toBeNull();
        kb.resetAllBindings();
    });

    it("lets a mobile user assign the unused Split shortcut", async () => {
        vi.doMock("../utils/platform", () => ({ IS_MOBILE: true }));
        try {
            const kb = await loadFresh();
            const combo = kb.BINDINGS.toggleSplit;
            expect(kb.findConflict("newFile", combo)).toBeNull();
            kb.setBindingOverride("newFile", combo);
            const press = kev({ key: "\\", ctrlKey: true });
            expect(kb.matchesBinding(press, "toggleSplit")).toBe(false);
            expect(kb.matchesBinding(press, "newFile")).toBe(true);
            kb.resetAllBindings();
        } finally {
            vi.doUnmock("../utils/platform");
            vi.resetModules();
        }
    });
});
