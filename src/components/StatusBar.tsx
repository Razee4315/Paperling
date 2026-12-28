import { memo } from "react";
import { formatShortcut } from "../config/keybindings";
import { useI18n } from "../i18n";

interface StatusBarProps {
    isSaved: boolean;
    /** An unchanged untitled buffer or guide still needs its first save. */
    hasPath?: boolean;
    lineNumber: number;
    columnNumber: number;
    mode?: "preview" | "code" | "split";
    showFileExplorer?: boolean;
    showTOC?: boolean;
    showBacklinks?: boolean;
    onToggleFileExplorer?: () => void;
    onToggleTOC?: () => void;
    onToggleBacklinks?: () => void;
    wordCount?: number;
    charCount?: number;
    readingTimeMin?: number;
    /** Character count of the active selection (0 = no selection). */
    selectionLength?: number;
    /** Word count inside the active selection. Only meaningful when
     *  `selectionLength > 0`. */
    selectionWordCount?: number;
    /** Bumped on each manual Ctrl+S; replays the "Saved" pulse. SAVE-07. */
    savePulse?: number;
    /** Makes the "Unsaved" indicator a button that saves. CHROME-02. */
    onSave?: () => void;
    /** The file's encoding when it isn't plain UTF-8. ENC-05. */
    encoding?: string | null;
}

// The wording (and the inflections) live in the dictionary: Chinese does not
// pluralise, so "min read" cannot be assembled from parts here.
const formatReadingTime = (min: number, t: ReturnType<typeof useI18n>["t"]): string =>
    t("statusBar.readingTime", { min: min < 1 ? min : Math.round(min) });

/** One of the panel switches at the left end. The name never changes with the
 *  state: aria-pressed already says whether the panel is open. */
