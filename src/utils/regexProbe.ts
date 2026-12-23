/**
 * Is this search pattern safe to run on the UI thread? FIND-10.
 *
 * A pattern such as `(\w+\s*)+:` can take minutes on one ordinary sentence, and
 * JavaScript can't interrupt a running match: typing it into the find bar froze
 * the window for good, with whatever was unsaved. So the pattern first runs in a
 * worker, which can be ended from outside. Only one that finishes there in time
 * is then used for the real search.
 */
const LIMIT_MS = 1000;
/** A worker that doesn't even start by then is not coming: search directly. */
const START_LIMIT_MS = 5000;

/** Without a repetition there is nothing that can blow up. */
const canBeSlow = (source: string) => /[*+{]/.test(source);

let running: Worker | null = null;

export function isRegexTooSlow(texts: string[], source: string, caseSensitive: boolean): Promise<boolean> {
    // A newer pattern replaces the one still being tried.
    running?.terminate();
    running = null;
    if (!canBeSlow(source) || typeof Worker === "undefined") return Promise.resolve(false);
    return new Promise((resolve) => {
        let worker: Worker;
        try {
            worker = new Worker(new URL("./regexProbe.worker.ts", import.meta.url), { type: "module" });
        } catch {
            resolve(false);
            return;
        }
        running = worker;
        const finish = (slow: boolean) => {
            window.clearTimeout(timer);
            worker.terminate();
            if (running === worker) running = null;
            resolve(slow);
        };
        let timer = window.setTimeout(() => finish(false), START_LIMIT_MS);
        worker.onmessage = ({ data }) => {
            if (data !== "ready") return finish(false);
            window.clearTimeout(timer);
            timer = window.setTimeout(() => finish(true), LIMIT_MS);
        };
        // No worker on this system: search directly, as before.
        worker.onerror = () => finish(false);
        worker.postMessage({ texts, source, flags: caseSensitive ? "gm" : "gim" });
    });
}
