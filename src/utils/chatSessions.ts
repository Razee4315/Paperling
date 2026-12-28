// Stored AI chat sessions. Issue #111.
//
// The panel unmounts when closed, so its message state used to die with it:
// closing the panel or starting a new chat threw the conversation away. These
// sessions live in localStorage instead, so chats survive closing the panel and
// restarting the app, and old ones stay reachable from the history dropdown.
//
// localStorage is a small, shared, synchronous store with no quota guarantee, so
// growth is capped on two axes (count and total characters) and the oldest
// sessions are evicted first. Everything here is pure so that eviction — the
// part that silently loses user data if it is wrong — is unit-testable.

import { normalizeAIEndpoint } from "./aiEndpoint";

export interface ChatSessionMessage {
    role: "user" | "assistant";
    content: string;
    /** Retained as a visibly incomplete preview, never fed into a new request. */
    interrupted?: true;
    /** A completed answer to an obsolete request remains readable locally. */
    excludeFromContext?: true;
}

export interface ChatSession {
    id: string;
    /** Legacy conversations without a scope remain available for reading. */
    scope?: string;
    /** Derived from the first user message; not user-editable for now. */
    title: string;
    /** Epoch ms of the last change, used for ordering and eviction. */
    updatedAt: number;
    messages: ChatSessionMessage[];
}

/** Keep the dropdown scannable and the stored blob bounded. */
export const MAX_SESSIONS = 20;

/**
 * Combined UTF-16 lengths of messages, titles and stored context strings.
 * IDs, timestamps, flags, roles and serialization add to storage usage.
 * A note is attached separately to requests, but the transcript can include
 * passages quoted by either participant.
 */
export const MAX_TOTAL_CHARS = 200_000;

const TITLE_MAX = 60;

