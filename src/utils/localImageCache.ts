import { pathSeparators } from "./tabsModel";

/**
 * Cache of local preview images as object URLs, keyed by document folder +
 * relative path and validated against the file's mtime.
 *
 * Without the cache, a doc that references the same image 50 times reads the
 * file 50 times and creates 50 independent ObjectURLs. The cache used to be
 * keyed by path alone, so an image rewritten on disk (a regenerated SVG
 * diagram, an edited screenshot) kept showing its first version until the app
 * restarted. Each lookup now stats the file first: a changed mtime revokes the
 * stale URL and reads the file again. IMG-04.
 *
 * LRU eviction at `cap` entries: the Map preserves insertion order, so a hit
 * is re-inserted (moved to the end) and the front is evicted when full.
 * Evicted URLs are revoked so the image data can be GC'd.
 *
 * Concurrent lookups of one image share a single in-flight lookup. Every
 * reference re-checks on window focus, so a note embedding the same diagram
 * 50 times sent 50 stats at once, and after a change on disk all 50 missed
 * the cache together: 50 reads, and 49 object URLs overwritten in the map
 * without being revoked. IMG-05.
 */
export interface LocalImageCacheDeps {
    /** mtime (ms) of the file, or null when it can't be stat'ed. */
    stat: (path: string) => Promise<number | null>;
    /** Read the image through the validated backend command. */
    read: (baseDir: string, relPath: string) => Promise<ArrayBuffer>;
    createUrl: (blob: Blob) => string;
    revokeUrl: (url: string) => void;
    cap?: number;
    /** Skip re-stat'ing a cached entry within this window (ms). Default 0
     *  re-stats every lookup; MarkdownPreview passes 2000ms to avoid IPC storms
     *  on rapid focus/scroll bursts. PERF-B3. */
    statTtlMs?: number;
    /** Prefer evicting entries with refCount === 0 before actively displayed
     *  images. Opt-in so existing eviction tests keep deterministic FIFO/LRU
     *  behavior; enabled by MarkdownPreview. PERF-B3. */
    preferEvictUnretained?: boolean;
    /** Clock source (injectable for tests). */
    now?: () => number;
}

/** Join a document folder and a validated relative path for a stat call. */
export function joinImagePath(baseDir: string, relPath: string): string {
    // IMG-10. Locate trailing separators in the normalized path, then keep
    // the original spelling for IPC. A POSIX folder can end in a backslash.
    const end = pathSeparators(baseDir).replace(/\/+$/, "").length;
    return `${baseDir.slice(0, end)}/${relPath}`;
}

export interface LocalImageCache {
    /** All copies in one export use the same token. A later export may supersede a stalled read. */
    (baseDir: string, relPath: string, mimeType: string, refresh?: symbol): Promise<string>;
    retain: (url: string) => void;
    release: (url: string) => void;
}

const HANDOVER_MS = 5000;

