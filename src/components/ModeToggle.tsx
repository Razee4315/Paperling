import { memo } from "react";
import type { BindingId } from "../config/keybindings";
import { useShortcutLabel } from "../hooks/useGlobalShortcuts";
import { useI18n, type TKey } from "../i18n";
import { IS_TOUCH } from "../utils/platform";

export type ViewMode = "preview" | "code" | "split";

interface ModeToggleProps {
    mode: ViewMode;
    onSetMode: (mode: ViewMode) => void;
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
export const ModeToggle = memo(function ModeToggle({ mode, onSetMode }: ModeToggleProps) {
    const { t } = useI18n();
    const toggleMode = useShortcutLabel("toggleMode");
    const toggleSplit = useShortcutLabel("toggleSplit");
    return (
        <div
            // Dock alongside the tabs. Reserve space in the row itself so the
            // switch never obscures text, selections or horizontal scrollbars.
            className="@container flex-none self-stretch w-[clamp(6.5rem,51%,17rem)]"
            role="group"
            aria-label={t("modeToggle.group")}
            // The welcome tour points here (TOUR-02).
            data-tour="mode"
        >
            <div className="flex justify-end items-center h-full gap-0.5 px-1 bg-[var(--bg-titlebar)] border-b border-l border-[var(--border)]">
                {MODES.map((m) => {
                    const active = mode === m.id;
                    const shortcut = m.binding === "toggleSplit" ? toggleSplit : toggleMode;
                    return (
                        <button
                            key={m.id}
                            onClick={() => onSetMode(m.id)}
                            aria-label={t(m.ariaKey)}
                            aria-pressed={active}
                            title={shortcut ? t(m.titleKey, { shortcut }) : t(m.ariaKey)}
                            className={`btn-press flex-auto flex items-center justify-center gap-1 ${IS_TOUCH ? "h-11" : "h-7"} px-1 @[12rem]:px-1.5 focus-visible:-outline-offset-4 min-w-0 rounded-[var(--radius-sm)] whitespace-nowrap text-xs ${active
                                ? "bg-[var(--bg-hover)] text-[var(--text-primary)] font-semibold inset-ring-1 inset-ring-[var(--accent-ink)]"
                                : "text-[var(--text-secondary)] font-medium hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                }`}
                        >
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">{m.icon}</span>
                            <span className="hidden @[13rem]:inline truncate">{t(m.labelKey)}</span>
                        </button>
                    );
                })}
            </div>
        </div>
    );
});
