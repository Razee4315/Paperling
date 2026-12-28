import { useCallback, useRef, useState } from "react";

export type ToastType = "success" | "error" | "info";

export interface ToastItem {
    id: number;
    /** Renew the timer without remounting a focused Dismiss button. */
    refreshed?: number;
    /** The latest operation that asked to display this notice. */
    owner?: symbol;
    message: string;
    type: ToastType;
    /** Time (ms) the toast stays fully visible before fading out. */
    duration: number;
}

/** A refresh advances the notification sequence while the row keeps its original id. */
export const toastSequence = (item: ToastItem): number => item.refreshed ?? item.id;

// Errors get more time on screen than confirmations — a failed save message is
// useless if it vanishes before it can be read.
const DURATION: Record<ToastType, number> = {
    success: 2000,
    info: 2600,
    error: 5000,
};

/** An error that says what to do next runs to two sentences, which nobody reads
 *  in five seconds: about 60 ms a character, twelve seconds at most. ERR-01. */
export const toastDuration = (message: string, type: ToastType): number =>
    type === "error" ? Math.min(Math.max(DURATION.error, message.length * 60), 12_000) : DURATION[type];

// Limit interruptions. Repeated notifications refresh their own timer and
// informational bursts cannot push an actionable save failure off screen.
const MAX_TOASTS = 3;

/** New toasts appear at the bottom. Repeats renew the same row in place. */
export function useToast() {
    const [toasts, setToasts] = useState<ToastItem[]>([]);
    const nextId = useRef(0);

    const showToast = useCallback((message: string, type: ToastType = "success", owner?: symbol) => {
        const id = nextId.current++;
        setToasts((prev) => {
            const duplicate = prev.findIndex((item) => item.type === type && item.message === message);
            if (duplicate >= 0) {
                return prev.map((item, i) => i === duplicate ? { ...item, refreshed: id, owner } : item);
            }
            const next: ToastItem[] = [...prev, { id, message, type, owner, duration: toastDuration(message, type) }];
            if (next.length > MAX_TOASTS) {
                // A refreshed row can be first on screen and still be the newest.
                // Evict the oldest non-error first, then the oldest error.
                const victim = next.reduce((oldest, item) => {
                    if (item.type === "error" && oldest.type !== "error") return oldest;
                    if (item.type !== "error" && oldest.type === "error") return item;
                    return toastSequence(item) < toastSequence(oldest) ? item : oldest;
                });
                if (victim.id === id) return prev;
                next.splice(next.indexOf(victim), 1);
            }
            return next;
        });
    }, []);

    const dismissToast = useCallback((id: number, timerSequence?: number) => {
        setToasts((prev) => {
            // A queued timeout can share a batch with a refresh, before effect
            // cleanup cancels the old timer. Manual dismissal applies immediately.
            const item = prev.find((toast) => toast.id === id);
            if (!item || (timerSequence !== undefined && toastSequence(item) !== timerSequence)) return prev;
            return prev.filter((toast) => toast.id !== id);
        });
    }, []);

    // TOAST-03. Another save can renew the same row before cleanup runs.
    // Match the operation that last showed it, even across a language switch.
    const dismissInfo = useCallback((owner: symbol) => {
        setToasts((prev) => {
            const next = prev.filter((item) => item.type !== "info" || item.owner !== owner);
            return next.length === prev.length ? prev : next;
        });
    }, []);

    return { toasts, showToast, dismissToast, dismissInfo };
}
