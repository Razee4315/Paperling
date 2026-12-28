import { describe, it, expect, vi } from "vitest";
import { isValidEndpoint, endpointLeaksKey, runAIAction, type AIConfig } from "./aiAssist";
import { aiFetch } from "./aiTransport";
import { t } from "../i18n";

vi.mock("./aiTransport", () => ({ aiFetch: vi.fn() }));
const mockAiFetch = vi.mocked(aiFetch);

const cfg = (over: Partial<AIConfig> = {}): AIConfig => ({
    endpoint: "https://api.test/v1/chat/completions",
    model: "test-model",
    apiKey: "k",
    ...over,
});

/** Shorthand for a transport response the Rust command would deliver. */
const respond = (status: number, body: unknown) =>
    mockAiFetch.mockImplementation(async (_endpoint, _key, _body, opts) => {
        opts.onStatus?.(status);
        return { status, body: typeof body === "string" ? body : JSON.stringify(body) };
    });

describe("isValidEndpoint", () => {
    it("accepts http and https", () => {
        expect(isValidEndpoint("http://localhost:11434/v1/chat/completions")).toBe(true);
        expect(isValidEndpoint("https://api.openai.com/v1/chat/completions")).toBe(true);
        expect(isValidEndpoint("https://example.test/v1?api-version=2025-01-01")).toBe(true);
        expect(isValidEndpoint("https://example.test/v1?api-version=2025-01-01-preview")).toBe(true);
        expect(isValidEndpoint("https://example.test/v1?api-version=v1beta")).toBe(true);
    });

    it("rejects credentials embedded in ordinary settings", () => {
        expect(isValidEndpoint("https://user:secret@example.test/v1")).toBe(false);
        expect(isValidEndpoint("https://example.test/v1?API_KEY=secret")).toBe(false);
        expect(isValidEndpoint("https://example.test/v1?access-token=secret")).toBe(false);
        expect(isValidEndpoint("https://example.test/v1?x-api-key=secret")).toBe(false);
        expect(isValidEndpoint("https://example.test/v1?api-version=1&x-api-key=secret")).toBe(false);
        expect(isValidEndpoint("https://example.test/v1?api-version=1&api-version=2")).toBe(false);
        expect(isValidEndpoint("https://example.test/v1?api-version=secret")).toBe(false);
        expect(isValidEndpoint("https://example.test/v1#secret")).toBe(false);
    });
    it("rejects other schemes and garbage", () => {
        expect(isValidEndpoint("ftp://x")).toBe(false);
        expect(isValidEndpoint("not a url")).toBe(false);
        expect(isValidEndpoint("")).toBe(false);
    });
});

describe("endpointLeaksKey", () => {
    it("is false whenever there is no key to leak", () => {
        // Keyless plain-http LAN servers stay allowed on purpose (issue #91).
        expect(endpointLeaksKey("http://192.168.1.50:11434/v1", "")).toBe(false);
        expect(endpointLeaksKey("http://192.168.1.50:11434/v1", undefined)).toBe(false);
        expect(endpointLeaksKey("http://192.168.1.50:11434/v1", null)).toBe(false);
    });

    it("is false for https regardless of host", () => {
        expect(endpointLeaksKey("https://api.openai.com/v1", "sk-abc")).toBe(false);
        expect(endpointLeaksKey("https://192.168.1.50/v1", "sk-abc")).toBe(false);
    });

    it("is false for plain http to loopback", () => {
        expect(endpointLeaksKey("http://localhost:1234/v1", "sk-abc")).toBe(false);
        expect(endpointLeaksKey("http://127.0.0.1:11434/v1", "sk-abc")).toBe(false);
        expect(endpointLeaksKey("http://127.1.2.3:11434/v1", "sk-abc")).toBe(false);
        expect(endpointLeaksKey("http://[::1]:11434/v1", "sk-abc")).toBe(false);
        expect(endpointLeaksKey("http://ollama.localhost:11434/v1", "sk-abc")).toBe(false);
    });

    it("is true for plain http to anything off the box", () => {
        expect(endpointLeaksKey("http://192.168.1.50:11434/v1", "sk-abc")).toBe(true);
        expect(endpointLeaksKey("http://api.openai.com/v1", "sk-abc")).toBe(true);
        expect(endpointLeaksKey("http://10.0.0.7/v1", "sk-abc")).toBe(true);
        expect(endpointLeaksKey("http://0.0.0.0:11434/v1", "sk-abc")).toBe(true);
        // A hostname merely starting with "localhost" is a different host.
        expect(endpointLeaksKey("http://localhost.evil.com/v1", "sk-abc")).toBe(true);
    });
});

