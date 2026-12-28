import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n";
import {
    acknowledgeOpen, canFinishApp, downloadsSaveAvailable, finishApp, isAndroidCachePath, makeDownloadsSentinel,
    openSystemFilePicker, type PaperlingBridge, parseDownloadsSentinel, saveToDownloads, syncToSource, updateOpenMirrors,
} from "./nativePicker";

const w = window as unknown as {
    PaperlingAndroid?: PaperlingBridge;
    __paperlingConfirmFinish?: (token: string) => boolean;
    __paperlingOnSaveResult?: (ok: boolean, a: string | null, b: string | null, id: string) => void;
    __paperlingOnSyncResult?: (ok: boolean, error: string | null, id: string) => boolean;
    __paperlingOnLateSyncFailure?: (error: string) => void;
};
afterEach(() => {
    delete w.PaperlingAndroid;
    delete w.__paperlingConfirmFinish;
    delete w.__paperlingOnSaveResult;
    delete w.__paperlingOnSyncResult;
    delete w.__paperlingOnLateSyncFailure;
    vi.useRealTimers();
});

describe("Android document bridge (#253/#254)", () => {
    it("reports an absent or throwing picker bridge", () => {
        expect(openSystemFilePicker()).toBe(false);
        w.PaperlingAndroid = { openDocument: () => { throw new Error("Java exception"); } };
        expect(openSystemFilePicker()).toBe(false);
    });
    it("handles a detached Activity even when looking up the bridge itself throws", async () => {
        Object.defineProperty(w, "PaperlingAndroid", {
            configurable: true,
            get: () => { throw new Error("detached"); },
        });
        expect(openSystemFilePicker()).toBe(false);
        expect(downloadsSaveAvailable()).toBe(false);
        expect(canFinishApp()).toBe(false);
        expect(await finishApp()).toBe(false);
        await expect(saveToDownloads("note.md", "work")).resolves.toEqual({ ok: false, error: t("fileError.downloadsStartFailed") });
        await expect(syncToSource("/cache/open/1/note.md", "work")).resolves.toEqual({ ok: false, error: "not-available" });
        expect(w.__paperlingOnSaveResult).toBeUndefined();
        expect(w.__paperlingOnSyncResult).toBeUndefined();
    });
    it("hides Downloads on Android versions without MediaStore Downloads", async () => {
        const save = vi.fn();
        w.PaperlingAndroid = { canSaveToDownloads: () => false, saveToDownloads: save };
        expect(downloadsSaveAvailable()).toBe(false);
        await expect(saveToDownloads("note.md", "x")).resolves.toEqual({ ok: false, error: t("fileError.downloadsStartFailed") });
        expect(save).not.toHaveBeenCalled();
    });
    it("requires either a delivery token or a nonempty legacy path", () => {
        const received = vi.fn();
        w.PaperlingAndroid = { acknowledgeOpen: received };
        acknowledgeOpen("");
        acknowledgeOpen("   ");
        acknowledgeOpen("handoff-id");
        acknowledgeOpen(null, "/cache/old.md");
        acknowledgeOpen("new-id", "/cache/old.md");
        expect(received.mock.calls).toEqual([["handoff-id", ""], ["", "/cache/old.md"], ["new-id", "/cache/old.md"]]);
    });
    it("only confirms a pending top-level close once and never lets a second request steal it", async () => {
        const native = vi.fn();
        expect(canFinishApp()).toBe(false);
        w.PaperlingAndroid = { finishApp: native };
        expect(canFinishApp()).toBe(true);
        const forget = vi.fn();
        const result = finishApp(() => true, forget);
        const token = native.mock.calls[0][0];
        expect(token).toMatch(/^[a-f0-9]{32}$/);
        const confirm = w.__paperlingConfirmFinish!;
        expect(confirm("unknown")).toBe(false);
        expect(await finishApp()).toBe(false);
        expect(native).toHaveBeenCalledOnce();
        expect(forget).not.toHaveBeenCalled();
        expect(confirm(token)).toBe(true);
        expect(forget).toHaveBeenCalledOnce();
        expect(confirm(token)).toBe(false);
        expect(forget).toHaveBeenCalledOnce();
        expect(w.__paperlingConfirmFinish).toBeUndefined();
        await expect(result).resolves.toBe(true);
    });
    it("leaves the editor open after a missing, failed or late close handshake", async () => {
        await expect(finishApp()).resolves.toBe(false);
        w.PaperlingAndroid = { finishApp: () => { throw new Error("busy"); } };
        await expect(finishApp()).resolves.toBe(false);
        expect(w.__paperlingConfirmFinish).toBeUndefined();
        vi.useFakeTimers();
        const native = vi.fn();
        w.PaperlingAndroid = { finishApp: native };
        const forget = vi.fn();
        const first = finishApp(() => true, forget);
        const old = w.__paperlingConfirmFinish!;
        await vi.advanceTimersByTimeAsync(5000);
        expect(await first).toBe(false);
        expect(w.__paperlingConfirmFinish).toBeUndefined();
        const second = finishApp();
        expect(old(native.mock.calls[0][0])).toBe(false);
        expect(w.__paperlingConfirmFinish!(native.mock.calls[0][0])).toBe(false);
        expect(forget).not.toHaveBeenCalled();
        expect(w.__paperlingConfirmFinish!(native.mock.calls[1][0])).toBe(true);
        await expect(second).resolves.toBe(true);
    });
    it("rejects an expired confirmation even when the resumed WebView has not run its timer", async () => {
        vi.useFakeTimers();
        const native = vi.fn();
        const forget = vi.fn();
        w.PaperlingAndroid = { finishApp: native };
        const pending = finishApp(() => true, forget);
        vi.setSystemTime(Date.now() + 5001);
        expect(w.__paperlingConfirmFinish!(native.mock.calls[0][0])).toBe(false);
        await expect(pending).resolves.toBe(false);
        expect(w.__paperlingConfirmFinish).toBeUndefined();
        expect(forget).not.toHaveBeenCalled();
    });
    it("checks the editor decision at handoff even when the token is valid", async () => {
        const native = vi.fn();
        w.PaperlingAndroid = { finishApp: native };
        let edited = false;
        const forget = vi.fn();
        const pending = finishApp(() => !edited, forget);
        edited = true;
        expect(w.__paperlingConfirmFinish!(native.mock.calls[0][0])).toBe(false);
        await expect(pending).resolves.toBe(false);
        expect(w.__paperlingConfirmFinish).toBeUndefined();
        const failed = finishApp(() => { throw new Error("editor gone"); }, forget);
        expect(w.__paperlingConfirmFinish!(native.mock.calls[1][0])).toBe(false);
        await expect(failed).resolves.toBe(false);
        expect(forget).not.toHaveBeenCalled();
    });
    it("installs the callback before native code runs and mirrors notes but skips HTML exports", async () => {
        const native = vi.fn((name: string, _text: string, _mime: string, id: string, mirror: boolean) => {
            w.__paperlingOnSaveResult!(true, mirror ? "/cache/open/1/" + name : null, name, id);
        });
        w.PaperlingAndroid = { saveToDownloads: native };
        await expect(saveToDownloads("a.html", "<p>hello</p>", "text/html", false))
            .resolves.toEqual({ ok: true, path: undefined, name: "a.html" });
        expect(native).toHaveBeenCalledWith("a.html", "<p>hello</p>", "text/html", expect.any(String), false);
        await expect(saveToDownloads("b.md", "# hello"))
            .resolves.toEqual({ ok: true, path: "/cache/open/1/b.md", name: "b.md" });
        expect(native).toHaveBeenCalledWith("b.md", "# hello", "text/markdown", expect.any(String), true);
        expect(w.__paperlingOnSaveResult).toBeUndefined();
    });
    it("does not report a Downloads save when native read-back failed", async () => {
        w.PaperlingAndroid = { saveToDownloads: (_name, _content, _mime, id) =>
            w.__paperlingOnSaveResult!(false, "source-unverified", null, id) };
        await expect(saveToDownloads("note.md", "text")).resolves.toMatchObject({
            ok: false, error: expect.stringContaining("could not confirm"),
        });
        expect(w.__paperlingOnSaveResult).toBeUndefined();
    });
    it("cleans up after a synchronous Java exception and permits retry", async () => {
        w.PaperlingAndroid = { saveToDownloads: () => { throw new Error("Java exception"); } };
        expect((await saveToDownloads("a.md", "draft")).ok).toBe(false);
        expect(w.__paperlingOnSaveResult).toBeUndefined();
        w.PaperlingAndroid.saveToDownloads = (_n, _c, _m, id) => w.__paperlingOnSaveResult!(false, "Disk full content://private", null, id);
        await expect(saveToDownloads("a.md", "draft")).resolves.toEqual({ ok: false, error: t("fileError.downloadsFailed") });
    });
    it("does not let a concurrent save steal the first callback", async () => {
        const native = vi.fn();
        w.PaperlingAndroid = { saveToDownloads: native };
        const first = saveToDownloads("a.md", "a");
        expect((await saveToDownloads("b.md", "b")).error).toContain("already in progress");
        w.__paperlingOnSaveResult!(true, "/cache/a.md", "a.md", native.mock.calls[0][3]);
        expect((await first).path).toBe("/cache/a.md");
    });
    it("cleans up an unresponsive bridge on timeout", async () => {
        vi.useFakeTimers();
        w.PaperlingAndroid = { saveToDownloads: () => {} };
        const result = saveToDownloads("a.md", "a");
        await vi.advanceTimersByTimeAsync(15000);
        expect((await result).error).toContain("timed out");
        expect(w.__paperlingOnSaveResult).toBeUndefined();
    });
    it("ignores late results after timeout instead of acknowledging another note's save", async () => {
        vi.useFakeTimers();
        const native = vi.fn();
        w.PaperlingAndroid = { saveToDownloads: native };
        const old = saveToDownloads("old.md", "old");
        await vi.advanceTimersByTimeAsync(15000);
        await old;
        const current = saveToDownloads("current.md", "new work");
        w.__paperlingOnSaveResult!(true, "/cache/old.md", "old.md", native.mock.calls[0][3]);
        expect((await saveToDownloads("third.md", "more work")).error).toContain("already in progress");
        w.__paperlingOnSaveResult!(true, "/cache/current.md", "current.md", native.mock.calls[1][3]);
        expect((await current).path).toBe("/cache/current.md");
    });
});

