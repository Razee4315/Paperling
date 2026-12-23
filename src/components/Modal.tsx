import { useEffect, useRef } from "react";
import { attachFocusTrap } from "../utils/focusTrap";

interface ModalProps {
    isOpen: boolean;
    onClose: () => void;
    /** id of the element labelling the dialog (aria-labelledby). */
    labelledBy?: string;
    /** Fallback accessible name when there's no visible title element. */
    ariaLabel?: string;
    /** "dialog" (default) or "alertdialog" for confirmation prompts. */
    role?: "dialog" | "alertdialog";
    /** Tailwind sizing/layout classes for the panel. */
    panelClassName?: string;
    /** id of the text a screen reader should read along with the title. */
    describedBy?: string;
    /**
     * Element to focus on open; defaults to the first focusable in the panel.
     * "panel" focuses the dialog itself, for one that opens by itself while the
     * user may be typing: a focused button would take the next Space or Enter as
     * an answer. DLG-02.
     */
    initialFocusRef?: React.RefObject<HTMLElement | null> | "panel";
    /** Close when the backdrop is clicked (default true). */
    closeOnBackdrop?: boolean;
    children: React.ReactNode;
}

/**
 * Shared modal primitive — standardizes the dialog contract across the app:
 * fixed backdrop, centered panel, role + aria-modal, Escape-to-close, a focus
 * trap, and focus-restore to the triggering element on close (via
 * attachFocusTrap). UX-01/02. Components with bespoke layouts (Settings,
 * Command Palette) keep their own markup but follow the same a11y contract.
 */
export function Modal({
    isOpen,
    onClose,
    labelledBy,
    ariaLabel,
    describedBy,
    role = "dialog",
    panelClassName = "",
    initialFocusRef,
    closeOnBackdrop = true,
    children,
}: ModalProps) {
    const panelRef = useRef<HTMLDivElement>(null);
    // Callers pass inline arrows. With onClose as a dependency every render of
    // the parent (a toast going away, a key typed in the Save As name) ran the
    // effect again and pulled focus back to the first control. DLG-03, the same
    // bug as PANEL-02.
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    useEffect(() => {
        if (!isOpen) return;
        // Trap first so it captures the trigger element for focus-restore, then
        // move focus into the panel.
        const detach = attachFocusTrap(panelRef.current);
        const focusTarget = initialFocusRef === "panel"
            ? panelRef.current
            : initialFocusRef?.current ??
              panelRef.current?.querySelector<HTMLElement>(
                  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
              );
        focusTarget?.focus();

        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                onCloseRef.current();
            }
        };
        document.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("keydown", onKey);
            detach();
        };
    }, [isOpen, initialFocusRef]);

    if (!isOpen) return null;

    return (
        <div className="fixed inset-0 z-[100] flex items-center justify-center">
            <div
                className="absolute inset-0 bg-black/50 backdrop-blur-sm"
                onClick={closeOnBackdrop ? onClose : undefined}
                aria-hidden="true"
            />
            <div
                ref={panelRef}
                role={role}
                aria-modal="true"
                aria-labelledby={labelledBy}
                aria-label={ariaLabel}
                aria-describedby={describedBy}
                tabIndex={-1}
                className={`relative z-10 max-h-[calc(100dvh-1rem)] overflow-x-hidden overflow-y-auto outline-none bg-[var(--bg-primary)] border border-[var(--border)] rounded-[var(--radius-lg)] shadow-2xl animate-fade-in ${panelClassName}`}
            >
                {children}
            </div>
        </div>
    );
}
