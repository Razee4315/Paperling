import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    COALESCE_MS,
    MAX_AGE_MS,
    MAX_SNAPSHOT_CHARS,
    MAX_SNAPSHOTS_PER_FILE,
    createFileHistory,
    planSnapshot,
    type HistoryBackend,
    type Snapshot,
} from "./fileHistory";
import { getFileHistory, setFileHistory } from "./persistence";

function memoryBackend() {
    let nextId = 1;
    const rows: Snapshot[] = [];
    const backend: HistoryBackend = {
        latest: async (key) => rows.filter((r) => r.key === key).at(-1) ?? null,
        list: async (key) => rows.filter((r) => r.key === key).reverse(),
        put: async (snapshot) => {
            const at = rows.findIndex((r) => r.id === snapshot.id);
            if (snapshot.id !== undefined && at >= 0) rows[at] = snapshot;
            else rows.push({ ...snapshot, id: nextId++ });
        },
        remove: async (ids) => { for (const id of ids) rows.splice(rows.findIndex((r) => r.id === id), 1); },
        removeOlderThan: async (time) => { for (const r of rows.filter((x) => x.savedAt <= time)) rows.splice(rows.indexOf(r), 1); },
        pruneGlobal: async (maxTotal) => {
            while (rows.length > maxTotal) rows.shift();
        },
        clear: async () => { rows.length = 0; },
    };
    return { backend, rows };
}

const snap = (over: Partial<Snapshot>): Snapshot => ({ id: 1, key: "k", path: "/a.md", savedAt: 0, startedAt: 0, reason: "saved", content: "old", ...over });

beforeEach(() => { setFileHistory(true); });

describe("planSnapshot (HIST-01)", () => {
    it("stores the first version of a file", () => {
        expect(planSnapshot(null, "text", "opened", 100)).toEqual({ startedAt: 100 });
    });
    it("skips a new empty note, identical text and oversized documents", () => {
        expect(planSnapshot(null, "", "saved", 100)).toBeNull();
        expect(planSnapshot(snap({}), "old", "saved", 100)).toBeNull();
        expect(planSnapshot(null, "x".repeat(MAX_SNAPSHOT_CHARS + 1), "saved", 100)).toBeNull();
    });
    it("coalesces saves inside the window into the newest text", () => {
        expect(planSnapshot(snap({ id: 7, startedAt: 1000 }), "new", "saved", 1000 + COALESCE_MS - 1)).toEqual({ replaceId: 7, startedAt: 1000 });
    });
    it("starts a new version when the window ends, even with steady saves", () => {
        expect(planSnapshot(snap({ startedAt: 1000, savedAt: 1000 + COALESCE_MS }), "new", "saved", 1000 + COALESCE_MS)).toEqual({ startedAt: 1000 + COALESCE_MS });
    });
    it("never replaces a later save or extends a window whose start is in the future (HIST-10)", () => {
        expect(planSnapshot(snap({ startedAt: 1000, savedAt: 3000 }), "new", "saved", 2000)).toEqual({ startedAt: 2000 });
        // An earlier build could leave savedAt behind startedAt after a clock change.
        expect(planSnapshot(snap({ startedAt: 3000, savedAt: 1000 }), "new", "saved", 2000)).toEqual({ startedAt: 2000 });
    });
    it("never overwrites the version a file was opened with", () => {
        expect(planSnapshot(snap({ reason: "opened", startedAt: 1000 }), "new", "saved", 1001)).toEqual({ startedAt: 1001 });
    });
    it("keeps a pre-restore copy as its own version", () => {
        expect(planSnapshot(snap({ startedAt: 1000 }), "new", "before-restore", 1001)).toEqual({ startedAt: 1001 });
    });
});

