import { CloseIcon } from "./CloseIcon";
import { Children, Fragment, useId, useLayoutEffect, type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState, useCallback, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useAppearanceKeys, ZoomButtons } from "./SettingsMenu";
import { useTheme, ACCENT_CHOICES, type Theme, type FontFamily, type FontSize } from "../context/ThemeContext";
import { ShortcutSettings, shortcutMatches } from "./ShortcutSettings";
import { getInstalledFontFamilies } from "../utils/fontDiscovery";
import { PRIVACY_URL, REPORT_AI_URL } from "../config/links";
import { IS_MOBILE } from "../utils/platform";
import type { TextDirection } from "../utils/textDirection";
import { aiShortcutLabel, isMac } from "../config/keybindings";
import {
    getTypewriterMode, setTypewriterMode,
    getToolbarEnabled, setToolbarEnabled,
    getAIConfig, setAIConfig, flushPendingAIKey, confirmAIKey, hasPendingAIKey,
    getAIEnabled, setAIEnabled,
    clearAIKey, initAIKey, deleteChatSessions,
    getWordWrap, setWordWrap,
    getCodeFolding, setCodeFolding,
    getAutoCloseBrackets, setAutoCloseBrackets,
    getCustomCss, setCustomCss, MAX_CUSTOM_CSS_CHARS,
    getFileHistory, setFileHistory,
    getSpellCheck, setSpellCheck,
    getLivePreview, setLivePreview,
    getVimMode, setVimMode,
    getAutoSave, setAutoSave,
    getOpenInReader, setOpenInReader,
    getReopenSession, setReopenSession,
    getRemoteImages, setRemoteImages,
    getReaderEditing, setReaderEditing,
    getReadingWidthMode, setReadingWidthMode,
    getReadingWidthPx, setReadingWidthPx,
    applyReadingWidth,
    READING_WIDTH_DEFAULT_PX, READING_WIDTH_MIN_PX, READING_WIDTH_MAX_PX, READING_WIDTH_STEP_PX,
    type ReadingWidthMode,
    getTextDirection, setTextDirection,
    getDirectionChordEnabled, setDirectionChordEnabled,
    getZenMode, setZenMode,
    getAIHistoryTurns, setAIHistoryTurns, AI_HISTORY_TURNS_MAX,
    getAIIconAnimation, setAIIconAnimation,
} from "../utils/persistence";
import { matchProvider, visibleProviders, type AIProvider } from "../utils/aiProviders";
import { attachFocusTrap, dismissOnEscape } from "../utils/focusTrap";
import {
    changeLocale,
    detectSystemLocale,
    LOCALES,
    LOCALE_NAMES,
    resolveLocale,
    t, tEn,
    useI18n,
    type LocalePreference,
    type TKey,
} from "../i18n";
import { openUrl } from "@tauri-apps/plugin-opener";
import { isValidEndpoint, endpointLeaksKey, runAIAction } from "../utils/aiAssist";
import { normalizeAIEndpoint } from "../utils/aiEndpoint";
import mascotWave from "../assets/mascot/mascot-wave.png";
import {
    ReadingWidthDefaultIcon,
    ReadingWidthFullIcon,
    ReadingWidthCustomIcon,
    ReadingWidthDiagram,
} from "./ReadingWidthIcons";

interface SettingsModalProps {
    isOpen: boolean;
    onClose: () => void;
    /** The focus trap remembers the opener. The shell may now become inert. */
    onReady?: () => void;
    /** The disk conflict owns Back. Keep this form mounted until it is resolved. */
    coveredByConflict?: boolean;
    /** Section to show first: an AI error's "Open settings" goes to AI. SET-12. */
    initialSection?: SettingsSection;
}

export type SettingsSection = "appearance" | "editor" | "shortcuts" | "ai" | "about";

// Labels are translation KEYS, resolved at render: the list itself is
// module-level (it never changes), the language does.
const sections: Array<{ id: SettingsSection; labelKey: TKey; icon: string }> = [
    { id: "appearance", labelKey: "settings.sectionAppearance", icon: "palette" },
    { id: "editor", labelKey: "settings.sectionEditor", icon: "edit" },
    { id: "shortcuts", labelKey: "settings.sectionShortcuts", icon: "keyboard" },
    { id: "ai", labelKey: "settings.sectionAi", icon: "add_comment" },
    { id: "about", labelKey: "settings.sectionAbout", icon: "info" },
];

// Theme names are translated; the ones that are proper nouns (Nord, Dracula)
// simply read the same in every language.
const themes: Array<{ id: Theme; nameKey: TKey; colors: [string, string]; textColor: string; icon?: string }> = [
    // Same order as the quick menu behind the gear.
    { id: "light", nameKey: "settings.themeLight", colors: ["#ffffff", "#f4f2ee"], textColor: "#171717" },
    { id: "paper", nameKey: "settings.themePaper", colors: ["#f5f0e6", "#ebe5d8"], textColor: "#3d3d3d" },
    { id: "graphite", nameKey: "settings.themeGraphite", colors: ["#1c1917", "#262220"], textColor: "#e7e5e4" },
    { id: "dark", nameKey: "settings.themeDark", colors: ["#0a0a0a", "#141414"], textColor: "#ffffff" },
    { id: "nord", nameKey: "settings.themeNord", colors: ["#2e3440", "#3b4252"], textColor: "#eceff4" },
    { id: "midnight", nameKey: "settings.themeMidnight", colors: ["#0f172a", "#1e293b"], textColor: "#e2e8f0" },
    { id: "dracula", nameKey: "settings.themeDracula", colors: ["#282a36", "#44475a"], textColor: "#f8f8f2",},
];

