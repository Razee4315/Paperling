import type { PaletteCommand } from "../components/CommandPalette";
import type { TKey } from "../i18n";

type Translate = (key: TKey, params?: Record<string, string | number>) => string;

/**
 * Command id -> dictionary key. App.tsx builds the palette with English labels;
 * every other surface was translated, so a German or Japanese user opened the
 * one box the tour calls "everything else" and found only English, which their
 * own words couldn't search either. I18N-03.
 *
 * Commands whose name already exists elsewhere reuse that key, so a menu row
 * and its palette twin can't drift apart. An id that isn't listed (a new
 * command, a file, a heading, an open tab) keeps the label it came with.
 */
const LABEL_KEYS: Record<string, TKey> = {
    "file.new": "shortcuts.item.newFile",
    "file.open": "shortcuts.item.openFile",
    "file.openFolder": "moreMenu.openFolder",
    "file.save": "shortcuts.item.save",
    "file.saveas": "moreMenu.saveAs",
    "file.reveal": "explorer.revealInFolder",
    "file.copypath": "explorer.copyPath",
    "file.print": "moreMenu.print",
    "file.history": "history.menuLabel",
    "file.copyRich": "exportMenu.copyRich",
    "file.copyHtml": "exportMenu.copyHtml",
    "doc.stats": "stats.title",
    "tab.close": "shortcuts.item.closeTab",
    "view.preview": "palette.toReader",
    "view.code": "palette.toEdit",
    "view.split": "shortcuts.item.toggleSplit",
    "view.zoomIn": "shortcuts.item.zoomIn",
    "view.zoomOut": "shortcuts.item.zoomOut",
    "view.zoomReset": "shortcuts.item.zoomReset",
    "view.textDirection": "shortcuts.item.toggleTextDirection",
    "view.explorer": "shortcuts.desc.toggleExplorerLong",
    "view.toc": "shortcuts.desc.toggleOutlineLong",
    "view.backlinks": "statusBar.openBacklinks",
    "view.fullscreen": "shortcuts.desc.fullscreenLong",
    "edit.reader": "palette.editInReader",
    "edit.find": "moreMenu.find",
    "edit.replace": "moreMenu.findReplace",
    "search.files": "moreMenu.findInFiles",
    "edit.sortAsc": "palette.sortAsc",
    "edit.sortDesc": "palette.sortDesc",
    "edit.sortUnique": "palette.sortUnique",
    "edit.upper": "palette.upper",
    "edit.lower": "palette.lower",
    "edit.title": "palette.titleCase",
    "edit.date": "palette.insertDate",
    "edit.datetime": "palette.insertDateTime",
    "edit.toc": "palette.insertToc",
    "edit.foldAll": "palette.foldAll",
    "edit.unfoldAll": "palette.unfoldAll",
    "ai.assist": "palette.aiAssist",
    "settings.open": "settings.title",
    "help.cheatsheet": "shortcuts.title",
    "help.tour": "settings.aboutReplayTour",
    "help.guide": "palette.openGuide",
};

const SECTION_KEYS: Record<string, TKey> = {
    "File": "palette.sectionFile",
    "Edit": "palette.sectionEdit",
    "View": "palette.sectionView",
    "Toggles": "palette.sectionToggles",
    "Theme": "settings.theme",
    "AI": "settings.sectionAi",
    "Help": "palette.sectionHelp",
    "Recent files": "moreMenu.recentFiles",
    "Recent folders": "welcome.recentFoldersAria",
    "Open tabs": "tabBar.openFiles",
    "Headings": "stats.headings",
    "Files in workspace": "palette.sectionFolder",
    "Files in this folder": "palette.sectionFolder",
};

const THEME_KEYS: Record<string, TKey> = {
    light: "settings.themeLight",
    paper: "settings.themePaper",
    graphite: "settings.themeGraphite",
    dark: "settings.themeDark",
    nord: "settings.themeNord",
    midnight: "settings.themeMidnight",
    dracula: "settings.themeDracula",
};

function labelFor(cmd: PaletteCommand, t: Translate): string {
    // On the phone "open" browses the notes folder instead of asking the system.
    if (cmd.id === "file.open" && cmd.label.startsWith("Browse")) return t("explorer.openNotes");
    const key = LABEL_KEYS[cmd.id];
    if (key) return t(key);
    // Two-state commands name the state they switch TO in their English label.
    switch (cmd.id) {
        case "view.zen":
            return cmd.label.startsWith("Exit") ? t("zen.exitZen") : t("palette.zenEnter");
        case "toggle.typewriter":
            return cmd.label.startsWith("Disable") ? t("palette.typewriterOff") : t("palette.typewriterOn");
        case "toggle.toolbar":
            return cmd.label.startsWith("Hide") ? t("palette.toolbarHide") : t("palette.toolbarShow");
    }
    if (cmd.id.startsWith("theme.")) {
        const id = cmd.id.slice("theme.".length);
        const name = id === "system" ? t("settings.themeSystem") : THEME_KEYS[id] ? t(THEME_KEYS[id]) : null;
        if (name) return cmd.label.endsWith("(current)") ? t("palette.themeCurrent", { name }) : t("palette.themeSwitch", { name });
    }
    return cmd.label;
}

/** Translate one palette row. The original English label joins the hidden
 *  keywords, so it stays searchable from any interface language. */
export function localizeCommand(cmd: PaletteCommand, t: Translate): PaletteCommand {
    const label = labelFor(cmd, t);
    const sectionKey = SECTION_KEYS[cmd.section];
    const section = sectionKey ? t(sectionKey) : cmd.section;
    if (label === cmd.label && section === cmd.section) return cmd;
    return { ...cmd, label, section, keywords: `${cmd.keywords ?? ""} ${cmd.label} ${cmd.section}`.trim() };
}
