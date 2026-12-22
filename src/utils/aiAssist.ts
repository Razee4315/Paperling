import { streamChat } from "./aiChat";
import type { AIConfig } from "./aiConfig";
import { t } from "../i18n";
export { isValidEndpoint, endpointLeaksKey, INSECURE_KEY_MESSAGE, type AIConfig } from "./aiConfig";

export type AIAction = "rewrite" | "shorten" | "expand" | "continue" | "translate" | "explain";

const SYSTEM_PROMPTS: Record<AIAction, string> = {
    rewrite: "Rewrite the user's text for clarity and flow. Output the rewritten text only — no preface, no quotes, no explanation.",
    shorten: "Shorten the user's text to about half the length while keeping the meaning. Output the shortened text only.",
    expand: "Expand the user's text with more detail and context. Output the expanded text only.",
    continue: "Continue writing in the same style and tone. Output only the continuation, not the original.",
    translate: "Translate the user's text to English. Output the translation only.",
    explain: "Explain the user's text clearly and concisely in plain language. Output the explanation only — no preface or meta-commentary.",
};

/** AI-07 (#229): share chat streaming and its 120-second header budget.
 * Slow local generation has no total deadline; Stop cancels it explicitly. */
export async function runAIAction(
    action: AIAction,
    text: string,
    cfg: AIConfig,
    signal?: AbortSignal,
    onToken?: (delta: string) => void,
    targetLanguage?: string,
): Promise<string> {
    const systemPrompt =
        action === "translate" && targetLanguage?.trim()
            ? `Translate the user's text to ${targetLanguage.trim()}. Output the translation only.`
            : SYSTEM_PROMPTS[action];
    const full = await streamChat(
        [{ role: "system", content: systemPrompt }, { role: "user", content: text }],
        cfg,
        { signal, onToken, temperature: 0.7 },
    );
    const output = full.trim();
    if (!output) throw new Error(t("aiError.empty"));
    return output.length > 200_000 ? output.slice(0, 200_000) + "\n\n[Response truncated]" : output;
}
