import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const one = { endpoint: "https://one.test/v1", model: "one" };
const two = { endpoint: "https://two.test/v1", model: "two" };

async function restart() {
    vi.resetModules();
    const settings = await import("./persistence");
    await settings.initAIKey();
    return settings;
}

let secret: string;
let fail: boolean;
beforeEach(() => {
    localStorage.clear();
    secret = "";
    fail = false;
    vi.mocked(invoke).mockReset().mockImplementation(async (command, args) => {
        if (command === "get_ai_key") return secret;
        if (fail) throw new Error("keychain unavailable");
        secret = (args as { key: string }).key;
    });
});
afterEach(() => { localStorage.clear(); });

describe("provider-bound credentials (AI-22)", () => {
    it("writes the endpoint inside the native secret and never reuses it on another host", async () => {
        const settings = await restart();
        settings.setAIConfig({ ...one, apiKey: "key-one" }, true);
        await vi.waitFor(() => expect(secret).toContain("key-one"));
        expect(JSON.parse(secret)).toMatchObject({ endpoint: one.endpoint, key: "key-one" });
        expect(JSON.stringify(localStorage)).not.toContain("key-one");
        settings.setAIConfig(two);
        const reloaded = await restart();
        expect(reloaded.getAIConfig().apiKey).toBe("");
        reloaded.setAIConfig(one);
        expect(reloaded.getAIConfig().apiKey).toBe("key-one");
    });

    it("binds the secret to an exact normalized route and version, including after restart", async () => {
        const settings = await restart();
        const owner = "https://one.test/tenant-a/v1?api-version=2025-01-01";
        settings.setAIConfig({ ...one, endpoint: owner, apiKey: "key-one" }, true);
        await vi.waitFor(() => expect(secret).toContain("key-one"));
        for (const endpoint of [
            "https://one.test/tenant-b/v1?api-version=2025-01-01",
            "https://one.test/Tenant-a/v1?api-version=2025-01-01",
            "https://one.test/tenant-a/v1/?api-version=2025-01-01",
            "https://one.test/tenant-a/v1?api-version=2025-02-01",
            "https://one.test/tenant-a/v1",
        ]) {
            settings.setAIConfig({ ...one, endpoint });
            expect(settings.getAIConfig().apiKey).toBe("");
        }
        const reloaded = await restart();
        expect(reloaded.getAIConfig().apiKey).toBe("");
        reloaded.setAIConfig({ ...one, endpoint: "https://ONE.test:443/tenant-a/v1?api-version=2025-01-01" });
        expect(reloaded.getAIConfig().apiKey).toBe("key-one");
    });

    it.each(["", "key-two"])("rejects the old key after an unsuccessful deletion or rotation (%s)", async (replacement) => {
        const settings = await restart();
        settings.setAIConfig({ ...one, apiKey: "key-one" }, true);
        await vi.waitFor(() => expect(secret).toContain("key-one"));
        fail = true;
        settings.setAIConfig({ ...two, apiKey: replacement }, true);
        await vi.waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "set_ai_key")).toHaveLength(2));
        expect(settings.getAIConfig().apiKey).toBe(replacement);
        const reloaded = await restart();
        expect(reloaded.getAIConfig().apiKey).toBe("");
        reloaded.setAIConfig(one);
        expect(reloaded.getAIConfig().apiKey).toBe("");
    });

    it("moves a legacy plaintext key into inactive storage until the exact URL is approved", async () => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        localStorage.setItem("paperling:aiApiKey", JSON.stringify("legacy"));
        const settings = await restart();
        expect(settings.getAIConfig().apiKey).toBe("");
        expect(localStorage.getItem("paperling:aiApiKey")).toBeNull();
        expect(JSON.parse(secret)).toMatchObject({ endpoint: one.endpoint, key: "legacy", pending: true });
        const reloaded = await restart();
        expect(reloaded.getAIConfig().apiKey).toBe("");
        reloaded.setAIConfig({ ...one, endpoint: "https://one.test/v2" });
        reloaded.confirmAIKey(one.endpoint);
        reloaded.confirmAIKey("https://one.test/v2");
        expect(reloaded.getAIConfig().apiKey).toBe("");
        reloaded.setAIConfig(one);
        expect(reloaded.hasPendingAIKey(one.endpoint)).toBe(true);
        expect(reloaded.getAIConfig().apiKey).toBe("");
        reloaded.confirmAIKey(one.endpoint);
        await vi.waitFor(() => expect(JSON.parse(secret).pending).toBeUndefined());
        expect((await restart()).getAIConfig().apiKey).toBe("legacy");
    });

    it.each([true, false])("retries plaintext removal after a matching secure write (pending %s)", async (pending) => {
        const revision = "paperling-key-v3:interrupted";
        secret = JSON.stringify({ revision, endpoint: one.endpoint, key: "legacy", pending: pending || undefined });
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        localStorage.setItem("paperling:aiKeyOrigin", JSON.stringify(revision));
        localStorage.setItem("paperling:aiApiKey", JSON.stringify("legacy"));
        const settings = await restart();
        expect(localStorage.getItem("paperling:aiApiKey")).toBeNull();
        expect(settings.getAIConfig().apiKey).toBe(pending ? "" : "legacy");
        expect(settings.hasPendingAIKey(one.endpoint)).toBe(pending);
        expect(invoke).toHaveBeenCalledTimes(1);
    });

    it.each([
        { revision: "paperling-key-v3:stale", key: "legacy", endpoint: one.endpoint },
        { revision: "paperling-key-v3:current", key: "different", endpoint: one.endpoint },
        { revision: "paperling-key-v3:current", key: "legacy", endpoint: "invalid" },
    ])("does not delete an unverified legacy key after restart", async (record) => {
        secret = JSON.stringify(record);
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        localStorage.setItem("paperling:aiKeyOrigin", JSON.stringify("paperling-key-v3:current"));
        localStorage.setItem("paperling:aiApiKey", JSON.stringify("legacy"));
        await restart();
        expect(localStorage.getItem("paperling:aiApiKey")).toBe(JSON.stringify("legacy"));
    });

    it.each([
        ["https://one.test", "paperling-key-v2:old", true],
        ["https://two.test", "paperling-key-v2:old", false],
        ["https://one.test", "paperling-key-v2:stale", false],
    ] as const)("requires a matching revision, origin and consent for a v2 key (%s, %s)", async (origin, revision, mayConfirm) => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        localStorage.setItem("paperling:aiKeyOrigin", JSON.stringify("paperling-key-v2:old"));
        secret = JSON.stringify({ origin, revision, key: "legacy" });
        const settings = await restart();
        expect(settings.getAIConfig().apiKey).toBe("");
        expect(settings.hasPendingAIKey(one.endpoint)).toBe(mayConfirm);
        settings.confirmAIKey(one.endpoint);
        expect(settings.getAIConfig().apiKey).toBe(mayConfirm ? "legacy" : "");
        if (mayConfirm) await vi.waitFor(() => expect(JSON.parse(secret).pending).toBeUndefined());
    });

    it.each(["plaintext", "native", "origin", "v2"])("retries a failed %s migration only for its original owner (AI-39)", async (source) => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        if (source === "plaintext") localStorage.setItem("paperling:aiApiKey", JSON.stringify("legacy-secret"));
        else secret = "legacy-secret";
        if (source === "origin") localStorage.setItem("paperling:aiKeyOrigin", JSON.stringify("https://one.test"));
        if (source === "v2") {
            localStorage.setItem("paperling:aiKeyOrigin", JSON.stringify("paperling-key-v2:prior"));
            secret = JSON.stringify({ revision: "paperling-key-v2:prior", origin: "https://one.test", key: "legacy-secret" });
        }
        fail = true;
        const first = await restart();
        expect(first.getAIConfig().apiKey).toBe("");
        const checkpoint = localStorage.getItem("paperling:aiKeyOrigin");
        expect(checkpoint).toContain("migrating:");
        expect(checkpoint).not.toContain("legacy-secret");
        first.setAIConfig(two);
        expect(localStorage.getItem("paperling:aiKeyOrigin")).toBe(checkpoint);
        fail = false;
        const next = await restart();
        expect(next.hasPendingAIKey(two.endpoint)).toBe(false);
        expect(next.getAIConfig().apiKey).toBe("");
        expect(JSON.parse(secret)).toMatchObject({ pending: true, endpoint: one.endpoint, key: "legacy-secret" });
        expect(localStorage.getItem("paperling:aiApiKey")).toBeNull();
        next.setAIConfig(one);
        expect(next.hasPendingAIKey(one.endpoint)).toBe(true);
        expect(next.getAIConfig().apiKey).toBe("");
    });

    it("requires a verified native copy before removing plaintext, then finishes an interrupted migration on restart", async () => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        localStorage.setItem("paperling:aiApiKey", JSON.stringify("legacy"));
        vi.mocked(invoke).mockResolvedValueOnce("").mockImplementationOnce(async (_name, args) => {
            secret = (args as { key: string }).key;
        }).mockRejectedValueOnce(new Error("locked before verification"));
        const first = await restart();
        expect(first.getAIConfig().apiKey).toBe("");
        expect(localStorage.getItem("paperling:aiKeyOrigin")).toContain("migrating:");
        expect(localStorage.getItem("paperling:aiApiKey")).toBe(JSON.stringify("legacy"));
        vi.mocked(invoke).mockClear();
        const next = await restart();
        expect(invoke).toHaveBeenCalledOnce();
        expect(invoke).toHaveBeenCalledWith("get_ai_key");
        expect(localStorage.getItem("paperling:aiApiKey")).toBeNull();
        expect(next.hasPendingAIKey(one.endpoint)).toBe(true);
        expect(next.getAIConfig().apiKey).toBe("");
    });

    it("does not abandon the original marker when a migration checkpoint cannot be stored", async () => {
        secret = "legacy";
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        const origin = JSON.stringify("https://one.test");
        localStorage.setItem("paperling:aiKeyOrigin", origin);
        const failWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
        try {
            await restart();
            expect(localStorage.getItem("paperling:aiKeyOrigin")).toBe(origin);
            expect(secret).toBe("legacy");
        } finally { failWrite.mockRestore(); }
        expect((await restart()).hasPendingAIKey(one.endpoint)).toBe(true);
    });

    it("a failed confirmation leaves an inactive key, while a deliberate clear cancels pending migration", async () => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        secret = "legacy";
        fail = true;
        const first = await restart();
        fail = false;
        await first.initAIKey();
        expect(first.hasPendingAIKey(one.endpoint)).toBe(true);
        fail = true;
        first.confirmAIKey(one.endpoint);
        await vi.waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "set_ai_key")).toHaveLength(3));
        const again = await restart();
        expect(again.getAIConfig().apiKey).toBe("");
        expect(again.hasPendingAIKey(one.endpoint)).toBe(true);
        await expect(again.clearAIKey()).rejects.toThrow();
        fail = false;
        const end = await restart();
        expect(end.getAIConfig().apiKey).toBe("");
        expect(end.hasPendingAIKey(one.endpoint)).toBe(false);
    });

    it("cannot re-publish a migration checkpoint over a clear issued while the keychain is busy", async () => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        localStorage.setItem("paperling:aiApiKey", JSON.stringify("legacy"));
        let finish!: () => void;
        vi.mocked(invoke).mockResolvedValueOnce("").mockImplementationOnce((_command, args) => new Promise<void>((resolve) => {
            finish = () => { secret = (args as { key: string }).key; resolve(); };
        }));
        vi.resetModules();
        const settings = await import("./persistence");
        const migrating = settings.initAIKey();
        await vi.waitFor(() => expect(finish).toBeDefined());
        const clearing = settings.clearAIKey();
        finish();
        await Promise.all([migrating, clearing]);
        expect(secret).toBe("");
        expect(localStorage.getItem("paperling:aiApiKey")).toBeNull();
        expect(settings.hasPendingAIKey(one.endpoint)).toBe(false);
        expect((await restart()).hasPendingAIKey(one.endpoint)).toBe(false);
    });

    it("a failed clear supersedes the retry marker even when the old native key is still present", async () => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        secret = "legacy";
        fail = true;
        const first = await restart();
        await expect(first.clearAIKey()).rejects.toThrow();
        expect(localStorage.getItem("paperling:aiKeyOrigin")).not.toContain("migrating:");
        fail = false;
        const next = await restart();
        expect(next.hasPendingAIKey(one.endpoint)).toBe(false);
        expect(next.getAIConfig().apiKey).toBe("");
        expect(secret).toBe("legacy");
    });

    it("never assigns an unread legacy secret to the next entered address", async () => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        secret = "old-key";
        vi.resetModules();
        const settings = await import("./persistence");
        const next = { ...one, endpoint: "https://one.test/v2" };
        settings.setAIConfig(next);
        const reloaded = await restart();
        expect(reloaded.hasPendingAIKey(next.endpoint)).toBe(false);
        expect(reloaded.getAIConfig().apiKey).toBe("");
        expect(secret).toBe("old-key");
    });

    it("retries a locked keychain without sending a stale plaintext fallback", async () => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        localStorage.setItem("paperling:aiApiKey", JSON.stringify("stale"));
        secret = "current";
        vi.mocked(invoke).mockRejectedValueOnce(new Error("locked"));
        const settings = await restart();
        expect(settings.getAIConfig().apiKey).toBe("");
        await settings.initAIKey();
        expect(settings.getAIConfig().apiKey).toBe("");
        settings.confirmAIKey(one.endpoint);
        expect(settings.getAIConfig().apiKey).toBe("current");
        expect(localStorage.getItem("paperling:aiApiKey")).toBeNull();
        await vi.waitFor(() => expect(JSON.parse(secret).pending).toBeUndefined());
    });

    it.each([1, 2])("recovers without rebinding after a transient failure reading credential marker %s", async (at) => {
        const marker = "paperling:aiKeyOrigin";
        const revision = "paperling-key-v3:verified";
        secret = JSON.stringify({ endpoint: one.endpoint, revision, key: "approved" });
        localStorage.setItem(marker, JSON.stringify(revision));
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        const read = Storage.prototype.getItem;
        let reads = 0;
        const blocked = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
            if (key === marker && ++reads === at) throw new Error("temporary storage failure");
            return read.call(this, key);
        });
        try {
            const settings = await restart();
            expect(settings.getAIConfig().apiKey).toBe("");
            expect(invoke).toHaveBeenCalledTimes(at - 1);
            await settings.initAIKey();
            expect(settings.getAIConfig().apiKey).toBe("approved");
            expect(invoke).toHaveBeenCalledTimes(at);
            expect(invoke).not.toHaveBeenCalledWith("set_ai_key", expect.anything());
            expect(localStorage.getItem(marker)).toBe(JSON.stringify(revision));
        } finally { blocked.mockRestore(); }
    });

    it("does not interpret a versioned record as a raw key after profile reset", async () => {
        secret = JSON.stringify({ origin: "https://one.test", revision: "paperling-key-v2:unknown", key: "old" });
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(two.endpoint));
        expect((await restart()).getAIConfig().apiKey).toBe("");
    });

    it("does not use an unrelated address as the owner after marker corruption", async () => {
        secret = "old-key";
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(two.endpoint));
        localStorage.setItem("paperling:aiKeyOrigin", "{broken");
        expect((await restart()).getAIConfig().apiKey).toBe("");
        expect(secret).toBe("old-key");
    });

    it("lets the user retry failed deletion without reattaching the stale key", async () => {
        const settings = await restart();
        settings.setAIConfig({ ...one, apiKey: "key-one" }, true);
        await vi.waitFor(() => expect(secret).toContain("key-one"));
        fail = true;
        await expect(settings.clearAIKey()).rejects.toThrow();
        const reloaded = await restart();
        expect(reloaded.getAIConfig().apiKey).toBe("");
        fail = false;
        await reloaded.clearAIKey();
        expect(secret).toBe("");
    });

    it("keeps a late keychain read from undoing a newly entered key", async () => {
        vi.resetModules();
        const settings = await import("./persistence");
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify(one.endpoint));
        let answer!: (key: string) => void;
        vi.mocked(invoke).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
        const pending = settings.initAIKey();
        await vi.waitFor(() => expect(answer).toBeDefined());
        settings.setAIConfig({ ...two, apiKey: "fresh" }, true);
        answer("stale");
        await pending;
        expect(settings.getAIConfig().apiKey).toBe("fresh");
        await vi.waitFor(() => expect(secret).toContain("fresh"));
    });
});
