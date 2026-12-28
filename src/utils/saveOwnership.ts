// SAVE-18. A tab may have concurrent Save As operations to different
// destinations. Approval can still be followed by a failed native write.
// Let the newest successful copy own the tab, in either completion order.
// This coordinates receipts only. fileIO queues the writes per path.
interface Attempt {
    sequence: number;
    source: string | null;
    copy: boolean;
    previous?: Attempt;
    pending: boolean;
    done: Promise<void>;
}

export class SaveOwnership {
    private sequence = 0;
    private owners = new Map<string, Attempt>();

    has(tabId?: string): boolean {
        return tabId === undefined ? this.owners.size !== 0 : this.owners.has(tabId);
    }

    prepare(tabId: string, source: string | null, copy: boolean) {
        let finish!: () => void;
        const attempt: Attempt = {
            sequence: ++this.sequence, source, copy, pending: true,
            done: new Promise<void>((resolve) => { finish = resolve; }),
        };
        const current = () => this.owners.get(tabId);
        const isCurrent = () => current() === attempt;
        const relatedCopy = (other: Attempt) => copy && other.copy && other.source === source;
        return {
            isCurrent,
            // Take ownership only after a destination is actually approved.
            claim: () => {
                const owner = current();
                if (owner && owner.sequence > attempt.sequence) return false;
                if (owner && relatedCopy(owner)) attempt.previous = owner;
                this.owners.set(tabId, attempt);
                return true;
            },
            // A slow earlier destination cannot delay a newer save. Wait
            // only in the other direction, and only after bytes were saved.
            // A null result must be synchronous: the caller can then adopt
            // the receipt before another approval gets a turn.
            newerCopy: (): Promise<void> | null => {
                const newer = current();
                return newer && newer.sequence > attempt.sequence && relatedCopy(newer)
                    ? newer.done : null;
            },
            release: (committed: boolean) => {
                attempt.pending = false;
                if (isCurrent()) {
                    let fallback = attempt.previous;
                    while (fallback && !fallback.pending) fallback = fallback.previous;
                    if (!committed && fallback) this.owners.set(tabId, fallback);
                    else this.owners.delete(tabId);
                }
                finish();
            },
        };
    }
}
