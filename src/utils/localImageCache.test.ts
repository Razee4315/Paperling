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
