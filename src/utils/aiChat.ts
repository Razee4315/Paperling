/**
 * Streaming chat client for the AI panel — talks to the same OpenAI-compatible
 * endpoint as aiAssist (OpenAI, Gemini's OpenAI-compat layer, Ollama, etc.) but
 * with `stream: true` so the panel can render tokens as they arrive.
 */

import { isValidEndpoint, endpointLeaksKey, INSECURE_KEY_MESSAGE, type AIConfig } from "./aiConfig";
import { aiStatusError, aiTransportError, AISetupError } from "./aiErrors";
import { t } from "../i18n";
import { aiFetch } from "./aiTransport";

export type ChatRole = "system" | "user" | "assistant";
export interface ChatMessage {
    role: ChatRole;
    content: string;
}

const AI_CONNECT_TIMEOUT_MS = 120_000;

/**
 * Mask anything that looks like a bearer credential before an endpoint's error
 * body is shown in the panel: a hostile endpoint can echo the Authorization
 * header (or a scary fake of it) inside a 4xx body, and the snippet would
 * otherwise put it on screen (and into the persisted transcript).
 */
export function maskKeyLikeStrings(text: string): string {
    return text
        // Header-style forms: "Bearer <v>", "api-key: <v>", "token=<v>".
        .replace(/\b(bearer|api-key|x-api-key|token)\s*[:=]\s*\S+/gi, "$1 [redacted]")
        .replace(/\b(bearer)\s+\S+/gi, "$1 [redacted]")
        // Common vendor key shapes (sk-..., AIza..., gsk_..., xoxb-...).
        .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|xox[bpars]-[A-Za-z0-9_-]{8,})/g, "[redacted]");
}

/** The provider's own sentence out of an error body; the raw body was a wall of
 *  JSON under every message. AI-16. */
function providerMessage(body: string): string {
    try {
        let data: unknown = JSON.parse(body);
        if (Array.isArray(data)) data = data[0]; // Gemini wraps its errors in a list
        const error = (data as { error?: unknown } | null)?.error;
        const message = typeof error === "string" ? error : (error as { message?: unknown } | undefined)?.message;
        if (typeof message === "string") return message.trim();
    } catch { /* not JSON */ }
    // A wrong address often answers with a web page; its markup helps nobody.
    return body.trimStart().startsWith("<") ? "" : body.trim();
}

/** Pull assistant text from a non-streamed completion (OpenAI or Ollama shape). */
function extractContent(data: unknown): string {
    const d = data as { choices?: Array<{ message?: { content?: string } }>; message?: { content?: string } };
    return d?.choices?.[0]?.message?.content ?? d?.message?.content ?? "";
}

/**
 * Stream a chat completion. Calls `onToken` with each incremental delta and
 * resolves with the full text. Aborts cleanly via `opts.signal`.
 */
