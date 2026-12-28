import { memo } from "react";
import type { ViewMode } from "./ModeToggle";
import { useI18n } from "../i18n";

interface MobileBottomNavProps {
    hasFile: boolean;
    mode: ViewMode;
    onSetMode: (mode: ViewMode) => void;
    filesOpen?: boolean;
    onOpenFiles: () => void;
    /** Outline (table of contents) sheet state, for the active highlight. */
    outlineOpen?: boolean;
    onToggleOutline?: () => void;
}

interface NavButton {
    id: string;
    icon: string;
    label: string;
    active?: boolean;
    onSelect: () => void;
}

/**
 * The phone's bottom navigation bar: Files (notes browser), Outline (table of
 * contents), and the Read/Edit toggle. Deliberately minimal: new notes are
 * made from the ☰ menu and the tab bar's + button, so the nav stays at three
 * slots.
 *
 * ≥48dp targets, safe-area padded, in-flow at the bottom of the shell (like
 * the desktop StatusBar it replaces), and hidden while the on-screen keyboard
 * is open (html.kb-open) so it never sits behind the IME.
 */
export const MobileBottomNav = memo(function MobileBottomNav({ hasFile, mode, onSetMode, filesOpen = false, onOpenFiles, onToggleOutline, outlineOpen }: MobileBottomNavProps) {
    const { t } = useI18n();
    const buttons: NavButton[] = [
        { id: "files", icon: "folder_open", label: t("mobileNav.files"), active: filesOpen, onSelect: onOpenFiles },
        // The desktop outline toggle lives in the status bar, which the phone
        // doesn't have — give it a nav slot (feedback round 2: there was no
        // reachable way to open the table of contents on a phone).
        ...(onToggleOutline
            ? [{ id: "outline", icon: "format_list_bulleted", label: t("mobileNav.outline"), active: outlineOpen, onSelect: onToggleOutline }]
            : []),
        ...(hasFile
            ? [
                  {
                      id: "mode",
                      icon: mode === "preview" ? "edit" : "visibility",
                      label: mode === "preview" ? t("mobileNav.edit") : t("mobileNav.read"),
                      // This changes its label to describe the next action.
                      // "Edit, pressed" in Reader incorrectly implied edit mode.
                      onSelect: () => onSetMode(mode === "preview" ? "code" : "preview"),
                  },
              ]
            : []),
    ];

    return (
        <nav
            aria-label={t("mobileNav.ariaLabel")}
            // In-flow at the bottom of the flex-column shell (like the desktop
            // StatusBar it replaces) — content never hides behind it, and the
            // kb-open display:none simply reflows the editor taller.
            className="mobile-bottomnav shrink-0 flex bg-[var(--bg-titlebar)] border-t border-[var(--border)] no-select"
            style={{ paddingBottom: "max(env(safe-area-inset-bottom, 0px), 4px)" }}
        >
            {buttons.map((b) => (
                <button
                    key={b.id}
                    // The tour points at the read/edit switch (TOUR-02).
                    data-tour={b.id === "mode" ? "mode" : undefined}
                    onClick={b.onSelect}
                    aria-label={b.label}
                    aria-pressed={b.active}
                    className={`flex-1 min-w-0 px-1 flex flex-col items-center justify-center gap-0.5 pt-2 pb-1 min-h-[56px] transition-colors ${
                        b.active
                            ? "text-[var(--accent-ink)]"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] active:bg-[var(--bg-hover)]"
                    }`}
                >
                    <span className="material-symbols-outlined text-[24px]" aria-hidden="true">{b.icon}</span>
                    <span className="text-xs leading-tight break-words max-w-full">{b.label}</span>
                </button>
            ))}
        </nav>
    );
});
