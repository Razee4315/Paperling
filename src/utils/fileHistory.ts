/**
 * Local file history (HIST-01): earlier versions of a document, kept by the app
 * on this computer. VS Code's Timeline, Obsidian's File Recovery. Crash recovery
 * (bufferBackup) only covers UNSAVED text: an accidental select-all-and-type
 * that autosave then wrote to disk could not be undone once the tab closed.
 *
 * A copy is taken whenever a file is read (so the version from before your edits
 * exists) and whenever it is written, both through fileIO.ts, the one path every
 * document takes. Nothing here touches the file itself: restoring is an ordinary
 * edit in the buffer, undoable and unsaved until the user saves.
 *
 * Stored in IndexedDB, not localStorage: copies are whole documents, and filling
 * localStorage would break the settings and crash recovery living there.
 * Cleanup is best effort. Report failures without blocking normal file saves.
 */

import { getFileHistory } from "./persistence";
import { pathKey } from "./tabsModel";

export type SnapshotReason = "opened" | "saved" | "before-restore";

export interface Snapshot {
    /** Assigned by the store. */
    id?: number;
    /** Normalized path (pathKey), so C:\A.md and c:/a.md share a history. */
    key: string;
    path: string;
    savedAt: number;
    /** When this entry's coalescing window began; see planSnapshot. */
    startedAt: number;
    reason: SnapshotReason;
    content: string;
}

export interface HistoryBackend {
    latest(key: string): Promise<Snapshot | null>;
    /** Newest first. */
    list(key: string): Promise<Snapshot[]>;
    /** Optional id-only listing (newest first) so excess pruning avoids deserializing full document bodies. */
    listIds?: (key: string) => Promise<number[]>;
    /** Adds, or replaces the entry with the same id. */
    put(snapshot: Snapshot): Promise<void>;
    remove(ids: number[]): Promise<void>;
    removeOlderThan(time: number): Promise<void>;
    /** Optional global snapshot cap cleanup across all keys. */
    pruneGlobal?: (maxTotal: number) => Promise<void>;
    clear(): Promise<void>;
}

/** Saves within this window collapse into one entry holding the newest text, or
 *  autosave would write a version every few seconds of typing. The window is
 *  measured from the entry's START, so hours of steady typing still leave a
 *  version every five minutes instead of one ever-replaced entry. */
export const COALESCE_MS = 5 * 60 * 1000;
export const MAX_SNAPSHOTS_PER_FILE = 40;
export const MAX_TOTAL_SNAPSHOTS = 1000;
/** Larger documents are skipped rather than truncated: half a version restored
 *  as if whole is worse than none. Same limit as crash recovery, in spirit. */
export const MAX_SNAPSHOT_CHARS = 2_000_000;
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// Physical cleanup runs on use. An expired row cannot satisfy a write or be
// used to coalesce one during the intervening hours. HIST-06.
const retained = (snapshot: Snapshot, now: number) => snapshot.savedAt > now - MAX_AGE_MS;

export type SnapshotPlan = null | { replaceId?: number; startedAt: number };

/** Whether and how to store `content`. Pure, so the rules are testable. */
export function planSnapshot(latest: Snapshot | null, content: string, reason: SnapshotReason, now: number): SnapshotPlan {
    if (content.length > MAX_SNAPSHOT_CHARS) return null;
    if (!latest || !retained(latest, now)) return content || reason === "before-restore" ? { startedAt: now } : null;
    if (latest.content === content) {
        // HIST-05. A "saved" row is mutable during its coalescing window.
        // Protect it before promising that it will survive the next save.
        if (reason === "before-restore" || (reason === "opened" && latest.reason === "saved")) {
            return { replaceId: latest.id, startedAt: now };
        }
        return null;
    }
    // HIST-10: if the clock moved back, the previous window could last
    // for days. Preserve that save and start a fresh five-minute window.
    const elapsed = now - latest.startedAt;
    const sameBurst = reason === "saved" && latest.reason === "saved"
        && now >= latest.savedAt && elapsed >= 0 && elapsed < COALESCE_MS;
    return sameBurst ? { replaceId: latest.id, startedAt: latest.startedAt } : { startedAt: now };
}

