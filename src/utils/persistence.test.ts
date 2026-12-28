import { describe, it, expect, beforeEach, vi } from "vitest";
import {
    getRecentFiles, addRecentFile, removeRecentFile, clearRecentFiles,
    pinRecentFile, unpinRecentFile,
    getSplitRatio, setSplitRatio,
    getAIConfig, setAIConfig, getAIEnabled, getSavedViewMode, getCustomCss,
    getWordWrap,
    setAIEnabled, getRemoteImages, getSession, setChatSessions,
    migrateLegacyKeys, getLastFile,
    getOpenInReader, setOpenInReader,
    getAutoSave, getToolbarEnabled, getSpellCheck, pinLegacyDefaults,
    getAutoCloseBrackets, setAutoCloseBrackets,
    getLocalePreference, setLocalePreference,
    getZenMode, setZenMode,
    getAIHistoryTurns, setAIHistoryTurns, AI_HISTORY_TURNS_DEFAULT, AI_HISTORY_TURNS_MAX,
    getReadingWidthMode, setReadingWidthMode,
    getReadingWidthPx, setReadingWidthPx,
    getReadableLineLength, setReadableLineLength,
    applyReadingWidth,
    READING_WIDTH_DEFAULT_PX, READING_WIDTH_MIN_PX, READING_WIDTH_MAX_PX,
} from "./persistence";

beforeEach(() => localStorage.clear());

describe("marklite -> paperling key migration", () => {
    it("copies legacy values to the new prefix and removes the originals", () => {
        localStorage.setItem("marklite:lastFile", JSON.stringify("C:/notes/old.md"));
        localStorage.setItem("marklite:wordWrap", JSON.stringify(false));
        migrateLegacyKeys();
        expect(getLastFile()).toBe("C:/notes/old.md");
        expect(getWordWrap()).toBe(false);
        expect(localStorage.getItem("marklite:lastFile")).toBeNull();
        expect(localStorage.getItem("marklite:wordWrap")).toBeNull();
    });

    it("never overwrites an existing paperling value", () => {
        localStorage.setItem("paperling:lastFile", JSON.stringify("C:/notes/new.md"));
        localStorage.setItem("marklite:lastFile", JSON.stringify("C:/notes/old.md"));
        migrateLegacyKeys();
        expect(getLastFile()).toBe("C:/notes/new.md");
    });
});

describe("recent files", () => {
    it("adds most-recent first and de-duplicates by path", () => {
        addRecentFile("/a.md", "a");
        addRecentFile("/b.md", "b");
        addRecentFile("/a.md", "a"); // re-open a -> moves to front
        const list = getRecentFiles();
        expect(list.map((f) => f.path)).toEqual(["/a.md", "/b.md"]);
    });

    it("repairs metadata on recoverable path-only recents", () => {
        localStorage.setItem("paperling:recentFiles", JSON.stringify([
            null, { path: "" }, { path: "C:\\notes\\kept.md", pinned: true, name: 2 }, { path: "/old.md", pinned: "false" },
        ]));
        expect(getRecentFiles()).toMatchObject([
            { name: "kept.md", pinned: true, openedAt: 0 }, { name: "old.md", pinned: false },
        ]);
    });

    it("caps the list at 25 entries", () => {
        for (let i = 0; i < 30; i++) addRecentFile(`/f${i}.md`, `f${i}`);
        expect(getRecentFiles()).toHaveLength(25);
    });

    it("removes and clears", () => {
        addRecentFile("/a.md", "a");
        addRecentFile("/b.md", "b");
        removeRecentFile("/a.md");
        expect(getRecentFiles().map((f) => f.path)).toEqual(["/b.md"]);
        clearRecentFiles();
        expect(getRecentFiles()).toEqual([]);
    });
});

