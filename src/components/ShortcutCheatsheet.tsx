import { useEffect, useRef, useState } from "react";
import { attachFocusTrap, dismissOnEscape } from "../utils/focusTrap";
import { formatShortcut, formatAliases, withMod, aiShortcutLabel, isMac } from "../config/keybindings";
import { getAIEnabled, getAutoCloseBrackets, getDirectionChordEnabled } from "../utils/persistence";
import { IS_MOBILE } from "../utils/platform";
import { useI18n, type TKey } from "../i18n";
import iconKeyboard from "../assets/mascot/icon-keyboard.png";

interface ShortcutCheatsheetProps {
    isOpen: boolean;
    onClose: () => void;
}

interface Shortcut {
    keys: string;
    /** Dictionary key for the label, resolved at render time so a language
     *  switch re-renders the open cheatsheet (I18N-01). */
    descKey: TKey;
    /** Secondary combo shown as "… or F1" — kept out of `keys` so filtering and
     *  the primary chip stay clean. */
    alsoKeys?: string;
}

interface ShortcutGroup {
    titleKey: TKey;
    items: Shortcut[];
}

// Every displayed shortcut is derived from the central platform config
// (src/config/keybindings.ts) so the cheatsheet can never drift from what the
// handler actually listens for. Built dynamically so rebinds and disabled
// shortcuts reflect immediately. Labels read the same `shortcuts` entries as
// Settings → Shortcuts; see en.ts/zh-CN.ts for the wording.
function buildGroups(directionChordEnabled: boolean, t: (key: TKey) => string): ShortcutGroup[] {
    const zoomKeys = [formatShortcut("zoomIn"), formatShortcut("zoomOut")].filter(Boolean).join(" / ");
    const prevAlt = formatShortcut("prevTabAlt");
    const nextAlt = formatShortcut("nextTabAlt");
    const raw: ShortcutGroup[] = [
    {
        titleKey: "shortcuts.group.file",
        items: [
            { keys: formatShortcut("openFile"), descKey: "shortcuts.item.openFile" },
            { keys: formatShortcut("newFile"), descKey: "shortcuts.desc.newFileTab" },
            { keys: formatShortcut("closeTab"), descKey: "shortcuts.item.closeTab", alsoKeys: formatAliases("closeTab")[0] },
            { keys: formatShortcut("save"), descKey: "shortcuts.item.save" },
            { keys: formatShortcut("saveAs"), descKey: "shortcuts.desc.saveAsEllipsis" },
        ],
    },
    {
        titleKey: "shortcuts.group.tabs",
        items: [
            { keys: formatShortcut("newFile"), descKey: "shortcuts.desc.newTab" },
            { keys: formatShortcut("closeTab"), descKey: "shortcuts.item.closeTab", alsoKeys: formatAliases("closeTab")[0] },
            { keys: formatShortcut("reopenClosedTab"), descKey: "shortcuts.item.reopenClosedTab" },
            { keys: formatShortcut("nextTab"), descKey: "shortcuts.item.nextTab",
                alsoKeys: [formatShortcut("nextTabPage"), !prevAlt && nextAlt].filter(Boolean).join(" / ") },
            { keys: formatShortcut("prevTab"), descKey: "shortcuts.item.prevTab",
                alsoKeys: [formatShortcut("prevTabPage"), !nextAlt && prevAlt].filter(Boolean).join(" / ") },
            { keys: prevAlt && nextAlt ? `${prevAlt} / ${nextAlt}` : "", descKey: "shortcuts.desc.prevNextTab" },
            { keys: withMod("1–8"), descKey: "shortcuts.desc.jumpTabN" },
            { keys: withMod("9"), descKey: "shortcuts.desc.jumpLastTab" },
            { keys: formatShortcut("navBack"), descKey: "shortcuts.desc.navBackLong" },
            { keys: formatShortcut("navForward"), descKey: "shortcuts.item.navForward" },
        ],
    },
    {
        titleKey: "shortcuts.group.view",
        items: [
            { keys: formatShortcut("toggleMode"), descKey: "shortcuts.item.toggleMode" },
            { keys: IS_MOBILE ? "" : formatShortcut("toggleSplit"), descKey: "shortcuts.item.toggleSplit" },
            { keys: formatShortcut("zenMode"), descKey: "shortcuts.desc.zenLong" },
            { keys: formatShortcut("fullscreen"), descKey: "shortcuts.desc.fullscreenLong" },
            // Zoom landed upstream in 1.1.1; keep the labels in the dictionary
            // so the cheatsheet and Settings → Shortcuts agree (I18N-01).
            { keys: zoomKeys, descKey: "shortcuts.desc.zoomText" },
            { keys: formatShortcut("zoomReset"), descKey: "shortcuts.item.zoomReset" },
            { keys: formatShortcut("toggleFileExplorer"), descKey: "shortcuts.desc.toggleExplorerLong" },
            { keys: formatShortcut("searchInFolder"), descKey: "shortcuts.desc.searchAcrossLong" },
            { keys: formatShortcut("toggleTOC"), descKey: "shortcuts.desc.toggleOutlineLong" },
            { keys: formatShortcut("palette"), descKey: "shortcuts.item.palette", alsoKeys: formatAliases("palette")[0] },
            { keys: formatShortcut("settings"), descKey: "shortcuts.desc.openSettingsLong" },
            { keys: formatShortcut("cheatsheet"), descKey: "shortcuts.desc.cheatsheetLong" },
        ],
    },
    {
        titleKey: "shortcuts.group.ai",
        items: [
            { keys: getAIEnabled() ? aiShortcutLabel : "", descKey: "shortcuts.desc.aiAssist" },
        ],
    },
    {
        titleKey: "shortcuts.group.format",
        items: [
            { keys: formatShortcut("bold"), descKey: "shortcuts.desc.boldLong" },
            { keys: formatShortcut("italic"), descKey: "shortcuts.desc.italicLong" },
            { keys: formatShortcut("link"), descKey: "shortcuts.item.link" },
            { keys: formatShortcut("blockquote"), descKey: "shortcuts.desc.blockquoteLong" },
            { keys: "* _ ~ =", descKey: "shortcuts.desc.wrapEmphasis" },
        ],
    },
    {
        titleKey: "shortcuts.group.nav",
        items: [
            { keys: "Tab", descKey: "shortcuts.desc.indent" },
            { keys: "Shift+Tab", descKey: "shortcuts.desc.outdent" },
            { keys: "Enter", descKey: "shortcuts.desc.listContinue" },
            { keys: withMod(t("shortcuts.click")), descKey: "shortcuts.desc.followLink" },
            { keys: formatShortcut("find"), descKey: "shortcuts.item.find" },
            { keys: formatShortcut("replace"), descKey: "shortcuts.item.replace" },
            { keys: formatShortcut("gotoLine"), descKey: "shortcuts.desc.gotoLineLong" },
            { keys: formatShortcut("selectNextOccurrence"), descKey: "shortcuts.desc.multiCursorLong" },
            { keys: formatShortcut("toggleTask"), descKey: "shortcuts.desc.toggleTaskLong" },
            { keys: formatShortcut("strikethrough"), descKey: "shortcuts.item.strikethrough" },
            { keys: formatShortcut("inlineCode"), descKey: "shortcuts.item.inlineCode" },
            { keys: formatShortcut("toggleWordWrap"), descKey: "shortcuts.item.toggleWordWrap" },
            { keys: formatShortcut("toggleTextDirection"), descKey: "shortcuts.item.toggleTextDirection" },
            ...(!IS_MOBILE && !isMac && directionChordEnabled
                ? [{ keys: "Ctrl+R-Shift/L-Shift", descKey: "shortcuts.desc.directionChord" as TKey }]
                : []),
            { keys: isMac ? "⌘⌥[ / ⌘⌥]" : "Ctrl+Shift+[ / ]", descKey: "shortcuts.desc.foldSection" },
            { keys: isMac ? "⌥↑ / ⌥↓" : "Alt+↑ / Alt+↓", descKey: "shortcuts.desc.moveLine" },
            { keys: isMac ? "⇧⌥↓" : "Shift+Alt+↓", descKey: "shortcuts.desc.duplicateLine" },
            { keys: isMac ? "⇧⌘K" : "Ctrl+Shift+K", descKey: "shortcuts.desc.deleteLine" },
        ],
    },
    {
        titleKey: "shortcuts.group.autoPair",
        items: [
            { keys: "( [ { ` \" '", descKey: "shortcuts.desc.wrapPair" },
            { keys: ") ] } ` \" '", descKey: "shortcuts.desc.typePastCloser" },
            { keys: "Backspace", descKey: "shortcuts.desc.backspacePair" },
        ],
    },
    {
        titleKey: "shortcuts.group.slash",
        items: [
            { keys: "/", descKey: "shortcuts.desc.slashMenu" },
            { keys: t("shortcuts.pasteUrlKeys"), descKey: "shortcuts.desc.pasteUrl" },
            { keys: t("shortcuts.pasteHtmlKeys"), descKey: "shortcuts.desc.pasteHtml" },
            { keys: t("shortcuts.pasteTableKeys"), descKey: "shortcuts.desc.pasteTable" },
        ],
    },
    ];
    return raw
        .filter((g) => g.titleKey !== "shortcuts.group.autoPair" || getAutoCloseBrackets())
        .map((g) => ({ ...g, items: g.items.flatMap((it) =>
            it.keys ? [it] : it.alsoKeys ? [{ ...it, keys: it.alsoKeys, alsoKeys: undefined }] : [],
        ) }))
        .filter((g) => g.items.length > 0);
}