/** Unique enough for a local list; `randomUUID` is present in every target webview. */
export function makeSessionId(): string {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (c?.randomUUID) return c.randomUUID();
    // Only reached in a non-secure context or an old engine.
    return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const launch = makeSessionId();

/** AI-24: an origin-only legacy chat is readable but cannot implicitly supply
 * context to an endpoint on that host. Keep only a validated URL (including
 * the public API version) and the note path or a launch-specific tab id. */
export function chatScope(endpoint: string, filePath: string | null | undefined, docKey: string): string {
    return JSON.stringify(["endpoint", normalizeAIEndpoint(endpoint), filePath ? ["file", filePath] : ["tab", launch, docKey]]);
}

// Composer drafts never go to localStorage. A blank chat has no persisted
// session id, so it gets one slot per scope until its first question.
const drafts = new Map<string, string>();
const draftKey = (scope: string, id: string) => JSON.stringify([scope, id]);
export const chatDraft = (scope: string, id: string): string => drafts.get(draftKey(scope, id)) ?? "";
export function saveChatDraft(scope: string, id: string, value: string): void {
    const key = draftKey(scope, id);
    drafts.delete(key);
    if (value) drafts.set(key, value);
    if (drafts.size > MAX_SESSIONS) drafts.delete(drafts.keys().next().value!);
}
// A correction replaces later turns. Restore one only in the same chat,
// with the same question still at the same position. Never persist it.
interface QuestionDraft { index: number; original: string; text: string }
const corrections = new Map<string, QuestionDraft>();
export function questionDraft(scope: string, id: string, messages: ChatSessionMessage[]): QuestionDraft | undefined {
    const draft = corrections.get(draftKey(scope, id));
    if (!draft) return;
    const message = messages[draft.index];
    return message?.role === "user" && message.content === draft.original ? draft : undefined;
}
export function saveQuestionDraft(scope: string, id: string, value?: QuestionDraft): void {
    const key = draftKey(scope, id);
    corrections.delete(key);
    if (value && value.text.length + value.original.length <= MAX_TOTAL_CHARS) corrections.set(key, value);
    if (corrections.size > MAX_SESSIONS) corrections.delete(corrections.keys().next().value!);
}
export function clearChatDrafts(): void {
    drafts.clear();
    corrections.clear();
}

/** A disconnected reply or unanswered question isn't a complete turn.
 * Sending it later as context made the model treat partial text as final. */
export function completedTurns(messages: readonly ChatSessionMessage[], turns: number): ChatSessionMessage[] {
    const result: ChatSessionMessage[] = [];
    for (let i = messages.length - 1; i > 0 && result.length < turns * 2; i--) {
        const answer = messages[i];
        const question = messages[i - 1];
        if (answer.role !== "assistant" || answer.interrupted || answer.excludeFromContext ||
            !answer.content.trim() || question.role !== "user") continue;
        result.unshift(question, answer);
        i--;
    }
    return result;
}

/** Pending spinner rows are UI-only. A stopped preview is labelled even
 * after an app restart and never made available as a replacement edit. */
export function interruptedReply(messages: ChatSessionMessage[]): ChatSessionMessage[] {
    const last = messages[messages.length - 1];
    if (last?.role !== "assistant") return messages;
    const previous = messages.slice(0, -1);
    if (last.content.trim()) previous.push({ ...last, interrupted: true });
    return previous;
}

/**
 * A short label for the history dropdown, taken from the first thing the user
 * said. Collapses whitespace so a pasted multi-line prompt stays one line, and
 * truncates on a word boundary when there is one to break on.
 */
export function deriveTitle(messages: readonly ChatSessionMessage[]): string {
    const first = messages.find((m) => m.role === "user" && m.content.trim());
    const text = first?.content.replace(/\s+/g, " ").trim() ?? "";
    if (!text) return "New chat";
    if (text.length <= TITLE_MAX) return text;
    const cut = text.slice(0, TITLE_MAX).replace(/[\uD800-\uDBFF]$/, "");
    const lastSpace = cut.lastIndexOf(" ");
    // Only break on a space if it leaves a reasonable amount of the label.
    return (lastSpace > TITLE_MAX * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd() + "…";
}

const charsOf = (s: ChatSession): number =>
    s.messages.reduce((n, m) => n + m.content.length, 0) + s.title.length + (s.scope?.length ?? 0);

/** The active chat may outgrow its history allocation. Don't evict all the
 * older chats on disk to try to fit a single oversize replacement. */
export const fitsChatHistory = (session: ChatSession): boolean => charsOf(session) <= MAX_TOTAL_CHARS;

/**
 * Enforce both caps, dropping the least recently updated sessions first.
 *
 * The newest is always returned so a caller can see that it will not fit
 * and keep it in memory. An earlier oversized session cannot fit even in
 * isolation, so never let one displace all the smaller, older chats.
 */
export function pruneSessions(sessions: readonly ChatSession[]): ChatSession[] {
    const ordered = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);

    const kept: ChatSession[] = [];
    let total = 0;
    for (const s of ordered) {
        if (kept.length >= MAX_SESSIONS) break;
        const size = charsOf(s);
        if (kept.length > 0 && size > MAX_TOTAL_CHARS) continue;
        if (kept.length > 0 && total + size > MAX_TOTAL_CHARS) break;
        kept.push(s);
        total += size;
    }
    return kept;
}

/** AI-40. Older builds permitted an oversized newest chat. Treat those
 * already saved rows as an archive until the user explicitly deletes them.
 * A new entry must fit on its own before it can pass the storage boundary. */
export function retainStoredSessions(sessions: readonly ChatSession[]): ChatSession[] {
    const archive: ChatSession[] = [];
    const current: ChatSession[] = [];
    for (const session of sessions) (fitsChatHistory(session) ? current : archive).push(session);
    return [...pruneSessions(current), ...archive].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Insert or update `session`, then prune. Returns a new list, newest first.
 *
 * A session with no messages is not stored: opening the panel and closing it
 * again should not leave an empty row in the history.
 */
export function upsertSession(sessions: readonly ChatSession[], session: ChatSession): ChatSession[] {
    const others = sessions.filter((s) => s.id !== session.id);
    if (session.messages.length === 0) return retainStoredSessions(others);
    return retainStoredSessions([...others, session]);
}

export function removeSession(sessions: readonly ChatSession[], id: string): ChatSession[] {
    return sessions.filter((s) => s.id !== id);
}

/**
 * Drop anything that does not structurally match a session, so a corrupted or
 * hand-edited localStorage entry degrades to "no history" instead of crashing
 * the panel on render.
 */
export function sanitizeSessions(raw: unknown): ChatSession[] {
    if (!Array.isArray(raw)) return [];
    const ok: ChatSession[] = [];
    const ids = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const s = item as Partial<ChatSession>;
        if (typeof s.id !== "string" || !s.id || ids.has(s.id)) continue;
        if (!Array.isArray(s.messages)) continue;
        ids.add(s.id);
        const messages: ChatSessionMessage[] = [];
        for (const message of s.messages) {
            if (!message || (message.role !== "user" && message.role !== "assistant") ||
                typeof message.content !== "string" || !message.content.trim()) continue;
            messages.push({
                role: message.role,
                content: message.content,
                ...(message.role === "assistant" && message.interrupted === true ? { interrupted: true as const } : {}),
                ...(message.role === "assistant" && message.excludeFromContext === true ? { excludeFromContext: true as const } : {}),
            });
        }
        ok.push({
            id: s.id,
            ...(typeof s.scope === "string" && s.scope ? { scope: s.scope } : {}),
            title: typeof s.title === "string" && s.title ? s.title : deriveTitle(messages),
            updatedAt: typeof s.updatedAt === "number" && Number.isFinite(s.updatedAt) ? s.updatedAt : 0,
            messages,
        });
    }
    return retainStoredSessions(ok);
}
