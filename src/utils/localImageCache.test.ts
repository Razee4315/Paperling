import { describe, expect, it, vi } from "vitest";
import { createLocalImageCache, joinImagePath } from "./localImageCache";

function setup(initialMtime: number | null = 100) {
    let mtime = initialMtime;
    let n = 0;
    const deps = {
        stat: vi.fn(async () => mtime),
        read: vi.fn(async () => new ArrayBuffer(4)),
        createUrl: vi.fn(() => `blob:${++n}`),
        revokeUrl: vi.fn(),
    };
    const get = createLocalImageCache({ ...deps, cap: 2 });
    return { get, deps, setMtime: (m: number | null) => { mtime = m; } };
}

describe("createLocalImageCache", () => {
    it("serves repeat lookups of an unchanged file from memory", async () => {
        const { get, deps } = setup();
        expect(await get("/docs", "a.svg", "image/svg+xml")).toBe("blob:1");
        expect(await get("/docs", "a.svg", "image/svg+xml")).toBe("blob:1");
        expect(deps.read).toHaveBeenCalledTimes(1);
    });

    it("re-reads an image rewritten on disk and revokes the stale URL. IMG-04", async () => {
        const { get, deps, setMtime } = setup();
        await get("/docs", "a.svg", "image/svg+xml");
        setMtime(200);
        expect(await get("/docs", "a.svg", "image/svg+xml")).toBe("blob:2");
        expect(deps.read).toHaveBeenCalledTimes(2);
        expect(deps.revokeUrl).toHaveBeenCalledWith("blob:1");
    });

    it("keeps the cached copy when the file can't be stat'ed", async () => {
        const { get, deps, setMtime } = setup();
        await get("/docs", "a.svg", "image/svg+xml");
        setMtime(null);
        expect(await get("/docs", "a.svg", "image/svg+xml")).toBe("blob:1");
        expect(deps.read).toHaveBeenCalledTimes(1);
    });

    it.each([100, null])("rereads once for concurrent export requests with mtime %s", async (mtime) => {
        const { get, deps } = setup(mtime);
        const url = await get("/docs", "diagram.svg", "image/svg+xml");
        get.retain(url);
        const normal = get("/docs", "diagram.svg", "image/svg+xml");
        const token = Symbol();
        const refresh = () => get("/docs", "diagram.svg", "image/svg+xml", token);
        expect(await Promise.all([normal, refresh(), refresh()])).toEqual(["blob:2", "blob:2", "blob:2"]);
        expect(deps.read).toHaveBeenCalledTimes(2);
        expect(deps.revokeUrl).not.toHaveBeenCalled();
        get.release(url);
        expect(deps.revokeUrl).toHaveBeenCalledExactlyOnceWith("blob:1");
        expect(await get("/docs", "diagram.svg", "image/svg+xml")).toBe("blob:2");
        expect(deps.read).toHaveBeenCalledTimes(2);
    });

    it.each(["success", "failure"])("retries a stalled export stat and ignores its late %s", async (outcome) => {
        const { get, deps } = setup();
        const lookup = (token?: symbol) => get("/docs", "retry-stat.png", "image/png", token);
        const shown = await lookup();
        get.retain(shown);
        let settle!: () => void;
        deps.stat.mockReturnValueOnce(new Promise<number | null>((resolve, reject) => {
            settle = () => outcome === "success" ? resolve(50) : reject(new Error("missing"));
        }));
        const first = Symbol(), second = Symbol();
        const stalled = lookup();
        expect(lookup(first)).toBe(stalled); // Upgrade the ordinary stat once.
        expect(lookup(first)).toBe(stalled);
        expect(deps.stat).toHaveBeenCalledTimes(2);

        const current = lookup(second);
        expect(current).not.toBe(stalled);
        expect(lookup(second)).toBe(current);
        expect(lookup()).toBe(current);
        expect(await current).toBe("blob:2");
        settle();
        expect(await stalled).toBe("blob:2");
        // The late copy belongs to the same export even with no preview TTL.
        expect(await lookup(second)).toBe("blob:2");
        expect(deps.stat).toHaveBeenCalledTimes(3);
        expect(deps.read).toHaveBeenCalledTimes(2);
        expect(deps.revokeUrl).not.toHaveBeenCalled();
        const focus = lookup();
        expect(lookup(second)).toBe(focus);
        expect(await focus).toBe("blob:2");
        expect(deps.stat).toHaveBeenCalledTimes(4);
        expect(deps.read).toHaveBeenCalledTimes(2);
        get.release(shown);
        expect(deps.revokeUrl).toHaveBeenCalledExactlyOnceWith(shown);
        expect(await lookup(Symbol())).toBe("blob:3");
    });

    function pausedRead() {
        let begin!: () => void;
        let finish!: (bytes: ArrayBuffer) => void;
        let fail!: (error: Error) => void;
        const started = new Promise<void>((resolve) => { begin = resolve; });
        const bytes = new Promise<ArrayBuffer>((resolve, reject) => { finish = resolve; fail = reject; });
        return { started, finish, fail, read: () => { begin(); return bytes; } };
    }

    it.each(["success", "failure"])("supersedes an older byte read even on a late %s", async (outcome) => {
        const { get, deps, setMtime } = setup();
        const lookup = (refresh?: symbol) => get("/docs", "map.png", "image/png", refresh);
        const shown = await lookup();
        get.retain(shown);
        const old = pausedRead(), current = pausedRead();
        deps.read.mockImplementationOnce(old.read).mockImplementationOnce(current.read);
        setMtime(200);
        const focus = lookup();
        await old.started;

        // The disk changed again, keeping the same timestamp. A paused
        // preview read must neither delay export nor supply its pixels.
        const token = Symbol();
        const fresh = lookup(token);
        await current.started;
        expect(lookup(token)).toBe(fresh);
        expect(lookup()).toBe(fresh);
        expect(deps.revokeUrl).not.toHaveBeenCalled();
        current.finish(new ArrayBuffer(9));
        expect(await fresh).toBe("blob:2");
        if (outcome === "success") old.finish(new ArrayBuffer(2));
        else old.fail(new Error("earlier read failed"));
        expect(await focus).toBe("blob:2");
        expect(await lookup()).toBe("blob:2");
        expect(deps.read).toHaveBeenCalledTimes(3);
        expect(deps.createUrl).toHaveBeenCalledTimes(2);
        expect(deps.createUrl).toHaveBeenLastCalledWith(expect.objectContaining({ size: 9 }));
        expect(deps.revokeUrl).not.toHaveBeenCalled();
        get.release(shown);
        expect(deps.revokeUrl).toHaveBeenCalledExactlyOnceWith(shown);
    });

    it("lets a new export bypass a stalled export and recover after a failed refresh", async () => {
        const { get, deps } = setup(null);
        const start = () => get("/docs", "retry.png", "image/png", Symbol());
        const old = pausedRead();
        deps.read.mockImplementationOnce(old.read).mockRejectedValueOnce(new Error("unavailable"));
        const abandoned = start();
        await old.started;
        await expect(start()).rejects.toThrow("unavailable");
        expect(await start()).toBe("blob:1");
        old.finish(new ArrayBuffer(1));
        await expect(abandoned).rejects.toThrow("unavailable");
        expect(await get("/docs", "retry.png", "image/png")).toBe("blob:1");
        expect(deps.read).toHaveBeenCalledTimes(3);
        expect(deps.createUrl).toHaveBeenCalledOnce();
        expect(deps.revokeUrl).not.toHaveBeenCalled();
    });

    it("evicts and revokes the least recently used entry past the cap", async () => {
        const { get, deps } = setup();
        await get("/d", "a.png", "image/png");
        await get("/d", "b.png", "image/png");
        await get("/d", "a.png", "image/png"); // a is now most recent
        await get("/d", "c.png", "image/png");
        expect(deps.revokeUrl).toHaveBeenCalledWith("blob:2"); // b evicted
    });

    it("shares one lookup between concurrent references to the same image. IMG-05", async () => {
        const { get, deps, setMtime } = setup();
        const first = await Promise.all([1, 2, 3].map(() => get("/docs", "a.svg", "image/svg+xml")));
        expect(first).toEqual(["blob:1", "blob:1", "blob:1"]);
        expect(deps.stat).toHaveBeenCalledTimes(1);
        expect(deps.read).toHaveBeenCalledTimes(1);

        setMtime(200); // rewritten on disk, then every reference re-checks on focus
        const second = await Promise.all([1, 2, 3].map(() => get("/docs", "a.svg", "image/svg+xml")));
        expect(second).toEqual(["blob:2", "blob:2", "blob:2"]);
        expect(deps.read).toHaveBeenCalledTimes(2);
        expect(deps.createUrl).toHaveBeenCalledTimes(2);
        expect(deps.revokeUrl).toHaveBeenCalledTimes(1);
        expect(deps.revokeUrl).toHaveBeenCalledWith("blob:1");
    });

    it("lets a failed lookup be retried", async () => {
        const { get, deps } = setup();
        deps.read.mockRejectedValueOnce(new Error("locked"));
        await expect(get("/docs", "a.svg", "image/svg+xml")).rejects.toThrow("locked");
        expect(await get("/docs", "a.svg", "image/svg+xml")).toBe("blob:1");
    });

    it("joins folder and relative path for the stat call", () => {
        expect(joinImagePath("/docs/", "img/a.svg")).toBe("/docs/img/a.svg");
        expect(joinImagePath("C:\\docs", "a.svg")).toBe("C:\\docs/a.svg");
        expect(joinImagePath("\\\\server\\share\\", "a.svg")).toBe("\\\\server\\share/a.svg");
    });

    it("stats the same POSIX folder as the native read when its name ends in a backslash (IMG-10)", async () => {
        const { get, deps } = setup();
        await get("/docs/maps\\", "a.svg", "image/svg+xml");
        expect(deps.stat).toHaveBeenCalledWith("/docs/maps\\/a.svg");
        expect(deps.read).toHaveBeenCalledWith("/docs/maps\\", "a.svg");
    });

    it("keeps retained object URLs alive past eviction until released", async () => {
        const { get, deps } = setup();
        const urlA = await get("/d", "a.png", "image/png");
        get.retain(urlA);
        await get("/d", "b.png", "image/png");
        await get("/d", "c.png", "image/png"); // evicts a.png from map
        expect(deps.revokeUrl).not.toHaveBeenCalledWith(urlA);
        get.release(urlA);
        expect(deps.revokeUrl).toHaveBeenCalledWith(urlA);
    });

    it("skips re-stat within statTtlMs and prefers evicting unretained entries when enabled (PERF-B3)", async () => {
        let clock = 1000;
        let n = 0;
        const deps = {
            stat: vi.fn(async () => 100),
            read: vi.fn(async () => new ArrayBuffer(4)),
            createUrl: vi.fn(() => `blob:${++n}`),
            revokeUrl: vi.fn(),
        };
        const get = createLocalImageCache({
            ...deps,
            cap: 2,
            statTtlMs: 2000,
            preferEvictUnretained: true,
            now: () => clock,
        });
        const urlA = await get("/d", "a.png", "image/png");
        get.retain(urlA);
        clock += 500; // within 2000ms TTL -> no second stat
        expect(await get("/d", "a.png", "image/png")).toBe(urlA);
        expect(deps.stat).toHaveBeenCalledTimes(1);

        clock += 2000; // past TTL -> re-stats once
        expect(await get("/d", "a.png", "image/png")).toBe(urlA);
        expect(deps.stat).toHaveBeenCalledTimes(2);

        const urlB = await get("/d", "b.png", "image/png"); // unretained
        await get("/d", "c.png", "image/png");
        // b.png was handed out this very moment: its <img> is about to claim it. IMG-08.
        expect(deps.revokeUrl).not.toHaveBeenCalled();
        clock += 6000;
        await get("/d", "d.png", "image/png"); // should evict unretained b.png instead of retained a.png
        expect(deps.revokeUrl).toHaveBeenCalledWith(urlB);
        expect(deps.revokeUrl).not.toHaveBeenCalledWith(urlA);
    });

    it("comes back to its limit after an export asked for many at once (IMG-09)", async () => {
        vi.useFakeTimers();
        try {
            let n = 0;
            const revokeUrl = vi.fn();
            const get = createLocalImageCache({
                stat: async () => 1, read: async () => new ArrayBuffer(1), createUrl: () => `blob:${++n}`, revokeUrl,
                cap: 2, preferEvictUnretained: true,
            });
            await Promise.all(Array.from({ length: 10 }, (_, i) => get("/d", `${i}.png`, "image/png")));
            expect(revokeUrl).not.toHaveBeenCalled(); // their <img> are about to claim them
            vi.advanceTimersByTime(6000);
            expect(revokeUrl).toHaveBeenCalledTimes(8);
        } finally {
            vi.useRealTimers();
        }
    });
});
