import { memo, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal, flushSync } from "react-dom";
import { useDropdownKeyboard } from "../hooks/useDropdownKeyboard";
import { useI18n } from "../i18n";

interface MenuItem {
    id: string;
    label: string;
    icon: string;
    onSelect: () => void;
    /** Separator drawn above this item. */
    dividerBefore?: boolean;
}

interface MobileTopBarProps {
    fileName: string | null;
    isDirty: boolean;
    hasPath?: boolean;
    onSave?: () => void;
    menuOpen?: boolean;
    onOpenTabActions?: (x: number, y: number) => void;
    tabActionsOpen?: boolean;
    onOpenMenu: () => void;
    onOpenPalette: () => void;
}

/**
 * The phone's app bar — replaces the desktop TitleBar on mobile. A desktop
 * title bar is window chrome (drag region, minimize/maximize/close); Android
 * owns all of that at the OS level, so this bar is pure app navigation:
 * menu (sheet), file name + dirty dot, quick save and command palette.
 *
 * Height is `--mobile-topbar-h` (48px + the status-bar safe inset) so the
 * fixed panels, which offset from the same variable, line up below it.
 */
export const MobileTopBar = memo(function MobileTopBar({
    fileName, isDirty, hasPath = true, onSave, menuOpen = false, onOpenMenu, onOpenPalette,
    onOpenTabActions, tabActionsOpen = false,
}: MobileTopBarProps) {
    const { t } = useI18n();
    const dismissingActions = useRef(false);
    const saved = hasPath && !isDirty;
    const saveLabel = !hasPath ? t("statusBar.firstSave") : saved ? t("statusBar.fileSaved") : t("statusBar.fileUnsavedSaveNow");
    const status = !fileName ? "" : isDirty ? t("mobileBar.unsavedChanges") : saved ? t("statusBar.saved") : t("statusBar.notSaved");
    return (
        <header
            className="shrink-0 flex items-center gap-1 bg-[var(--bg-titlebar)] border-b border-[var(--border)] px-1 no-select z-[60]"
            // Height includes the status-bar inset, and that inset is applied as
            // TOP PADDING (border-box), so the buttons sit centered in the lower
            // 48dp strip — directly below the status bar with real breathing
            // room, never inside/beside it (the "controls too high" report).
            style={{ height: "var(--mobile-topbar-h)", paddingTop: "var(--safe-area-top)" }}
        >
            <button
                data-tour="settings"
                onClick={onOpenMenu}
                aria-label={t("mobileBar.menu")}
                aria-haspopup="menu"
                id="mobile-menu-trigger"
                aria-expanded={menuOpen}
                aria-controls={menuOpen ? "mobile-app-menu" : undefined}
                className="flex items-center justify-center w-11 h-11 rounded-[var(--radius-md)] hover:bg-[var(--bg-hover)] active:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors shrink-0"
            >
                <span className="material-symbols-outlined text-[24px]" aria-hidden="true">menu</span>
            </button>

            {fileName && onOpenTabActions ? (
                <button
                    type="button"
                    aria-label={t("explorer.moreActions", { name: fileName })}
                    aria-haspopup="menu"
                    aria-expanded={tabActionsOpen}
                    title={fileName}
                    // The floating menu closes on document mousedown. A tap
                    // on its trigger should not immediately reopen it.
                    onMouseDown={(event) => { dismissingActions.current = event.button === 0 && tabActionsOpen; }}
                    onPointerCancel={() => { dismissingActions.current = false; }}
                    onMouseLeave={() => { dismissingActions.current = false; }}
                    onKeyDown={() => { dismissingActions.current = false; }}
                    onClick={(event) => {
                        // A cancelled press may have no matching click. Only
                        // suppress a pointer click, never a TalkBack action.
                        const dismiss = dismissingActions.current && event.detail > 0;
                        dismissingActions.current = false;
                        if (dismiss) return;
                        const rect = event.currentTarget.getBoundingClientRect();
                        onOpenTabActions(rect.left, rect.bottom);
                    }}
                    className="flex-1 min-w-0 h-11 flex items-center justify-center gap-1.5 px-1 rounded-[var(--radius-md)] text-sm font-medium hover:bg-[var(--bg-hover)] text-[var(--text-primary)] focus-visible:-outline-offset-3"
                >
                    {isDirty && <span data-dot="" className="w-2 h-2 rounded-full bg-[var(--status-unsaved)] shrink-0" aria-hidden="true" />}
                    <span className="truncate">{fileName}</span>
                    <span className="material-symbols-outlined text-[18px] shrink-0" aria-hidden="true">expand_more</span>
                </button>
            ) : (
                <div className="flex-1 min-w-0 flex items-center justify-center gap-2 px-1">
                    {fileName && isDirty && <span data-dot="" className="w-2 h-2 rounded-full bg-[var(--status-unsaved)] shrink-0" aria-hidden="true" />}
                    <span title={fileName ?? undefined} className="truncate text-sm font-medium text-[var(--text-primary)]">{fileName || "Paperling"}</span>
                </div>
            )}
            {/* Keep the announcement separate from the button. An unchanged
                new note still needs a first save, even with no dirty dot. */}
            <span className="sr-only" role="status" aria-live="polite">{status}</span>
            {fileName && onSave && (
                <button
                    type="button"
                    data-tour="save"
                    aria-label={saveLabel}
                    title={saveLabel}
                    aria-disabled={saved}
                    onClick={saved ? undefined : onSave}
                    className={`flex items-center justify-center w-11 h-11 rounded-[var(--radius-md)] shrink-0 focus-visible:-outline-offset-3 ${saved
                        ? "cursor-default text-[var(--text-secondary)]"
                        : "text-[var(--accent-ink)] hover:bg-[var(--bg-hover)] active:bg-[var(--bg-hover)]"
                    }`}
                >
                    <span className="material-symbols-outlined text-[24px]" aria-hidden="true">{saved ? "check" : "save"}</span>
                </button>
            )}

            <button
                onClick={onOpenPalette}
                aria-label={t("mobileBar.paletteAria")}
                className="flex items-center justify-center w-11 h-11 rounded-[var(--radius-md)] hover:bg-[var(--bg-hover)] active:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors shrink-0"
            >
                <span className="material-symbols-outlined text-[24px]" aria-hidden="true">search</span>
            </button>
        </header>
    );
});