// `stack` mirrors the --font-body value each `[data-font]` sets in index.css, so
// each option can preview itself in its own typeface.
const fonts: Array<{ id: FontFamily; name: string; kindKey: TKey; stack: string }> = [
    { id: "inter", name: "Inter", kindKey: "settings.fontKindSans", stack: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" },
    { id: "merriweather", name: "Merriweather", kindKey: "settings.fontKindSerif", stack: "'Merriweather', Georgia, 'Times New Roman', serif" },
    { id: "lora", name: "Lora", kindKey: "settings.fontKindSerif", stack: "'Lora', Georgia, 'Times New Roman', serif" },
    { id: "source-serif", name: "Source Serif", kindKey: "settings.fontKindSerif", stack: "'Source Serif 4', Georgia, 'Times New Roman', serif" },
    { id: "fira-sans", name: "Fira Sans", kindKey: "settings.fontKindSans", stack: "'Fira Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" },
];

const fontSizes: Array<{ id: FontSize; nameKey: TKey; sample: number }> = [
    // Samples match the real reading sizes (they used to show 13/19px for
    // 14/18px text).
    { id: "small", nameKey: "settings.fontSizeSmall", sample: 14 },
    { id: "medium", nameKey: "settings.fontSizeMedium", sample: 16 },
    { id: "large", nameKey: "settings.fontSizeLarge", sample: 18 },
    { id: "xlarge", nameKey: "settings.fontSizeXlarge", sample: 20 },
];

// SET-14: use one index for both section navigation and row filtering.
// Previously “Fira Sans” matched its row but missed the section and vice versa.
const editorGroups = ["groupWriting", "groupSaving", "groupReading"] as const;
type EditorGroup = typeof editorGroups[number];

interface SearchRow {
    id: TKey;
    section: "appearance" | "editor";
    aliases: string;
    group?: EditorGroup;
    hint?: TKey;
    labels?: TKey[];
    hidden?: boolean;
}
const rows: SearchRow[] = [
    { id: "settings.language", section: "appearance", hint: "settings.languageHint", aliases: "language interface english chinese spanish español french français german deutsch japanese 日本語 korean 한국어 portuguese português" },
    { id: "settings.theme", section: "appearance", hint: "settings.themeSystemHint", aliases: "theme color colour system auto dark light paper dracula graphite nord midnight", labels: ["settings.themeSystem", ...themes.map((theme) => theme.nameKey)] },
    { id: "settings.accentColor", section: "appearance", aliases: "theme accent color colour", labels: ["settings.accentThemeDefault", "settings.accentBlue", "settings.accentViolet", "settings.accentMagenta", "settings.accentGreen", "settings.accentAmber", "settings.accentOrange", "settings.accentCyan"] },
    { id: "settings.font", section: "appearance", aliases: "font typeface custom font inter merriweather lora source serif fira sans", labels: ["settings.fontCustom", "settings.fontCustomKind", "settings.fontCustomAria", "settings.fontKindSans", "settings.fontKindSerif"] },
    { id: "settings.fontSize", section: "appearance", aliases: "font size text size large small", labels: ["settingsMenu.textSize", ...fontSizes.map((size) => size.nameKey)] },
    { id: "settingsMenu.zoom", section: "appearance", hint: "settings.zoomHint", aliases: "zoom magnify scale enlarge shrink", labels: ["shortcuts.item.zoomIn", "shortcuts.item.zoomOut", "shortcuts.item.zoomReset"] },
    { id: "settings.toolbar", section: "editor", group: "groupWriting", hint: "settings.toolbarHint", aliases: "toolbar", hidden: IS_MOBILE },
    { id: "settings.livePreview", section: "editor", group: "groupWriting", hint: "settings.livePreviewHint", aliases: "live preview hide markdown symbols syntax wysiwyg" },
    { id: "settings.spellCheck", section: "editor", group: "groupWriting", hint: "settings.spellCheckHint", aliases: "spell check" },
    { id: "settings.autoCloseBrackets", section: "editor", group: "groupWriting", hint: "settings.autoCloseBracketsDesc", aliases: "auto close auto-close brackets quotes parentheses pairs matching" },
    { id: "settings.wordWrap", section: "editor", group: "groupWriting", hint: "settings.wordWrapHint", aliases: "word wrap" },
    { id: "settings.folding", section: "editor", group: "groupWriting", hint: "settings.foldingHint", aliases: "folding fold collapse arrows gutter", hidden: IS_MOBILE },
    { id: "settings.typewriter", section: "editor", group: "groupWriting", hint: "settings.typewriterHint", aliases: "typewriter", hidden: IS_MOBILE },
    { id: "settings.vim", section: "editor", group: "groupWriting", hint: "settings.vimHint", aliases: "vim" },
    { id: "settings.autosave", section: "editor", group: "groupSaving", hint: "settings.autosaveHint", aliases: "autosave auto save" },
    { id: "settings.openInReader", section: "editor", group: "groupSaving", hint: "settings.openInReaderHint", aliases: "open files in reader mode" },
    { id: "settings.keepHistory", section: "editor", group: "groupSaving", hint: "settings.keepHistoryHint", aliases: "file history versions local backup recover restore timeline" },
    { id: "settings.clearHistory", section: "editor", group: "groupSaving", hint: "settings.clearHistoryHint", aliases: "file history versions clear delete privacy" },
    { id: "settings.reopenSession", section: "editor", group: "groupSaving", hint: "settings.reopenSessionHint", aliases: "reopen last session launch startup recovery" },
    { id: "settings.readingWidth", section: "editor", group: "groupReading", hint: "settings.readingWidthHint", aliases: "readable line length preview reading width column custom full default", labels: ["settings.readableLength", "settings.readingWidthDefault", "settings.readingWidthFull", "settings.readingWidthCustom"] },
    { id: "settings.readerEditing", section: "editor", group: "groupReading", hint: "settings.readerEditingHint", aliases: "edit reader wysiwyg rich text" },
    { id: "settings.remoteImages", section: "editor", group: "groupReading", hint: "settings.remoteImagesHint", aliases: "load remote images privacy badges" },
    { id: "settings.textDirection", section: "editor", group: "groupReading", hint: "settings.textDirectionHint", aliases: "text direction right to left rtl ltr arabic hebrew persian urdu", labels: ["settings.directionLtr", "settings.directionRtl", "settings.directionAuto"] },
    { id: "settings.directionChord", section: "editor", group: "groupReading", hint: "settings.directionChordHint", aliases: "text direction right to left rtl ltr ctrl shift chord", hidden: IS_MOBILE || isMac },
    { id: "settings.zenMode", section: "editor", group: "groupReading", hint: "settings.zenModeHint", aliases: "zen mode" },
    { id: "settings.customCss", section: "editor", group: "groupReading", hint: "settings.customCssHint", aliases: "custom css style stylesheet theme" },
];
const visibleSections = sections.filter(({ id }) => !IS_MOBILE || (id !== "ai" && id !== "shortcuts"));
const aiLabels: TKey[] = ["settings.aiEnable", "settings.aiProvider", "settings.aiEndpoint", "settings.aiModel", "settings.aiApiKey", "settings.aiHistoryDepth", "settings.aiClearChats", "settings.aiClearKey", "settings.aiTest", "aiPanel.reportHint"];
const aboutLabels: TKey[] = ["settings.aboutPrivacy", "settings.aboutLicences", "settings.aboutCreatedBy"];
if (!IS_MOBILE) aboutLabels.push("settings.aboutReplayTour");

function searchSettings(query: string, endpoint: string, aiEnabled: boolean) {
    const q = query.trim().toLowerCase();
    const includes = (text: string) => text.toLowerCase().includes(q);
    const label = (id: TKey) => includes(t(id)) || includes(tEn(id));
    const hits = new Set<SettingsSection>();
    const matchingRows = new Set<TKey>();
    let shortcutRowFilter = "";
    // A section name should show the whole section even if one hint contains it.
    const exact = (key: TKey) => t(key).toLowerCase() === q || tEn(key).toLowerCase() === q;
    const section = q && visibleSections.find((s) => exact(s.labelKey));
    const group = q && editorGroups.find((id) => exact(`settings.${id}`));
    if (section) {
        hits.add(section.id);
    } else if (group) {
        hits.add("editor");
        for (const row of rows) if (!row.hidden && row.group === group) matchingRows.add(row.id);
    } else if (q) {
        for (const section of visibleSections) {
            if (label(section.labelKey)) hits.add(section.id);
        }
        // "Saving" reaches "Saving and files", but "read" must also find
        // "Open files in reader mode" outside the Reading group.
        // Two characters can be a whole word in East Asian translations.
        const minimum = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(q) ? 2 : 3;
        const prefixes: EditorGroup[] = q.length < minimum ? [] : editorGroups.filter((id) => {
            const key = `settings.${id}` as const;
            return [t(key), tEn(key)].some((title) => title.toLowerCase().startsWith(q));
        });
        // Labels and aliases come first. The translated explanations help
        // with questions like "IP address" without matching hidden phone rows.
        const hints: SearchRow[] = [];
        for (const row of rows) {
            if (row.hidden) continue;
            if ((row.group && prefixes.includes(row.group))
                || includes(row.aliases) || label(row.id) || row.labels?.some(label)
                || (row.id === "settings.language" && Object.values(LOCALE_NAMES).some(includes))
                || (row.id === "settings.font" && fonts.some(({ name }) => includes(name)))) {
                matchingRows.add(row.id);
                hits.add(row.section);
            } else if (row.hint && label(row.hint)) hints.push(row);
        }
        if (!matchingRows.size) {
            for (const row of hints) {
                matchingRows.add(row.id);
                hits.add(row.section);
            }
        }
        if (!IS_MOBILE) {
            const animationMatch = aiEnabled && (label("settings.aiAnimateIcon") || label("settings.aiAnimateIconHint"));
            if (animationMatch || aiLabels.some(label) || visibleProviders(endpoint).some((p) => includes(p.name))) hits.add("ai");
            if (shortcutMatches(q)) {
                hits.add("shortcuts");
                shortcutRowFilter = query;
            }
        }
        if (aboutLabels.some(label) || (!IS_MOBILE && label("settings.keywords.tour"))) hits.add("about");
        // A synonym without a one-to-one row label opens a whole section.
        // Don't send a phone user to an unavailable desktop-only control.
        for (const { id } of visibleSections) {
            if (IS_MOBILE && id === "editor") continue;
            if (label(`settings.keywords.${id}` as TKey)) hits.add(id);
        }
    }
    const matches = (id: TKey) => {
        const row = rows.find((item) => item.id === id);
        return !!row && !row.hidden && (!q || matchingRows.has(id)
            || (hits.has(row.section) && !rows.some((item) => item.section === row.section && matchingRows.has(item.id))));
    };
    return { hits, matches, noResults: !!q && !hits.size, shortcutRowFilter };
}

function navigateRadios(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.altKey || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:enabled'));
    const current = buttons.indexOf(e.target as HTMLButtonElement);
    if (current < 0) return;
    let next = current;
    switch (e.key) {
        case "ArrowDown": next++; break;
        case "ArrowUp": next--; break;
        case "ArrowRight": case "ArrowLeft":
            next += (e.key === "ArrowRight") !== (getComputedStyle(e.currentTarget).direction === "rtl") ? 1 : -1;
            break;
        case "Home": next = 0; break;
        case "End": next = buttons.length - 1; break;
        default: return;
    }
    e.preventDefault();
    e.stopPropagation();
    const button = buttons[(next + buttons.length) % buttons.length];
    button.focus();
    button.click();
}

interface ToggleRowProps {
    label: string;
    description: string;
    checked: boolean;
    onChange: (v: boolean) => void;
}

/** A titled card of setting rows. Renders nothing when the search filter has
 *  hidden every row inside it. SET-06. */
function SettingsGroup({ id, title, children }: { id: string; title: string; children: ReactNode }) {
    const rows = Children.toArray(children);
    if (rows.length === 0) return null;
    return (
        <section>
            <h3 id={id} tabIndex={-1} className="scroll-mt-4 rounded-[var(--radius-sm)] mb-2 text-sm font-semibold text-[var(--text-primary)]">{title}</h3>
            <div className="rounded-[var(--radius-lg)] border border-[var(--border)] divide-y divide-[var(--border-subtle)] overflow-hidden">
                {rows}
            </div>
        </section>
    );
}

const openLink = (url: string) => { openUrl(url).catch(() => { window.open(url, "_blank", "noopener,noreferrer"); }); };

/** The licences of everything that ships inside the app. They have to come with
 *  it, not only sit in the repository. LEGAL-01. */
function ThirdPartyNotices() {
    const { t } = useI18n();
    const [text, setText] = useState<string | null>(null);
    useEffect(() => {
        let gone = false;
        import("../assets/third-party-notices.txt?raw")
            .then((m) => { if (!gone) setText(m.default); })
            .catch((error: Error) => { if (!gone) setText(error.message); });
        return () => { gone = true; };
    }, []);
    return (
        <pre tabIndex={0} role="region" aria-label={t("settings.aboutLicences")} dir="ltr" className="max-h-64 overflow-auto p-3 text-[11px] leading-relaxed whitespace-pre-wrap rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--bg-secondary)] select-text">
            {text ?? t("common.loading")}
        </pre>
    );
}

/** Deletes something for good, so the first press only asks. SET-13. */
function ClearButton({ label, onClear, cancelRequest, failureKey = "settings.clearFailed" }: {
    label: string; onClear: () => void | Promise<void>; failureKey?: TKey;
    cancelRequest: { current: (() => void) | null };
}) {
    const { t } = useI18n();
    const [state, setState] = useState<"idle" | "asking" | "busy" | "done" | "failed">("idle");
    const button = useRef<HTMLButtonElement>(null);
    const errorId = useId();
    useEffect(() => {
        if (state !== "done") return;
        const reset = window.setTimeout(() => setState("idle"), 2400);
        return () => window.clearTimeout(reset);
    }, [state]);
    useLayoutEffect(() => {
        if (!IS_MOBILE || state !== "asking") return;
        const cancel = () => {
            // SET-18. Restore the original accessible name before focus.
            flushSync(() => setState("idle"));
            button.current?.focus({ preventScroll: true });
        };
        cancelRequest.current = cancel;
        return () => {
            if (cancelRequest.current === cancel) cancelRequest.current = null;
        };
    }, [cancelRequest, state]);
    const trigger = (
        <button
            ref={button}
            type="button"
            aria-busy={state === "busy"}
            aria-describedby={state === "failed" ? errorId : undefined}
            aria-label={state === "asking" ? `${t("search.confirm")}: ${label}` : label}
            onKeyDown={(event) => {
                // A held Enter generates multiple native clicks with detail
                // zero. Confirmation needs a separate key press. SET-15.
                if (event.repeat && (event.key === "Enter" || event.key === " ")) {
                    event.preventDefault();
                    event.stopPropagation();
                }
            }}
            onClick={async (event) => {
                if (state === "busy" || event.detail > 1) return;
                if (state !== "asking") { setState("asking"); return; }
                setState("busy");
                try { await onClear(); setState("done"); }
                catch {
                    // A toast outside the modal can be inaccessible. Keep
                    // the error here unless the row has already closed.
                    if (button.current?.isConnected) setState("failed");
                    else window.dispatchEvent(new CustomEvent("paperling:notify", { detail: { messageKey: failureKey, type: "error" } }));
                }
            }}
            onBlur={() => setState((s) => (s === "asking" ? "idle" : s))}
            className={`shrink-0 px-2.5 py-1 text-xs rounded-[var(--radius-sm)] border hover:bg-[var(--bg-hover)] ${state === "asking" ? "border-[var(--danger)] text-[var(--danger)]" : "border-[var(--border)] text-[var(--text-secondary)]"}`}
        >
            {state === "busy" ? t("common.loading") : state === "asking" ? t("search.confirm") : state === "done" ? <span role="status">{t("settings.cleared")}</span> : t("settings.clear")}
        </button>
    );
    return (
        <div className="flex max-w-[50%] flex-col items-end gap-1">
            {trigger}
            {state === "failed" && <span id={errorId} role="alert" className="text-xs text-[var(--danger)]">{t(failureKey)}</span>}
        </div>
    );
}

function ToggleRow({ label, description, checked, onChange }: ToggleRowProps) {
    const hintId = useId();
    return (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            aria-describedby={hintId}
            onClick={() => onChange(!checked)}
            className="group w-full flex items-center justify-between gap-4 focus-visible:-outline-offset-2 px-3.5 py-3 hover:bg-[var(--bg-hover)] transition-colors text-left"
        >
            <div className="flex flex-col items-start min-w-0">
                <span className="text-sm font-medium text-[var(--text-primary)]">{label}</span>
                <span id={hintId} className="text-[11px] text-[var(--text-muted)] mt-0.5">{description}</span>
            </div>
            <span
                className={`relative inline-block w-[42px] h-[24px] rounded-full shrink-0 transition-colors duration-200 ${checked ? "bg-[var(--accent)]" : "bg-[var(--text-muted)]/45 group-hover:bg-[var(--text-muted)]/60"}`}
            >
                <span
                    className={`absolute top-[3px] left-[3px] w-[18px] h-[18px] rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.3)] transition-transform duration-200 ease-out ${checked ? "translate-x-[18px]" : "translate-x-0"}`}
                />
            </span>
        </button>
    );
}

const DIRECTION_OPTIONS: Array<{ id: TextDirection; labelKey: TKey }> = [
    { id: "auto", labelKey: "settings.directionAuto" },
    { id: "ltr", labelKey: "settings.directionLtr" },
    { id: "rtl", labelKey: "settings.directionRtl" },
];

/** Shared shape for the two segmented settings rows (direction, language). */
function SegmentedRow<T extends string>({ id, labelKey, hint, value, options, onChange }: {
    id: string;
    labelKey: TKey;
    hint: React.ReactNode;
    value: T;
    options: Array<{ id: T; label: string }>;
    onChange: (v: T) => void;
}) {
    const { t } = useI18n();
    return (
        // Wraps: with a long option label ("跟随系统（简体中文）") the segmented
        // group used to be pushed past the row and clipped by the container's
        // overflow-hidden, hiding the other languages. Row wraps first, then the
        // group wraps its own buttons. I18N-01.
        <div className="w-full flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3.5 py-3">
            <div className="flex flex-col items-start min-w-0">
                <span id={id} className="text-sm font-medium text-[var(--text-primary)]">{t(labelKey)}</span>
                <span className="text-[11px] text-[var(--text-muted)] mt-0.5">{hint}</span>
            </div>
            <div role="radiogroup" onKeyDown={navigateRadios} aria-labelledby={id} className="flex flex-wrap min-w-0 rounded-[var(--radius-md)] border border-[var(--border)] overflow-hidden">
                {options.map((o) => {
                    const active = value === o.id;
                    return (
                        <button
                            key={o.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            tabIndex={active ? 0 : -1}
                            onClick={() => onChange(o.id)}
                            className={`px-2.5 py-1 text-xs font-medium transition-colors ${active
                                ? "bg-[var(--accent)] text-[var(--accent-text)]"
                                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}
                        >
                            {o.label}
                        </button>
                    );
                })}
            </div>
        </div>
    );
}

// Three-way choice in the same row shape as ToggleRow; a radiogroup so screen
// readers announce it as one setting with the current value. BIDI-02.
function DirectionRow({ value, showChordHint, onChange }: { value: TextDirection; showChordHint: boolean; onChange: (v: TextDirection) => void }) {
    const { t } = useI18n();
    return (
        <SegmentedRow
            id="setting-text-direction"
            labelKey="settings.textDirection"
            hint={<>{t("settings.textDirectionHint")}{showChordHint && t("settings.textDirectionShortcutHint")}</>}
            value={value}
            options={DIRECTION_OPTIONS.map((o) => ({ id: o.id, label: t(o.labelKey) }))}
            onChange={onChange}
        />
    );
}

const READING_WIDTH_OPTIONS: Array<{
    id: ReadingWidthMode;
    labelKey: TKey;
    Icon: typeof ReadingWidthDefaultIcon;
}> = [
    { id: "default", labelKey: "settings.readingWidthDefault", Icon: ReadingWidthDefaultIcon },
    { id: "full", labelKey: "settings.readingWidthFull", Icon: ReadingWidthFullIcon },
    { id: "custom", labelKey: "settings.readingWidthCustom", Icon: ReadingWidthCustomIcon },
];

/** Adjustable document width in reading mode (#320, RLL-01). */
function ReadingWidthRow({
    mode,
    customPx,
    onModeChange,
    onCustomPxInput,
    onCustomPxCommit,
}: {
    mode: ReadingWidthMode;
    customPx: number;
    onModeChange: (m: ReadingWidthMode) => void;
    onCustomPxInput: (px: number) => void;
    onCustomPxCommit: (px: number) => void;
}) {
    const { t } = useI18n();
    const slider = useRef<HTMLInputElement>(null);
    const displayLabel = mode === "full" ? "100%" : `${mode === "custom" ? customPx : READING_WIDTH_DEFAULT_PX} px`;
    return (
        <div className="w-full px-3.5 py-3 space-y-2.5">
            <div className="w-full flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="flex flex-col items-start min-w-0">
                    <span id="setting-reading-width" className="text-sm font-medium text-[var(--text-primary)]">{t("settings.readingWidth")}</span>
                    <span className="text-[11px] text-[var(--text-muted)] mt-0.5">{t("settings.readingWidthHint")}</span>
                </div>
                <div role="radiogroup" onKeyDown={navigateRadios} aria-labelledby="setting-reading-width" className="flex flex-wrap min-w-0 rounded-[var(--radius-md)] border border-[var(--border)] overflow-hidden">
                    {READING_WIDTH_OPTIONS.map(({ id, labelKey, Icon }) => {
                        const active = mode === id;
                        return (
                            <button
                                key={id}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                tabIndex={active ? 0 : -1}
                                onClick={() => onModeChange(id)}
                                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium transition-colors ${active
                                    ? "bg-[var(--accent)] text-[var(--accent-text)]"
                                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}
                            >
                                <Icon className="shrink-0" />
                                {t(labelKey)}
                            </button>
                        );
                    })}
                </div>
            </div>

            <ReadingWidthDiagram
                mode={mode}
                customPx={customPx}
                minPx={READING_WIDTH_MIN_PX}
                maxPx={READING_WIDTH_MAX_PX}
            />

            {mode === "custom" && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-0.5">
                    <input
                        ref={slider}
                        type="range"
                        min={READING_WIDTH_MIN_PX}
                        max={READING_WIDTH_MAX_PX}
                        step={READING_WIDTH_STEP_PX}
                        value={customPx}
                        aria-label={t("settings.readingWidth")}
                        aria-valuetext={displayLabel}
                        onChange={(e) => onCustomPxInput(Number(e.target.value))}
                        onPointerUp={(e) => onCustomPxCommit(Number((e.target as HTMLInputElement).value))}
                        onKeyUp={(e) => onCustomPxCommit(Number((e.target as HTMLInputElement).value))}
                        onBlur={(e) => onCustomPxCommit(Number(e.target.value))}
                        className="min-w-0 flex-[1_1_8rem] accent-[var(--accent)] cursor-pointer"
                    />
                    <span className="text-xs font-mono tabular-nums text-[var(--text-secondary)] w-16 text-right shrink-0">
                        {displayLabel}
                    </span>
                    {customPx !== READING_WIDTH_DEFAULT_PX && (
                        <button
                            type="button"
                            onClick={() => {
                                onCustomPxInput(READING_WIDTH_DEFAULT_PX);
                                onCustomPxCommit(READING_WIDTH_DEFAULT_PX);
                                slider.current?.focus();
                            }}
                            className="max-w-full px-2 py-0.5 text-[11px] rounded-[var(--radius-sm)] border border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                            {t("settings.readingWidthReset")}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}

/**
 * Interface language (I18N-01 / I18N-02). "Follow system" is offered first and
 * is the default, matching Theme's System option; all concrete languages are
 * listed in their own script in a wrapped chip grid so someone who cannot read
 * the active UI language can immediately spot and switch to theirs.
 */
function LanguageRow({ value, onChange }: { value: LocalePreference; onChange: (v: LocalePreference) => void }) {
    const { t, locale } = useI18n();
    const systemLanguage = LOCALE_NAMES[detectSystemLocale()];
    const options: Array<{ id: LocalePreference; label: string }> = [
        { id: "system", label: t("settings.languageSystem", { language: systemLanguage }) },
        ...LOCALES.map((l) => ({ id: l as LocalePreference, label: LOCALE_NAMES[l] })),
    ];
    return (
        <div className="w-full flex flex-col gap-2.5 px-3.5 py-3">
            <div className="flex flex-col items-start min-w-0">
                <span id="setting-language" className="text-sm font-medium text-[var(--text-primary)]">{t("settings.language")}</span>
                <span className="text-[11px] text-[var(--text-muted)] mt-0.5">{t("settings.languageHint")}</span>
                {locale === "en" && resolveLocale(value) !== locale && (
                    <span role="alert" className="mt-1 text-xs text-[var(--danger)]">{t("settings.languageUnavailable")}</span>
                )}
            </div>
            <div role="radiogroup" onKeyDown={navigateRadios} aria-labelledby="setting-language" className="flex flex-wrap gap-1.5">
                {options.map((o) => {
                    const active = value === o.id;
                    return (
                        <button
                            key={o.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            tabIndex={active ? 0 : -1}
                            lang={o.id === "system" ? undefined : o.id}
                            onClick={() => onChange(o.id)}
                            className={`px-2.5 py-1.5 text-xs font-medium rounded-[var(--radius-md)] border focus-visible:-outline-offset-2 transition-colors ${active
                                ? "bg-[var(--accent)] text-[var(--accent-text)] border-[var(--accent)]"
                                : "border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}
                        >
                            {o.label}
                        </button>
                    );
                })}
            </div>
        </div>
    );
}

export function SettingsModal({ isOpen, onClose, onReady, coveredByConflict = false, initialSection = "appearance" }: SettingsModalProps) {
    const dialogRef = useRef<HTMLDivElement>(null);
    const cancelClear = useRef<(() => void) | null>(null);
    const onAppearanceKey = useAppearanceKeys();
    const { t, preference } = useI18n();
    const [selectedSection, setSection] = useState<SettingsSection>(() =>
        visibleSections.some((s) => s.id === initialSection) ? initialSection : "appearance");
    const [filter, setFilter] = useState("");
    const sectionHeading = useId();
    const paneRef = useRef<HTMLDivElement>(null);
    const [jumpGroup, setJumpGroup] = useState<EditorGroup | null>(null);
    // The destination may be in a different section. Focus its heading only
    // after React has mounted it, so Tab reaches the first control there.
    useLayoutEffect(() => {
        if (!jumpGroup) return;
        const heading = document.getElementById(`${sectionHeading}-${jumpGroup}`);
        heading?.focus({ preventScroll: true });
        heading?.scrollIntoView?.({ block: "start", inline: "nearest" });
        setJumpGroup(null);
    }, [jumpGroup, sectionHeading]);
    const { theme, setTheme, followSystem, setFollowSystem, accent, setAccent, font, setFont, customFont, setCustomFont, fontSize, setFontSize } = useTheme();

    const [typewriter, setTypewriterLocal] = useState(getTypewriterMode);
    const [toolbar, setToolbarLocal] = useState(getToolbarEnabled);
    const [wordWrap, setWordWrapLocal] = useState(getWordWrap);
    const [codeFolding, setCodeFoldingLocal] = useState(getCodeFolding);
    const [autoCloseBrackets, setAutoCloseBracketsLocal] = useState(getAutoCloseBrackets);
    const [customCss, setCustomCssLocal] = useState(getCustomCss);
    const [keepHistory, setKeepHistoryLocal] = useState(getFileHistory);
    const [spellCheck, setSpellCheckLocal] = useState(getSpellCheck);
    const [livePreview, setLivePreviewLocal] = useState(getLivePreview);
    const [vimMode, setVimModeLocal] = useState(getVimMode);
    const [autoSave, setAutoSaveLocal] = useState(getAutoSave);
    const [openInReader, setOpenInReaderLocal] = useState(getOpenInReader);
    const [reopenSession, setReopenSessionLocal] = useState(getReopenSession);
    const [remoteImages, setRemoteImagesLocal] = useState(getRemoteImages);
    useEffect(() => {
        if (!isOpen) return;
        const refresh = () => setRemoteImagesLocal(getRemoteImages());
        window.addEventListener("paperling:remote-images-toggle", refresh);
        refresh();
        return () => window.removeEventListener("paperling:remote-images-toggle", refresh);
    }, [isOpen]);
    const [readerEditing, setReaderEditingLocal] = useState(getReaderEditing);
    const [readingWidthMode, setReadingWidthModeLocal] = useState<ReadingWidthMode>(getReadingWidthMode);
    const [readingWidthPx, setReadingWidthPxLocal] = useState<number>(getReadingWidthPx);
    const customCssTimerRef = useRef<number | null>(null);
    const pendingCustomCssRef = useRef<string | null>(null);
    const flushCustomCss = useCallback(() => {
        if (customCssTimerRef.current !== null) {
            window.clearTimeout(customCssTimerRef.current);
            customCssTimerRef.current = null;
        }
        if (pendingCustomCssRef.current !== null) {
            setCustomCss(pendingCustomCssRef.current);
            pendingCustomCssRef.current = null;
            window.dispatchEvent(new CustomEvent("paperling:custom-css-change"));
        }
    }, []);
    useEffect(() => () => flushCustomCss(), [flushCustomCss]);
    const [textDirection, setTextDirectionLocal] = useState(getTextDirection);
    const [directionChord, setDirectionChordLocal] = useState(getDirectionChordEnabled);
    useEffect(() => {
        const onChord = (e: Event) => setDirectionChordLocal(!!(e as CustomEvent).detail?.enabled);
        window.addEventListener("paperling:direction-chord-toggle", onChord);
        return () => window.removeEventListener("paperling:direction-chord-toggle", onChord);
    }, []);
    // Installed-font suggestions for the custom-font input. Computed lazily on
    // a click or typing (never on Tab or startup), cached per session; the <datalist> does
    // the type-to-filter natively. SET-03.
    const [fontSuggestions, setFontSuggestions] = useState<string[]>([]);
    const hydrateFontSuggestions = useCallback(() => {
        void getInstalledFontFamilies().then(setFontSuggestions);
    }, []);
    const [zenMode, setZenModeLocal] = useState(getZenMode);

    // The running app's version for the About panel (#148). Read from the Tauri
    // core API rather than a build-time constant so it always reflects the
    // installed binary; empty in a plain browser (`vite dev`), where the row is
    // simply not rendered.
    const [appVersion, setAppVersion] = useState("");

    const [ai, setAi] = useState(getAIConfig);
    const [showAiKey, setShowAiKey] = useState(false);
    const [licencesOpen, setLicencesOpen] = useState(false);
    const [aiEnabled, setAiEnabledLocal] = useState(getAIEnabled);
    const [aiHistoryTurns, setAiHistoryTurnsLocal] = useState<number | "">(getAIHistoryTurns);
    const [aiIconAnimation, setAiIconAnimationLocal] = useState(getAIIconAnimation);
    const aiEndpointInvalid = ai.endpoint.length > 0 && !isValidEndpoint(ai.endpoint);
    // Sending a key unencrypted off the machine is refused before the request
    // is made, so surface it here rather than as a failed "Test connection".
    const aiKeyInsecure = endpointLeaksKey(ai.endpoint, ai.apiKey);
    const aiEndpointBad = aiEndpointInvalid || aiKeyInsecure;
    const activeProvider = matchProvider(ai.endpoint);
    const pendingKey = hasPendingAIKey(ai.endpoint);
    const missingKey = !!activeProvider && !activeProvider.keyOptional && !ai.apiKey.trim();
    const aiConfigured = !!ai.endpoint && !aiEndpointBad && !!ai.model.trim() && !missingKey && !pendingKey;

    // Connection-test state for the "Test connection" button (AI-04).
    const [aiTest, setAiTest] = useState<{ state: "idle" | "testing" | "ok" | "error"; msg?: string }>({ state: "idle" });

    // AI-22: a key is bound by an explicit edit only. Selecting a different
    // service (including after pasting a new key) never transfers that secret.
    const updateAi = (patch: Partial<typeof ai>) => {
        const next = { ...ai, ...patch };
        if (patch.endpoint !== undefined) setShowAiKey(false);
        aiTestAbortRef.current?.abort();
        setAiTest({ state: "idle" });
        if (next.endpoint && !isValidEndpoint(next.endpoint)) {
            // If closed before the URL is corrected, leave AI disconnected.
            // Do not retain a former destination or persist a pasted secret.
            next.apiKey = "";
            setAIConfig({ endpoint: "", model: next.model });
        } else {
            setAIConfig({ endpoint: next.endpoint, model: next.model, apiKey: patch.apiKey });
            if (patch.apiKey === undefined) {
                const stored = getAIConfig();
                next.apiKey = stored.endpoint === next.endpoint ? stored.apiKey : "";
            }
        }
        setAi(next);
    };

    // Loading after an address change is safe only if both the selected
    // endpoint and the credential's owner still agree (AI-20).
    useEffect(() => {
        if (!isOpen || IS_MOBILE) return;
        let gone = false;
        void initAIKey().then(() => {
            if (gone) return;
            const stored = getAIConfig();
            setAi((shown) => shown.endpoint === stored.endpoint ? { ...shown, apiKey: stored.apiKey } : shown);
        });
        return () => {
            gone = true;
            flushPendingAIKey();
        };
    }, [isOpen]);

    const applyProvider = (p: AIProvider) => updateAi({ endpoint: p.endpoint, model: p.defaultModel });

    // Provider ids are data (aiProviders.ts), not a literal union, so the
    // dictionary key is assembled at runtime. An id with no translation — a new
    // provider added before its strings — falls back to the provider's own name
    // instead of printing a raw key like "settings.aiProviderNameFoo".
    const providerText = (group: "aiProviderName" | "aiKeyHint", id: string, fallback: string): string => {
        const key = `settings.${group}${id.charAt(0).toUpperCase()}${id.slice(1)}` as TKey;
        const value = t(key);
        return value === key ? fallback : value;
    };

    const aiTestAbortRef = useRef<AbortController | null>(null);
    useEffect(() => () => aiTestAbortRef.current?.abort(), []);
    const testAIConnection = async () => {
        const abort = new AbortController();
        aiTestAbortRef.current = abort;
        setAiTest({ state: "testing" });
        try {
            await runAIAction("continue", "Reply with: OK", ai, abort.signal);
            if (!abort.signal.aborted) setAiTest({ state: "ok" });
        } catch (e) {
            if (!abort.signal.aborted) setAiTest({ state: "error", msg: (e as Error).message });
        }
    };
    const cancelAITest = () => {
        aiTestAbortRef.current?.abort();
        setAiTest({ state: "idle" });
    };

    const fire = (event: string, enabled: boolean) =>
        window.dispatchEvent(new CustomEvent(event, { detail: { enabled } }));

    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    // DLG-07. A conflict can interrupt an edit, even while Settings is
    // loading. Keep the original opener's trap until Settings actually
    // closes, but never register a new trap above an existing conflict.
    const releaseTrap = useRef<(() => void) | null>(null);
    const lastControl = useRef<HTMLElement | null>(null);
    useEffect(() => {
        if (!isOpen) return;
        return () => {
            releaseTrap.current?.();
            releaseTrap.current = null;
            lastControl.current = null;
        };
    }, [isOpen]);
    useEffect(() => {
        const dialog = dialogRef.current;
        if (!isOpen || coveredByConflict || !dialog) return;
        releaseTrap.current ??= attachFocusTrap(dialog);
        const onKey = (e: KeyboardEvent) => {
            if (dismissOnEscape(e, dialog)) onCloseRef.current();
        };
        document.addEventListener("keydown", onKey);
        // Making the sheet inert can blur its field before the conflict
        // captures focus. Resume that field if it still exists.
        const previous = lastControl.current;
        if (previous && dialog.contains(previous)) previous.focus({ preventScroll: true });
        // On phones, start on the current section so opening settings
        // doesn't raise the keyboard over the controls.
        const initial = IS_MOBILE ? "button[aria-current]" : "input[data-settings-search]";
        if (!dialog.contains(document.activeElement)) dialog.querySelector<HTMLElement>(initial)?.focus();
        onReady?.();
        return () => document.removeEventListener("keydown", onKey);
    }, [isOpen, coveredByConflict, onReady]);

    // Resolve the app version once the modal is first opened (#148). Lazily
    // imported so a plain browser session, where the Tauri IPC doesn't exist,
    // doesn't pay for or fail on the import at module load.
    useEffect(() => {
        if (!isOpen || appVersion) return;
        let cancelled = false;
        import("@tauri-apps/api/app")
            .then(({ getVersion }) => getVersion())
            .then((v) => { if (!cancelled) setAppVersion(v); })
            .catch(() => { /* not running under Tauri — the row stays hidden */ });
        return () => { cancelled = true; };
    }, [isOpen, appVersion]);

    const { hits, matches, noResults, shortcutRowFilter } = searchSettings(filter, ai.endpoint, aiEnabled);
    const section = hits.size && !hits.has(selectedSection) ? [...hits][0] : selectedSection;
    useEffect(() => { setShowAiKey(false); }, [section, isOpen, aiEnabled]);

    // Search can activate an offscreen section in a short window or a
    // translated phone tab strip. Keep typing focus in the search field.
    useLayoutEffect(() => {
        if (!isOpen) return;
        dialogRef.current?.querySelector<HTMLElement>("nav [aria-current]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [isOpen, section]);
    // Turning AI off can remove the last result along with its focused switch.
    useEffect(() => {
        if (isOpen && !coveredByConflict && noResults && !IS_MOBILE && document.activeElement === document.body) {
            dialogRef.current?.querySelector<HTMLElement>("input[data-settings-search]")?.focus();
        }
    }, [isOpen, coveredByConflict, noResults]);

    const changeSearch = (value: string) => {
        setFilter(value);
        if (paneRef.current) paneRef.current.scrollTop = 0;
    };
    useLayoutEffect(() => {
        if (!IS_MOBILE || !isOpen || coveredByConflict) return;
        const onBack = (event: Event) => {
            if (event.defaultPrevented) return;
            // Handle a pending confirmation before its filter in the same
            // listener. A Back must dismiss exactly one of them.
            // SET-18. The native bridge dispatches outside React. Commit the
            // new state before focus announces the disclosure or section.
            if (cancelClear.current) {
                event.preventDefault();
                cancelClear.current();
            } else if (section === "about" && !noResults && licencesOpen) {
                event.preventDefault();
                flushSync(() => setLicencesOpen(false));
                dialogRef.current?.querySelector<HTMLElement>("[data-licences]")?.focus();
            } else if (filter) {
                event.preventDefault();
                flushSync(() => changeSearch(""));
                // The results can lose their focused row. Return to a
                // visible section button without bringing up the IME.
                const nav = dialogRef.current?.querySelector("nav");
                nav?.querySelector<HTMLElement>(`button[data-section="${selectedSection}"]`)?.focus();
            }
        };
        window.addEventListener("paperling:settings-back", onBack);
        return () => window.removeEventListener("paperling:settings-back", onBack);
    });
    if (!isOpen) return null;

    // SET-17. In the 144px desktop rail leave room for Appearance and its
    // search dot. Move the Editor shortcuts with the label, keeping the
    // search field, phone layout and wrapping for longer translations.
    const navPadding = IS_MOBILE ? "px-2" : "px-1 sm:px-2";
    const sectionSpacing = IS_MOBILE ? "px-3 gap-2" : "px-2 gap-1 sm:px-3 sm:gap-2";
    const jumpPadding = IS_MOBILE ? "px-2" : "pr-2 sm:pl-2";
    const groupLinks = !filter.trim() && (
        <div role="group" aria-label={t("settings.sectionEditor")} className="settings-jumps">
            {editorGroups.map((group) => (
                <button
                    key={group}
                    type="button"
                    aria-controls={section === "editor" ? `${sectionHeading}-${group}` : undefined}
                    onClick={() => {
                        setSection("editor");
                        setJumpGroup(group);
                    }}
                    className={`rounded-[var(--radius-sm)] text-left ${jumpPadding} py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:-outline-offset-2`}
                >
                    {t(`settings.${group}`)}
                </button>
            ))}
        </div>
    );

    return (
        <div
            className={`fixed inset-0 flex items-center justify-center ${coveredByConflict ? "z-[99]" : "z-[100]"}`}
            inert={coveredByConflict}
            role="dialog"
            aria-modal="true"
            aria-label={t("settings.title")}
        >
            <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={coveredByConflict ? undefined : onClose} aria-hidden="true" />

            <div
                ref={dialogRef}
                onFocusCapture={(event) => { if (event.target instanceof HTMLElement) lastControl.current = event.target; }}
                onKeyDown={section === "appearance" && matches("settingsMenu.zoom") ? onAppearanceKey : undefined}
                className="settings-shell relative z-10 w-[min(820px,95vw)] h-[min(600px,90dvh)] flex bg-[var(--bg-primary)] border border-[var(--border)] rounded-[var(--radius-lg)] shadow-2xl overflow-hidden animate-fade-in"
            >
                {/* Font suggestions (SET-03): only mount the potentially 500-option
                    datalist while on Appearance (PERF-SET). */}
                {section === "appearance" && (
                    <datalist id="paperling-installed-fonts">
                        {fontSuggestions.map((f) => <option key={f} value={f} />)}
                    </datalist>
                )}
                {/* Sidebar — narrower below `sm` so the content pane keeps a
                    usable width when the 95vw modal shrinks on small screens.
                    On mobile the shell CSS turns this into a horizontal icon
                    rail (full-screen sheet layout). */}
                <aside className="settings-nav w-36 sm:w-48 shrink-0 bg-[var(--bg-secondary)] border-r border-[var(--border)] flex flex-col">
                    <div className="flex shrink-0 items-center px-4 py-3 border-b border-[var(--border)]">
                        <input
                            type="search"
                            value={filter}
                            onChange={(e) => changeSearch(e.target.value)}
                            onKeyDown={(e) => {
                                if (!filter || e.key !== "Escape" || e.nativeEvent.isComposing || e.keyCode === 229) return;
                                e.preventDefault();
                                e.stopPropagation();
                                changeSearch("");
                            }}
                            placeholder={t("settings.searchPlaceholder")}
                            aria-label={t("settings.searchAriaLabel")}
                            data-settings-search
                            className="min-h-8 min-w-0 w-full px-2 py-1 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-md)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                    </div>
                    <nav aria-label={t("settings.title")} className={`flex-1 py-2 ${navPadding} overflow-y-auto`}>
                        {visibleSections.map((s) => (
                            <Fragment key={s.id}>
                                <button
                                    type="button"
                                    data-section={s.id}
                                    data-active={section === s.id}
                                    onClick={() => {
                                        if (!hits.has(s.id)) setFilter("");
                                        setSection(s.id);
                                        if (paneRef.current) paneRef.current.scrollTop = 0;
                                    }}
                                    aria-current={section === s.id ? "true" : undefined}
                                    title={hits.has(s.id) && section !== s.id ? t("settings.moreMatches") : undefined}
                                    aria-description={hits.has(s.id) && section !== s.id ? t("settings.moreMatches") : undefined}
                                    className={`settings-destination w-full flex items-center ${sectionSpacing} py-2 text-sm text-left rounded-[var(--radius-md)] transition-colors ${section === s.id
                                        ? "text-[var(--text-primary)] font-semibold"
                                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                        }`}
                                >
                                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">{s.icon}</span>
                                    <span className="min-w-0 [overflow-wrap:anywhere]">{t(s.labelKey)}</span>
                                    {hits.has(s.id) && section !== s.id && (
                                        <span aria-hidden="true" className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-ink)]" />
                                    )}
                                </button>
                                {s.id === "editor" && !IS_MOBILE && groupLinks}
                            </Fragment>
                        ))}
                    </nav>
                </aside>

                {/* Body. min-h-0 is the load-bearing class: a flex item's
                    default min-height:auto lets this wrapper grow to its
                    content height, overflowing the shell (which clips) —
                    on phones the settings below the fold (custom font…)
                    were unreachable because the pane never scrolled.
                    SET-02. */}
                <div className="flex-1 flex flex-col min-w-0 min-h-0">
                    <div className="flex shrink-0 items-center justify-between px-3 sm:px-6 py-3 border-b border-[var(--border)]">
                        <h2 id={sectionHeading} className="text-base font-semibold text-[var(--text-primary)]">
                            {t(sections.find((s) => s.id === section)?.labelKey ?? "settings.title")}
                        </h2>
                        <button onClick={onClose} aria-label={t("settings.close")} className="panel-close size-8 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center transition-colors">
                            <CloseIcon />
                        </button>
                    </div>

                    <div ref={paneRef} key={section} role="region" aria-labelledby={sectionHeading} className="flex-1 overflow-y-auto px-3 sm:px-6 py-4 [overflow-wrap:anywhere] space-y-6">
                        {section === "appearance" && (
                            <>
                                {/* Language first: it is the one setting someone
                                    who cannot read the current UI has to be
                                    able to find. I18N-01. */}
                                {matches("settings.language") && (
                                    <section>
                                        <div className="rounded-[var(--radius-lg)] border border-[var(--border)] divide-y divide-[var(--border-subtle)] overflow-hidden">
                                            <LanguageRow
                                                value={preference}
                                                onChange={(v) => {
                                                    // A search in the previous language may no longer
                                                    // match this row. Keep the focused radio mounted,
                                                    // even if search brought us from a different tab.
                                                    setSection("appearance");
                                                    setFilter("");
                                                    changeLocale(v);
                                                    window.dispatchEvent(new CustomEvent("paperling:locale-change", { detail: { preference: v } }));
                                                }}
                                            />
                                        </div>
                                    </section>
                                )}
                                {matches("settings.theme") && (
                                    <section>
                                        <h3 className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-2">{t("settings.theme")}</h3>
                                        <div className="grid grid-cols-2 min-[420px]:grid-cols-4 gap-2">
                                            {/* THEME-01: follows the OS light/dark setting. */}
                                            <button
                                                onClick={() => setFollowSystem(true)}
                                                aria-pressed={followSystem}
                                                className={`flex flex-col items-center gap-2 p-3 rounded-[var(--radius-md)] transition-all ${followSystem
                                                    ? "ring-2 ring-[var(--accent)] bg-[var(--bg-hover)]"
                                                    : "hover:bg-[var(--bg-hover)]"
                                                    }`}
                                                title={t("settings.themeSystemHint")}
                                            >
                                                <div className="w-12 h-12 rounded-[var(--radius-md)] overflow-hidden border border-[var(--border)] flex">
                                                    <div className="w-1/2 h-full" data-swatch="" style={{ backgroundColor: "#f5f0e6" }}></div>
                                                    <div className="w-1/2 h-full" data-swatch="" style={{ backgroundColor: "#1c1917" }}></div>
                                                </div>
                                                <span className="text-[11px] text-[var(--text-primary)]">{t("settings.themeSystem")}</span>
                                            </button>
                                            {themes.map((t2) => (
                                                <button
                                                    key={t2.id}
                                                    onClick={() => setTheme(t2.id)}
                                                    aria-pressed={!followSystem && theme === t2.id}
                                                    className={`flex flex-col items-center gap-2 p-3 rounded-[var(--radius-md)] transition-all ${!followSystem && theme === t2.id
                                                        ? "ring-2 ring-[var(--accent)] bg-[var(--bg-hover)]"
                                                        : "hover:bg-[var(--bg-hover)]"
                                                        }`}
                                                    title={t(t2.nameKey)}
                                                >
                                                    <div className="w-12 h-12 rounded-[var(--radius-md)] overflow-hidden border border-[var(--border)] flex items-center justify-center" data-swatch="" style={{ backgroundColor: t2.colors[0] }}>
                                                        <div className="w-1/2 h-full" data-swatch="" style={{ backgroundColor: t2.colors[0] }}></div>
                                                        <div className="w-1/2 h-full" data-swatch="" style={{ backgroundColor: t2.colors[1] }}></div>
                                                    </div>
                                                    <span className="text-[11px] text-[var(--text-primary)]">{t(t2.nameKey)}</span>
                                                </button>
                                            ))}
                                        </div>
                                    </section>
                                )}
                                {matches("settings.accentColor") && (
                                    <section>
                                        <h3 className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-2">{t("settings.accentColor")}</h3>
                                        <div className="flex items-center gap-2.5 flex-wrap">
                                            {/* THEME-06: "no custom colour" is a word, not a swatch.
                                                It was a circle painted in the accent in use with a
                                                faint X on it, so after picking blue there were two
                                                blue circles and one looked broken. */}
                                            <button
                                                onClick={() => setAccent("default")}
                                                aria-pressed={accent === "default"}
                                                className={`h-8 px-3 rounded-full border border-[var(--border)] text-xs font-medium text-[var(--text-primary)] transition-all ${
                                                    accent === "default"
                                                        ? "bg-[var(--bg-hover)] ring-2 ring-[var(--text-primary)] ring-offset-2 ring-offset-[var(--bg-primary)]"
                                                        : "hover:bg-[var(--bg-hover)]"
                                                }`}
                                            >
                                                {t("settings.accentThemeDefault")}
                                            </button>
                                            {ACCENT_CHOICES.filter((a) => a.id !== "default").map((a) => {
                                                const name = t(`settings.accent${a.id.charAt(0).toUpperCase()}${a.id.slice(1)}` as TKey);
                                                return (
                                                <button
                                                    key={a.id}
                                                    onClick={() => setAccent(a.id)}
                                                    aria-pressed={accent === a.id}
                                                    title={name}
                                                    aria-label={t("settings.accentColorAria", { name })}
                                                    className={`w-8 h-8 rounded-full transition-all ${
                                                        accent === a.id
                                                            ? "ring-2 ring-[var(--text-primary)] ring-offset-2 ring-offset-[var(--bg-primary)]"
                                                            : "hover:scale-110"
                                                    }`}
                                                    data-swatch="" style={{ backgroundColor: a.color ?? undefined }}
                                                />
                                                );
                                            })}
                                        </div>
                                    </section>
                                )}
                                {matches("settings.font") && (
                                    <section>
                                        <h3 className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-2">{t("settings.font")}</h3>
                                        <div className="grid grid-cols-2 gap-2">
                                            {fonts.map((f) => {
                                                const active = font === f.id;
                                                return (
                                                    <button
                                                        key={f.id}
                                                        onClick={() => setFont(f.id)}
                                                        aria-pressed={active}
                                                        className={`flex items-center justify-between gap-2 px-3 py-2.5 rounded-[var(--radius-md)] border text-left transition-all ${active
                                                            ? "border-[var(--accent)] bg-[var(--bg-hover)] ring-1 ring-[var(--accent)]"
                                                            : "border-[var(--border)] hover:border-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                                                            }`}
                                                    >
                                                        <span className="min-w-0">
                                                            <span className="block text-[15px] leading-tight text-[var(--text-primary)] truncate" style={{ fontFamily: f.stack }}>{f.name}</span>
                                                            <span className="block text-[10px] text-[var(--text-muted)] mt-0.5">{t(f.kindKey)}</span>
                                                        </span>
                                                        {active && <span className="material-symbols-outlined text-[18px] text-[var(--accent-ink)] shrink-0" aria-hidden="true">check</span>}
                                                    </button>
                                                );
                                            })}
                                            <div className={`col-span-2 flex items-center gap-3 px-3 py-2.5 rounded-[var(--radius-md)] border transition-all ${font === "custom"
                                                ? "border-[var(--accent)] bg-[var(--bg-hover)] ring-1 ring-[var(--accent)]"
                                                : "border-[var(--border)]"
                                                }`}>
                                                <button
                                                    type="button"
                                                    onClick={() => setFont("custom")}
                                                    aria-pressed={font === "custom"}
                                                    className="shrink-0 text-left"
                                                >
                                                    <span className="block text-[15px] leading-tight text-[var(--text-primary)]">{t("settings.fontCustom")}</span>
                                                    <span className="block text-[10px] text-[var(--text-muted)] mt-0.5">{t("settings.fontCustomKind")}</span>
                                                </button>
                                                <input
                                                    type="text"
                                                    value={customFont}
                                                    maxLength={100}
                                                    list="paperling-installed-fonts"
                                                    onPointerDown={hydrateFontSuggestions}
                                                    onInput={hydrateFontSuggestions}
                                                    onChange={(e) => { setFont("custom"); setCustomFont(e.target.value); }}
                                                    onBlur={() => setCustomFont(customFont.trim())}
                                                    placeholder={t("settings.fontCustomPlaceholder")}
                                                    aria-label={t("settings.fontCustomAria")}
                                                    className="min-w-0 flex-1 px-2.5 py-1.5 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-md)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                                    style={{ fontFamily: customFont ? `"${customFont}", 'Inter'` : "'Inter'" }}
                                                />
                                                {font === "custom" && <span className="material-symbols-outlined text-[18px] text-[var(--accent-ink)] shrink-0" aria-hidden="true">check</span>}
                                            </div>
                                        </div>
                                    </section>
                                )}
                                {matches("settings.fontSize") && (
                                    <section>
                                        <h3 className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-2">{t("settings.fontSize")}</h3>
                                        <div className="grid grid-cols-2 min-[420px]:grid-cols-4 gap-2">
                                            {fontSizes.map((s) => {
                                                const active = fontSize === s.id;
                                                return (
                                                    <button
                                                        key={s.id}
                                                        onClick={() => setFontSize(s.id)}
                                                        aria-pressed={active}
                                                        className={`flex flex-col items-center justify-center gap-1 py-3 rounded-[var(--radius-md)] border transition-all ${active
                                                            ? "border-[var(--accent)] bg-[var(--bg-hover)] ring-1 ring-[var(--accent)]"
                                                            : "border-[var(--border)] hover:border-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                                                            }`}
                                                    >
                                                        <span className="leading-none text-[var(--text-primary)]" style={{ fontSize: s.sample }}>Aa</span>
                                                        <span className="text-[11px] text-[var(--text-secondary)]">{t(s.nameKey)}</span>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </section>
                                )}
                                {matches("settingsMenu.zoom") && (
                                    <div role="group" aria-label={t("settingsMenu.zoom")} className="flex items-center justify-between flex-wrap gap-x-4 gap-y-2 px-3.5 py-3 rounded-[var(--radius-lg)] border border-[var(--border)]">
                                        <div className="flex-1 min-w-[8rem]">
                                            <h3 className="text-sm font-medium text-[var(--text-primary)]">{t("settingsMenu.zoom")}</h3>
                                            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">{t("settings.zoomHint")}</p>
                                        </div>
                                        <div className="flex items-center gap-1">
                                            <ZoomButtons />
                                        </div>
                                    </div>
                                )}
                            </>
                        )}

                        {section === "editor" && (
                            // SET-06: fourteen switches in one undivided list were hard
                            // to scan. Grouped by what they affect; a group whose rows
                            // are all filtered out by the search disappears with them.
                            <div className="space-y-6">
                                {IS_MOBILE && groupLinks}
                                <SettingsGroup id={`${sectionHeading}-groupWriting`} title={t("settings.groupWriting")}>
                                    {/* Not offered on mobile: the toolbar is the
                                        phone's only formatting surface, always on. */}
                                    {matches("settings.toolbar") && (
                                        <ToggleRow label={t("settings.toolbar")} description={t("settings.toolbarHint")} checked={toolbar}
                                            onChange={(v) => { setToolbarLocal(v); setToolbarEnabled(v); fire("paperling:toolbar-toggle", v); }} />
                                    )}
                                    {matches("settings.livePreview") && (
                                        <ToggleRow label={t("settings.livePreview")} description={t("settings.livePreviewHint")} checked={livePreview}
                                            onChange={(v) => { setLivePreviewLocal(v); setLivePreview(v); fire("paperling:live-preview-toggle", v); }} />
                                    )}
                                    {matches("settings.spellCheck") && (
                                        <ToggleRow label={t("settings.spellCheck")} description={t("settings.spellCheckHint")} checked={spellCheck}
                                            onChange={(v) => { setSpellCheckLocal(v); setSpellCheck(v); fire("paperling:spellcheck-toggle", v); }} />
                                    )}
                                    {matches("settings.autoCloseBrackets") && (
                                        <ToggleRow label={t("settings.autoCloseBrackets")} description={t("settings.autoCloseBracketsDesc")} checked={autoCloseBrackets}
                                            onChange={(v) => { setAutoCloseBracketsLocal(v); setAutoCloseBrackets(v); fire("paperling:auto-close-brackets-toggle", v); }} />
                                    )}
                                    {matches("settings.wordWrap") && (
                                        <ToggleRow label={t("settings.wordWrap")} description={t("settings.wordWrapHint")} checked={wordWrap}
                                            onChange={(v) => { setWordWrapLocal(v); setWordWrap(v); fire("paperling:wordwrap-toggle", v); }} />
                                    )}
                                    {matches("settings.folding") && (
                                        <ToggleRow label={t("settings.folding")} description={t("settings.foldingHint")} checked={codeFolding}
                                            onChange={(v) => { setCodeFoldingLocal(v); setCodeFolding(v); fire("paperling:folding-toggle", v); }} />
                                    )}
                                    {/* Typewriter scrolling orbits a physical
                                        keyboard's caret line; on touch it's a
                                        solution without a problem. */}
                                    {matches("settings.typewriter") && (
                                        <ToggleRow label={t("settings.typewriter")} description={t("settings.typewriterHint")} checked={typewriter}
                                            onChange={(v) => { setTypewriterLocal(v); setTypewriterMode(v); fire("paperling:typewriter-toggle", v); }} />
                                    )}
                                    {matches("settings.vim") && (
                                        <ToggleRow label={t("settings.vim")} description={t("settings.vimHint")} checked={vimMode}
                                            onChange={(v) => { setVimModeLocal(v); setVimMode(v); fire("paperling:vim-toggle", v); }} />
                                    )}
                                </SettingsGroup>
                                <SettingsGroup id={`${sectionHeading}-groupSaving`} title={t("settings.groupSaving")}>
                                    {matches("settings.autosave") && (
                                        <ToggleRow label={t("settings.autosave")} description={t("settings.autosaveHint")} checked={autoSave}
                                            onChange={(v) => { setAutoSaveLocal(v); setAutoSave(v); fire("paperling:autosave-toggle", v); }} />
                                    )}
                                    {matches("settings.openInReader") && (
                                        // No window event: App reads the flag live at each
                                        // file open (same pattern as toggle-ai-panel).
                                        <ToggleRow label={t("settings.openInReader")} description={t("settings.openInReaderHint")} checked={openInReader}
                                            onChange={(v) => { setOpenInReaderLocal(v); setOpenInReader(v); }} />
                                    )}
                                    {matches("settings.keepHistory") && (
                                        <ToggleRow label={t("settings.keepHistory")} description={t("settings.keepHistoryHint")} checked={keepHistory}
                                            onChange={(v) => { setFileHistory(v); setKeepHistoryLocal(getFileHistory()); }} />
                                    )}
                                    {matches("settings.clearHistory") && (
                                        <div className="flex items-center justify-between gap-4 px-3.5 py-3">
                                            <div className="flex flex-col items-start min-w-0">
                                                <span className="text-sm font-medium text-[var(--text-primary)]">{t("settings.clearHistory")}</span>
                                                <span className="text-[11px] text-[var(--text-muted)] mt-0.5">{t("settings.clearHistoryHint")}</span>
                                            </div>
                                            <ClearButton cancelRequest={cancelClear} label={t("settings.clearHistory")} failureKey="settings.clearHistoryFailed"
                                                onClear={async () => (await import("../utils/fileHistory")).fileHistory.clear()} />
                                        </div>
                                    )}
                                    {matches("settings.reopenSession") && (
                                        <ToggleRow label={t("settings.reopenSession")} description={t("settings.reopenSessionHint")} checked={reopenSession}
                                            onChange={(v) => { setReopenSessionLocal(v); setReopenSession(v); fire("paperling:reopen-session-toggle", v); }} />
                                    )}
                                </SettingsGroup>
                                <SettingsGroup id={`${sectionHeading}-groupReading`} title={t("settings.groupReading")}>
                                    {matches("settings.readingWidth") && (
                                        <ReadingWidthRow
                                            mode={readingWidthMode}
                                            customPx={readingWidthPx}
                                            onModeChange={(nextMode) => {
                                                setReadingWidthModeLocal(nextMode);
                                                setReadingWidthMode(nextMode);
                                                applyReadingWidth(nextMode, readingWidthPx);
                                                fire("paperling:readable-toggle", nextMode !== "full");
                                                window.dispatchEvent(new CustomEvent("paperling:reading-width-change", { detail: { mode: nextMode, px: readingWidthPx } }));
                                            }}
                                            onCustomPxInput={(nextPx) => {
                                                setReadingWidthPxLocal(nextPx);
                                                applyReadingWidth("custom", nextPx);
                                            }}
                                            onCustomPxCommit={(nextPx) => {
                                                setReadingWidthPx(nextPx);
                                                applyReadingWidth("custom", nextPx);
                                                window.dispatchEvent(new CustomEvent("paperling:reading-width-change", { detail: { mode: "custom", px: nextPx } }));
                                            }}
                                        />
                                    )}
                                    {matches("settings.readerEditing") && (
                                        <ToggleRow label={t("settings.readerEditing")} description={t("settings.readerEditingHint")} checked={readerEditing}
                                            onChange={(v) => { setReaderEditingLocal(v); setReaderEditing(v); fire("paperling:reader-editing-toggle", v); }} />
                                    )}
                                    {matches("settings.remoteImages") && (
                                        <ToggleRow label={t("settings.remoteImages")} description={t("settings.remoteImagesHint")} checked={remoteImages}
                                            onChange={(v) => {
                                                setRemoteImages(v);
                                                fire("paperling:remote-images-toggle", getRemoteImages());
                                            }} />
                                    )}
                                    {matches("settings.textDirection") && (
                                        <DirectionRow value={textDirection} showChordHint={!isMac && !IS_MOBILE && directionChord}
                                            onChange={(v) => {
                                                setTextDirectionLocal(v);
                                                setTextDirection(v);
                                                window.dispatchEvent(new CustomEvent("paperling:text-direction-change", { detail: { direction: v } }));
                                            }} />
                                    )}
                                    {matches("settings.directionChord") && (
                                        <ToggleRow label={t("settings.directionChord")} description={t("settings.directionChordHint")} checked={directionChord}
                                            onChange={(v) => { setDirectionChordLocal(v); setDirectionChordEnabled(v); fire("paperling:direction-chord-toggle", v); }} />
                                    )}
                                    {matches("settings.zenMode") && (
                                        <ToggleRow label={t("settings.zenMode")} description={t("settings.zenModeHint")} checked={zenMode}
                                            onChange={(v) => { setZenModeLocal(v); setZenMode(v); fire("paperling:zen-toggle", v); }} />
                                    )}
                                    {matches("settings.customCss") && (
                                        <label className="block px-3.5 py-3">
                                            <span className="text-sm font-medium text-[var(--text-primary)]">{t("settings.customCss")}</span>
                                            <span className="block text-[11px] text-[var(--text-muted)] mt-0.5">{t("settings.customCssHint")}</span>
                                            <textarea
                                                value={customCss}
                                                maxLength={MAX_CUSTOM_CSS_CHARS}
                                                spellCheck={false}
                                                rows={5}
                                                placeholder=".markdown-body h1 { color: tomato; }"
                                                onChange={(e) => {
                                                    const next = e.target.value.slice(0, MAX_CUSTOM_CSS_CHARS);
                                                    setCustomCssLocal(next);
                                                    pendingCustomCssRef.current = next;
                                                    if (customCssTimerRef.current !== null) window.clearTimeout(customCssTimerRef.current);
                                                    customCssTimerRef.current = window.setTimeout(flushCustomCss, 220);
                                                }}
                                                onBlur={flushCustomCss}
                                                className="mt-2 w-full px-2 py-1.5 font-mono text-xs rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] resize-y"
                                            />
                                            {customCss.length >= MAX_CUSTOM_CSS_CHARS && (
                                                <span role="status" className="block text-xs text-[var(--danger)]">
                                                    {t("settings.cssLimit", { count: MAX_CUSTOM_CSS_CHARS })}
                                                </span>
                                            )}
                                        </label>
                                    )}
                                </SettingsGroup>
                            </div>
                        )}

                        {noResults && (
                            <p role="status" className="text-sm text-[var(--text-secondary)]">{t("settings.noResults", { query: filter.trim() })}</p>
                        )}

                        {section === "shortcuts" && !IS_MOBILE && !noResults && (
                            <ShortcutSettings filter={shortcutRowFilter} onMatchLost={() => {
                                setSection("shortcuts");
                                setFilter("");
                            }} />
                        )}

                        {section === "ai" && !IS_MOBILE && !noResults && (
                            <>
                                <div className="rounded-[var(--radius-lg)] border border-[var(--border)] divide-y divide-[var(--border-subtle)] overflow-hidden">
                                    <ToggleRow label={t("settings.aiEnable")} description={t("settings.aiEnableHint")} checked={aiEnabled}
                                        onChange={(v) => { setAiEnabledLocal(v); setAIEnabled(v); fire("paperling:ai-enabled-toggle", v); if (!v) cancelAITest(); }} />
                                    {aiEnabled && (
                                        <ToggleRow label={t("settings.aiAnimateIcon")} description={t("settings.aiAnimateIconHint")} checked={aiIconAnimation}
                                            onChange={(v) => { setAiIconAnimationLocal(v); setAIIconAnimation(v); fire("paperling:ai-icon-animation-toggle", v); }} />
                                    )}
                                </div>
                                <div className="flex items-start justify-between gap-3">
                                    <p className="text-sm text-[var(--text-secondary)]">
                                        {t("settings.aiIntroBefore")}
                                        <kbd className="px-1 font-mono rounded border border-[var(--border)] bg-[var(--bg-input)]">{aiShortcutLabel}</kbd>
                                        {t("settings.aiIntroBetween")}
                                        <strong>{t("settings.sectionAi")}</strong>
                                        {t("settings.aiIntroAfter")}
                                    </p>
                                    <span
                                        className={`max-w-[45%] break-words px-2 py-0.5 rounded-[var(--radius-pill)] text-[11px] font-medium border ${!aiEnabled
                                            ? "text-[var(--text-secondary)] border-[var(--border)]"
                                            : aiEndpointBad
                                            ? "text-[var(--danger)] border-[var(--danger)]"
                                            : aiConfigured
                                                ? "text-[color-mix(in_srgb,var(--status-saved)_45%,var(--text-primary))] border-[var(--status-saved)]"
                                                : "text-[color-mix(in_srgb,var(--status-unsaved)_45%,var(--text-primary))] border-[var(--status-unsaved)]"
                                            }`}
                                    >
                                        {!aiEnabled ? t("settings.aiStatusOff") : aiEndpointInvalid
                                            ? t("settings.aiStatusInvalidEndpoint")
                                            : aiKeyInsecure
                                                ? t("settings.aiStatusInsecure")
                                                : aiConfigured ? t("settings.aiStatusReady") : t("settings.aiStatusUnconfigured")}
                                    </span>
                                </div>
                                <div className="space-y-3">
                                    <div>
                                        <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">{t("settings.aiProvider")}</span>
                                        <div className="mt-1 flex flex-wrap gap-2" role="group" aria-label={t("settings.aiProviderPresets")}>
                                            {visibleProviders(ai.endpoint).map((p) => {
                                                const active = activeProvider?.id === p.id;
                                                return (
                                                    <button
                                                        key={p.id}
                                                        type="button"
                                                        onClick={() => applyProvider(p)}
                                                        aria-pressed={active}
                                                        className={`px-3 py-1.5 text-sm rounded-[var(--radius-md)] border transition-colors ${active
                                                            ? "bg-[var(--accent)] text-[var(--accent-text)] border-[var(--accent)]"
                                                            : "border-[var(--border)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"}`}
                                                    >
                                                        {providerText("aiProviderName", p.id, p.name)}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                        <span className="block mt-1 text-[11px] text-[var(--text-muted)]">
                                            {t("settings.aiProviderHint")}
                                        </span>
                                    </div>
                                    <label className="block">
                                        <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">{t("settings.aiEndpoint")}</span>
                                        <input
                                            type="url"
                                            value={ai.endpoint}
                                            onChange={(e) => updateAi({ endpoint: e.target.value })}
                                            placeholder={t("settings.aiEndpointPlaceholder")}
                                            aria-label={t("settings.aiEndpoint")}
                                            aria-describedby={aiEndpointBad
                                                ? [aiEndpointInvalid && "ai-endpoint-invalid", aiKeyInsecure && "ai-endpoint-insecure"].filter(Boolean).join(" ")
                                                : undefined}
                                            aria-invalid={aiEndpointBad}
                                            className={`mt-1 w-full px-3 py-2 text-sm bg-[var(--bg-input)] border rounded-[var(--radius-md)] text-[var(--text-primary)] outline-none font-mono ${aiEndpointBad ? "border-[var(--danger)] focus:border-[var(--danger)]" : "border-[var(--border)] focus:border-[var(--accent)]"}`}
                                        />
                                        {aiEndpointInvalid && (
                                            <span id="ai-endpoint-invalid" className="block mt-1 text-[11px] text-[var(--danger)]">{t("settings.aiEndpointInvalid")}</span>
                                        )}
                                        {aiKeyInsecure && (
                                            <span id="ai-endpoint-insecure" className="block mt-1 text-[11px] text-[var(--danger)]">
                                                {t("settings.aiEndpointInsecure")}
                                            </span>
                                        )}
                                    </label>
                                    <label className="block">
                                        <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">{t("settings.aiModel")}</span>
                                        <input
                                            type="text"
                                            value={ai.model}
                                            onChange={(e) => updateAi({ model: e.target.value })}
                                            placeholder={t("settings.aiModelPlaceholder")}
                                            className="mt-1 w-full px-3 py-2 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-md)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] font-mono"
                                        />
                                    </label>
                                    <div>
                                        <label htmlFor="settings-ai-key" className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">{t("settings.aiApiKey")}</label>
                                        <div className="mt-1 relative flex items-center">
                                            <input
                                                id="settings-ai-key"
                                                disabled={!ai.endpoint || aiEndpointInvalid}
                                                aria-describedby={missingKey ? "settings-key-required" : undefined}
                                                spellCheck={false}
                                                autoCapitalize="none"
                                                type={showAiKey ? "text" : "password"}
                                                value={ai.apiKey}
                                                onChange={(e) => updateAi({ apiKey: e.target.value })}
                                                onBlur={flushPendingAIKey}
                                                placeholder={activeProvider?.keyOptional
                                                    ? t("settings.aiApiKeyNotNeeded")
                                                    : activeProvider
                                                        ? t("settings.aiApiKeyNeeded", { provider: providerText("aiProviderName", activeProvider.id, activeProvider.name) })
                                                        : t("settings.aiApiKeyOptional")}
                                                autoComplete="off"
                                                className="w-full px-3 py-2 pr-9 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-md)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] font-mono"
                                            />
                                            <button
                                                type="button"
                                                disabled={!ai.apiKey}
                                                onClick={() => setShowAiKey((v) => !v)}
                                                aria-label={showAiKey ? t("settings.aiHideKey") : t("settings.aiShowKey")}
                                                className="absolute right-2 p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                            >
                                                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                                                    {showAiKey ? "visibility_off" : "visibility"}
                                                </span>
                                            </button>
                                        </div>
                                        {pendingKey && (
                                            <div className="mt-2 space-y-1 text-xs text-[var(--text-secondary)]">
                                                <p id="settings-previous-key">
                                                    {t("settings.aiConfirmKeyHint")}
                                                    <bdi dir="ltr" className="block break-all font-mono select-text">{normalizeAIEndpoint(ai.endpoint)}</bdi>
                                                </p>
                                                <button
                                                    type="button"
                                                    aria-describedby="settings-previous-key"
                                                    className="min-h-8 text-[var(--accent-ink)] underline"
                                                    onClick={() => {
                                                        cancelAITest();
                                                        confirmAIKey(ai.endpoint);
                                                        setAi(getAIConfig());
                                                    }}
                                                >
                                                    {t("settings.aiConfirmKey")}
                                                </button>
                                            </div>
                                        )}
                                        {missingKey && (
                                            <span id="settings-key-required" className="block mt-1 text-xs text-[var(--text-secondary)]">{t("settings.aiKeyRequired")}</span>
                                        )}
                                        {activeProvider && (
                                            <span className="block mt-1 text-[11px] text-[var(--text-muted)]">{providerText("aiKeyHint", activeProvider.id, activeProvider.keyHint)}</span>
                                        )}
                                    </div>
                                    <div className="flex items-center justify-between gap-4">
                                        <span className="text-sm text-[var(--text-primary)]">{t("settings.aiClearKey")}</span>
                                        <ClearButton cancelRequest={cancelClear} label={t("settings.aiClearKey")} onClear={async () => {
                                            setShowAiKey(false);
                                            cancelAITest();
                                            setAi((shown) => ({ ...shown, apiKey: "" }));
                                            await clearAIKey();
                                        }} />
                                    </div>
                                    <label className="block">
                                        <span className="block text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">{t("settings.aiHistoryDepth")}</span>
                                        <input
                                            type="number"
                                            min={0}
                                            max={AI_HISTORY_TURNS_MAX}
                                            step={1}
                                            aria-label={t("settings.aiHistoryDepth")}
                                            aria-describedby="ai-history-hint"
                                            value={aiHistoryTurns}
                                            onBlur={() => { if (aiHistoryTurns === "") setAiHistoryTurnsLocal(getAIHistoryTurns()); }}
                                            onChange={(e) => {
                                                if (e.target.value === "") { setAiHistoryTurnsLocal(""); return; }
                                                const n = e.target.valueAsNumber;
                                                if (!Number.isFinite(n)) return;
                                                const clamped = Math.min(AI_HISTORY_TURNS_MAX, Math.max(0, Math.round(n)));
                                                setAiHistoryTurnsLocal(clamped);
                                                setAIHistoryTurns(clamped);
                                            }}
                                            className="mt-1 w-24 px-3 py-2 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-md)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] font-mono"
                                        />
                                        <span id="ai-history-hint" className="block mt-1 text-[11px] text-[var(--text-muted)]">
                                            {t("settings.aiHistoryHint")}
                                        </span>
                                    </label>
                                    <div className="flex flex-wrap items-center gap-3">
                                        <button
                                            type="button"
                                            onClick={testAIConnection}
                                            // Off means off: the test is a real request to the service (AI-19).
                                            disabled={!aiEnabled || !aiConfigured || aiTest.state === "testing"}
                                            className="px-3 py-1.5 text-sm rounded-[var(--radius-md)] border border-[var(--border)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 transition-colors"
                                        >
                                            {aiTest.state === "testing" ? t("settings.aiTesting") : t("settings.aiTest")}
                                        </button>
                                        {aiTest.state === "testing" && (
                                            <button type="button" onClick={cancelAITest} className="px-3 py-1.5 text-sm rounded-[var(--radius-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
                                                {t("common.cancel")}
                                            </button>
                                        )}
                                        <span role="status" className="text-[12px] text-[color-mix(in_srgb,var(--status-saved)_45%,var(--text-primary))]">
                                            {aiTest.state === "ok" && t("settings.aiTestOk")}
                                        </span>
                                        {aiTest.state === "error" && (
                                            <span role="alert" className="basis-full text-[12px] text-[var(--danger)] whitespace-pre-wrap break-words">{aiTest.msg}</span>
                                        )}
                                    </div>
                                    <div className="flex items-center justify-between gap-4">
                                        <span className="text-sm text-[var(--text-primary)]">{t("settings.aiClearChats")}</span>
                                        <ClearButton cancelRequest={cancelClear} label={t("settings.aiClearChats")} onClear={() => { deleteChatSessions(); window.dispatchEvent(new Event("paperling:ai-chats-cleared")); }} />
                                    </div>
                                    <button type="button" onClick={() => openLink(REPORT_AI_URL)} className="text-[12px] underline text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                                        {t("aiPanel.reportHint")}
                                    </button>
                                    <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                                        {t("settings.aiPrivacyLead")}<strong>{t("settings.aiPrivacyUnencrypted")}</strong>{t("settings.aiPrivacyMid")}<code>http://localhost:11434/v1/chat/completions</code>{t("settings.aiPrivacyTail")}
                                    </p>
                                </div>
                            </>
                        )}

                        {section === "about" && !noResults && (
                            <div className="text-sm text-[var(--text-secondary)] space-y-2">
                                <div className="flex items-center gap-3">
                                    <img src="/icon.svg" alt="Paperling" className="w-10 h-10" />
                                    <div>
                                        <div className="flex items-baseline gap-2">
                                            <span className="text-[var(--text-primary)] font-semibold">Paperling</span>
                                            {/* Convention: the About box reports the running version (#148).
                                                Selectable so it can be pasted straight into a bug report, and
                                                --text-secondary rather than --text-muted because a version people
                                                are meant to read back to you has to be legible in every theme. */}
                                            {appVersion && (
                                                <span className="text-[11px] font-mono text-[var(--text-secondary)] select-text">
                                                    v{appVersion}
                                                </span>
                                            )}
                                        </div>
                                        <div className="text-[11px]">{t("settings.aboutTagline")}</div>
                                    </div>
                                </div>
                                <p>{t("settings.aboutBuiltWith")}</p>

                                {/* The maker. Links open in the system browser
                                    via the opener plugin (granted on desktop
                                    and mobile); fall back to a plain anchor in
                                    plain-browser dev mode. */}
                                <div className="pt-3 border-t border-[var(--border-subtle)] text-xs space-y-2">
                                    <div className="text-[var(--text-muted)] uppercase tracking-wider text-[10px] font-semibold">{t("settings.aboutCreatedBy")}</div>
                                    <div className="text-sm font-medium text-[var(--text-primary)]">Saqlain Razee</div>
                                    <div className="flex flex-col gap-1.5">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                openUrl("https://github.com/Razee4315").catch(() => {
                                                    window.open("https://github.com/Razee4315", "_blank");
                                                });
                                            }}
                                            className="btn-press flex items-center gap-2 w-fit text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                                        >
                                            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">code</span>
                                            <span>GitHub — Razee4315</span>
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                openUrl("https://www.linkedin.com/in/saqlainrazee/").catch(() => {
                                                    window.open("https://www.linkedin.com/in/saqlainrazee/", "_blank");
                                                });
                                            }}
                                            className="btn-press flex items-center gap-2 w-fit text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                                        >
                                            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">work</span>
                                            <span>LinkedIn — saqlainrazee</span>
                                        </button>
                                    </div>
                                </div>

                                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                                    <button type="button" onClick={() => openLink(PRIVACY_URL)} className="underline hover:text-[var(--text-primary)]">{t("settings.aboutPrivacy")}</button>
                                    <button type="button" data-licences="" aria-expanded={licencesOpen} onClick={() => setLicencesOpen((open) => !open)} className="underline hover:text-[var(--text-primary)]">{t("settings.aboutLicences")}</button>
                                </div>
                                {licencesOpen && <ThirdPartyNotices />}

                                {/* Keyboard tour steps don't exist on the touch shell. */}
                                {!IS_MOBILE && (
                                    <p>{t("settings.aboutShortcutHintBefore")}<kbd className="px-1 font-mono rounded border border-[var(--border)] bg-[var(--bg-input)]">?</kbd>{t("settings.aboutShortcutHintAfter")}</p>
                                )}

                                {/* Replay the first-run tour. The mascot makes the row instantly
                                    recognizable as "that welcome thing". App.tsx listens for the event.
                                    Desktop only: the tour spotlights title-bar/status-bar chrome the
                                    phone shell doesn't have, and its card overflowed narrow screens. */}
                                {!IS_MOBILE && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            onClose();
                                            window.dispatchEvent(new CustomEvent("paperling:replay-tour"));
                                        }}
                                        className="btn-press mt-3 w-full flex items-center gap-3 px-3.5 py-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] transition-colors text-left"
                                    >
                                        <img src={mascotWave} alt="" aria-hidden="true" draggable={false} className="w-10 h-10 object-contain select-none shrink-0" />
                                        <span className="flex flex-col items-start min-w-0">
                                            <span className="text-sm font-medium text-[var(--text-primary)]">{t("settings.aboutReplayTour")}</span>
                                            <span className="text-[11px] text-[var(--text-muted)] mt-0.5">{t("settings.aboutReplayTourHint")}</span>
                                        </span>
                                        <span className="material-symbols-outlined ml-auto text-[18px] text-[var(--text-muted)]" aria-hidden="true">arrow_forward</span>
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