describe("runAIAction config guards", () => {
    it("never sends or proposes replacing embedded images in a selection", async () => {
        for (const text of ['<img src="data:image/png;base64,AAAA \nBBBB">', "![logo](data:image/png;base64,AAAA)"]) {
            await expect(runAIAction("rewrite", text, cfg())).rejects.toThrow(/embedded image/i);
            await expect(runAIAction("explain", text, cfg())).rejects.toThrow(/embedded image/i);
        }
        expect(mockAiFetch).not.toHaveBeenCalled();
    });
    it("throws when endpoint missing", async () => {
        await expect(runAIAction("rewrite", "hi", cfg({ endpoint: "" }))).rejects.toThrow(/isn't set up yet/i);
    });
    it("throws for an invalid endpoint URL", async () => {
        await expect(runAIAction("rewrite", "hi", cfg({ endpoint: "nope" }))).rejects.toThrow(/isn't a valid link/i);
    });
    it("throws when model missing", async () => {
        await expect(runAIAction("rewrite", "hi", cfg({ model: "" }))).rejects.toThrow(/no ai model is chosen/i);
    });
    it("refuses to send a key over plain http to a remote host", async () => {
        const insecure = cfg({ endpoint: "http://192.168.1.50:11434/v1", apiKey: "sk-abc" });
        await expect(runAIAction("rewrite", "hi", insecure)).rejects.toThrow(/unencrypted/i);
        // Nothing may reach the transport: the key must not leave the app.
        expect(mockAiFetch).not.toHaveBeenCalled();
    });
    it("allows the same remote host over plain http when there is no key", async () => {
        respond(200, { choices: [{ message: { content: "ok" } }] });
        const keyless = cfg({ endpoint: "http://192.168.1.50:11434/v1", apiKey: "" });
        await expect(runAIAction("rewrite", "hi", keyless)).resolves.toBe("ok");
    });
});

describe("runAIAction request handling", () => {
    it("never returns a truncated rewrite when a nonstream response explicitly lacks a finish reason", async () => {
        respond(200, { choices: [{ message: { content: "partial" }, finish_reason: null }] });
        await expect(runAIAction("rewrite", "old text", cfg())).rejects.toThrow(/connection dropped/i);
    });
    it("streams editor actions with a header-only budget and cancellation", async () => {
        const ctrl = new AbortController();
        const tokens = vi.fn();
        mockAiFetch.mockImplementation(async (_endpoint, _key, body, opts) => {
            expect(JSON.parse(body).stream).toBe(true);
            expect(opts.connectTimeoutMs).toBe(120_000);
            expect(opts.totalTimeoutMs).toBeUndefined();
            expect(opts.signal).toBe(ctrl.signal);
            opts.onStatus?.(200);
            opts.onChunk?.('data: {"choices":[{"delta":{"content":"Slow reply"}}]}\n');
            opts.onChunk?.("data: [DONE]\n");
            return { status: 200, body: "" };
        });
        expect(await runAIAction("expand", "x", cfg(), ctrl.signal, tokens)).toBe("Slow reply");
        expect(tokens).toHaveBeenCalledWith("Slow reply");
    });
    it("preserves Markdown indentation and hard line breaks on success", async () => {
        respond(200, { choices: [{ message: { content: "    hello  \n" } }] });
        await expect(runAIAction("rewrite", "x", cfg())).resolves.toBe("    hello  \n");
    });

    it("supports the Ollama native shape", async () => {
        respond(200, { message: { content: "ollama out" } });
        await expect(runAIAction("continue", "x", cfg())).resolves.toBe("ollama out");
    });

    it("maps a 401 to an actionable message", async () => {
        respond(401, "unauthorized");
        await expect(runAIAction("rewrite", "x", cfg())).rejects.toThrow(t("aiError.key"));
    });

    it("throws on an empty response", async () => {
        respond(200, { choices: [{ message: { content: "" } }] });
        await expect(runAIAction("rewrite", "x", cfg())).rejects.toThrow(/empty reply/i);
    });

    it("rejects a runaway response rather than inserting a partial replacement", async () => {
        respond(200, { choices: [{ message: { content: "a".repeat(300_000) } }] });
        await expect(runAIAction("expand", "x", cfg())).rejects.toThrow(/too long/i);
    });

    it("maps a transport timeout to the shared header budget", async () => {
        mockAiFetch.mockRejectedValue(new Error("timed out"));
        await expect(runAIAction("rewrite", "x", cfg())).rejects.toThrow("The AI service didn't answer within 120 seconds.");
    });

    it("lets a user abort propagate as AbortError", async () => {
        mockAiFetch.mockRejectedValue(new DOMException("The operation was aborted.", "AbortError"));
        await expect(runAIAction("rewrite", "x", cfg())).rejects.toMatchObject({ name: "AbortError" });
    });

    it("supports explain and custom translate target language", async () => {
        mockAiFetch.mockImplementation(async (_endpoint, _key, body, opts) => {
            const parsed = JSON.parse(body);
            opts.onStatus?.(200);
            return {
                status: 200,
                body: JSON.stringify({ choices: [{ message: { content: parsed.messages[0].content } }] }),
            };
        });
        expect(await runAIAction("explain", "foo", cfg())).toContain("Explain the user's text");
        expect(await runAIAction("translate", "foo", cfg())).toContain("to English");
        expect(await runAIAction("translate", "foo", cfg(), undefined, undefined, "Español")).toContain("to Español");
    });
});
