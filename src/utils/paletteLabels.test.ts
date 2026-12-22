import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { changeLocale, ensureAllLocalesLoaded, t } from "../i18n";
import { scoreItem, type PaletteCommand } from "../components/CommandPalette";
import { localizeCommand } from "./paletteLabels";

const cmd = (id: string, label: string, section = "File"): PaletteCommand => ({ id, label, section, run: () => {} });

beforeAll(() => ensureAllLocalesLoaded());
afterEach(() => changeLocale("en"));

describe("localizeCommand (I18N-03)", () => {
    it("translates the row and its section, and keeps the English words searchable", () => {
        changeLocale("de");
        const row = localizeCommand(cmd("file.history", "File history"), t);
        expect(row.label).toBe("Dateiverlauf");
        expect(row.section).toBe("Datei");
        expect(scoreItem("history", [row.label, row.keywords ?? ""])).not.toBe(-1);
    });

    it("keeps names it doesn't own: files, headings, tabs", () => {
        changeLocale("ja");
        expect(localizeCommand(cmd("recent.C:\\a.md", "a.md", "Recent files"), t).label).toBe("a.md");
    });

    it("follows the state of two-state commands and the current theme", () => {
        expect(localizeCommand(cmd("toggle.toolbar", "Hide formatting toolbar"), t).label).toBe("Hide formatting toolbar");
        expect(localizeCommand(cmd("toggle.toolbar", "Show formatting toolbar"), t).label).toBe("Show formatting toolbar");
        expect(localizeCommand(cmd("view.zen", "Exit Zen mode"), t).label).toBe("Exit Zen mode");
        expect(localizeCommand(cmd("theme.nord", "Theme: Nord (current)"), t).label).toBe("Theme: Nord (current)");
        expect(localizeCommand(cmd("theme.nord", "Change theme to Nord"), t).label).toBe("Theme: Nord");
    });

    it("covers every command App.tsx puts in the palette", () => {
        const app = readFileSync(resolve(__dirname, "../App.tsx"), "utf8");
        const ids = [...app.matchAll(/\bid: "((?:file|doc|tab|view|edit|search|ai|toggle|settings|help)\.[A-Za-z]+)",\s*label/g)].map((m) => m[1]);
        expect(ids.length).toBeGreaterThan(40);
        const missing = [...new Set(ids)].filter((id) => localizeCommand(cmd(id, "\u0000", ""), t).label === "\u0000");
        expect(missing).toEqual([]);
    });
});