// Prose such as "Paste URL" and alternative keys are not chords.
const renderKey = (keys: string): React.ReactNode => (
    <kbd className="px-1.5 py-0.5 text-[11px] font-mono rounded border border-[var(--border)] bg-[var(--bg-input)] text-[var(--text-primary)] shadow-sm">
        {keys}
    </kbd>
);

export function ShortcutCheatsheet({ isOpen, onClose }: ShortcutCheatsheetProps) {
    const { t } = useI18n();
    const dialogRef = useRef<HTMLDivElement>(null);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    const [filter, setFilter] = useState("");
    const [, setBindingsVersion] = useState(0);
    const [directionChordEnabled, setDirectionChordEnabled] = useState(getDirectionChordEnabled);

    useEffect(() => {
        const bump = () => setBindingsVersion((v) => v + 1);
        const onChord = (e: Event) => setDirectionChordEnabled(!!(e as CustomEvent).detail?.enabled);
        window.addEventListener("paperling:keybindings-changed", bump);
        window.addEventListener("paperling:ai-enabled-toggle", bump);
        window.addEventListener("paperling:auto-close-brackets-toggle", bump);
        window.addEventListener("paperling:direction-chord-toggle", onChord);
        return () => {
            window.removeEventListener("paperling:keybindings-changed", bump);
            window.removeEventListener("paperling:ai-enabled-toggle", bump);
            window.removeEventListener("paperling:auto-close-brackets-toggle", bump);
            window.removeEventListener("paperling:direction-chord-toggle", onChord);
        };
    }, []);

    useEffect(() => {
        if (isOpen) setDirectionChordEnabled(getDirectionChordEnabled());
    }, [isOpen]);

    useEffect(() => {
        if (!isOpen) return;
        const handleKey = (e: KeyboardEvent) => {
            if (dismissOnEscape(e, dialogRef.current)) onCloseRef.current();
        };
        document.addEventListener("keydown", handleKey);
        // Trap first (captures the trigger for focus-restore on close), then
        // move focus into the search input. UX-01.
        const detach = attachFocusTrap(dialogRef.current);
        const input = dialogRef.current?.querySelector<HTMLInputElement>("input");
        input?.focus();
        return () => {
            document.removeEventListener("keydown", handleKey);
            detach();
        };
    }, [isOpen]);

    if (!isOpen) return null;

    const groups = buildGroups(directionChordEnabled, t);
    const q = filter.trim().toLowerCase();
    const filtered = q
        ? groups
            .map((g) => ({
                ...g,
                items: g.items.filter((it) =>
                    t(it.descKey).toLowerCase().includes(q)
                    || it.keys.toLowerCase().includes(q)
                    || !!it.alsoKeys?.toLowerCase().includes(q)),
            }))
            .filter((g) => g.items.length > 0)
        : groups;

    return (
        <div className="fixed inset-0 z-[100] flex items-center justify-center" role="dialog" aria-modal="true" aria-labelledby="cheatsheet-title">
            <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />

            <div
                ref={dialogRef}
                className="cheatsheet-shell relative z-10 w-[min(640px,calc(100vw-1.5rem))] max-h-[calc(90dvh-var(--keyboard-inset,0px))] flex flex-col bg-[var(--bg-primary)] border border-[var(--border)] rounded-[var(--radius-lg)] shadow-2xl overflow-hidden animate-fade-in"
            >
                <div className="flex flex-wrap items-center gap-3 px-5 py-4 border-b border-[var(--border)]">
                    <img src={iconKeyboard} alt="" aria-hidden="true" draggable={false} className="w-8 h-8 object-contain select-none" />
                    <h2 id="cheatsheet-title" className="text-base font-semibold text-[var(--text-primary)]">{t("shortcuts.title")}</h2>
                    <input
                        type="text"
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                        placeholder={t("shortcuts.filterPlaceholder")}
                        aria-label={t("shortcuts.filterAria")}
                        className="ml-auto min-w-0 flex-auto basis-36 px-2 py-1 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-md)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                    <button
                        onClick={onClose}
                        aria-label={t("shortcuts.close")}
                        className="w-7 h-7 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center transition-colors"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto px-5 py-4 grid grid-cols-1 min-[700px]:grid-cols-2 gap-x-6 gap-y-5">
                    {filtered.length === 0 ? (
                        <div className="col-span-full text-center text-[var(--text-secondary)] py-8 text-sm">
                            {t("shortcuts.noMatches", { query: filter })}
                        </div>
                    ) : filtered.map((g) => (
                        <section key={g.titleKey}>
                            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)] mb-2">
                                {t(g.titleKey)}
                            </h3>
                            <ul className="space-y-1.5">
                                {g.items.map((it, i) => (
                                    <li key={i} className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-sm text-[var(--text-primary)]">{t(it.descKey)}</span>
                                        <span className="flex items-center gap-1 flex-wrap">
                                            {renderKey(it.keys)}
                                            {it.alsoKeys && (
                                                <>
                                                    <span className="text-[11px] text-[var(--text-muted)]">{t("shortcuts.or")}</span>
                                                    {renderKey(it.alsoKeys)}
                                                </>
                                            )}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        </section>
                    ))}
                </div>

                <div className="px-5 py-2 text-[11px] text-[var(--text-muted)] border-t border-[var(--border-subtle)] bg-[var(--bg-secondary)]">
                    {t("shortcuts.escToCloseBefore")}<kbd className="px-1 py-0.5 font-mono rounded border border-[var(--border)] bg-[var(--bg-input)]">Esc</kbd>{t("shortcuts.escToCloseAfter")}
                </div>
            </div>
        </div>
    );
}
