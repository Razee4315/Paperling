/**
 * Back / forward history for link navigation. NAV-13.
 *
 * Following a [[wikilink]], a relative link, a #heading link or a search
 * result jumps to another place; there was no way back except finding the
 * old tab by hand. Obsidian and every browser keep a back stack. Entries are
 * "file + line"; the model is pure so it can be tested and kept in a ref.
 */

import { pathKey, pathSeparators, samePath } from "./tabsModel";

export interface NavEntry {
    path: string;
    line: number;
}

export interface NavHistory {
    back: NavEntry[];
    forward: NavEntry[];
}

const MAX = 50;

export const emptyNavHistory = (): NavHistory => ({ back: [], forward: [] });

const same = (a: NavEntry | undefined, b: NavEntry) => !!a && samePath(a.path, b.path) && a.line === b.line;

/** Record `from` before a link is followed. A new jump clears "forward". */
export function recordNavigation(h: NavHistory, from: NavEntry): NavHistory {
    const back = same(h.back[h.back.length - 1], from) ? h.back : [...h.back, from].slice(-MAX);
    return { back, forward: [] };
}

/** Step back from `current`; null when there is nothing to go back to. */
export function navigateBack(h: NavHistory, current: NavEntry | null): { history: NavHistory; target: NavEntry } | null {
    const target = h.back[h.back.length - 1];
    if (!target) return null;
    return {
        target,
        history: { back: h.back.slice(0, -1), forward: current ? [...h.forward, current].slice(-MAX) : h.forward },
    };
}

/** Step forward from `current`; null when there is nothing ahead. */
export function navigateForward(h: NavHistory, current: NavEntry | null): { history: NavHistory; target: NavEntry } | null {
    const target = h.forward[h.forward.length - 1];
    if (!target) return null;
    return {
        target,
        history: { back: current ? [...h.back, current].slice(-MAX) : h.back, forward: h.forward.slice(0, -1) },
    };
}

/** The next entry is the tail. Keep private directories out of the title bar. */
export function navTargetLabel(stack: readonly NavEntry[]): string | undefined {
    const target = stack[stack.length - 1];
    if (!target) return undefined;
    const path = pathSeparators(target.path).replace(/[\r\n\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
    return `${path.slice(path.lastIndexOf("/") + 1)}:${target.line}`;
}

/**
 * A file read can fail, or finish after another jump. Keep the committed
 * stacks available until the destination is active. Publish one snapshot
 * per successful jump so buttons and shortcuts share the same position.
 */
export function createNavController(publish: (history: NavHistory) => void) {
    let history = emptyNavHistory();
    // NAV-16. Keep the origin of a pending jump reachable so a confirmed
    // rename can update it too. Object identity still gives the newest
    // request priority without letting an old completion replace its state.
    let pending: { from: NavEntry | null; to: string } | null = null;
    // Only retrace links from their actual destination on system Back.
    // Keep this provenance private, out of titles and persisted sessions.
    const linkedTo = new WeakMap<NavEntry, string>();

    function returnTarget(current: NavEntry | null) {
        const target = history.back[history.back.length - 1];
        if (!target || !current || same(target, current)) return null;
        return samePath(linkedTo.get(target), current.path) ? target : null;
    }

    // Confirmed trash is different from a failed read, which stays retryable.
    function remove(path: string) {
        const root = pathKey(path);
        const removed = (candidate: string) => {
            const key = pathKey(candidate);
            return key === root || key.startsWith(root + "/");
        };
        if (pending && removed(pending.to)) pending = null;
        else if (pending?.from && removed(pending.from.path)) pending.from = null;
        const keep = (entry: NavEntry) => {
            const to = linkedTo.get(entry);
            if (to && removed(to)) linkedTo.delete(entry);
            return !removed(entry.path);
        };
        const back = history.back.filter(keep);
        const forward = history.forward.filter(keep);
        if (back.length !== history.back.length || forward.length !== history.forward.length) commit({ back, forward });
    }

    function commit(next: NavHistory) {
        history = next;
        publish(next);
    }

    function rename(oldPath: string, newPath: string) {
        const key = pathKey(oldPath);
        const depth = key.split("/").length;
        const separator = pathSeparators(newPath) === newPath ? "/" : "\\";
        const remapPath = (original: string) => {
            const path = pathKey(original);
            if (path !== key && !path.startsWith(key + "/")) return original;
            // Keep the exact spelling of descendants and the new UNC prefix.
            const tail = pathSeparators(original).split("/").slice(depth);
            return [newPath, ...tail].join(separator);
        };
        const remap = (entry: NavEntry) => {
            const path = remapPath(entry.path);
            const next = path === entry.path ? entry : { ...entry, path };
            const destination = linkedTo.get(entry);
            if (destination) linkedTo.set(next, remapPath(destination));
            return next;
        };
        if (pending?.from) pending.from = remap(pending.from);
        if (pending) pending.to = remapPath(pending.to);
        const back = history.back.map(remap);
        const forward = history.forward.map(remap);
        if (back.some((e, i) => e !== history.back[i]) || forward.some((e, i) => e !== history.forward[i])) {
            commit({ back, forward });
        }
    }

    function record(from: NavEntry | null, destination = from?.path) {
        pending = null;
        if (from) {
            const next = recordNavigation(history, { ...from });
            if (destination) linkedTo.set(next.back[next.back.length - 1], destination);
            commit(next);
        } else if (history.forward.length) commit({ back: history.back, forward: [] });
    }

    async function follow(from: NavEntry | null, path: string, load: (path: string) => Promise<boolean>) {
        const jump = { from, to: path };
        pending = jump;
        try {
            if (!(await load(path)) || pending !== jump) return null;
            record(jump.from, jump.to);
            return jump.to;
        } finally {
            if (pending === jump) pending = null;
        }
    }

    async function move(
        direction: keyof NavHistory, from: NavEntry | null,
        activate: (target: NavEntry) => boolean | Promise<boolean>,
        reveal: (target: NavEntry) => void,
    ) {
        const stack = history[direction];
        const target = stack[stack.length - 1];
        if (!target) return;
        const jump = { from, to: target.path };
        pending = jump;
        // Same-document jumps can finish synchronously, even on rapid key presses.
        try {
            const result = activate(target);
            const active = typeof result === "boolean" ? result : await result;
            if (pending !== jump || !active) return;
        } finally {
            if (pending === jump) pending = null;
        }
        // A folder may have been renamed while the file was opening.
        // Build the result from the latest paths only after activation succeeds.
        const stackNow = history[direction];
        const current = jump.from && same(stackNow[stackNow.length - 1], jump.from) ? null : jump.from;
        const step = (direction === "back" ? navigateBack : navigateForward)(history, current);
        if (!step) return;
        if (direction === "forward" && current) linkedTo.set(current, step.target.path);
        commit(step.history);
        reveal(step.target);
    }

    return { record, follow, move, rename, remove, returnTarget, isPending: () => pending !== null };
}