describe("pinned recent files", () => {
    it("shows pinned files above unpinned ones", () => {
        addRecentFile("/a.md", "a");
        addRecentFile("/b.md", "b");
        addRecentFile("/c.md", "c");
        pinRecentFile("/b.md");
        expect(getRecentFiles().map((f) => f.path)).toEqual(["/b.md", "/c.md", "/a.md"]);
        expect(getRecentFiles()[0].pinned).toBe(true);
    });

    it("keeps pinned files most-recent-first among themselves", () => {
        addRecentFile("/sticky.md", "sticky");
        pinRecentFile("/sticky.md");
        addRecentFile("/b.md", "b");
        addRecentFile("/sticky.md", "sticky"); // re-open a pinned file -> stays pinned, top of pins
        expect(getRecentFiles().map((f) => f.path)).toEqual(["/sticky.md", "/b.md"]);
        expect(getRecentFiles()[0].pinned).toBe(true);
    });

    it("survives the cap no matter how many other files open", () => {
        addRecentFile("/keep.md", "keep");
        pinRecentFile("/keep.md");
        for (let i = 0; i < 30; i++) addRecentFile(`/f${i}.md`, `f${i}`);
        const list = getRecentFiles();
        expect(list.map((f) => f.path)).toContain("/keep.md");
        expect(list.filter((f) => f.pinned)).toHaveLength(1);
        // Pins don't inflate the cap: total stays at 25.
        expect(list).toHaveLength(25);
    });

    it("unpins a file and drops it below the remaining pinned entries", () => {
        addRecentFile("/a.md", "a");
        addRecentFile("/b.md", "b");
        addRecentFile("/c.md", "c");
        pinRecentFile("/b.md");
        pinRecentFile("/a.md");
        unpinRecentFile("/b.md");
        expect(getRecentFiles().map((f) => f.path)).toEqual(["/a.md", "/c.md", "/b.md"]);
    });

    it("pin survives re-opening the file", () => {
        addRecentFile("/a.md", "a");
        pinRecentFile("/a.md");
        addRecentFile("/a.md", "a");
        expect(getRecentFiles()[0].path).toBe("/a.md");
        expect(getRecentFiles()[0].pinned).toBe(true);
    });

    it("retains opening order across a pin, a new note, a removal and an unpin", () => {
        addRecentFile("/old.md", "old");
        addRecentFile("/middle.md", "middle");
        addRecentFile("/new.md", "new");
        pinRecentFile("/old.md");
        addRecentFile("/latest.md", "latest");
        expect(removeRecentFile("/middle.md")?.map((file) => file.name)).toEqual(["old", "latest", "new"]);
        unpinRecentFile("/old.md");
        expect(getRecentFiles().map((file) => file.name)).toEqual(["latest", "new", "old"]);
    });

    it.each(["{invalid", "null", "{}"])("does not overwrite unreadable recent files (%s)", (raw) => {
        localStorage.setItem("paperling:recentFiles", raw);
        expect(removeRecentFile("/a.md")).toBeNull();
        expect(pinRecentFile("/a.md")).toBeNull();
        addRecentFile("/new.md", "new");
        expect(localStorage.getItem("paperling:recentFiles")).toBe(raw);
    });

    it("removeRecentFile drops a pinned entry too", () => {
        addRecentFile("/a.md", "a");
        pinRecentFile("/a.md");
        removeRecentFile("/a.md");
        expect(getRecentFiles()).toEqual([]);
    });
});

describe("open in reader", () => {
    it("defaults on and round-trips", () => {
        expect(getOpenInReader()).toBe(true);
        setOpenInReader(false);
        expect(getOpenInReader()).toBe(false);
    });
    it("treats a malformed stored value as the default", () => {
        localStorage.setItem("paperling:openInReader", "{not json");
        expect(getOpenInReader()).toBe(true);
    });
});

describe("new-install defaults (DEFAULTS-01)", () => {
    const defaults = () => [getAutoSave(), getOpenInReader(), getToolbarEnabled(), getSpellCheck()];
    it("gives a fresh profile autosave, reader-first opening, the toolbar and spell check", () => {
        pinLegacyDefaults(false);
        expect(defaults()).toEqual([true, true, true, true]);
    });
    it("keeps an existing profile on the behaviour it had, without touching explicit choices", () => {
        localStorage.setItem("paperling-theme", "nord");
        localStorage.setItem("paperling:spellCheck", "true");
        pinLegacyDefaults(false);
        expect(defaults()).toEqual([false, false, false, true]);
    });
    it("pins Paper for an existing profile that never chose a theme, so it does not start following the OS (THEME-01)", () => {
        localStorage.setItem("paperling:recentFiles", "[]");
        pinLegacyDefaults(false);
        expect(localStorage.getItem("paperling-theme")).toBe("paper");
        localStorage.clear();
        pinLegacyDefaults(false);
        expect(localStorage.getItem("paperling-theme")).toBeNull();
    });
    it("pins only once, so a later reset to defaults is not overridden", () => {
        pinLegacyDefaults(false);
        localStorage.setItem("paperling:recentFiles", "[]");
        pinLegacyDefaults(false);
        expect(defaults()).toEqual([true, true, true, true]);
    });
});

