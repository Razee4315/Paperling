/**
 * Streaming chat client for the AI panel — talks to the same OpenAI-compatible
 * endpoint as aiAssist (OpenAI, Gemini's OpenAI-compat layer, Ollama, etc.) but
 * with `stream: true` so the panel can render tokens as they arrive.
 */

import { normalizeAIEndpoint, endpointLeaksKey, type AIConfig } from "./aiConfig";
import { aiStatusError, aiTransportError, AISetupError } from "./aiErrors";
import { t } from "../i18n";
import { matchProvider } from "./aiProviders";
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

interface Completion {
    choices?: Array<{
        delta?: unknown;
        index?: number;
        content_filter_results?: unknown;
        message?: { content?: unknown };
        finish_reason?: string | null;
    }>;
    message?: { content?: unknown };
    usage?: unknown;
    prompt_filter_results?: unknown;
    error?: unknown;
    done?: boolean;
    done_reason?: string | null;
}

function checkFinish(data: Completion): boolean {
    const reasons = [data.choices?.[0]?.finish_reason, data.done_reason];
    if (reasons.includes("length")) throw new Error(t("aiError.tooLong"));
    if (reasons.some((reason) => reason != null && reason !== "stop")) throw new Error(t("aiPanel.interrupted"));
    const stopped = reasons.includes("stop");
    if ((data.done !== undefined && typeof data.done !== "boolean") ||
        (stopped && data.done === false) || (data.done === true && reasons.includes(null))) {
        throw new Error(t("aiError.dropped"));
    }
    return stopped || data.done === true;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
const DELTA_METADATA = new Set(["role", "content", "reasoning", "reasoning_content", "refusal", "tool_calls", "function_call"]);

// A refusal or tool call is not a completed edit, even if the provider
// includes a sentence of text and leaves out its finish reason.
function assistantMessage(value: unknown): Record<string, unknown> {
    if (!isRecord(value) || "text" in value || (value.role !== undefined && value.role !== "assistant") ||
        (value.tool_calls != null && !(Array.isArray(value.tool_calls) && value.tool_calls.length === 0)) ||
        value.function_call != null || value.refusal != null) {
        throw new Error(t("aiError.dropped"));
    }
    return value;
}

function messageText(value: unknown): string {
    const { content } = assistantMessage(value);
    if (typeof content !== "string") throw new Error(t("aiError.dropped"));
    return content;
}

// AI-33: an unreadable delta followed by [DONE] used to count as success.
// Ignore explicit usage, role and filter metadata. A text-like frame that
// does not conform to the protocol must invalidate the entire proposal.
function streamDelta(data: Completion, ended: boolean): string | undefined {
    const dropped = () => new Error(t("aiError.dropped"));
    if (data.message !== undefined) {
        if (data.choices !== undefined) throw dropped();
        return messageText(data.message);
    }
    if (data.choices !== undefined && !Array.isArray(data.choices)) throw dropped();
    if (!data.choices?.length) {
        if (isRecord(data.usage) || Array.isArray(data.prompt_filter_results)) return;
        throw dropped();
    }
    const choice = data.choices[0];
    if (data.choices.length !== 1 || !isRecord(choice) || choice.message !== undefined || "text" in choice ||
        (choice.index !== undefined && choice.index !== 0)) throw dropped();
    const filtered = isRecord(choice.content_filter_results);
    if (choice.delta === undefined && (ended || filtered)) return;
    const delta = assistantMessage(choice.delta);
    if (typeof delta.content === "string") return delta.content;
    if (delta.content != null || Object.keys(delta).some((name) => !DELTA_METADATA.has(name))) throw dropped();
    if (delta.role === "assistant" || typeof delta.reasoning_content === "string" ||
        typeof delta.reasoning === "string" || ((ended || filtered) && Object.keys(delta).length === 0)) return;
    throw dropped();
}

// AI-34: a successful answer can echo the Authorization header too. Never
// display an exact credential, including across frames or when interrupted.
// Withhold only a suffix that could still become the key. A prefix table
// keeps work linear even for repeated characters and one-byte deltas.
function guardReply(rawKey: string): (delta: string, finish?: boolean) => string {
    const key = rawKey.trim();
    // Short placeholders such as "local" can occur in ordinary prose.
    if (key.length < 8) return (delta) => delta;
    const prefixes = new Uint32Array(key.length);
    const advance = (length: number, next: string) => {
        while (length && key[length] !== next) length = prefixes[length - 1];
        return key[length] === next ? length + 1 : length;
    };
    for (let i = 1; i < key.length; i++) prefixes[i] = advance(prefixes[i - 1], key[i]);
    let held = 0;
    return (delta, finish) => {
        if (finish) return key.slice(0, held);
        const previous = held;
        for (let i = 0; i < delta.length; i++) {
            held = advance(held, delta[i]);
            if (held === key.length) throw new Error(t("aiError.keyEcho"));
        }
        const safeLength = previous + delta.length - held;
        if (!safeLength) return "";
        if (safeLength <= previous) return key.slice(0, safeLength);
        return key.slice(0, previous) + delta.slice(0, safeLength - previous);
    };
}

/**
 * Stream a chat completion. Calls `onToken` with each incremental delta and
 * resolves with the full text. Aborts cleanly via `opts.signal`.
 */
export async function streamChat(
    messages: ChatMessage[],
    cfg: AIConfig,
    opts: { signal?: AbortSignal; onToken?: (delta: string) => void; temperature?: number; maxChars?: number } = {}
): Promise<string> {
    if (!cfg.endpoint) throw new AISetupError(t("aiError.notSetUp"));
    const endpoint = normalizeAIEndpoint(cfg.endpoint);
    if (!endpoint) throw new AISetupError(t("aiError.badAddress"));
    if (endpointLeaksKey(endpoint, cfg.apiKey)) throw new AISetupError(t("aiError.insecureKey"));
    if (!cfg.model.trim()) throw new AISetupError(t("aiError.noModel"));
    const preset = matchProvider(endpoint);
    if (preset && !preset.keyOptional && !cfg.apiKey.trim()) throw new AISetupError(t("settings.aiKeyRequired"));

    let status = 0;
    let sawDataLine = false;
    let sawOllama = false;
    let regularJson = false;
    let buffer = "";
    let full = "";

    // The transport's Done only confirms EOF. The provider must also confirm
    // the completion, otherwise a cut-off rewrite could replace user text.
    let complete = false;
    const safeDetail = (text: string) => {
        const key = cfg.apiKey.trim();
        // Redact before shortening, in case a credential straddles the cut.
        return maskKeyLikeStrings(key ? text.split(key).join("[redacted]") : text).slice(0, 200);
    };
    const guard = guardReply(cfg.apiKey);
    const append = (delta: unknown) => {
        if (delta == null || delta === "") return;
        if (typeof delta !== "string") throw new Error(t("aiError.dropped"));
        if (opts.maxChars !== undefined && full.length + delta.length > opts.maxChars) {
            throw new Error(t("aiError.tooLong"));
        }
        const visible = guard(delta);
        full += delta;
        if (visible) opts.onToken?.(visible);
    };
    const parseFrame = (payload: string): Completion => {
        let data: Completion;
        try {
            data = JSON.parse(payload) as Completion;
        } catch {
            // Partial lines stay in buffer. A malformed *complete* line
            // cannot be skipped without silently losing response text.
            throw new Error(t("aiError.dropped"));
        }
        if (!isRecord(data)) throw new Error(t("aiError.dropped"));
        if (data.error) throw new Error(safeDetail(providerMessage(payload)) || t("aiError.dropped"));
        // Chat responses carry text inside message or delta. A mixed-in
        // text completion must not disappear behind usage or done metadata.
        const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
        if ("text" in data || "content" in data || "delta" in data || "response" in data ||
            (isRecord(choice) && "content" in choice)) throw new Error(t("aiError.dropped"));
        return data;
    };
    // AI-27: native Ollama sends a JSON object per line, with an explicit
    // boolean "done". Pass tokens on as each frame arrives. Once recognized,
    // malformed frames and any data after its terminal object are errors.
    const parseLine = (line: string) => {
        if (opts.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
        const trimmed = line.trim();
        if (!trimmed || regularJson) return;
        if (sawOllama || (!sawDataLine && trimmed.startsWith("{"))) {
            if (complete) throw new Error(t("aiError.dropped"));
            if (!sawOllama && !trimmed.endsWith("}")) {
                // Pretty-printed JSON is parsed once at EOF.
                regularJson = true;
                return;
            }
            const frame = parseFrame(trimmed);
            if (!sawOllama && (frame.done === undefined || frame.choices !== undefined)) {
                regularJson = true;
                return;
            }
            // A final frame can contain statistics only. A malformed delta
            // in the middle of a valid reply must not silently lose text.
            if (typeof frame.done !== "boolean" || frame.choices !== undefined ||
                ((!frame.done || frame.message !== undefined) && typeof frame.message?.content !== "string")) {
                throw new Error(t("aiError.dropped"));
            }
            sawOllama = true;
            complete = checkFinish(frame);
            if (frame.message !== undefined) append(messageText(frame.message));
            return;
        }
        if (/^(?:event|retry|id)?:/.test(trimmed)) return; // SSE metadata or a comment
        if (!trimmed.startsWith("data:")) throw new Error(t("aiError.dropped"));
        const payload = trimmed.slice(5).trim();
        if (!payload) return; // keep-alive
        sawDataLine = true;
        if (payload === "[DONE]") { complete = true; return; }
        const data = parseFrame(payload);
        const ended = checkFinish(data);
        const delta = streamDelta(data, ended);
        if (complete && delta) throw new Error(t("aiError.dropped"));
        append(delta);
        complete ||= ended;
    };

    let res;
    try {
        res = await aiFetch(
            endpoint,
            cfg.apiKey,
            JSON.stringify({
                model: cfg.model.trim(),
                // Pasted prompts or older history can include the same data
                // URLs as the active document. Filter all outgoing turns.
                messages: messages.map(({ role, content }) => ({ role, content: omitEmbeddedImages(content) })),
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
                    // Process complete stream lines; keep any trailing partial line
                    // buffered. The Rust side already delivers whole lines, but
                    // this tolerates any chunking.
                    const lines = buffer.split("\n");
                    buffer = lines.pop() ?? "";
                    for (const line of lines) parseLine(line);
                },
            }
        );
    } catch (e) {
        // The transport's raw words are not user-facing copy. AI-16.
        throw aiTransportError(e, cfg, AI_CONNECT_TIMEOUT_MS / 1000);
    }

    if (status < 200 || status >= 300) {
        throw aiStatusError(status, res.body, cfg, safeDetail(providerMessage(res.body)));
    }
    if (opts.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    if (sawOllama || sawDataLine || buffer.trim().startsWith("data:")) parseLine(buffer);

    if (!sawDataLine && !sawOllama) {
        // Some compatible servers ignore stream:true and omit finish metadata.
        // Missing is different from an explicit null/false on a partial reply.
        const body = res.body.trim();
        if (!body) throw new Error(t("aiError.empty"));
        const data = parseFrame(body);
        const reason = data.choices?.[0]?.finish_reason;
        const missing = reason === undefined && data.done_reason === undefined && data.done === undefined;
        complete = checkFinish(data) || missing;
        if (!complete || reason === null || data.done_reason === null) {
            throw new Error(t("aiError.dropped"));
        }
        if (data.choices !== undefined) {
            if (!Array.isArray(data.choices) || data.choices.length !== 1) throw new Error(t("aiError.dropped"));
            const choice = data.choices[0];
            if (!isRecord(choice) ||
                data.message !== undefined || choice.delta !== undefined || "text" in choice ||
                (choice.index !== undefined && choice.index !== 0)) throw new Error(t("aiError.dropped"));
            append(messageText(choice.message));
        } else {
            append(messageText(data.message));
        }
    }
    if (!complete) throw new Error(t("aiError.dropped"));
    if (!full.trim()) throw new Error(t("aiError.empty"));
    const tail = guard("", true);
    if (tail) opts.onToken?.(tail);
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

export const MAX_CONTEXT_CHARS = 100_000;
// A data URI can be an HTML attribute, a Markdown destination or a
// reference. Keep delimiters outside the redacted span. In particular a
// balanced "(...)" inside an SVG transform is part of the image.
function inlineImageEnd(text: string, start: number, opener: string): number {
    let end = start;
    // A raw SVG may contain nested images, comments, CDATA or ">" in
    // attribute values. Don't let an apparent closing tag inside one of
    // those expose a suffix. An incomplete XML image consumes the rest.
    const xml = /\s*</y;
    xml.lastIndex = start;
    if (xml.test(text)) {
        const element = /<!--|<!\[CDATA\[|<\?|<\/?svg\b/gi;
        element.lastIndex = start;
        let level = 0;
        let tag: RegExpExecArray | null;
        while ((tag = element.exec(text)) !== null) {
            const stop = tag[0] === "<!--" ? "-->" : tag[0] === "<![CDATA[" ? "]]>" : tag[0] === "<?" ? "?>" : "";
            if (stop) {
                const close = text.indexOf(stop, element.lastIndex);
                if (close < 0) return text.length;
                element.lastIndex = close + stop.length;
                continue;
            }
            let quote = "";
            let i = element.lastIndex;
            for (; i < text.length; i++) {
                if (quote) {
                    if (text[i] === quote) quote = "";
                } else if (text[i] === '"' || text[i] === "'") quote = text[i];
                else if (text[i] === ">") break;
            }
            if (i === text.length) break;
            element.lastIndex = i + 1;
            if (tag[0][1] === "/") level--;
            else if (text[i - 1] !== "/") level++;
            if (!level) return i + 1;
        }
        return text.length;
    }
    let depth = 0;
    for (; end < text.length; end++) {
        const ch = text[end];
        // A Markdown destination (including a reference) can escape its
        // closing punctuation. Consume backslash pairs together to preserve
        // the actual boundary. HTML attributes have no such escapes.
        if (opener !== "=" && ch === "\\" && /[\\()<>]/.test(text[end + 1])) {
            end++;
            continue;
        }
        if (ch === ">" || ch === "<") break;
        if (opener === "<") {
            if (ch === "\n" || ch === "\r") break;
            continue;
        }
        if (/\s/.test(ch)) break;
        if (opener === "=") continue; // unquoted HTML attribute
        if (ch === "(") depth++;
        if (ch === ")") {
            if (!depth) break;
            depth--;
        }
    }
    return end;
}

// Decode only characters used in an image URI. Quotes, brackets and
// parentheses must stay intact so a character reference in the payload
// never turns into a Markdown or HTML delimiter.
const imagePunctuation = new Map([
    ["&colon;", ":"], ["&sol;", "/"], ["&plus;", "+"], ["&equals;", "="],
    ["&comma;", ","], ["&semi;", ";"], ["&percnt;", "%"], ["&period;", "."],
    ["&lowbar;", "_"], ["&Tab;", ""], ["&NewLine;", ""],
]);
// HTML numeric references can have extra leading zeroes and no semicolon.
// Consume the complete digit run, even when it is outside the ASCII range.
const imageEntity = /&(?:#(?:[0-9]+|[xX][a-fA-F0-9]+);?|(?:colon|sol|plus|equals|comma|semi|percnt|period|lowbar|Tab|NewLine);)/g;

function imageCharacter(token: string): string {
    if (token[1] !== "#") return imagePunctuation.get(token) ?? token;
    const hex = token[2] === "x" || token[2] === "X";
    const code = parseInt(token.slice(hex ? 3 : 2), hex ? 16 : 10);
    // A URL parser discards these characters. Only normalize the scanner's
    // view. Source spans are always reconstructed from the original note.
    if (code === 9 || code === 10 || code === 13) return "";
    const ch = code < 128 ? String.fromCharCode(code) : "";
    return /[a-z0-9:/+._=,;%-]/i.test(ch) ? ch : token;
}

function* embeddedImages(text: string): Generator<[number, number]> {
    const decoded = text.includes("&") ? text.replace(imageEntity, imageCharacter) : text;
    if (decoded === text) {
        yield* imageRanges(text);
        return;
    }
    // Ranges arrive in order. Walk references once, mapping each boundary
    // back to source offsets without allocating a per-character index.
    const references = text.matchAll(imageEntity);
    let next = references.next();
    let extra = 0;
    const toSource = (offset: number, start: boolean) => {
        while (!next.done && next.value.index! <= offset + extra) {
            const token = next.value[0];
            const length = imageCharacter(token).length;
            // Zero-width references next to an image belong to the
            // surrounding prose. Skip them only at the left edge.
            if (next.value.index! === offset + extra && (!start || length !== 0)) break;
            extra += token.length - length;
            next = references.next();
        }
        return offset + extra;
    };
    for (const [left, right] of imageRanges(decoded)) yield [toSource(left, true), toSource(right, false)];
}

function* imageRanges(text: string): Generator<[number, number]> {
    // Keep source offsets even when Markdown escapes punctuation in the
    // MIME type, parameters, separator or Base64 (for example \/ and \+).
    const header = /data\\?:image\\?\/[a-z0-9.+\\-]+|=\s*(["'])/gi;
    const parameter = /\s*\\?;\s*[^;,\s"'<>]+/iy;
    const comma = /\s*\\?,/y;
    const bare = /\s*[a-z0-9+/_=%\\-]*/iy;
    const continuation = /[a-z0-9+/_=%\\-]*/iy;
    const wrapped = /[a-z0-9+/_=%\s\\-]*/iy;
    // A copied data URL may encode a line break as a character reference.
    // Only Base64 permits these breaks. Decoding them in the whole note
    // would introduce false URL boundaries in other destinations.
    const encodedSpace = /&#(?:0*(?:12|32)(?![0-9])|x0*(?:c|20)(?![0-9a-f]));?/iy;
    let match: RegExpExecArray | null;
    while ((match = header.exec(text)) !== null) {
        if (match[1]) {
            // Only fold raw URL whitespace inside a quoted value. Preserve
            // leading whitespace, both literal and entity-encoded, in prose.
            let start = header.lastIndex;
            for (;;) {
                while (text.charCodeAt(start) <= 32) start++;
                encodedSpace.lastIndex = start;
                if (!encodedSpace.test(text)) break;
                start = encodedSpace.lastIndex;
            }
            if (text[start] !== "d" && text[start] !== "D") continue;
            const end = text.indexOf(match[1], start);
            if (end < 0) continue;
            const value = text.slice(start, end);
            const sep = value.indexOf(",");
            if (sep < 0) continue;
            // Require an actual MIME header. A later comma in an ordinary
            // sentence about data:image/png should not hide that sentence.
            const mime = value.slice(0, sep + 1).replace(/[\t\r\n]/g, "");
            const type = /^data:image\/[a-z0-9.+-]+/i.exec(mime);
            if (!type) continue;
            parameter.lastIndex = comma.lastIndex = type[0].length;
            while (parameter.test(mime)) comma.lastIndex = parameter.lastIndex;
            if (comma.test(mime)) {
                yield [start, end];
                header.lastIndex = end + 1;
            }
            continue;
        }
        // Consume parameters one at a time. Repeated escaped separators
        // in an unfinished header must not trigger regexp backtracking.
        let lastParameter = "";
        parameter.lastIndex = header.lastIndex;
        let part: RegExpExecArray | null;
        while ((part = parameter.exec(text)) !== null) {
            lastParameter = part[0];
            header.lastIndex = parameter.lastIndex;
        }
        comma.lastIndex = header.lastIndex;
        if (!comma.test(text)) continue;
        header.lastIndex = comma.lastIndex;
        let before = match.index - 1;
        while (before >= 0 && /\s/.test(text[before])) before--;
        const opener = text[before];
        let attribute = before - 1;
        while (attribute >= 0 && /\s/.test(text[attribute])) attribute--;
        const quoted = (opener === '"' || opener === "'") && (text[attribute] === "=" ||
            (!/[\r\n]/.test(text.slice(before + 1, match.index)) &&
                (before === 0 || /[\s(>:]/.test(text[before - 1]))));
        const closingQuote = quoted ? text.indexOf(opener, header.lastIndex) : -1;
        let end: number;
        if (closingQuote >= 0) {
            end = closingQuote;
        } else if (!/;\s*base64\\?$/i.test(lastParameter)) {
            end = inlineImageEnd(text, header.lastIndex, opener);
        } else {
            let payload = quoted || opener === "(" || opener === "<" ? wrapped : bare;
            encodedSpace.lastIndex = header.lastIndex;
            do {
                const start = encodedSpace.lastIndex;
                payload.lastIndex = start;
                const data = payload.exec(text)?.[0] ?? "";
                end = start + data.trimEnd().length;
                // After an encoded space, a literal separator still
                // terminates an unquoted value or a bare paragraph.
                if (payload === bare) payload = continuation;
                encodedSpace.lastIndex = start + data.length;
            } while (encodedSpace.test(text));
        }
        yield [match.index, end];
        header.lastIndex = end;
    }
}

// AI-32: never scan a selection in isolation. It can begin partway through
// the header or payload, even if the same substring occurs in normal prose.
export function overlapsEmbeddedImage(note: string, start: number, end: number): boolean {
    for (const [left, right] of embeddedImages(note)) {
        if (left >= end) break;
        if (start < right) return true;
    }
    return false;
}

export function omitEmbeddedImages(text: string, start = 0, end = text.length): string {
    const parts: string[] = [];
    let copied = start;
    for (const [left, right] of embeddedImages(text)) {
        if (left >= end) break;
        if (right <= start) continue;
        parts.push(text.slice(copied, Math.max(copied, left)), "image-omitted");
        copied = Math.min(end, right);
    }
    return parts.join("") + text.slice(copied, end);
}

type Span = readonly [number, number];
interface ContextPart {
    block: string;
    supplied: Span[];
    clipped: boolean;
    imagesOmitted: boolean;
}

interface ChatContext {
    source: string;
    document: ContextPart;
    selection?: ContextPart;
    partial: boolean;
}

// Only copied text confers permission to propose edits. Markers, omitted
// images and text after the cutoff are never part of a source span. Scan
// against the complete note even when a selection starts inside an image.
function contextPart(note: string, start: number, end: number): ContextPart {
    const pieces: string[] = [];
    const supplied: Span[] = [];
    let remaining = MAX_CONTEXT_CHARS;
    let cursor = start;
    let clipped = false;
    let imagesOmitted = false;
    const copyThrough = (until: number) => {
        let cut = Math.min(until, cursor + remaining);
        if (cut < until) {
            clipped = true;
            if (cut > cursor && (/[\uD800-\uDBFF]/.test(note[cut - 1]) ||
                (note[cut - 1] === "\r" && note[cut] === "\n"))) cut--;
        }
        if (cursor < cut) {
            pieces.push(note.slice(cursor, cut));
            supplied.push([cursor, cut]);
            remaining -= cut - cursor;
        }
    };
    for (const [left, right] of embeddedImages(note)) {
        if (left >= end) break;
        if (right <= cursor) continue;
        copyThrough(Math.max(cursor, left));
        if (clipped) break;
        imagesOmitted = true;
        const marker = "image-omitted";
        if (remaining < marker.length) {
            clipped = true;
            break;
        }
        pieces.push(marker);
        remaining -= marker.length;
        cursor = Math.min(right, end);
    }
    if (!clipped) copyThrough(end);
    if (clipped) pieces.push("\n\n[... document truncated at " + MAX_CONTEXT_CHARS.toLocaleString() + " characters ...]");
    return { block: "<document>\n" + pieces.join("") + "\n</document>", supplied, clipped, imagesOmitted };
}

export function prepareChatContext(note: string, passage = "", start?: number): ChatContext {
    const document = contextPart(note, 0, note.length);
    let selection: ContextPart | undefined;
    if (passage.trim()) {
        // A selection notification can lag behind the active tab. Without
        // an offset, grant extra context only for an unambiguous occurrence.
        const at = start ?? note.indexOf(passage);
        if (Number.isInteger(at) && at >= 0 && note.startsWith(passage, at) &&
            (start !== undefined || note.indexOf(passage, at + 1) < 0)) {
            selection = contextPart(note, at, at + passage.length);
        }
    }
    return { source: note, document, selection, partial: document.clipped || document.imagesOmitted };
}

// A panel reuses its exact disclosure snapshot. Other callers can supply a
// note directly and still receive the same selection and image protections.
type ChatInput = [context: ChatContext, question: string] |
    [note: string, selection: string, question: string, selectionStart?: number];

function requestText(input: ChatInput, agent: boolean): string {
    const [ctx, text] = input.length === 2
        ? input
        : [prepareChatContext(input[0], input[1], input[3]), input[2]] as const;
    const label = agent ? "The user's current selection:" : "The user has selected this passage:";
    const selected = ctx.selection ? "\n\n" + label + "\n" + ctx.selection.block : "";
    return "Current document:\n" + ctx.document.block + selected + "\n\n---\n" +
        (agent ? "Request: " : "Question: ") + text;
}

export function buildAskMessages(history: ChatMessage[], ...input: ChatInput): ChatMessage[] {
    return [
        { role: "system", content: ASK_SYSTEM_PROMPT },
        ...history,
        { role: "user", content: requestText(input, false) },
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
    "- A line containing only ======= is reserved for the divider. When editing a Setext heading, change the title alone.\n" +
    "- Leave image-omitted placeholders and truncation notices out of edits. Do not offer a whole-document rewrite if content is missing.\n" +
    "- Use several blocks for several changes.\n" +
    "- To INSERT, SEARCH a nearby existing line and repeat it unchanged in REPLACE with the new text added around it.\n" +
    "- To REWRITE the whole document, use ONE block whose SEARCH is the entire current document.\n" +
    "- Preserve the user's Markdown style, heading levels, and voice.\n" +
    "- Never wrap blocks in ``` fences. Output nothing after the final block.";

export function buildAgentMessages(history: ChatMessage[], ...input: ChatInput): ChatMessage[] {
    return [
        { role: "system", content: AGENT_SYSTEM_PROMPT },
        ...history,
        { role: "user", content: requestText(input, true) },
    ];
}

export interface EditResult {
    /** Document after applying every block that matched. */
    proposedDoc: string;
    applied: number;
    failed: number;
    /** Any prose the model wrote outside the edit blocks. */
    explanation: string;
    /** Malformed blocks count too: never offer their markup as a full rewrite. */
    hasEdits: boolean;
}

/**
 * Parse SEARCH/REPLACE blocks out of an agent response and apply them to the
 * current document, in order. AI-08: only unique matches are safe. Normalize
 * line endings and trailing horizontal whitespace as a conservative fallback,
 * preserving offsets into the source. Never guess between duplicate passages.
 */
export function parseEdits(response: string, currentDoc: string, context = prepareChatContext(currentDoc)): EditResult {
    let doc = currentDoc;
    const crlf = currentDoc.includes("\r\n");
    const changes: Array<{ from: number; to: number; delta: number }> = [];
    const visible = context.partial
        ? [...context.document.supplied, ...(context.selection?.supplied ?? [])] : null;
    const marker = /image-omitted|\[\.\.\. document truncated at /;
    // A response is bounded by bytes, but thousands of tiny failed blocks
    // could still search a multi-megabyte note once each.
    const maxBlocks = 64;
    let applied = 0;
    let failed = 0;
    // AI-26: an empty replacement can end immediately after the divider.
    // A single regex let that optional capture span the *next* edit, so its
    // SEARCH markers and replacement could enter the proposed document.
    const prose: string[] = [];
    const lines = response.split(/\r?\n/);
    let start = -1;
    let divider = -1;
    let ambiguous = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^[ \t]*<<<<<<<[ \t]*SEARCH[ \t]*$/.test(line)) {
            if (start !== -1) failed++;
            start = i;
            divider = -1;
            ambiguous = false;
            continue;
        }
        if (start === -1) { prose.push(line); continue; }
        if (/^[ \t]*=======[ \t]*$/.test(line)) {
            // A Setext underline in either side is indistinguishable from
            // the separator. Applying only the title can corrupt the block.
            if (divider !== -1) ambiguous = true;
            divider = i;
            continue;
        }
        if (!/^[ \t]*>>>>>>>[ \t]*REPLACE[ \t]*$/.test(line)) continue;
        const from = start + 1;
        start = -1;
        if (divider === -1 || ambiguous) { failed++; continue; }
        const search = lines.slice(from, divider).join("\n");
        const replace = lines.slice(divider + 1, i).join("\n");
        if (applied + failed >= maxBlocks || context.source !== currentDoc ||
            (visible && (marker.test(search) || marker.test(replace)))) {
            failed++;
            continue;
        }
        const range = uniqueEditRange(doc, search);
        if (!range) { failed++; continue; }
        const replacement = crlf ? replace.replace(/\n/g, "\r\n") : replace;
        if (visible) {
            // A previous edit may shift a match, introduce a duplicate or
            // remove the other occurrence. Require uniqueness in both texts
            // and an unmodified span copied from the original attachment.
            const original = changes.length ? uniqueEditRange(currentDoc, search) : range;
            if (!original) { failed++; continue; }
            const [from, to] = original;
            if (!visible.some(([left, right]) => left <= from && right >= to) ||
                changes.some((change) => change.from < to && change.to > from)) {
                failed++;
                continue;
            }
            const shift = changes.reduce((n, change) => n + (change.to <= from ? change.delta : 0), 0);
            if (range[0] !== from + shift || range[1] !== to + shift) { failed++; continue; }
            changes.push({ from, to, delta: replacement.length - (to - from) });
        }
        doc = doc.slice(0, range[0]) + replacement + doc.slice(range[1]);
        applied++;
    }

    if (start !== -1) failed++;
    return { proposedDoc: doc, applied, failed, explanation: prose.join("\n").trim(), hasEdits: applied + failed > 0 };
}

function uniqueEditRange(doc: string, search: string): [number, number] | null {
    if (!search.trim()) return null;
    const uniqueIndex = (text: string, needle: string) => {
        const index = text.indexOf(needle);
        return index >= 0 && text.indexOf(needle, index + 1) < 0 ? index : -1;
    };
    // SEARCH blocks are split at LF. Preserve a leading CRLF as a pair
    // even when the remainder happened to match without normalization.
    const alignStart = (at: number) => at > 0 && doc[at] === "\n" && doc[at - 1] === "\r" ? at - 1 : at;
    const exact = uniqueIndex(doc, search);
    if (exact >= 0) return [alignStart(exact), exact + search.length];
    // A single line without trailing whitespace cannot gain a match from
    // line-ending normalization. Avoid scanning a large unrelated note.
    if (!search.includes("\n") && !/[ \t]$/.test(search)) return null;
    const normalize = (text: string) => {
        // Record only removed runs. A per-character offset table could be
        // considerably larger than the entire document.
        const removed: [number, number][] = [];
        let skipped = 0;
        const normalized = text.replace(/[ \t]+|\r(?=\n)/g, (run: string, index: number) => {
            const end = index + run.length;
            if (end !== text.length && text[end] !== "\n" && !text.startsWith("\r\n", end)) return run;
            removed.push([index - skipped, run.length]);
            skipped += run.length;
            return "";
        });
        const offset = (index: number) => {
            let original = index;
            for (const [at, count] of removed) {
                if (at > index) break;
                original += count;
            }
            return original;
        };
        return { normalized, offset };
    };
    const source = normalize(doc);
    const needle = normalize(search).normalized;
    if (!needle.trim()) return null;
    const index = uniqueIndex(source.normalized, needle);
    if (index < 0) return null;
    // AI-36: normalizing "cat " to "cat" must not edit "catalog". Keep
    // exact substring edits, but never infer a word fragment from spacing.
    const end = index + needle.length;
    const cutsWord = (at: number) =>
        /[\p{L}\p{N}\p{M}\p{Pc}]$/u.test(source.normalized.slice(Math.max(0, at - 2), at)) &&
        /^[\p{L}\p{N}\p{M}\p{Pc}]/u.test(source.normalized.slice(at, at + 2));
    if (cutsWord(index) || cutsWord(end)) return null;
    if (/[ \t]$/.test(search) && end < source.normalized.length && source.normalized[end] !== "\n") return null;
    return [alignStart(source.offset(index)), source.offset(end - 1) + 1];
}
