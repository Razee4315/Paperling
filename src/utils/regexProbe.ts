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
/** Startup is bounded separately so cold devices get time to initialize. */
const START_LIMIT_MS = 5000;

// FIND-15. Short literal alternatives are safe without a worker.
// Optional quantifiers, groups and backreferences all require a probe.
const literalAlternatives = (source: string) => source.length <= 256 && /^[\w -]+(?:\|[\w -]+)*$/.test(source);

let cancelRunning: (() => void) | null = null;

export function isRegexTooSlow(texts: string[], source: string, caseSensitive: boolean): Promise<boolean> {
    cancelRunning?.();
    if (literalAlternatives(source)) return Promise.resolve(false);
    if (typeof Worker === "undefined") return Promise.resolve(true);
    return new Promise((resolve) => {
        let worker: Worker;
        try {
            worker = new Worker(new URL("./regexProbe.worker.ts", import.meta.url), { type: "module" });
        } catch {
            resolve(true);
            return;
        }
        let finished = false;
        const finish = (slow: boolean) => {
            if (finished) return;
            finished = true;
            window.clearTimeout(timer);
            worker.terminate();
            cancelRunning = null;
            resolve(slow);
        };
        cancelRunning = () => finish(true);
        let timer = window.setTimeout(cancelRunning, START_LIMIT_MS);
        worker.onmessage = ({ data }) => {
            if (finished) return;
            if (data !== "ready") return finish(data !== "done");
            window.clearTimeout(timer);
            timer = window.setTimeout(() => finish(true), LIMIT_MS);
        };
        worker.onerror = () => finish(true);
        worker.onmessageerror = () => finish(true);
        try {
            worker.postMessage({ texts, source, flags: caseSensitive ? "gm" : "gim" });
        } catch {
            finish(true);
        }
    });
}