export function createLocalImageCache({
    stat,
    read,
    createUrl,
    revokeUrl,
    cap = 100,
    statTtlMs = 0,
    preferEvictUnretained = false,
    now = Date.now,
}: LocalImageCacheDeps): LocalImageCache {
    const entries = new Map<string, { url: string; mtime: number | null; checkedAt: number; refresh?: symbol }>();
    type Lookup = { refresh: symbol | undefined; checked: boolean; replacement?: Promise<string> };
    const inFlight = new Map<string, { state: Lookup; result: Promise<string> }>();
    const refCounts = new Map<string, number>();
    const pendingRevoke = new Set<string>();

    function retireUrl(url: string) {
        if ((refCounts.get(url) ?? 0) > 0) {
            pendingRevoke.add(url);
        } else {
            pendingRevoke.delete(url);
            revokeUrl(url);
        }
    }

    const justHandedOut = (entry: { url: string; checkedAt: number }) =>
        (refCounts.get(entry.url) ?? 0) === 0 && now() - entry.checkedAt < HANDOVER_MS;

    let trimTimer: ReturnType<typeof setTimeout> | undefined;
    /** Back to the limit. What was just handed out waits for a later try. */
    function trim(excludeKey: string) {
        while (entries.size > cap && evictOne(excludeKey)) { /* one more */ }
        if (entries.size <= cap || trimTimer !== undefined) return;
        trimTimer = setTimeout(() => { trimTimer = undefined; trim(""); }, HANDOVER_MS + 100);
    }

    function evictOne(excludeKey: string): boolean {
        if (preferEvictUnretained) {
            for (const [candidateKey, candidate] of entries) {
                if (candidateKey === excludeKey) continue;
                // Just handed out: its <img> has not claimed it yet. IMG-08.
                if (justHandedOut(candidate)) continue;
                if ((refCounts.get(candidate.url) ?? 0) === 0) {
                    retireUrl(candidate.url);
                    entries.delete(candidateKey);
                    return true;
                }
            }
        }
        // Better a few entries over the limit than a picture revoked before it shows.
        for (const [oldestKey, oldest] of entries) {
            if (oldestKey === excludeKey || (preferEvictUnretained && justHandedOut(oldest))) continue;
            retireUrl(oldest.url);
            entries.delete(oldestKey);
            return true;
        }
        return false;
    }

    const getLocalImageUrl = function getLocalImageUrl(baseDir: string, relPath: string, mimeType: string, refresh?: symbol): Promise<string> {
        const key = `${baseDir}\u0000${relPath}`;
        // EXPORT-17. The first export can upgrade an ordinary pending stat.
        // A different export must bypass a stalled stat or read on retry.
        const running = inFlight.get(key);
        if (running && (!refresh || running.state.refresh === refresh ||
            (!running.state.refresh && !running.state.checked))) {
            if (refresh) running.state.refresh = refresh;
            return running.result;
        }
        if (!running && (refresh || statTtlMs > 0)) {
            const hit = entries.get(key);
            // Late copies of an already refreshed image share its bytes,
            // but the ordinary preview TTL never satisfies a new export.
            if (hit && (refresh ? hit.refresh === refresh : now() - hit.checkedAt < statTtlMs)) {
                entries.delete(key);
                entries.set(key, hit);
                return Promise.resolve(hit.url);
            }
        }
        const state: Lookup = { refresh, checked: false };
        const result = lookUp(key, baseDir, relPath, mimeType, state).finally(() => {
            if (inFlight.get(key)?.state === state) inFlight.delete(key);
        });
        if (running) running.state.replacement = result;
        inFlight.set(key, { state, result });
        return result;
    } as LocalImageCache;

    getLocalImageUrl.retain = (url: string) => {
        if (!url.startsWith("blob:")) return;
        refCounts.set(url, (refCounts.get(url) ?? 0) + 1);
    };

    getLocalImageUrl.release = (url: string) => {
        const count = refCounts.get(url);
        if (!count) return;
        if (count > 1) {
            refCounts.set(url, count - 1);
            return;
        }
        refCounts.delete(url);
        if (pendingRevoke.delete(url)) {
            revokeUrl(url);
        }
    };

    async function lookUp(key: string, baseDir: string, relPath: string, mimeType: string, state: Lookup): Promise<string> {
        let mtime: number | null;
        try {
            mtime = await stat(joinImagePath(baseDir, relPath));
        } catch (error) {
            // A superseded stat cannot invalidate the newer export's URL.
            if (state.replacement) return state.replacement;
            // A rejected lookup invalidates the prior bytes. A null timestamp
            // still means unknown and follows the normal cache policy below.
            const stale = entries.get(key);
            if (stale) {
                entries.delete(key);
                retireUrl(stale.url);
            }
            throw error;
        }
        if (state.replacement) return state.replacement;
        state.checked = true;
        const hit = entries.get(key);
        if (hit !== undefined) {
            entries.delete(key);
            // A late copy may join a focus check of bytes already refreshed
            // by this export. A new token must still force an actual read.
            if ((!state.refresh || hit.refresh === state.refresh) && (mtime === null || hit.mtime === mtime)) {
                hit.checkedAt = now();
                entries.set(key, hit);
                return hit.url;
            }
            retireUrl(hit.url);
        }
        // Native reads cannot be cancelled. A late success or failure follows
        // the replacement and cannot install a stale object URL in the cache.
        let buf: ArrayBuffer;
        try {
            buf = await read(baseDir, relPath);
        } catch (error) {
            if (state.replacement) return state.replacement;
            throw error;
        }
        if (state.replacement) return state.replacement;
        const url = createUrl(new Blob([buf], { type: mimeType }));
        // Grant the full handover window even after a slow native read.
        entries.set(key, { url, mtime, checkedAt: now(), refresh: state.refresh });
        trim(key);
        return url;
    }

    return getLocalImageUrl;
}
