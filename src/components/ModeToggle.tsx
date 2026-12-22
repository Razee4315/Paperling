import { memo } from "react";
import { formatShortcut, type BindingId } from "../config/keybindings";
import { useI18n, type TKey } from "../i18n";

export type ViewMode = "preview" | "code" | "split";

interface ModeToggleProps {
    mode: ViewMode;
    onSetMode: (mode: ViewMode) => void;
    /** Shift left when the AI panel is open so the toggle isn't hidden behind it. */
    aiPanelOpen?: boolean;
    /** The panel's current width in px; it is user-resizable (#111). */
    aiPanelWidth?: number;
    rightPanelWidth?: string;
}

const MODES: Array<{ id: ViewMode; icon: string; labelKey: TKey; ariaKey: TKey; titleKey: TKey; binding: BindingId }> = [
    { id: "preview", icon: "visibility", labelKey: "modeToggle.reader", ariaKey: "modeToggle.readerAria", titleKey: "modeToggle.readerTitle", binding: "toggleMode" },
    { id: "split", icon: "vertical_split", labelKey: "modeToggle.split", ariaKey: "modeToggle.splitAria", titleKey: "modeToggle.splitTitle", binding: "toggleSplit" },
    { id: "code", icon: "edit", labelKey: "modeToggle.code", ariaKey: "modeToggle.codeAria", titleKey: "modeToggle.codeTitle", binding: "toggleMode" },
];

/**
 * MODE-04: every view is named, and the editor is called Edit with a pencil,
 * like the phone's bottom bar. Only the active view used to have a label, so
 * someone reading their first note saw "Reader" next to two bare icons
 * (`< >` for the editor) and nothing that said the text can be changed.
 */
export const ModeToggle = memo(function ModeToggle({ mode, onSetMode, aiPanelOpen, aiPanelWidth = 400, rightPanelWidth }: ModeToggleProps) {
    const { t } = useI18n();
    return (
        <div
            // bottom-10: the 28px status bar plus a 12px gap.
            className="fixed bottom-10 z-50"
            style={{ right: rightPanelWidth ? `calc(${rightPanelWidth} + 1.5rem)` : aiPanelOpen ? `calc(min(${aiPanelWidth}px, 90vw) + 1.5rem)` : "1.5rem", transition: "right 0.15s ease" }}
            role="group"
            aria-label={t("modeToggle.group")}
            // The welcome tour points here (TOUR-02).
            data-tour="mode"
        >
            <div className="bg-[var(--bg-secondary)] border border-[var(--border)] rounded-full p-1 flex items-center gap-0.5 shadow-xl transition-colors animate-fade-in">
                {MODES.map((m) => {
                    const active = mode === m.id;
                    const shortcut = formatShortcut(m.binding);
                    return (
                        <button
                            key={m.id}
                            onClick={() => onSetMode(m.id)}
                            aria-label={t(m.ariaKey)}
                            aria-pressed={active}
                            title={shortcut ? t(m.titleKey, { shortcut }) : t(m.ariaKey)}
                            className={`btn-press flex items-center gap-1.5 h-9 px-3 rounded-full whitespace-nowrap text-[13px] ${active
                                ? "bg-[var(--bg-hover)] text-[var(--text-primary)] font-semibold ring-1 ring-[var(--accent)]"
                                : "text-[var(--text-secondary)] font-medium hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                }`}
                        >
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">{m.icon}</span>
                            {/* In a very narrow window Split keeps only its icon,
                                so the pill covers less of the note. */}
                            <span className={m.id === "split" && !active ? "hidden sm:inline" : undefined}>{t(m.labelKey)}</span>
                        </button>
                    );
                })}
            </div>
        </div>
    );
});
