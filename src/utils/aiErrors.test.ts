import { describe, expect, it } from "vitest";
import { AISetupError, aiStatusError, aiTransportError } from "./aiErrors";
import type { AIConfig } from "./aiConfig";
import { t, tEn } from "../i18n";

const openai: AIConfig = { endpoint: "https://api.openai.com/v1/chat/completions", model: "gpt-x", apiKey: "k" };
const ollama: AIConfig = { endpoint: "http://localhost:11434/v1/chat/completions", model: "llama3.2", apiKey: "" };
const status = (code: number, body: string, cfg = openai) => aiStatusError(code, body, cfg, "");
const unreachable = new Error("Could not reach the AI endpoint: error sending request for url (http://x/)");

describe("aiStatusError (AI-16)", () => {
    it("sends a wrong key to Settings, also when Gemini calls it a 400", () => {
        for (const error of [status(401, ""), status(400, "API key not valid. Please pass a valid API key.")]) {
            expect(error).toBeInstanceOf(AISetupError);
            expect(error.message).toBe(t("aiError.key"));
        }
        expect(tEn("aiError.key")).toMatch(/rejected your API key.*check the service address.*before entering/i);
    });

    it("does not ask for a new key on a generic refusal or keyless service", () => {
        for (const code of [401, 403]) {
            expect(status(code, "Access denied", ollama).message).toBe(t("aiError.refused", { status: code }));
        }
        expect(status(403, "Access denied").message).toBe(t("aiError.refused", { status: 403 }));
        expect(status(403, "Invalid API key").message).toBe(t("aiError.key"));
    });

    it("tells a missing model apart from a wrong address", () => {
        const missing = '{"error":{"message":"model \\"llama3.2\\" not found, try pulling it first"}}';
        expect(status(404, missing, ollama).message).toContain("ollama pull llama3.2");
        expect(status(404, '{"error":{"message":"The model `gpt-x` does not exist"}}').message).toMatch(/doesn't have the model "gpt-x"/);
        expect(status(404, "<html>nginx</html>").message).toMatch(/Check the address/);
    });

    it("does not blame the settings for a limit or an outage", () => {
        expect(status(429, "")).not.toBeInstanceOf(AISetupError);
        expect(status(503, "")).not.toBeInstanceOf(AISetupError);
    });
});

describe("aiTransportError (AI-16)", () => {
    const message = (cfg: AIConfig) => (aiTransportError(unreachable, cfg, 120) as Error).message;

    it("names the local program that has to be started", () => {
        expect(message(ollama)).toBe("Ollama isn't answering. Start it on this computer, then try again.");
        expect(message({ ...ollama, endpoint: "http://127.0.0.1:9999/v1" })).toMatch(/^127\.0\.0\.1:9999 isn't answering/);
    });

    it("names the host of a service it could not reach", () => {
        expect(message(openai)).toMatch(/Couldn't reach api\.openai\.com/);
    });

    it("passes on what is not a connection problem", () => {
        const quota = new Error("quota exceeded");
        expect(aiTransportError(quota, openai, 120)).toBe(quota);
        const abort = new DOMException("x", "AbortError");
        expect(aiTransportError(abort, openai, 120)).toBe(abort);
    });
});