describe("Android source write-back bridge (#305, ANDR-02)", () => {
    it("identifies Android imported/Downloads cache working-copy paths", () => {
        expect(isAndroidCachePath("/data/user/0/com.paperling/cache/open/a1b2c3d4/tmp.md")).toBe(true);
        expect(isAndroidCachePath("C:\\cache\\open\\a1b2c3d4\\tmp.md")).toBe(true);
        expect(isAndroidCachePath("/data/user/0/com.paperling/files/notes/tmp.md")).toBe(false);
        expect(isAndroidCachePath("/data/user/0/com.paperling/cache/tmp.md")).toBe(false);
        expect(isAndroidCachePath("/data/user/0/com.paperling/notes/cache/open/ab/n.md")).toBe(false);
        expect(isAndroidCachePath("/data/user/0/com.paperling/notes/sub/cache/open/1234/n.md")).toBe(false);
        expect(isAndroidCachePath("/data/user/0/com.paperling/cache/open/ab/extra/n.md")).toBe(false);
        expect(isAndroidCachePath("/data/user/0/com.paperling/notes/../cache/open/ab/n.md")).toBe(true);
        expect(isAndroidCachePath("/mnt/expand/vol/user/10/com.paperling/cache/open/ab/n.md")).toBe(true);
    });

    it("sends only live mirrors to the importer and clears the list when the last tab closes", () => {
        const update = vi.fn();
        const mirror = "/data/user/0/com.paperling/cache/open/ab/first.md";
        const note = "/data/user/0/com.paperling/notes/cache/open/ab/other.md";
        updateOpenMirrors([mirror]); // Older or unavailable bridge.
        w.PaperlingAndroid = { updateOpenMirrors: update };
        updateOpenMirrors([mirror, note]);
        updateOpenMirrors([]);
        expect(update.mock.calls).toEqual([[JSON.stringify([mirror])], ["[]"]]);
    });

    it("returns not-available when syncToSource is absent and cleans up on Java throw", async () => {
        await expect(syncToSource("/cache/open/ab/a.md", "x")).resolves.toEqual({ ok: false, error: "not-available" });
        w.PaperlingAndroid = { syncToSource: () => { throw new Error("Java exception"); } };
        await expect(syncToSource("/cache/open/ab/a.md", "x")).resolves.toEqual({
            ok: false, readyMade: true, error: t("fileError.writeBackStartFailed"),
        });
        expect(w.__paperlingOnSyncResult).toBeUndefined();
    });

    it("passes the expected revision after the request ID for both text and byte writes", async () => {
        const plain = vi.fn();
        const encoded = vi.fn();
        w.PaperlingAndroid = { syncToSource: plain, syncBytesToSource: encoded };
        const regular = syncToSource("/cache/open/a/note.md", "hello", null, "initial");
        const bytes = syncToSource("/cache/open/b/note.md", "cé", [99, 233], "other");
        expect(plain).toHaveBeenCalledWith("/cache/open/a/note.md", "hello", expect.any(String), "initial");
        expect(encoded).toHaveBeenCalledWith("/cache/open/b/note.md", btoa("c\xe9"), expect.any(String), "other");
        expect(w.__paperlingOnSyncResult!(true, null, encoded.mock.calls[0][2])).toBe(true);
        expect(w.__paperlingOnSyncResult!(true, null, plain.mock.calls[0][2])).toBe(true);
        await expect(Promise.all([regular, bytes])).resolves.toEqual([{ ok: true }, { ok: true }]);
    });

    it("resolves concurrent out-of-order syncs by requestId and ignores stale replies", async () => {
        vi.useFakeTimers();
        const native = vi.fn();
        w.PaperlingAndroid = { syncToSource: native };
        const first = syncToSource("/cache/open/1/a.md", "first");
        const second = syncToSource("/cache/open/2/b.md", "second");
        const id1 = native.mock.calls[0][2];
        const id2 = native.mock.calls[1][2];

        // Unknown requestId is ignored; second can settle before first.
        expect(w.__paperlingOnSyncResult!(true, null, "stale-id")).toBe(false);
        expect(w.__paperlingOnSyncResult!(false, "Read-only document", id2)).toBe(true);
        await expect(second).resolves.toEqual({ ok: false, readyMade: true, error: t("fileError.sourceReadOnly") });
        expect(w.__paperlingOnSyncResult).toBeDefined();

        w.__paperlingOnSyncResult!(true, null, id1);
        await expect(first).resolves.toEqual({ ok: true });
        expect(w.__paperlingOnSyncResult).toBeUndefined();
    });
    it("requires a user decision after an unknown write outcome and suppresses private details", async () => {
        w.PaperlingAndroid = { syncToSource: (_path, _text, id) =>
            w.__paperlingOnSyncResult!(false, "provider exception content://private", id) };
        await expect(syncToSource("/cache/open/1/a.md", "x")).resolves.toEqual({
            ok: false, readyMade: true, error: t("fileError.writeBackFailed"),
        });
    });
    it("identifies a salvaged original and keeps the edited note open", async () => {
        w.PaperlingAndroid = { syncToSource: (_p, _c, id) =>
            w.__paperlingOnSyncResult!(false, "source-recovered:Recovered-42.md", id) };
        expect(await syncToSource("/cache/open/1/a.md", "x")).toMatchObject({
            ok: false, readyMade: true, error: expect.stringContaining("Recovered-42.md"),
        });
    });

    it("keeps a late provider recovery notice reachable after the waiter times out", async () => {
        vi.useFakeTimers();
        w.PaperlingAndroid = { syncToSource: () => {} };
        const res = syncToSource("/cache/open/1/a.md", "x");
        await vi.advanceTimersByTimeAsync(15_000);
        expect((await res).error).toContain("timed out");
        expect(w.__paperlingOnSyncResult).toBeUndefined();
        const receive = vi.fn();
        window.addEventListener("paperling:device-file-error", receive);
        try {
            w.__paperlingOnLateSyncFailure!("source-recovered:Recovered-late.md");
            expect(receive).toHaveBeenCalledWith(expect.objectContaining({
                detail: { message: expect.stringContaining("Recovered-late.md") },
            }));
            expect(w.__paperlingOnSyncResult).toBeUndefined();
        } finally {
            window.removeEventListener("paperling:device-file-error", receive);
        }
    });

    it("encodes and parses Android Downloads save sentinels without losing chosen filename", () => {
        const sentinel = makeDownloadsSentinel("notes-export.md");
        expect(parseDownloadsSentinel(sentinel)).toBe("notes-export.md");
        expect(parseDownloadsSentinel("C:/docs/plain.md")).toBeNull();
    });
});
