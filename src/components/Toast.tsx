import { memo, useEffect, useState } from 'react';
import iconCheckBadge from '../assets/mascot/icon-check-badge.png';
import type { ToastItem, ToastType } from '../hooks/useToast';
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

// A single toast row: fades in on mount, fades out after its duration, then asks
// the stack to drop it. Each row owns its timers so toasts dismiss independently.
function ToastRow({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
    const { t } = useI18n();
    const [shown, setShown] = useState(false);
    const [hovered, setHovered] = useState(false);
    const [focused, setFocused] = useState(false);
    const paused = hovered || focused;

    useEffect(() => {
        // Reading, copying, or navigating to Dismiss should never start a
        // race against the timer. Give a full interval again on leaving.
        if (paused) { setShown(true); return; }
        const enter = requestAnimationFrame(() => setShown(true));
        const fade = window.setTimeout(() => setShown(false), toast.duration);
        const remove = window.setTimeout(() => onDismiss(toast.id), toast.duration + 200);
        return () => {
            cancelAnimationFrame(enter);
            clearTimeout(fade);
            clearTimeout(remove);
        };
    }, [toast.id, toast.duration, onDismiss, paused]);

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
                <span role={toast.type === 'error' ? 'alert' : 'status'} aria-atomic="true"
                    className="min-w-0 select-text break-words [overflow-wrap:anywhere]">{toast.message}</span>
                <button type="button" aria-label={t('common.dismiss')} title={t('common.dismiss')}
                    onClick={() => onDismiss(toast.id)}
                    className="shrink-0 grid place-items-center w-7 h-7 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] rounded-md">
                    <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
                </button>
            </div>
        </div>
    );
}

/** Bottom-center stack of active toasts (newest lowest). Above every dialog: a
 *  failed save inside one was reported behind its dimmed backdrop. TOAST-01. */
export const ToastStack = memo(function ToastStack({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
    if (toasts.length === 0) return null;
    return (
        <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[230] w-max max-w-[min(38rem,92vw)] max-h-[65dvh] overflow-y-auto flex flex-col items-center gap-2 pointer-events-none">
            {toasts.map((t) => (
                <ToastRow key={t.id} toast={t} onDismiss={onDismiss} />
            ))}
        </div>
    );
});
