import { describe, it, expect, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { aiFetch } from "./aiTransport";

vi.mock("@tauri-apps/api/core", () => {
    // Minimal stand-in for the Tauri Channel: aiFetch assigns `onmessage`, and
    // the invoke mock below fires it to simulate the Rust side's events.
    class Channel {
        onmessage: (event: unknown) => void = () => {};
    }
    return { Channel, invoke: vi.fn() };
});
const mockInvoke = vi.mocked(invoke);

interface EventChannel {
    onmessage: (event: unknown) => void;
}
const channelOf = (args: unknown) => (args as { channel: EventChannel }).channel;

describe("aiFetch", () => {
    it("accumulates chunk/status/done events into the response", async () => {
        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd !== "ai_request") return;
            const ch = channelOf(args);
            ch.onmessage({ type: "status", status: 200 });
            ch.onmessage({ type: "chunk", data: "hel" });
            ch.onmessage({ type: "chunk", data: "lo\n" });
            ch.onmessage({ type: "done" });
        });

        const statuses: number[] = [];
        const chunks: string[] = [];
        const res = await aiFetch("https://api.test/v1", "key", "{}", {
            connectTimeoutMs: 1000,
            onStatus: (s) => statuses.push(s),
            onChunk: (t) => chunks.push(t),
        });

        expect(res).toEqual({ status: 200, body: "hello\n" });
        expect(statuses).toEqual([200]);
        expect(chunks).toEqual(["hel", "lo\n"]);
    });

    it("converts a plain-string rejection into an Error", async () => {
        mockInvoke.mockRejectedValue("Could not reach the AI endpoint: connection refused");
        const p = aiFetch("https://api.test/v1", "", "{}", { connectTimeoutMs: 1000 });
        await expect(p).rejects.toBeInstanceOf(Error);
        await expect(p).rejects.toThrow("Could not reach the AI endpoint: connection refused");
    });

    it('converts a "cancelled" rejection into an AbortError', async () => {
        mockInvoke.mockRejectedValue("cancelled");
        await expect(
            aiFetch("https://api.test/v1", "", "{}", { connectTimeoutMs: 1000 })
        ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("short-circuits with AbortError when the signal is already aborted", async () => {
        const ctrl = new AbortController();
        ctrl.abort();
        await expect(
            aiFetch("https://api.test/v1", "", "{}", { signal: ctrl.signal, connectTimeoutMs: 1000 })
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(mockInvoke).not.toHaveBeenCalled();
    });

    it("invokes ai_cancel when the signal aborts mid-flight", async () => {
        let rejectRequest!: (reason: unknown) => void;
        mockInvoke.mockImplementation((cmd) => {
            if (cmd === "ai_request") {
                return new Promise((_resolve, reject) => {
                    rejectRequest = reject;
                });
            }
            return Promise.resolve(undefined);
        });

        const ctrl = new AbortController();
        const p = aiFetch("https://api.test/v1", "", "{}", {
            signal: ctrl.signal,
            connectTimeoutMs: 1000,
        });
        const requestId = (mockInvoke.mock.calls[0][1] as { id: number }).id;
        expect(Number.isInteger(requestId)).toBe(true);
        expect(requestId).toBeGreaterThanOrEqual(0);
        expect(requestId).toBeLessThan(2 ** 32);

        ctrl.abort();
        expect(mockInvoke).toHaveBeenCalledWith("ai_cancel", { id: requestId });

        // The Rust side rejects the original command with "cancelled".
        rejectRequest("cancelled");
        await expect(p).rejects.toMatchObject({ name: "AbortError" });
    });

    it("fails with the error a chunk handler threw, and stops the request (AI-15)", async () => {
        // Tauri catches what a channel handler throws and reports it as
        // uncaught, so the error never reaches the caller by itself.
        let rejectRequest!: (reason: unknown) => void;
        const deliver = (args: unknown, event: unknown) => {
            try { channelOf(args).onmessage(event); } catch { /* as Channel does */ }
        };
        mockInvoke.mockImplementation((cmd, args) => {
            if (cmd === "ai_cancel") {
                rejectRequest("cancelled");
                return Promise.resolve(undefined);
            }
            queueMicrotask(() => {
                deliver(args, { type: "status", status: 200 });
                deliver(args, { type: "chunk", data: "one\n" });
                deliver(args, { type: "chunk", data: "two\n" });
            });
            return new Promise((_resolve, reject) => { rejectRequest = reject; });
        });
        const onChunk = vi.fn(() => { throw new Error("quota exceeded"); });

        await expect(
            aiFetch("https://api.test/v1", "", "{}", { connectTimeoutMs: 1000, onChunk })
        ).rejects.toThrow(/^quota exceeded$/);
        expect(onChunk).toHaveBeenCalledTimes(1);
    });

    it("fails with the handler's error even when the response had already finished (AI-15)", async () => {
        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd !== "ai_request") return;
            for (const event of [{ type: "chunk", data: "x\n" }, { type: "done" }]) {
                try { channelOf(args).onmessage(event); } catch { /* as Channel does */ }
            }
        });
        await expect(
            aiFetch("https://api.test/v1", "", "{}", {
                connectTimeoutMs: 1000,
                onChunk: () => { throw new Error("quota exceeded"); },
            })
        ).rejects.toThrow(/^quota exceeded$/);
    });

    it("rejects partial replies when the command finishes without Done", async () => {
        vi.useFakeTimers();
        try {
            mockInvoke.mockImplementation(async (cmd, args) => {
                if (cmd !== "ai_request") return;
                channelOf(args).onmessage({ type: "status", status: 200 });
                channelOf(args).onmessage({ type: "chunk", data: "partial" });
            });
            const check = expect(aiFetch("https://api.test/v1", "", "{}", { connectTimeoutMs: 1000 }))
                .rejects.toThrow(/response stream failed/);
            await vi.advanceTimersByTimeAsync(5001);
            await check;
        } finally { vi.useRealTimers(); }
    });

    it("settles a cancellation even if native work hangs, ignoring late chunks", async () => {
        let channel!: EventChannel;
        mockInvoke.mockImplementation((cmd, args) => {
            if (cmd === "ai_cancel") return Promise.resolve(undefined);
            channel = channelOf(args);
            return new Promise(() => {});
        });
        const ctrl = new AbortController();
        const onChunk = vi.fn();
        const request = aiFetch("https://api.test/v1", "", "{}", {
            signal: ctrl.signal, connectTimeoutMs: 1000, onChunk,
        });
        ctrl.abort();
        await expect(request).rejects.toMatchObject({ name: "AbortError" });
        channel.onmessage({ type: "chunk", data: "late" });
        expect(onChunk).not.toHaveBeenCalled();
    });
});