describe("zen mode", () => {
    it("defaults off and round-trips", () => {
        expect(getZenMode()).toBe(false);
        setZenMode(true);
        expect(getZenMode()).toBe(true);
    });
    it("treats a malformed stored value as the default", () => {
        localStorage.setItem("paperling:zenMode", "{not json");
        expect(getZenMode()).toBe(false);
    });
});

describe("split ratio", () => {
    it("defaults to 0.5", () => {
        expect(getSplitRatio()).toBe(0.5);
    });
    it.each([[0.16, 0.2], [0.2, 0.2], [0.75, 0.75], [0.8, 0.8], [0.84, 0.8]])(
        "uses the divider limits for a saved ratio of %s", (saved, expected) => {
            localStorage.setItem("paperling:splitRatio", JSON.stringify(saved));
            expect(getSplitRatio()).toBe(expected);
        },
    );
    it("persists a valid value and rejects out-of-range", () => {
        setSplitRatio(0.3);
        expect(getSplitRatio()).toBe(0.3);
        setSplitRatio(0.99); // out of (0.15, 0.85) -> falls back to 0.5
        expect(getSplitRatio()).toBe(0.5);
    });
});

describe("AI config", () => {
    it("round-trips endpoint and model via localStorage", () => {
        setAIConfig({ endpoint: "https://x/v1/chat/completions", model: "m", apiKey: "" });
        const cfg = getAIConfig();
        expect(cfg.endpoint).toBe("https://x/v1/chat/completions");
        expect(cfg.model).toBe("m");
    });
    it("mirrors the API key into the in-memory cache synchronously", () => {
        // The key is keychain-backed (SECURITY-01); setAIConfig updates a sync
        // cache that getAIConfig reads, so the value is available immediately
        // even though the keychain write happens asynchronously.
        setAIConfig({ endpoint: "https://service.test/v1", model: "m", apiKey: "secret" });
        expect(getAIConfig().apiKey).toBe("secret");
    });
    it("reports empty endpoint/model when unset", () => {
        setAIConfig({ endpoint: "", model: "", apiKey: "" });
        const cfg = getAIConfig();
        expect(cfg.endpoint).toBe("");
        expect(cfg.model).toBe("");
    });
});

describe("malformed but parseable preferences", () => {
    it("keeps a usable view and rejects non-string CSS and truthy AI flags", () => {
        localStorage.setItem("paperling:viewMode", JSON.stringify("gone"));
        localStorage.setItem("paperling:customCss", "{}");
        localStorage.setItem("paperling:aiEnabled", JSON.stringify("false"));
        expect(getSavedViewMode()).toBe("preview");
        expect(getCustomCss()).toBe("");
        expect(getAIEnabled()).toBe(false);
    });

    it("keeps the right tab selected after dropping invalid earlier entries", () => {
        localStorage.setItem("paperling:session", JSON.stringify({
            tabs: [null, { path: "/selected", misses: -1, cursorLine: "1" }, { path: "/later" }],
            activeIndex: 1,
        }));
        expect(getSession()).toEqual({ tabs: [{ path: "/selected" }, { path: "/later" }], activeIndex: 0 });
    });

    it("does not load external images when the preference is corrupt", () => {
        expect(getRemoteImages()).toBe(true);
        for (const malformed of ["not json", '"false"', "null"]) {
            localStorage.setItem("paperling:remoteImages", malformed);
            expect(getRemoteImages()).toBe(false);
        }
    });

    it("can revoke the AI opt-in even when storage is full", () => {
        setAIEnabled(true);
        const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
        try {
            setAIEnabled(false);
            expect(getAIEnabled()).toBe(false);
        } finally { write.mockRestore(); }
    });

    it("does not evict all existing history for an oversized new chat", () => {
        localStorage.setItem("paperling:aiChatSessions", "[]");
        expect(setChatSessions([{ id: "large", title: "question", updatedAt: 1,
            messages: [{ role: "user", content: "x".repeat(200_001) }] }])).toBe(false);
        expect(localStorage.getItem("paperling:aiChatSessions")).toBe("[]");
    });

    it.each(["{broken", "null", "{}", "[{}]"])("preserves unreadable chat data on ordinary writes (%s)", (raw) => {
        localStorage.setItem("paperling:aiChatSessions", raw);
        expect(setChatSessions([{ id: "small", title: "question", updatedAt: 2,
            messages: [{ role: "user", content: "text" }] }])).toBe(false);
        expect(localStorage.getItem("paperling:aiChatSessions")).toBe(raw);
    });
});

