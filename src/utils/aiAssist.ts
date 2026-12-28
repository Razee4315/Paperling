import { omitEmbeddedImages, streamChat } from "./aiChat";
import type { AIConfig } from "./aiConfig";
import { t } from "../i18n";
export { isValidEndpoint, endpointLeaksKey, type AIConfig } from "./aiConfig";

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
    // Every selection action, including Explain, offers Replace. Never
    // replace a selection whose embedded image the model could not see.
    if (omitEmbeddedImages(text) !== text) throw new Error(t("aiError.imageSelection"));
    const systemPrompt =
        action === "translate" && targetLanguage?.trim()
            ? `Translate the user's text to ${targetLanguage.trim()}. Output the translation only.`
            : SYSTEM_PROMPTS[action];
    const full = await streamChat(
        [{ role: "system", content: systemPrompt }, { role: "user", content: text }],
        cfg,
        { signal, onToken, temperature: 0.7, maxChars: 200_000 },
    );
    // Leading indentation and hard line breaks are significant in Markdown.
    if (!full.trim()) throw new Error(t("aiError.empty"));
    return full;
}