describe("createFileHistory", () => {
    it("uses the on-by-default setting only when the preference is genuinely absent (HIST-09)", async () => {
        const { backend, rows } = memoryBackend();
        const history = createFileHistory(() => backend);
        localStorage.removeItem("paperling:fileHistory");
        expect(await history.record("/a.md", "first", "opened")).toBe(true);
        for (const raw of ["broken", '"false"', "null", "1"]) {
            localStorage.setItem("paperling:fileHistory", raw);
            expect(getFileHistory()).toBe(false);
            expect(await history.record("/b.md", "private", "opened")).toBe(false);
        }
        expect(rows.map((row) => row.content)).toEqual(["first"]);
    });

    it("skips an unreadable preference even if storage recovers before the queued write", async () => {
        const { backend, rows } = memoryBackend();
        const history = createFileHistory(() => backend);
        const read = vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => { throw new Error("blocked"); });
        try {
            expect(await history.record("/private.md", "private", "opened")).toBe(false);
            expect(rows).toEqual([]);
            expect(await history.record("/next.md", "allowed", "saved")).toBe(true);
            expect(rows.map((row) => row.content)).toEqual(["allowed"]);
        } finally {
            read.mockRestore();
        }
    });

    it("rechecks permission after loading the previous snapshot and keeps deletion available", async () => {
        const { backend, rows } = memoryBackend();
        const history = createFileHistory(() => backend);
        await history.record("/a.md", "saved", "saved");
        const read = vi.spyOn(Storage.prototype, "getItem");
        backend.latest = async () => {
            read.mockImplementation(() => { throw new Error("blocked"); });
            return rows[0];
        };
        try {
            expect(await history.record("/a.md", "private", "before-restore")).toBe(false);
            expect(rows.map((row) => row.content)).toEqual(["saved"]);
            await history.clear();
            expect(rows).toEqual([]);
        } finally {
            read.mockRestore();
        }
    });

    it("starts and ends a new save window after a clock rollback", async () => {
        const { backend } = memoryBackend();
        const history = createFileHistory(() => backend);
        await history.record("/a.md", "before rollback", "saved", 10 * COALESCE_MS);
        await history.record("/a.md", "new window", "saved", 1000);
        await history.record("/a.md", "same window", "saved", 1000 + COALESCE_MS - 1);
        await history.record("/a.md", "next window", "saved", 1000 + COALESCE_MS);
        expect((await history.list("/a.md", 1001 + COALESCE_MS)).map((row) => row.content))
            .toEqual(["next window", "same window", "before rollback"]);
    });

    it("protects identical and empty pre-restore versions from the next autosave (HIST-05)", async () => {
        const { backend } = memoryBackend();
        const history = createFileHistory(() => backend);
        for (const text of ["saved", ""]) {
            const path = "/note-" + text + ".md";
            await history.record(path, text, "saved", 1000);
            expect(await history.record(path, text, "before-restore", 1100)).toBe(true);
            await history.record(path, "restored", "saved", 1200);
            expect((await history.list(path, 1300)).map((row) => [row.reason, row.content])).toEqual([
                ["saved", "restored"], ["before-restore", text],
            ]);
        }
    });

    it("keeps what a file was opened with, through a burst of saves", async () => {
        const { backend } = memoryBackend();
        const history = createFileHistory(() => backend);
        await history.record("/a.md", "v1", "opened", 1000);
        await history.record("/a.md", "v2", "saved", 2000);
        await history.record("/a.md", "v3", "saved", 3000);
        const list = await history.list("/a.md", 4000);
        expect(list.map((s) => s.content)).toEqual(["v3", "v1"]);
    });

    it("shares a history across path spellings", async () => {
        const { backend } = memoryBackend();
        const history = createFileHistory(() => backend);
        await history.record("C:\\Notes\\A.md", "v1", "opened", 1000);
        expect(await history.list("c:/notes/a.md", 4000)).toHaveLength(1);
    });

    it("drops the oldest beyond the per-file limit", async () => {
        const { backend } = memoryBackend();
        const history = createFileHistory(() => backend);
        for (let i = 0; i < MAX_SNAPSHOTS_PER_FILE + 5; i++) {
            await history.record("/a.md", `v${i}`, "opened", 1000 + i);
        }
        const list = await history.list("/a.md", 4000);
        expect(list).toHaveLength(MAX_SNAPSHOTS_PER_FILE);
        expect(list[0].content).toBe(`v${MAX_SNAPSHOTS_PER_FILE + 4}`);
    });

    it("expires old versions", async () => {
        const { backend, rows } = memoryBackend();
        const history = createFileHistory(() => backend);
        rows.push(snap({ id: 100, key: "/old.md", savedAt: 1000 }));
        await history.record("/a.md", "v1", "opened", 1000 + MAX_AGE_MS + 1);
        expect(rows.map((r) => r.key)).toEqual(["/a.md"]);
    });

    it("records a fresh opening when the identical previous row expired between daily cleanups", async () => {
        const { backend, rows } = memoryBackend();
        const history = createFileHistory(() => backend);
        const openedAt = 1000;
        const cutoff = openedAt + MAX_AGE_MS;
        await history.record("/a.md", "same", "opened", openedAt);
        // Run cleanup just before expiry. The row still physically exists at
        // the cutoff but no longer appears in the list.
        expect(await history.list("/a.md", cutoff - 1)).toHaveLength(1);
        expect(await history.list("/a.md", cutoff)).toHaveLength(0);
        expect(rows).toHaveLength(1);
        expect(await history.record("/a.md", "same", "opened", cutoff)).toBe(true);
        await history.record("/a.md", "new", "saved", cutoff + 1);
        expect((await history.list("/a.md", cutoff + 2)).map(({ reason, content, savedAt }) => [reason, content, savedAt]))
            .toEqual([["saved", "new", cutoff + 1], ["opened", "same", cutoff]]);
    });

    it("runs overlapping records in order", async () => {
        const { backend } = memoryBackend();
        const history = createFileHistory(() => backend);
        await Promise.all([
            history.record("/a.md", "v1", "opened", 1000),
            history.record("/a.md", "v2", "saved", 2000),
            history.record("/a.md", "v3", "saved", 3000),
        ]);
        expect((await history.list("/a.md", 4000)).map((s) => s.content)).toEqual(["v3", "v1"]);
    });

    it("keeps file saves usable and reports a failed history write once without private details", async () => {
        const notify = vi.fn();
        const { backend } = memoryBackend();
        backend.latest = async () => { throw new Error("private driver details"); };
        const history = createFileHistory(() => backend);
        window.addEventListener("paperling:notify", notify);
        try {
            await expect(history.record("/private.md", "v1", "opened")).resolves.toBe(false);
            await expect(history.record("/private.md", "v2", "saved")).resolves.toBe(false);
            expect(notify).toHaveBeenCalledOnce();
            expect(notify.mock.calls[0][0].detail).toEqual({ messageKey: "history.recordFailed", type: "error" });
        } finally {
            window.removeEventListener("paperling:notify", notify);
        }
    });

    it("distinguishes unavailable history from an empty store or a successful deletion (HIST-07)", async () => {
        const off = createFileHistory(() => null);
        expect(await off.record("/a.md", "v1", "opened")).toBe(false);
        await expect(off.list("/a.md")).rejects.toThrow(/unavailable/);
        await expect(off.clear()).rejects.toThrow(/unavailable/);

        const { backend, rows } = memoryBackend();
        const history = createFileHistory(() => backend);
        setFileHistory(false);
        await history.record("/a.md", "v1", "opened");
        expect(rows).toHaveLength(0);
    });

    it("queues a clear after pending writes and releases the queue even if deletion fails", async () => {
        const { backend } = memoryBackend();
        const history = createFileHistory(() => backend);
        vi.spyOn(backend, "clear").mockRejectedValueOnce(new Error("denied"));
        const saved = history.record("/a.md", "v1", "opened", 1000);
        await expect(history.clear()).rejects.toThrow("denied");
        expect(await saved).toBe(true);
        expect(await history.list("/a.md", 1001)).toHaveLength(1);
        await Promise.all([history.record("/a.md", "v2", "saved", 1002), history.clear()]);
        expect(await history.list("/a.md", 1003)).toEqual([]);
    });

    it("pauses writes after a failed prune, keeps the view bounded and retries with recording off (HIST-08)", async () => {
        const { backend, rows } = memoryBackend();
        const history = createFileHistory(() => backend);
        for (let i = 0; i < MAX_SNAPSHOTS_PER_FILE; i++) {
            await history.record("/a.md", "v" + i, "opened", 1000 + i);
        }
        const remove = vi.spyOn(backend, "remove").mockRejectedValue(new Error("denied"));
        const notify = vi.fn();
        window.addEventListener("paperling:notify", notify);
        try {
            expect(await history.record("/a.md", "latest", "opened", 2000)).toBe(false);
            expect(rows).toHaveLength(MAX_SNAPSHOTS_PER_FILE + 1);
            expect(await history.list("/a.md", 2001)).toHaveLength(MAX_SNAPSHOTS_PER_FILE);
            expect(await history.record("/other.md", "text", "saved", 2002)).toBe(false);
            expect(rows).toHaveLength(MAX_SNAPSHOTS_PER_FILE + 1);
            expect(notify).toHaveBeenCalledOnce();
            expect(notify.mock.calls[0][0].detail.messageKey).toBe("history.cleanupFailed");
            remove.mockRestore();
            setFileHistory(false);
            expect(await history.record("/other.md", "text", "saved", 2003)).toBe(false);
            expect(rows).toHaveLength(MAX_SNAPSHOTS_PER_FILE);
            expect(rows.at(-1)?.content).toBe("latest");
        } finally {
            window.removeEventListener("paperling:notify", notify);
        }
    });

    it("retries the global cap on an unchanged save and verifies the conflict copy survived pruning", async () => {
        const { backend, rows } = memoryBackend();
        const history = createFileHistory(() => backend);
        await history.record("/a.md", "first", "opened", 1000);
        const prune = vi.fn(async () => {}).mockRejectedValueOnce(new Error("busy"));
        backend.pruneGlobal = prune;
        expect(await history.record("/a.md", "second", "saved", 1200)).toBe(false);
        expect(await history.record("/a.md", "second", "saved", 1201)).toBe(true);
        expect(prune).toHaveBeenCalledTimes(2);
        backend.pruneGlobal = async () => { rows.length = 0; };
        expect(await history.record("/a.md", "protected", "before-restore", 1202)).toBe(false);
    });

    it("hides expired versions even when deleting them fails and retries on the next read", async () => {
        const { backend, rows } = memoryBackend();
        const history = createFileHistory(() => backend);
        await history.record("/a.md", "old", "opened", 1000);
        await history.record("/a.md", "new", "opened", 2000);
        vi.spyOn(backend, "removeOlderThan").mockRejectedValueOnce(new Error("busy"));
        expect((await history.list("/a.md", 1000 + MAX_AGE_MS)).map((r) => r.content)).toEqual(["new"]);
        expect(rows).toHaveLength(2);
        expect(await history.list("/a.md", 1001 + MAX_AGE_MS)).toHaveLength(1);
        expect(rows.map((r) => r.content)).toEqual(["new"]);
    });

    it("recovers from a blocked open, waits for the clear transaction and retries an abort", async () => {
        const { fileHistory } = await import("./fileHistory");
        const clear = vi.fn();
        const tx = (abort: boolean) => {
            const transaction = {
                objectStore: () => ({ clear }),
                oncomplete: vi.fn(), onabort: vi.fn(), error: new Error("aborted"),
            };
            queueMicrotask(() => abort ? transaction.onabort() : transaction.oncomplete());
            return transaction;
        };
        const connection = {
            close: vi.fn(), onclose: vi.fn(),
            transaction: vi.fn().mockImplementationOnce(() => tx(true)).mockImplementation(() => tx(false)),
        };
        let blocked = true;
        const open = vi.fn(() => {
            const request = { result: connection, onblocked: vi.fn(), onsuccess: vi.fn() };
            queueMicrotask(() => blocked ? request.onblocked() : request.onsuccess());
            return request;
        });
        vi.stubGlobal("indexedDB", { open });
        try {
            await expect(fileHistory.clear()).rejects.toThrow("in use");
            expect(clear).not.toHaveBeenCalled();
            blocked = false;
            await expect(fileHistory.clear()).rejects.toThrow("aborted");
            await expect(fileHistory.clear()).resolves.toBeUndefined();
            expect(open).toHaveBeenCalledTimes(2);
            expect(clear).toHaveBeenCalledTimes(2);
        } finally {
            connection.onclose();
            vi.unstubAllGlobals();
        }
    });

    it("enforces MAX_TOTAL_SNAPSHOTS via pruneGlobal on the first write", async () => {
        const { MAX_TOTAL_SNAPSHOTS } = await import("./fileHistory");
        const { backend, rows } = memoryBackend();
        for (let i = 0; i < MAX_TOTAL_SNAPSHOTS + 5; i++) {
            rows.push(snap({ id: i + 1, key: `/note-${i}.md`, savedAt: 1000 + i }));
        }
        const history = createFileHistory(() => backend);
        await history.record("/fresh.md", "new", "opened", 9_999_999);
        expect(rows.length).toBeLessThanOrEqual(MAX_TOTAL_SNAPSHOTS);
        await history.record("/new.md", "new", "opened", 10_000_000);
        expect(rows.length).toBeLessThanOrEqual(MAX_TOTAL_SNAPSHOTS);
    });

    it("skips excess pruning on coalesced saves and prefers listIds over full body list on inserts", async () => {
        const { backend, rows } = memoryBackend();
        const listSpy = vi.spyOn(backend, "list");
        const listIdsSpy = vi.fn(async (key: string) =>
            rows.filter((r) => r.key === key).map((r) => r.id!).reverse(),
        );
        backend.listIds = listIdsSpy;

        const history = createFileHistory(() => backend);
        // Initial open + first save are inserts: listIds runs, full list() is never called.
        await history.record("/a.md", "v1", "opened", 1000);
        await history.record("/a.md", "v2", "saved", 2000);
        expect(listSpy).not.toHaveBeenCalled();
        expect(listIdsSpy).toHaveBeenCalledTimes(2);

        // Coalesced save inside the 5-min window: replaces in place, so neither listIds nor list runs.
        listIdsSpy.mockClear();
        await history.record("/a.md", "v3", "saved", 3000);
        expect(listIdsSpy).not.toHaveBeenCalled();
        expect(listSpy).not.toHaveBeenCalled();

        // Exceeding MAX_SNAPSHOTS_PER_FILE still prunes the oldest via listIds.
        for (let i = 0; i < MAX_SNAPSHOTS_PER_FILE + 3; i++) {
            await history.record("/a.md", `snap-${i}`, "opened", 4000 + i);
        }
        expect(listSpy).not.toHaveBeenCalled();
        expect(rows.filter((r) => r.key === "/a.md")).toHaveLength(MAX_SNAPSHOTS_PER_FILE);
    });

    it("reports whether a conflict copy was retained and hides expired rows between cleanups", async () => {
        const { backend } = memoryBackend();
        const history = createFileHistory(() => backend);
        expect(await history.record("/b.md", "mine", "before-restore", 1000)).toBe(true);
        expect(await history.record("/b.md", "mine", "before-restore", 1001)).toBe(true);
        expect(await history.record("/b.md", "x".repeat(2_000_001), "before-restore", 1002)).toBe(false);
        await history.list("/b.md", MAX_AGE_MS + 999);
        expect(await history.list("/b.md", MAX_AGE_MS + 1001)).toEqual([]);
        setFileHistory(false);
        expect(await history.record("/b.md", "new", "before-restore")).toBe(false);
    });
});

it("forgets versions after 30 days even when no new one is stored (HIST-03)", async () => {
    const { backend, rows } = memoryBackend();
    await createFileHistory(() => backend).record("/a.md", "old", "saved", 1000);
    setFileHistory(false); // switched off, and the app is started again later
    await createFileHistory(() => backend).record("/b.md", "text", "opened", 1001 + MAX_AGE_MS);
    expect(rows).toEqual([]);
});