export async function streamChat(
    messages: ChatMessage[],
    cfg: AIConfig,
    opts: { signal?: AbortSignal; onToken?: (delta: string) => void; temperature?: number } = {}
): Promise<string> {
    if (!cfg.endpoint) throw new AISetupError(t("aiError.notSetUp"));
    if (!isValidEndpoint(cfg.endpoint)) throw new AISetupError(t("aiError.badAddress"));
    if (endpointLeaksKey(cfg.endpoint, cfg.apiKey)) throw new AISetupError(INSECURE_KEY_MESSAGE);
    if (!cfg.model) throw new AISetupError(t("aiError.noModel"));

    let status = 0;
    let sawDataLine = false;
    let buffer = "";
    let full = "";

    const parseSseLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return;
        sawDataLine = true;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") return;
        let json: Record<string, unknown>;
        try {
            json = JSON.parse(payload) as Record<string, unknown>;
        } catch {
            /* partial JSON across chunk boundary — completed on next read */
            return;
        }
        if (json?.error) {
            const errObj = json.error as { message?: unknown };
            const msg = typeof json.error === "string"
                ? json.error
                : typeof errObj?.message === "string"
                    ? errObj.message
                    : JSON.stringify(json.error);
            throw new Error(maskKeyLikeStrings(msg));
        }
        const choices = json?.choices as Array<{ delta?: { content?: string } }> | undefined;
        const ollamaMsg = json?.message as { content?: string } | undefined;
        const delta = choices?.[0]?.delta?.content ?? ollamaMsg?.content ?? "";
        if (delta) {
            full += delta;
            opts.onToken?.(delta);
        }
    };

    let res;
    try {
        res = await aiFetch(
            cfg.endpoint,
            cfg.apiKey,
            JSON.stringify({
                model: cfg.model,
                messages,
                temperature: opts.temperature ?? 0.4,
                stream: true,
            }),
            {
                signal: opts.signal,
                // Guards only until the response headers arrive (no totalTimeoutMs)
                // so a long generation isn't cut off mid-stream.
                connectTimeoutMs: AI_CONNECT_TIMEOUT_MS,
                onStatus: (s) => {
                    status = s;
                },
                onChunk: (text) => {
                    // A non-OK body isn't SSE — let aiFetch accumulate it for the
                    // error mapping below instead of parsing it as deltas.
                    if (status < 200 || status >= 300) return;
                    buffer += text;
                    // Process complete SSE lines; keep any trailing partial line
                    // buffered. The Rust side already delivers whole lines, but
                    // this tolerates any chunking.
                    const lines = buffer.split("\n");
                    buffer = lines.pop() ?? "";
                    for (const line of lines) parseSseLine(line);
                },
            }
        );
    } catch (e) {
        // The transport's raw words are not user-facing copy. AI-16.
        throw aiTransportError(e, cfg, AI_CONNECT_TIMEOUT_MS / 1000);
    }

    if (status < 200 || status >= 300) {
        throw aiStatusError(status, res.body, cfg, maskKeyLikeStrings(providerMessage(res.body).slice(0, 200)));
    }
    if (buffer.trim().startsWith("data:")) parseSseLine(buffer);

    // Endpoint ignored `stream: true` — no SSE frames arrived, but the body is
    // a regular (non-streamed) completion. Read the whole thing.
    if (!sawDataLine) {
        let data: unknown;
        try {
            data = JSON.parse(res.body);
        } catch {
            return full; // not SSE and not JSON — nothing usable
        }
        const content = extractContent(data);
        if (content) opts.onToken?.(content);
        return content;
    }

    return full;
}

// ===== Prompt + message construction =====
//
// Token efficiency: the (possibly large) document is included only in the LATEST
// user turn — never duplicated through the conversation history. Prior turns are
// just the plain Q/A text. The caller trims history length.

export const ASK_SYSTEM_PROMPT =
    "You are the writing assistant inside Paperling, a Markdown editor. Answer the " +
    "user's questions about their current Markdown document clearly and concisely, " +
    "formatted in Markdown. This is a read-only Q&A mode — do not rewrite or output " +
    "the whole document unless explicitly asked.";

const MAX_CONTEXT_CHARS = 100_000;
const BASE64_DATA_IMAGE_RE = /(!\[[^\]]*\]\()data:image\/[^)\s]+(\))/gi;

/** Wrap untrusted document text in tags (avoids colliding with the doc's own ``` fences)
 *  while stripping inline base64 images and capping huge payloads. */
function asDocument(note: string): string {
    const cleaned = note.replace(BASE64_DATA_IMAGE_RE, "$1image-omitted$2");
    const clipped = cleaned.length > MAX_CONTEXT_CHARS
        ? `${cleaned.slice(0, MAX_CONTEXT_CHARS)}\n\n[... document truncated at ${MAX_CONTEXT_CHARS.toLocaleString()} characters ...]`
        : cleaned;
    return `<document>\n${clipped}\n</document>`;
}

export function buildAskMessages(
    history: ChatMessage[],
    note: string,
    selection: string,
    userInput: string
): ChatMessage[] {
    const ctx = selection.trim()
        ? `Current document:\n${asDocument(note)}\n\nThe user has selected this passage:\n${asDocument(selection)}`
        : `Current document:\n${asDocument(note)}`;
    return [
        { role: "system", content: ASK_SYSTEM_PROMPT },
        ...history,
        { role: "user", content: `${ctx}\n\n---\nQuestion: ${userInput}` },
    ];
}

// ===== Agent / Edit mode =====