export function createFileHistory(backend: () => HistoryBackend | null) {
    // HIST-07: order reads and deletion with writes. A list must not hand out
    // an older view after Clear, and a failed operation must release the queue.
    let queue = Promise.resolve();
    const serialize = <T,>(work: () => Promise<T>): Promise<T> => {
        const run = queue.then(work);
        queue = run.then(() => {}, () => {});
        return run;
    };

    let expiredAt = -Infinity;
    let pendingLimits: string | null = null;
    const due = (now: number) => now < expiredAt || now - expiredAt >= 24 * 60 * 60 * 1000;
    type Warning = "history.cleanupFailed" | "history.recordFailed" | "history.tooLarge";
    const reported = new Set<Warning>();
    const warnOnce = (messageKey: Warning) => {
        if (reported.has(messageKey) || typeof window === "undefined") return;
        reported.add(messageKey);
        // A storage error can contain a path or a driver-specific message.
        window.dispatchEvent(new CustomEvent("paperling:notify", { detail: { messageKey, type: "error" } }));
    };

    // HIST-08: deletion can fail AFTER an insert commits. Don't add to an
    // over-budget store until cleanup succeeds. Retry even for a read,
    // coalesced save, unchanged document or when recording is switched off.
    const maintain = async (store: HistoryBackend, now: number): Promise<boolean> => {
        try {
            if (due(now)) {
                await store.removeOlderThan(now - MAX_AGE_MS);
                if (pendingLimits === null) await store.pruneGlobal?.(MAX_TOTAL_SNAPSHOTS);
                expiredAt = now;
            }
            if (pendingLimits !== null) {
                const ids = store.listIds
                    ? await store.listIds(pendingLimits)
                    : (await store.list(pendingLimits)).flatMap((s) => (s.id === undefined ? [] : [s.id]));
                const excess = ids.slice(MAX_SNAPSHOTS_PER_FILE);
                if (excess.length > 0) await store.remove(excess);
                await store.pruneGlobal?.(MAX_TOTAL_SNAPSHOTS);
                pendingLimits = null;
            }
            reported.delete("history.cleanupFailed");
            return true;
        } catch {
            warnOnce("history.cleanupFailed");
            return false;
        }
    };

    const write = async (store: HistoryBackend, path: string, content: string, reason: SnapshotReason, now: number) => {
        const key = pathKey(path);
        const latest = await store.latest(key);
        if (!getFileHistory()) return false;
        const plan = planSnapshot(latest, content, reason, now);
        if (!plan) return latest && retained(latest, now) ? latest.content === content : content === "";
        await store.put({
            ...(plan.replaceId !== undefined ? { id: plan.replaceId } : {}),
            key, path, savedAt: now, startedAt: plan.startedAt, reason, content,
        });
        if (plan.replaceId === undefined) {
            pendingLimits = key;
            if (!await maintain(store, now)) return false;
        }
        if (reason === "before-restore") {
            // The wall clock can move backwards. A global sweep ordered by
            // date could have removed the version we just wrote.
            const kept = await store.latest(key);
            return kept?.reason === reason && kept.content === content && retained(kept, now);
        }
        return true;
    };

    return {
        /** Never rejects. Destructive conflict choices must know if the other
         * version was actually retained before proceeding. HIST-04. */
        record(path: string, content: string, reason: SnapshotReason, now = Date.now()): Promise<boolean> {
            const keep = getFileHistory();
            if (!keep && !due(now) && pendingLimits === null) return Promise.resolve(false);
            return serialize(async () => {
                const store = backend();
                if (!store) {
                    if (keep && getFileHistory() && reason !== "before-restore") warnOnce("history.recordFailed");
                    return false;
                }
                if (!await maintain(store, now) || !keep || !getFileHistory()) return false;
                if (content.length > MAX_SNAPSHOT_CHARS) {
                    if (reason !== "before-restore") warnOnce("history.tooLarge");
                    return false;
                }
                const saved = await write(store, path, content, reason, now);
                if (saved) {
                    reported.delete("history.recordFailed");
                    reported.delete("history.tooLarge");
                }
                return saved;
            }).catch(() => {
                // The caller already asks before proceeding without a
                // pre-restore copy. Background writes need a separate notice.
                if (keep && reason !== "before-restore") warnOnce("history.recordFailed");
                return false;
            });
        },
        list(path: string, now = Date.now()): Promise<Snapshot[]> {
            return serialize(async () => {
                const store = backend();
                if (!store) throw new Error("File history unavailable");
                // Cleanup failure must not make remaining versions unusable.
                const clean = await maintain(store, now);
                const key = pathKey(path);
                let rows = await store.list(key);
                if (clean && rows.length > MAX_SNAPSHOTS_PER_FILE) {
                    // Recover an interrupted prune from a previous launch.
                    pendingLimits = key;
                    if (await maintain(store, now)) rows = await store.list(key);
                }
                return rows.filter((row) => retained(row, now)).slice(0, MAX_SNAPSHOTS_PER_FILE);
            });
        },
        clear(): Promise<void> {
            return serialize(async () => {
                const store = backend();
                if (!store) throw new Error("File history unavailable");
                await store.clear();
                pendingLimits = null;
                reported.clear();
            });
        },
    };
}