describe("defaults", () => {
    it("word wrap defaults to true", () => {
        expect(getWordWrap()).toBe(true);
    });
});

describe("AI chat history depth", () => {
    it("defaults to 8 turns", () => {
        expect(getAIHistoryTurns()).toBe(AI_HISTORY_TURNS_DEFAULT);
    });
    it("round-trips a valid value", () => {
        setAIHistoryTurns(3);
        expect(getAIHistoryTurns()).toBe(3);
        setAIHistoryTurns(0);
        expect(getAIHistoryTurns()).toBe(0);
    });
    it("clamps out-of-range and rounds fractional values", () => {
        setAIHistoryTurns(999);
        expect(getAIHistoryTurns()).toBe(AI_HISTORY_TURNS_MAX);
        setAIHistoryTurns(-4);
        expect(getAIHistoryTurns()).toBe(0);
        setAIHistoryTurns(2.6);
        expect(getAIHistoryTurns()).toBe(3);
    });
    it("falls back to the default on a malformed stored value", () => {
        localStorage.setItem("paperling:aiHistoryTurns", JSON.stringify("lots"));
        expect(getAIHistoryTurns()).toBe(AI_HISTORY_TURNS_DEFAULT);
    });
});

describe("auto-close brackets (#313, EDIT-04)", () => {
    it("defaults on, round-trips, and falls back to default on malformed JSON", () => {
        expect(getAutoCloseBrackets()).toBe(true);
        setAutoCloseBrackets(false);
        expect(getAutoCloseBrackets()).toBe(false);
        setAutoCloseBrackets(true);
        expect(getAutoCloseBrackets()).toBe(true);
        localStorage.setItem("paperling:autoCloseBrackets", "{not json");
        expect(getAutoCloseBrackets()).toBe(true);
    });
});

describe("locale preference (I18N-02)", () => {
    it("defaults to system, round-trips every supported locale, and rejects unknown values", () => {
        expect(getLocalePreference()).toBe("system");
        for (const loc of ["en", "zh-CN", "zh-TW", "es", "fr", "de", "ja", "ko", "pt-BR", "system"] as const) {
            setLocalePreference(loc);
            expect(getLocalePreference()).toBe(loc);
        }
        localStorage.setItem("paperling:locale", JSON.stringify("it"));
        expect(getLocalePreference()).toBe("system");
    });
});

describe("reading width (#320, RLL-01)", () => {
    it("defaults to 'default' (800px) and migrates legacy readableLineLength=false to 'full'", () => {
        expect(getReadingWidthMode()).toBe("default");
        expect(getReadingWidthPx()).toBe(READING_WIDTH_DEFAULT_PX);
        expect(getReadableLineLength()).toBe(true);

        localStorage.setItem("paperling:readableLineLength", JSON.stringify(false));
        expect(getReadingWidthMode()).toBe("full");
        expect(getReadableLineLength()).toBe(false);
    });

    it("round-trips mode and clamps custom width into valid bounds", () => {
        setReadingWidthMode("custom");
        expect(getReadingWidthMode()).toBe("custom");
        expect(getReadableLineLength()).toBe(true);

        setReadingWidthPx(1120);
        expect(getReadingWidthPx()).toBe(1120);

        setReadingWidthPx(100);
        expect(getReadingWidthPx()).toBe(READING_WIDTH_MIN_PX);

        setReadingWidthPx(9999);
        expect(getReadingWidthPx()).toBe(READING_WIDTH_MAX_PX);

        setReadableLineLength(false);
        expect(getReadingWidthMode()).toBe("full");
    });

    it("applies CSS custom properties onto documentElement", () => {
        applyReadingWidth("default", 1100);
        expect(document.documentElement.style.getPropertyValue("--reading-width")).toBe("800px");
        expect(document.documentElement.style.getPropertyValue("--editor-reading-width")).toBe("820px");

        applyReadingWidth("full", 1100);
        expect(document.documentElement.style.getPropertyValue("--reading-width")).toBe("none");
        expect(document.documentElement.style.getPropertyValue("--editor-reading-width")).toBe("none");

        applyReadingWidth("custom", 1100);
        expect(document.documentElement.style.getPropertyValue("--reading-width")).toBe("1100px");
        expect(document.documentElement.style.getPropertyValue("--editor-reading-width")).toBe("1120px");
    });
});