export const AGENT_SYSTEM_PROMPT =
    "You are the agent inside Paperling, a Markdown editor, working on the user's current document.\n\n" +
    "Decide what the user wants:\n" +
    "- If they ask a QUESTION, answer concisely in Markdown. Do NOT output edit blocks.\n" +
    "- If they ask you to CHANGE the document (edit, rewrite, add, fix, restructure), respond with edit blocks ONLY. You may put at most one short sentence of summary before the blocks.\n\n" +
    "Edit block format — one per change, EXACTLY:\n" +
    "<<<<<<< SEARCH\n" +
    "(text to find, copied verbatim from the document including whitespace; minimal but unique)\n" +
    "=======\n" +
    "(replacement text)\n" +
    ">>>>>>> REPLACE\n\n" +
    "Rules:\n" +
    "- SEARCH must match the current document character-for-character.\n" +
    "- Use several blocks for several changes.\n" +
    "- To INSERT, SEARCH a nearby existing line and repeat it unchanged in REPLACE with the new text added around it.\n" +
    "- To REWRITE the whole document, use ONE block whose SEARCH is the entire current document.\n" +
    "- Preserve the user's Markdown style, heading levels, and voice.\n" +
    "- Never wrap blocks in ``` fences. Output nothing after the final block.";

export function buildAgentMessages(
    history: ChatMessage[],
    note: string,
    selection: string,
    userInput: string
): ChatMessage[] {
    const ctx = selection.trim()
        ? `Current document:\n${asDocument(note)}\n\nThe user's current selection:\n${asDocument(selection)}`
        : `Current document:\n${asDocument(note)}`;
    return [
        { role: "system", content: AGENT_SYSTEM_PROMPT },
        ...history,
        { role: "user", content: `${ctx}\n\n---\nRequest: ${userInput}` },
    ];
}

export interface EditResult {
    /** Document after applying every block that matched. */
    proposedDoc: string;
    applied: number;
    failed: number;
    /** Any prose the model wrote outside the edit blocks. */
    explanation: string;
    /** True when the response contained at least one well-formed edit block. */
    hasEdits: boolean;
}

const EDIT_BLOCK_RE = /<<<<<<<[ \t]*SEARCH[ \t]*\r?\n([\s\S]*?)\r?\n=======[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?>>>>>>>[ \t]*REPLACE/g;

/**
 * Parse SEARCH/REPLACE blocks out of an agent response and apply them to the
 * current document, in order. AI-08: only unique matches are safe. Normalize
 * line endings and trailing horizontal whitespace as a conservative fallback,
 * preserving offsets into the source. Never guess between duplicate passages.
 */
export function parseEdits(response: string, currentDoc: string): EditResult {
    const blocks: Array<[string, string]> = [];
    EDIT_BLOCK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = EDIT_BLOCK_RE.exec(response)) !== null) {
        blocks.push([m[1], m[2] ?? ""]);
    }

    let doc = currentDoc;
    let applied = 0;
    let failed = 0;
    for (const [search, replace] of blocks) {
        const range = uniqueEditRange(doc, search);
        if (!range) { failed++; continue; }
        const replacement = doc.includes("\r\n") ? replace.replace(/\r?\n/g, "\r\n") : replace;
        doc = doc.slice(0, range[0]) + replacement + doc.slice(range[1]);
        applied++;
    }

    const explanation = response.replace(EDIT_BLOCK_RE, "").trim();
    return { proposedDoc: doc, applied, failed, explanation, hasEdits: blocks.length > 0 };
}

function uniqueEditRange(doc: string, search: string): [number, number] | null {
    if (!search.trim()) return null;
    const uniqueIndex = (text: string, needle: string) => {
        const index = text.indexOf(needle);
        return index >= 0 && text.indexOf(needle, index + 1) < 0 ? index : -1;
    };
    const exact = uniqueIndex(doc, search);
    if (exact >= 0) return [exact, exact + search.length];
    const normalize = (text: string) => {
        const offsets: number[] = [];
        let normalized = "";
        const omitted = /[ \t]+(?=\r?\n|$)|\r(?=\n)/g;
        let skip = omitted.exec(text);
        for (let index = 0; index < text.length; index++) {
            if (skip?.index === index) {
                index += skip[0].length - 1;
                skip = omitted.exec(text);
                continue;
            }
            offsets.push(index);
            normalized += text[index];
        }
        return { normalized, offsets };
    };
    const source = normalize(doc);
    const needle = normalize(search).normalized;
    if (!needle.trim()) return null;
    const index = uniqueIndex(source.normalized, needle);
    return index < 0 ? null : [source.offsets[index], source.offsets[index + needle.length - 1] + 1];
}