const DB_NAME = "paperling-history";
const STORE = "snapshots";

function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        let blocked = false;
        request.onblocked = () => {
            // Never leave a Clear or a conflict decision waiting forever.
            blocked = true;
            reject(new Error("File history is in use"));
        };
        request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
            store.createIndex("key", "key");
            store.createIndex("savedAt", "savedAt");
        };
        request.onsuccess = () => {
            if (blocked) request.result.close();
            else resolve(request.result);
        };
        request.onerror = () => reject(request.error);
    });
}

function indexedDbBackend(): HistoryBackend {
    // All operations are serialized. Cache only an established connection
    // so a blocked or temporarily denied open can recover on the next try.
    let db: IDBDatabase | undefined;
    const run = async <T,>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> => {
        if (!db) {
            const connection = await openDb();
            db = connection;
            connection.onclose = connection.onversionchange = () => {
                if (db === connection) db = undefined;
                connection.close();
            };
        }
        let tx: IDBTransaction;
        try {
            tx = db.transaction(STORE, mode);
        } catch (error) {
            db.close();
            db = undefined;
            throw error;
        }
        return new Promise((resolve, reject) => {
            let request: IDBRequest<T> | void;
            tx.oncomplete = () => resolve(request ? request.result : undefined);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
            try {
                request = work(tx.objectStore(STORE));
            } catch (error) {
                tx.abort();
                reject(error);
            }
        });
    };
    return {
        // Ids only grow, so the last id under a key is its newest entry.
        latest: async (key) => {
            let found: Snapshot | null = null;
            await run("readonly", (store) => {
                const cursor = store.index("key").openCursor(IDBKeyRange.only(key), "prev");
                cursor.onsuccess = () => { found = (cursor.result?.value as Snapshot | undefined) ?? null; };
            });
            return found;
        },
        list: async (key) => {
            const all = await run<Snapshot[]>("readonly", (store) => store.index("key").getAll(IDBKeyRange.only(key)));
            return (all ?? []).sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
        },
        listIds: async (key) => {
            const keys = await run<IDBValidKey[]>("readonly", (store) => store.index("key").getAllKeys(IDBKeyRange.only(key)));
            return (keys ?? [])
                .filter((id): id is number => typeof id === "number")
                .sort((a, b) => b - a);
        },
        put: async (snapshot) => { await run("readwrite", (store) => store.put(snapshot)); },
        remove: async (ids) => { await run("readwrite", (store) => { ids.forEach((id) => store.delete(id)); }); },
        removeOlderThan: async (time) => {
            await run("readwrite", (store) => {
                const cursor = store.index("savedAt").openCursor(IDBKeyRange.upperBound(time));
                cursor.onsuccess = () => {
                    if (!cursor.result) return;
                    cursor.result.delete();
                    cursor.result.continue();
                };
            });
        },
        pruneGlobal: async (maxTotal) => {
            // Count and prune in one transaction so a concurrent clear
            // cannot make us delete new rows using an obsolete count.
            await run("readwrite", (store) => {
                const count = store.count();
                count.onsuccess = () => {
                    let excess = count.result - maxTotal;
                    if (excess <= 0) return;
                    const cursor = store.index("savedAt").openKeyCursor(null, "next");
                    cursor.onsuccess = () => {
                        if (!cursor.result) return;
                        store.delete(cursor.result.primaryKey);
                        if (--excess > 0) cursor.result.continue();
                    };
                };
            });
        },
        clear: async () => { await run("readwrite", (store) => { store.clear(); }); },
    };
}

let backendInstance: HistoryBackend | null = null;
export const fileHistory = createFileHistory(() => {
    if (typeof indexedDB === "undefined") return null;
    backendInstance ??= indexedDbBackend();
    return backendInstance;
});
