import { t } from "../i18n";
import { isLoopbackHost, type AIConfig } from "./aiConfig";
import { matchProvider } from "./aiProviders";

/**
 * Why an AI request failed, in words that say what to do next. AI-16.
 *
 * The first week with the AI panel is mostly these: a key pasted wrong, Ollama
 * not started, a model that was never downloaded, no internet. The panel showed
 * the transport's English ("Could not reach the AI endpoint: error sending
 * request for url ...") for all of them.
 */

/** A failure that is fixed in Settings → AI, so the panel can offer the way there. */
export class AISetupError extends Error {}

const hostOf = (endpoint: string): string => {
    try { return new URL(endpoint).host; } catch { return endpoint; }
};

/** The error for a reply with an error status. `body` picks between causes that
 *  share one: a missing model is a 404 like a wrong address, and Gemini answers
 *  a bad key with 400. `detail` is the provider's own sentence, shown below. */
export function aiStatusError(status: number, body: string, cfg: AIConfig, detail: string): Error {
    const { message, setup } = describeStatus(status, body, cfg);
    const text = detail ? `${message}\n${detail}` : message;
    return setup ? new AISetupError(text) : new Error(text);
}

function describeStatus(status: number, body: string, cfg: AIConfig): { message: string; setup: boolean } {
    const setup = (message: string) => ({ message, setup: true });
    const model = cfg.model;
    // A 403 can be a permission or network policy, including on keyless
    // services. Do not encourage entering a key unless the error identifies it.
    if ((status === 401 && cfg.apiKey.trim()) || /api[ _-]?key not valid|invalid[ _-]api[ _-]key|incorrect api key/i.test(body)) {
        return setup(t("aiError.key"));
    }
    if (status === 402 || status === 429) return { message: t("aiError.limit"), setup: false };
    if ((status === 404 || status === 400) && /model/i.test(body) && /not[ _-]found|does not exist|try pulling|not a valid model/i.test(body)) {
        return setup(matchProvider(cfg.endpoint)?.id === "ollama"
            ? t("aiError.modelNotPulled", { model })
            : t("aiError.modelMissing", { model }));
    }
    if (status === 404) return setup(t("aiError.notFound"));
    if (status >= 500) return { message: t("aiError.down", { status }), setup: false };
    return setup(t("aiError.refused", { status }));
}

/** The error for a request that never got a reply, or lost it halfway. Anything
 *  else (a provider's own words, a cancel) comes back as it was. */
export function aiTransportError(error: unknown, cfg: AIConfig, timeoutSeconds: number): unknown {
    if (!(error instanceof Error) || error.name === "AbortError") return error;
    const { message } = error;
    if (message.includes("timed out")) return new Error(t("aiError.timeout", { seconds: timeoutSeconds }));
    if (message.startsWith("AI response stream failed")) return new Error(t("aiError.dropped"));
    if (message.startsWith("AI response exceeded")) return new Error(t("aiError.tooLong"));
    if (!message.startsWith("Could not reach the AI endpoint")) return error;
    const host = hostOf(cfg.endpoint);
    let local = false;
    try { local = isLoopbackHost(new URL(cfg.endpoint).hostname); } catch { /* not a URL */ }
    if (local) {
        // "Ollama (local)" is the list's label; the sentence needs the name.
        const name = matchProvider(cfg.endpoint)?.name.replace(/\s*\(.*\)$/, "") ?? host;
        return new Error(t("aiError.localDown", { name }));
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) return new Error(t("aiError.offline"));
    return new AISetupError(t("aiError.unreachable", { host }));
}
