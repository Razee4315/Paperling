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
    return `${baseDir.replace(/[/\\]+$/, "")}/${relPath}`;
}

export interface LocalImageCache {
    (baseDir: string, relPath: string, mimeType: string): Promise<string>;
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
    const entries = new Map<string, { url: string; mtime: number | null; checkedAt: number }>();
    const inFlight = new Map<string, Promise<string>>();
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

    const getLocalImageUrl = function getLocalImageUrl(baseDir: string, relPath: string, mimeType: string): Promise<string> {
        const key = `${baseDir}\u0000${relPath}`;
        const running = inFlight.get(key);
        if (running) return running;
        if (statTtlMs > 0) {
            const hit = entries.get(key);
            if (hit !== undefined && now() - hit.checkedAt < statTtlMs) {
                // Touch LRU order without hitting IPC stat.
                entries.delete(key);
                entries.set(key, hit);
                return Promise.resolve(hit.url);
            }
        }
        const lookup = lookUp(key, baseDir, relPath, mimeType).finally(() => inFlight.delete(key));
        inFlight.set(key, lookup);
        return lookup;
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

    async function lookUp(key: string, baseDir: string, relPath: string, mimeType: string): Promise<string> {
        const mtime = await stat(joinImagePath(baseDir, relPath));
        const checkedAt = now();
        const hit = entries.get(key);
        if (hit !== undefined) {
            entries.delete(key);
            // Unknown mtime (stat failed) keeps the cached copy rather than
            // re-reading on every render; the read below surfaces real errors.
            if (mtime === null || hit.mtime === mtime) {
                hit.checkedAt = checkedAt;
                entries.set(key, hit);
                return hit.url;
            }
            retireUrl(hit.url);
        }
        const buf = await read(baseDir, relPath);
        const url = createUrl(new Blob([buf], { type: mimeType }));
        entries.set(key, { url, mtime, checkedAt });
        trim(key);
        return url;
    }

    return getLocalImageUrl;
}
