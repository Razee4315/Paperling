import { CloseIcon } from "./CloseIcon";
import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import iconCheckBadge from '../assets/mascot/icon-check-badge.png';
import { toastSequence, type ToastItem, type ToastType } from '../hooks/useToast';
import { useI18n } from '../i18n';

// Re-exported for the handful of call sites that import the type from here.
export type { ToastType };

function icon(type: ToastType) {
    switch (type) {
        case 'success':
            return <img src={iconCheckBadge} alt="" aria-hidden="true" draggable={false} className="w-5 h-5 shrink-0 object-contain select-none" />;
        case 'error':
            return (
                <svg aria-hidden="true" className="w-4 h-4 shrink-0 text-[var(--danger)]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
            );
        default:
            return (
                <svg aria-hidden="true" className="w-4 h-4 shrink-0 text-[var(--accent-ink)]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
            );
    }
}

type DismissToast = (id: number, timerSequence?: number) => void;

// A single toast row: fades in on mount, fades out after its duration, then asks
// the stack to drop it. Each row owns its timers so toasts dismiss independently.
const ToastRow = memo(function ToastRow({ toast, onDismiss }: { toast: ToastItem; onDismiss: DismissToast }) {
    const { t } = useI18n();
    const messageId = useId();
    const [shown, setShown] = useState(false);
    const [hovered, setHovered] = useState(false);
    const [focused, setFocused] = useState(false);
    const paused = hovered || focused;
    const sequence = toastSequence(toast);

    useEffect(() => {
        // Reading, copying, or navigating to Dismiss should never start a
        // race against the timer. Give a full interval again on leaving.
        if (paused) { setShown(true); return; }
        const enter = requestAnimationFrame(() => setShown(true));
        const fade = window.setTimeout(() => setShown(false), toast.duration);
        const remove = window.setTimeout(() => onDismiss(toast.id, sequence), toast.duration + 200);
        return () => {
            cancelAnimationFrame(enter);
            clearTimeout(fade);
            clearTimeout(remove);
        };
    }, [toast.id, sequence, toast.duration, onDismiss, paused]);

    return (
        <div
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            className={`pointer-events-auto max-w-full pl-4 pr-2 py-2 rounded-lg bg-[var(--bg-secondary)] border border-[var(--border)]
                shadow-lg text-[var(--text-primary)] text-sm font-medium
                transition-all duration-200 ease-out
                ${shown ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'}`}
        >
            <div className="flex items-center gap-2">
                {icon(toast.type)}
                <span id={messageId} role={toast.type === 'error' ? 'alert' : 'status'} aria-atomic="true"
                    className="min-w-0 select-text break-words [overflow-wrap:anywhere]">{toast.message}</span>
                <button type="button" aria-describedby={messageId} aria-label={t('common.dismiss')} title={t('common.dismiss')}
                    onClick={() => onDismiss(toast.id)}
                    className="panel-close shrink-0 grid place-items-center w-7 h-7 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] rounded-md">
                    <CloseIcon size={16} />
                </button>
            </div>
        </div>
    );
});

/** Bottom-center stack of active toasts (newest lowest). Above every dialog: a
 *  failed save inside one was reported behind its dimmed backdrop. TOAST-01. */
export const ToastStack = memo(function ToastStack({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: DismissToast }) {
    // Only one row may fit in a short window or above an on-screen keyboard.
    // Keep the focused row visible, otherwise prioritize the newest error.
    const stack = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const el = stack.current;
        if (!el) return;
        let latest = -1, newestError = -1;
        const newer = (i: number, j: number) => j < 0 || toastSequence(toasts[i]) > toastSequence(toasts[j]);
        toasts.forEach((toast, i) => {
            if (newer(i, latest)) latest = i;
            if (toast.type === "error" && newer(i, newestError)) newestError = i;
        });
        const row = el.children[newestError < 0 ? latest : newestError];
        const reveal = (event?: Event) => {
            const clipped = el.scrollHeight > el.clientHeight;
            // Leave space between rows click-through unless the scrollbar is needed.
            el.style.pointerEvents = clipped ? "auto" : "none";
            if (!clipped) return;
            const destination = event instanceof FocusEvent ? event.relatedTarget : document.activeElement;
            const focused = destination instanceof Node
                ? Array.from(el.children).find((child) => child.contains(destination))
                : undefined;
            const target = focused ?? row;
            if (target instanceof HTMLElement) el.scrollTop = target.offsetTop;
        };
        reveal();
        // When focus moves elsewhere, a newer error can be revealed again.
        el.addEventListener("focusout", reveal);
        window.addEventListener("resize", reveal);
        window.addEventListener("paperling:keyboard-resize", reveal);
        return () => {
            el.removeEventListener("focusout", reveal);
            window.removeEventListener("resize", reveal);
            window.removeEventListener("paperling:keyboard-resize", reveal);
        };
    }, [toasts]);

    if (toasts.length === 0) return null;
    return (
        <div ref={stack} data-toast-stack="" className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[230] w-max max-w-[min(38rem,92vw)] max-h-[65dvh] overflow-y-auto flex flex-col items-center gap-2 pointer-events-none">
            {toasts.map((t) => (
                <ToastRow key={t.id} toast={t} onDismiss={onDismiss} />
            ))}
        </div>
    );
});