/**
 * The menu sheet the ☰ button opens. Rendered by App (which owns the action
 * callbacks); positioned under the app bar, full-width, ≥44px rows.
 */
export const MobileMenu = memo(function MobileMenu({ open, items, onClose }: { open: boolean; items: MenuItem[]; onClose: () => void }) {
    const { t } = useI18n();
    const ref = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const onDown = (e: MouseEvent) => {
            // Leave the trigger's own click to toggle it exactly once.
            if ((e.target as Element)?.closest?.("#mobile-menu-trigger, .mobile-menu")) return;
            if (ref.current && !ref.current.contains(e.target as Node)) onClose();
        };
        const onKey = (e: KeyboardEvent) => {
            if (!e.isComposing && e.keyCode !== 229 && !e.defaultPrevented && e.key === "Escape") onClose();
        };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("mousedown", onDown);
            document.removeEventListener("keydown", onKey);
        };
    }, [open, onClose]);
    // With a keyboard or TalkBack, focus stayed behind the sheet. A11Y-06.
    const onMenuKeyDown = useDropdownKeyboard(open, ref, onClose);

    // Keep the app bar (including the dismiss trigger) reachable. TalkBack
    // must not explore the covered tabs/editor while this sheet is open.
    useLayoutEffect(() => {
        if (!open) return;
        const trigger = document.getElementById("mobile-menu-trigger");
        const shell = trigger?.closest(".app-shell");
        if (!shell || !trigger) return;
        const covered = Array.from(shell.children).filter((node) =>
            !node.contains(trigger) && !node.hasAttribute("inert") &&
            !node.matches('[aria-modal="true"], [role="status"], [role="alert"]') &&
            !node.querySelector('[aria-modal="true"]'));
        for (const node of covered) node.setAttribute("inert", "");
        return () => { for (const node of covered) node.removeAttribute("inert"); };
    }, [open]);

    if (!open) return null;
    return createPortal(
        <div className="mobile-menu fixed inset-x-0 bottom-0 top-[var(--mobile-topbar-h)] z-[70] bg-black/40" onClick={onClose}>
            <div
                ref={ref}
                id="mobile-app-menu"
                role="menu"
                onKeyDown={onMenuKeyDown}
                aria-label={t("mobileBar.appMenu")}
                className="absolute left-[calc(0.5rem+var(--safe-area-left))] top-2 w-[min(300px,calc(100vw-1rem-var(--safe-area-left)-var(--safe-area-right)))] bg-[var(--bg-secondary)] border border-[var(--border)] rounded-[var(--radius-lg)] shadow-2xl py-1.5 animate-fade-in-down overflow-y-auto overscroll-contain max-h-[calc(100dvh-var(--mobile-topbar-h)-1rem-var(--keyboard-inset,0px)-env(safe-area-inset-bottom,0px))]"
                onClick={(e) => e.stopPropagation()}
            >
                {items.map((item) => (
                    <div key={item.id} className={item.dividerBefore ? "border-t border-[var(--border)] mt-1.5 pt-1.5" : ""}>
                        <button
                            role="menuitem"
                            onClick={() => {
                                // Release inert and restore the menu trigger before
                                // the next command focuses the editor or a dialog.
                                flushSync(onClose);
                                item.onSelect();
                            }}
                            className="w-full flex items-center gap-3 px-4 text-sm text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] active:bg-[var(--bg-hover)] transition-colors"
                            style={{ minHeight: 44 }}
                        >
                            <span className="material-symbols-outlined text-[20px] text-[var(--text-secondary)] shrink-0" aria-hidden="true">{item.icon}</span>
                            <span className="min-w-0 break-words">{item.label}</span>
                        </button>
                    </div>
                ))}
            </div>
        </div>,
        document.body,
    );
});