function PanelToggle({ icon, label, title, active, onClick }: { icon: string; label: string; title: string; active: boolean; onClick?: () => void }) {
    return (
        <button
            onClick={onClick}
            disabled={!onClick}
            title={title}
            aria-label={label}
            aria-pressed={active}
            className={`btn-press flex items-center justify-center gap-1.5 h-6 px-2 rounded transition-colors ${active
                ? "bg-[var(--accent)] text-[var(--accent-text)]"
                : "hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
        >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">{icon}</span>
            <span className="hidden md:inline whitespace-nowrap">{label}</span>
        </button>
    );
}

function StatusBarImpl({
    isSaved,
    hasPath = true,
    lineNumber,
    columnNumber,
    mode = "preview",
    showFileExplorer = false,
    showTOC = false,
    showBacklinks = false,
    onToggleFileExplorer,
    onToggleTOC,
    onToggleBacklinks,
    wordCount,
    charCount,
    readingTimeMin,
    selectionLength = 0,
    selectionWordCount = 0,
    savePulse = 0,
    onSave,
    encoding = null,
}: StatusBarProps) {
    const { t } = useI18n();
    const hasSelection = selectionLength > 0;
    const saved = hasPath && isSaved;
    const status = !hasPath && isSaved ? t("statusBar.notSaved") : saved ? t("statusBar.saved") : t("statusBar.unsaved");
    // Put the visible status first, even when translated words do not
    // have space boundaries. Keep the separate icon-only phone label.
    const saveLabel = saved ? status : `${status} — ${!hasPath ? t("statusBar.firstSave") : t("common.save")}`;
    const filesShortcut = formatShortcut("toggleFileExplorer");
    const tocShortcut = formatShortcut("toggleTOC");
    return (
        // Not a live region: role="status" made screen readers announce the
        // whole bar (Ln/Col, word count) on every keystroke. Only the save
        // state is announced, from its own polite region below. A11Y-05.
        <footer
            aria-label={t("statusBar.bar")}
            className="h-7 shrink-0 bg-[var(--bg-titlebar)] border-t border-[var(--border)] pl-2 pr-4 flex items-center justify-between gap-3 whitespace-nowrap text-[11px] font-medium tracking-wide tabular-nums text-[var(--text-secondary)] no-select transition-colors"
        >
            {/* CHROME-08: named, not bare icons. These are the only always-visible
                way to the file list and the outline, and nobody guesses what an
                unlabelled chain link opens. A narrow window drops the names. */}
            <div className="flex items-center gap-1 shrink-0">
                <PanelToggle icon="folder_open" label={t("mobileNav.files")} title={filesShortcut ? t("statusBar.filesTitle", { shortcut: filesShortcut }) : t("mobileNav.files")} active={showFileExplorer} onClick={onToggleFileExplorer} />
                <PanelToggle icon="format_list_bulleted" label={t("toc.title")} title={tocShortcut ? t("statusBar.tocTitle", { shortcut: tocShortcut }) : t("toc.title")} active={showTOC} onClick={onToggleTOC} />
                <PanelToggle icon="link" label={t("backlinks.title")} title={t("statusBar.backlinksTitle")} active={showBacklinks} onClick={onToggleBacklinks} />
            </div>
            {/* At the smallest window the reading time goes first; nothing may push
                the rest past the edge. RLL-13. */}
            <div className="flex min-w-0 items-center gap-4 overflow-hidden px-1">
                <button
                    type="button"
                    data-tour="save"
                    // Native disabled drops keyboard focus when a save finishes.
                    // Keep focus and block activation until the next edit.
                    onClick={saved ? undefined : onSave}
                    aria-disabled={saved || !onSave}
                    title={!hasPath ? t("statusBar.firstSave") : saved ? undefined : t("statusBar.clickToSave")}
                    className={`inline-flex shrink-0 h-6 items-center gap-1.5 rounded px-1 focus-visible:-outline-offset-3 ${saved || !onSave ? "cursor-default" : "hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}
                    aria-label={saveLabel}
                >
                    <span
                        key={savePulse}
                        aria-hidden="true"
                        data-dot=""
                        className={`w-2 h-2 rounded-full transition-all ${savePulse > 0 && saved ? "save-pulse" : ""} ${saved
                            ? "bg-[var(--status-saved)] shadow-[0_0_4px_rgba(80,250,123,0.4)]"
                            : "bg-[var(--status-unsaved)] shadow-[0_0_4px_rgba(255,184,108,0.4)] status-dot-unsaved"
                            }`}
                    ></span>
                    <span className="transition-colors" aria-hidden="true">{status}</span>
                </button>
                {/* A button's descendants can be flattened by assistive technology.
                    This live region stays mounted across Save pulses. */}
                <span className="sr-only" role="status" aria-live="polite">{status}</span>
                {(mode === "code" || mode === "split") && (
                    // Tabular digits (footer) plus a minimum width: Ln/Col and
                    // the counts no longer nudge their neighbours sideways as
                    // they grow while typing. RLL-05.
                    <div className="shrink-0 min-w-[6.5rem] text-right hover:text-[var(--text-primary)] cursor-default transition-colors">
                        {t("statusBar.lineCol", { line: lineNumber, column: columnNumber })}
                    </div>
                )}
                {encoding && (
                    <div
                        className="hover:text-[var(--text-primary)] cursor-default transition-colors"
                        title={t("statusBar.encodingTitle")}
                        aria-label={t("statusBar.encodingAria", { encoding })}
                    >
                        {encoding}
                    </div>
                )}
                {wordCount !== undefined && (
                    <div
                        className={`shrink-0 flex items-center gap-1 cursor-default transition-colors ${hasSelection ? "text-[var(--accent-ink)]" : "hover:text-[var(--text-primary)]"}`}
                        // The visible text is a WORD count, so the accessible
                        // name must say words too — the character detail stays
                        // as a hover title only (it used to leak into the
                        // accessibility tree as the node's name, so screen
                        // readers read "42 characters" for "42 words").
                        aria-label={
                            hasSelection
                                ? t("statusBar.selectedWordsAria", { selected: selectionWordCount, total: wordCount })
                                : t("statusBar.wordsAria", { count: wordCount })
                        }
                        title={
                            hasSelection
                                ? t("statusBar.selectionTitle", { words: selectionWordCount, chars: selectionLength })
                                : (charCount !== undefined ? t("statusBar.charsTitle", { count: charCount }) : undefined)
                        }
                    >
                        <span className="material-symbols-outlined text-[14px] opacity-70" aria-hidden="true">text_fields</span>
                        {hasSelection
                            ? t("statusBar.selectedWords", { selected: selectionWordCount, total: wordCount })
                            : t("statusBar.wordCount", { count: wordCount })}
                    </div>
                )}
                {readingTimeMin !== undefined && readingTimeMin > 0 && (
                    <div
                        className="hidden md:flex items-center gap-1 hover:text-[var(--text-primary)] cursor-default transition-colors"
                        title={t("statusBar.readingTimeTitle")}
                    >
                        <span className="material-symbols-outlined text-[14px] opacity-70" aria-hidden="true">schedule</span>
                        {formatReadingTime(readingTimeMin, t)}
                    </div>
                )}
            </div>
        </footer>
    );
}

// React.memo so the status bar bails out when its props haven't actually
// changed. During typing, App re-renders on every keystroke (live `content`
// state), but most StatusBar inputs (wordCount/charCount/readingTime are
// debounced; selection counts collapse to 0 while typing) don't. Without
// memo, every keystroke reconciled the whole footer; with it, the typing
// path skips the status bar's render entirely between caret moves.
export const StatusBar = memo(StatusBarImpl);
