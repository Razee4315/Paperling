import { CloseIcon } from "./CloseIcon";
import { Fragment, memo, useMemo, useLayoutEffect, useState, useRef, useEffect, useCallback } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import { streamChat, buildAskMessages, buildAgentMessages, parseEdits, prepareChatContext, MAX_CONTEXT_CHARS } from "../utils/aiChat";
import type { AIConfig } from "../utils/aiAssist";
import {
    getAIHistoryTurns,
    getChatSessions,
    readChatSessions,
    setChatSessions,
    setAIPanelWidth,
    AI_PANEL_WIDTH_MIN,
    AI_PANEL_WIDTH_MAX,
} from "../utils/persistence";
import {
    chatDraft,
    chatScope,
    clearChatDrafts,
    completedTurns,
    interruptedReply,
    saveChatDraft,
    questionDraft,
    saveQuestionDraft,
    deriveTitle,
    makeSessionId,
    fitsChatHistory,
    MAX_TOTAL_CHARS,
    upsertSession,
    removeSession,
    type ChatSession,
    type ChatSessionMessage as UIMessage,
} from "../utils/chatSessions";
import { REPORT_AI_URL } from "../config/links";
import { aiDestination, endpointLeaksKey, isValidEndpoint } from "../utils/aiConfig";
import { matchProvider } from "../utils/aiProviders";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { AISetupError } from "../utils/aiErrors";
import { t, useI18n } from "../i18n";
import { IS_MOBILE } from "../utils/platform";
import mascotWizard from "../assets/mascot/mascot-wizard.png";

interface AIPanelProps {
    maxWidth?: string;
    isOpen: boolean;
    onClose: () => void;
    /** Current document text (or pass `getNote` to read on demand without re-rendering on keystrokes). */
    note?: string;
    /** Lazy document reader so the shell does not have to re-render AIPanel on every editor keystroke. */
    getNote?: () => string;
    fileName: string;
    filePath?: string | null;
    /** Currently-selected text in the editor, if any. */
    selectionText: string;
    selectionStart?: number;
    aiConfig: AIConfig;
    /** Called (Agent mode) with the proposed document to review in the editor. */
    onProposeEdit?: (proposedDoc: string) => void;
    /** Only the editor can resolve an existing review. */
    reviewActive?: boolean;
    docKey?: string | null;
    /** Live panel width in px; owned by App so the editor can reserve the space. */
    width: number;
    /** Fires continuously while the edge is dragged. */
    onWidthChange: (px: number) => void;
}

// Assistant text is markdown from an external endpoint (and can be steered by
// whatever document is open, via prompt injection), so it gets the same
// treatment as preview content. AI-10:
//  - a remote image only loads when the user presses its button, whatever the
//    "Load remote images" setting says: a note can carry hidden instructions,
//    and an answer of ![x](https://…?q=<your text>) would send the text off just
//    by being shown;
//  - links go through the OS opener (the document preview's behavior) instead
//    of relying on the webview's default navigation.
// Module scope keeps the renderers' identity stable so streamed deltas never
// remount the whole markdown tree.
const AI_REMOTE_IMAGE_RE = /^(?:https?:)?\/\//i;
const AI_SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/=]+$/i;

function AiMarkdownImage({ src, alt }: React.ImgHTMLAttributes<HTMLImageElement>) {
    useI18n();
    // The address, not a yes: the same row shows another answer's picture after a
    // switch to another chat.
    const [allowed, setAllowed] = useState<string | null>(null);
    if (typeof src !== "string" || src === "") return null;
    if (AI_REMOTE_IMAGE_RE.test(src)) {
        let host: string;
        try {
            const url = new URL(src.startsWith("//") ? "https:" + src : src);
            if (url.username || url.password) return null;
            host = url.host;
        } catch { return null; }
        if (allowed !== src) {
            return (
                <span className="inline-flex flex-wrap items-center gap-2 px-2 py-1 text-xs border border-[var(--border-subtle)] rounded-lg text-[var(--text-muted)]">
                    {t("aiPanel.remoteBlocked")} <bdi className="break-all">{host}</bdi>
                    <button type="button" title={host} onClick={() => setAllowed(src)} className="underline text-[var(--text-primary)]">{t("preview.loadImage")}</button>
                </span>
            );
        }
        return <img src={src} alt={alt || ""} referrerPolicy="no-referrer" loading="lazy" className="max-w-full h-auto rounded" />;
    }
    if (AI_SAFE_DATA_IMAGE_RE.test(src)) {
        return <img src={src} alt={alt || ""} loading="lazy" className="max-w-full h-auto rounded" />;
    }
    return null;
}

const AI_REMARK_PLUGINS = [remarkGfm];

const AI_MARKDOWN_COMPONENTS = {
    img: (props: React.ImgHTMLAttributes<HTMLImageElement>) => <AiMarkdownImage {...props} />,
    a: ({ href, children, title }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
        const external = typeof href === "string" && /^(https?:|mailto:)/i.test(href);
        return (
            <a
                title={title}
                rel="noreferrer noopener"
                href={external ? href : undefined}
                onClick={(e) => {
                    e.preventDefault();
                    if (external && href) openUrl(href).catch(() => { /* opener unavailable */ });
                }}
            >
                {children}
            </a>
        );
    },
};

// The number of prior turns sent as conversation context is a user setting
// (Settings → AI, default 8), read live per send — the document itself is
// attached only to the latest turn inside buildAskMessages.

const ChatMessageRow = memo(function ChatMessageRow({
    m,
    i,
    busy,
    readOnly,
    streaming,
    copied,
    regenerateHint,
    retryHistory,
    onEdit,
    onRegenerate,
    onCopy,
}: {
    m: UIMessage;
    i: number;
    busy: boolean;
    readOnly: boolean;
    streaming: boolean;
    copied: boolean;
    regenerateHint?: string;
    retryHistory?: string;
    onEdit: (idx: number) => void;
    onRegenerate: (text: string, idx: number) => void;
    onCopy: (idx: number, content: string) => void;
}) {
    // Re-render on a language switch: the row is memoised.
    useI18n();
    return (
        <div className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
            {m.role === "user" ? (
                <div className="max-w-[85%] px-3 py-2 rounded-[var(--radius-md)] bg-[var(--accent)] text-[var(--accent-text)] text-sm whitespace-pre-wrap break-words">
                    {m.content}
                    {!readOnly && <div className="flex flex-wrap items-center gap-x-2 mt-1 text-xs">
                        <button disabled={busy} onClick={() => onEdit(i)} aria-label={t("aiPanel.editMessage", { number: i + 1 })} className="min-h-7 px-1 underline disabled:opacity-40">{t("modeToggle.code")}</button>
                        {regenerateHint && <>
                            <button disabled={busy} title={regenerateHint} aria-describedby="ai-retry-context"
                                onClick={() => onRegenerate(m.content, i)} aria-label={t("aiPanel.regenerateReply")}
                                className="min-h-7 px-1 underline disabled:opacity-40">{t("aiPanel.regenerate")}</button>
                            <span id="ai-retry-context">
                                <span className="sr-only">{regenerateHint}</span>
                                <span aria-hidden="true">{retryHistory}</span>
                            </span>
                        </>}
                    </div>}
                </div>
            ) : (
                <div className="max-w-[92%] px-3 py-2 rounded-[var(--radius-md)] bg-[var(--bg-input)] border border-[var(--border-subtle)] text-sm w-full">
                    {m.content ? (
                        <>
                            <div className="overflow-x-auto markdown-body !text-sm [&_*]:!text-sm [&_h1]:!text-base [&_h2]:!text-sm [&_pre]:!text-xs">
                                {streaming ? <span className="whitespace-pre-wrap break-words">{m.content}</span> :
                                    <Markdown remarkPlugins={AI_REMARK_PLUGINS} components={AI_MARKDOWN_COMPONENTS}>{m.content}</Markdown>}
                            </div>
                            {m.excludeFromContext && <p className="mt-2 text-xs text-[var(--text-secondary)]">{t("aiPanel.excludedReply")}</p>}
                            {m.interrupted && <p className="mt-2 text-xs text-[var(--text-secondary)]">{t("aiPanel.interrupted")}</p>}
                            {!busy && (
                                <div className="flex justify-end gap-1 mt-1">
                                    <button
                                        type="button"
                                        onClick={() => { openUrl(REPORT_AI_URL).catch(() => { /* opener unavailable */ }); }}
                                        title={t("aiPanel.reportHint")}
                                        aria-label={t("aiPanel.reportHint")}
                                        className="inline-flex items-center gap-1 min-h-7 px-2 py-1 text-xs rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                                    >
                                        <span>{t("aiPanel.report")}</span>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => onCopy(i, m.content)}
                                        aria-label={t("aiPanel.copyReply", { number: i + 1 })}
                                        className="inline-flex items-center gap-1 min-h-7 px-2 py-1 text-xs rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                                    >
                                        <span className="material-symbols-outlined text-[13px]" aria-hidden="true">{copied ? "check" : "content_copy"}</span>
                                        <span>{copied ? t("common.copied") : t("common.copy")}</span>
                                    </button>
                                </div>
                            )}
                        </>
                    ) : (
                        <span className="inline-flex gap-1 text-[var(--text-muted)]">
                            <span className="material-symbols-outlined text-[16px] animate-spin" aria-hidden="true">progress_activity</span>
                            {t("aiPanel.thinking")}
                        </span>
                    )}
                </div>
            )}
        </div>
    );
});

function AIPanelImpl({ scope, isOpen, onClose, note, getNote, fileName, filePath, selectionText, selectionStart, aiConfig, onProposeEdit, reviewActive = false, docKey, width, onWidthChange, maxWidth }: AIPanelProps & { scope: string }) {
    const { locale } = useI18n();
    const [sessions, setSessions] = useState(getChatSessions);
    const storedRef = useRef(sessions);
    const [initial] = useState(() => {
        // A draft in a still-empty conversation takes priority on reopen.
        const blank = chatDraft(scope, "");
        const current = blank ? undefined : sessions.find((session) => session.scope === scope);
        return {
            id: current?.id ?? makeSessionId(),
            messages: current?.messages ?? [],
            draft: blank || (current ? chatDraft(scope, current.id) : ""),
            edit: current && fitsChatHistory(current) ? questionDraft(scope, current.id, current.messages) : undefined,
        };
    });
    const [sessionId, setSessionId] = useState(initial.id);
    const [messages, setMessages] = useState<UIMessage[]>(initial.messages);
    const [sessionScope, setSessionScope] = useState<string | undefined>(scope);
    // AI-40: a legacy over-budget row remains available for copying or
    // deletion. Don't confuse it with an unsaved, still-editable draft.
    const archived = storedRef.current.some((row) => row.id === sessionId && !fitsChatHistory(row));
    const readOnly = sessionScope !== scope || archived;
    const historyButtonRef = useRef<HTMLButtonElement>(null);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
    const [historyError, setHistoryError] = useState(false);
    const [replyReady, setReplyReady] = useState(false);
    const [input, setInput] = useState(initial.edit?.text ?? initial.draft);
    // Read by callbacks that must see the newest list without being rebuilt on
    // every change (and without a self-triggering effect dependency).
    const sessionsRef = useRef(sessions);
    sessionsRef.current = sessions;
    // AI-25: failed writes are a panel-local overlay. Feeding those rows
    // through later pruning used to erase unrelated history, including the
    // last saved version of a conversation that had outgrown the limit.
    const unsavedRef = useRef(new Map<string, (typeof sessions)[number]>());
    const refreshHistory = useCallback(() => {
        const pending = unsavedRef.current;
        const visible = [
            ...pending.values(),
            ...storedRef.current.filter((s) => !pending.has(s.id)),
        ].sort((a, b) => b.updatedAt - a.updatedAt);
        sessionsRef.current = visible;
        setSessions(visible);
        setHistoryError(pending.size > 0);
    }, []);
    // Ref twin of `input` so the open-effect can restore the draft without
    // re-running on every keystroke.
    const inputDraftRef = useRef(initial.edit?.text ?? initial.draft);
    const [mode, setMode] = useState<"ask" | "agent">("ask");
    const proposalBlocked = reviewActive && mode === "agent";
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // The last error that is fixed in Settings → AI; while it is the one shown,
    // it comes with a button that goes there. AI-16.
    const [setupError, setSetupError] = useState<string | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const replacementTranscriptRef = useRef<UIMessage[] | null>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const stickToBottomRef = useRef(true);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const stopButtonRef = useRef<HTMLButtonElement>(null);
    const [copyFeedback, setCopyFeedback] = useState<{
        index: number;
        state: "pending" | "copied" | "failed";
    } | null>(null);
    const [editingIndex, setEditingIndex] = useState<number | null>(initial.edit?.index ?? null);
    const savedDraftRef = useRef(initial.draft);
    const [replyReview, setReplyReview] = useState<{ index: number; text: string; note: string; docKey: string | null | undefined; partial: boolean } | null>(null);
    const noteRef = useRef(note);
    noteRef.current = note;
    const getNoteRef = useRef(getNote);
    getNoteRef.current = getNote;
    const readNote = useCallback(() => (getNoteRef.current ? getNoteRef.current() : (noteRef.current ?? "")), []);
    // The note prop can be deferred while typing. Reuse the display snapshot
    // across composer keystrokes and streaming tokens, but compare it to the
    // live note before each send, including editing and regeneration.
    const [refresh, setRefresh] = useState(0);
    const attachment = useMemo(() => prepareChatContext(readNote(), selectionText, selectionStart),
        [note, getNote, readNote, selectionText, selectionStart, refresh]);
    const limit = getAIHistoryTurns();
    const contextRef = useRef({ docKey, reviewActive, onProposeEdit });
    contextRef.current = { docKey, reviewActive, onProposeEdit };
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const busyRef = useRef(busy);
    busyRef.current = busy;
    const editingIndexRef = useRef(editingIndex);
    editingIndexRef.current = editingIndex;

    const preset = matchProvider(aiConfig.endpoint);
    const missingKey = !!preset && !preset.keyOptional && !aiConfig.apiKey.trim();
    const configured = isValidEndpoint(aiConfig.endpoint) && !!aiConfig.model.trim() && !missingKey &&
        !endpointLeaksKey(aiConfig.endpoint, aiConfig.apiKey);

    // Auto-grow the composer (also when reopened with an existing draft).
    const AI_INPUT_MAX_PX = 168;
    const resizeComposer = useCallback(() => {
        const el = inputRef.current;
        if (!el) return;
        // AI-42. Measure once at the full width, without a scrollbar left
        // from a long draft. CSS supplies the same minimum as Send/Stop.
        el.style.height = "auto";
        el.style.overflowY = "hidden";
        const height = el.scrollHeight;
        if (height > 0) el.style.height = Math.min(height, AI_INPUT_MAX_PX) + "px";
        if (height > AI_INPUT_MAX_PX) el.style.overflowY = "auto";
    }, []);

    // On open, the textarea has just remounted (closing renders null): restore
    // any draft from the state mirror into the uncontrolled DOM node, then focus.
    useEffect(() => {
        if (!isOpen) return;
        const el = inputRef.current;
        if (el) {
            el.value = inputDraftRef.current;
            resizeComposer();
            el.focus();
        } else {
            asideRef.current?.querySelector<HTMLElement>("[data-ai-next]")?.focus();
        }
    }, [isOpen, resizeComposer, sessionId, configured, readOnly]);
    useEffect(() => {
        const el = scrollRef.current;
        if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
        // The error comes after the last message. Without it here, a long chat
        // hid the reason an answer stopped below the edge. AI-18.
    }, [messages, error]);
    useEffect(() => { resizeComposer(); }, [input, width, maxWidth, resizeComposer]);

    const storeSession = useCallback((session: ChatSession) => {
        if (!fitsChatHistory(session)) {
            unsavedRef.current.set(session.id, session);
            return;
        }
        const next = upsertSession(storedRef.current, session);
        if (next.includes(session) && setChatSessions(next, storedRef.current)) {
            storedRef.current = next;
            unsavedRef.current.delete(session.id);
        } else {
            unsavedRef.current.set(session.id, session);
        }
    }, []);

    /** Only this document and provider may modify their own history. Viewing
     * an older or unrelated conversation must never silently adopt it. */
    const commitSession = useCallback((id: string, msgs: UIMessage[]) => {
        if (readOnly || !msgs.length) return;
        const existing = sessionsRef.current.find((s) => s.id === id);
        if (existing && existing.scope !== scope) return;
        if (existing && JSON.stringify(existing.messages) === JSON.stringify(msgs)) {
            // AI-35: matching an in-memory row does not mean it was stored.
            // Retry without changing its timestamp or moving it up the list.
            if (!unsavedRef.current.has(id)) return;
            storeSession(existing);
        } else {
            storeSession({ id, scope, title: deriveTitle(msgs), updatedAt: Date.now(), messages: msgs });
        }
        refreshHistory();
    }, [scope, readOnly, storeSession, refreshHistory]);

    const latestTranscriptRef = useRef({ sessionId, messages, commitSession });
    latestTranscriptRef.current = { sessionId, messages, commitSession };
    useLayoutEffect(() => {
        // A previous scope can have flushed an unfinished reply in layout
        // cleanup immediately before this mount. Start with the latest list.
        const stored = readChatSessions();
        if (stored) {
            storedRef.current = stored;
            refreshHistory();
        } else {
            setHistoryError(true);
        }
        return () => {
            const cur = latestTranscriptRef.current;
            const ctrl = abortRef.current;
            const snapshot = replacementTranscriptRef.current ?? (ctrl ? interruptedReply(cur.messages) : cur.messages);
            abortRef.current = null;
            ctrl?.abort();
            if (snapshot.length > 0) cur.commitSession(cur.sessionId, snapshot);
            // A transient quota error may also have affected a previous
            // conversation before switching to this one.
            for (const pending of unsavedRef.current.values()) {
                if (pending.id !== cur.sessionId) storeSession(pending);
            }
        };
    }, [storeSession, refreshHistory]);

    const send = useCallback(async (retry?: { text: string; history: UIMessage[] }) => {
        const text = (retry?.text ?? input).trim();
        if (readOnly || !text || busy || abortRef.current || proposalBlocked) return;
        if (!configured) { setError(t("aiError.notSetUp")); return; }
        const prior = retry?.history ?? (editingIndex == null ? messages : messages.slice(0, editingIndex));
        const currentNote = readNote();
        const prepared = currentNote === attachment.source
            ? attachment : prepareChatContext(currentNote, selectionText, selectionStart);
        const actualLimit = getAIHistoryTurns();
        const history = completedTurns(prior, actualLimit);
        // Never silently add a newly valid selection or extra history to
        // a request, or send a clipped note without telling the user.
        if (prepared.document.clipped !== attachment.document.clipped ||
            prepared.document.imagesOmitted !== attachment.document.imagesOmitted ||
            !!prepared.selection !== !!attachment.selection ||
            prepared.selection?.clipped !== attachment.selection?.clipped ||
            prepared.selection?.imagesOmitted !== attachment.selection?.imagesOmitted ||
            (limit !== actualLimit && completedTurns(prior, limit).length !== history.length)) {
            setRefresh((n) => n + 1);
            setError(t("aiPanel.contextChanged"));
            inputRef.current?.focus();
            return;
        }
        // A focused regeneration or send button may disappear or become
        // disabled. Keep the draft available throughout generation.
        inputRef.current?.focus();
        setError(null);
        setSetupError(null);
        setCopyFeedback(null);
        setReplyReady(false);
        // The textarea is uncontrolled (see below) — clear the DOM value directly
        // and keep the state mirror in sync for the send button / auto-grow.
        if (!retry) {
            const draft = editingIndex == null ? "" : savedDraftRef.current;
            if (inputRef.current) inputRef.current.value = draft;
            inputDraftRef.current = draft;
            setInput(draft);
            saveChatDraft(scope, messages.length ? sessionId : "", draft);
        }
        const replacingTranscript = !!retry || editingIndex != null;
        // AI-09 (#230): replacing an existing conversation is transactional.
        // A partial stream is useful for a new question, but must never erase a
        // completed answer/later turns when a retry fails or is cancelled.
        replacementTranscriptRef.current = replacingTranscript ? messages : null;
        const restoreTranscript = () => {
            setMessages(messages);
            if (editingIndex != null) {
                savedDraftRef.current = inputDraftRef.current;
                setEditingIndex(editingIndex);
                setInput(input);
                inputDraftRef.current = input;
                if (inputRef.current) inputRef.current.value = input;
            }
        };
        setEditingIndex(null);
        // AI-37: sending, retrying or switching chats never dismisses the
        // editor's pending review. Keep the optional full-reply review too
        // until a replacement answer has succeeded.

        const withUser: UIMessage[] = [...prior, { role: "user", content: text }, { role: "assistant", content: "" }];
        const assistantIdx = withUser.length - 1;
        stickToBottomRef.current = true;
        setMessages(withUser);
        setBusy(true);

        const ctrl = new AbortController();
        abortRef.current = ctrl;
        let pendingDelta = "";
        let tokenRaf = 0;
        let hasFlushedFirst = false;
        const cancelTokenRaf = () => {
            if (tokenRaf) {
                cancelAnimationFrame(tokenRaf);
                tokenRaf = 0;
            }
        };
        const flushPendingTokens = () => {
            cancelTokenRaf();
            if (!pendingDelta) return;
            if (abortRef.current !== ctrl || ctrl.signal.aborted) {
                pendingDelta = "";
                return;
            }
            const chunk = pendingDelta;
            pendingDelta = "";
            setMessages((prev) => {
                const copy = prev.slice();
                const cur = copy[assistantIdx];
                if (cur) copy[assistantIdx] = { role: "assistant", content: cur.content + chunk };
                return copy;
            });
        };
        const onAbort = () => {
            cancelTokenRaf();
            if (!replacingTranscript && pendingDelta && abortRef.current === ctrl) {
                const chunk = pendingDelta;
                pendingDelta = "";
                setMessages((prev) => {
                    const copy = prev.slice();
                    const cur = copy[assistantIdx];
                    if (cur) copy[assistantIdx] = { role: "assistant", content: cur.content + chunk };
                    return copy;
                });
            } else {
                pendingDelta = "";
            }
        };
        ctrl.signal.addEventListener("abort", onAbort, { once: true });
        let proposal: string | undefined;
        try {
            const msgs = mode === "agent"
                ? buildAgentMessages(history, prepared, text)
                : buildAskMessages(history, prepared, text);
            const full = await streamChat(msgs, aiConfig, {
                maxChars: MAX_TOTAL_CHARS,
                signal: ctrl.signal,
                onToken: (delta) => {
                    if (abortRef.current !== ctrl || ctrl.signal.aborted) return;
                    pendingDelta += delta;
                    if (!hasFlushedFirst) {
                        hasFlushedFirst = true;
                        flushPendingTokens();
                        return;
                    }
                    if (!tokenRaf) {
                        tokenRaf = requestAnimationFrame(() => {
                            tokenRaf = 0;
                            flushPendingTokens();
                        });
                    }
                },
            });
            if (abortRef.current !== ctrl) return;
            if (ctrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
            cancelTokenRaf();
            pendingDelta = "";
            if (!full.trim()) throw new Error(t("aiError.empty"));
            let answer = full;
            const stale = contextRef.current.docKey !== docKey || readNote() !== currentNote;
            const excluded = stale || (mode === "agent" && contextRef.current.reviewActive);
            if (replacingTranscript && excluded) {
                throw new Error(t(mode === "agent" && contextRef.current.reviewActive
                    ? "toast.reviewAiFirst" : "aiPanel.docChangedDuring"));
            }
            setReplyReview(null);
            // Retain the final explanation and count in place of raw edit
            // blocks only when they refer to the document that was sent.
            if (mode === "agent") {
                if (contextRef.current.reviewActive) {
                    setError(t("toast.reviewAiFirst"));
                } else if (stale) {
                    setError(t("aiPanel.docChangedDuring"));
                } else {
                    const res = parseEdits(full, currentNote, prepared);
                    if (res.hasEdits && res.applied > 0) {
                        answer = `${res.explanation ? res.explanation + "\n\n" : ""}${t("aiPanel.proposed", { count: res.applied })}${res.failed ? `\n\n${t("aiPanel.notApplied", { count: res.failed })}` : ""}`;
                        proposal = res.proposedDoc;
                    } else if (res.hasEdits) {
                        answer = t("aiPanel.noneMatched");
                    } else {
                        setReplyReview({ index: assistantIdx, text: full, note: currentNote, docKey, partial: prepared.partial });
                    }
                }
            }
            // A compact shell closes the panel on proposal. Its layout
            // cleanup can run before React commits the queued message render.
            const completed: UIMessage[] = [...withUser.slice(0, assistantIdx), {
                role: "assistant", content: answer,
                ...(excluded ? { excludeFromContext: true as const } : {}),
            }];
            if (editingIndex != null) saveQuestionDraft(scope, sessionId);
            latestTranscriptRef.current.messages = completed;
            setMessages(completed);
            setReplyReady(true);
        } catch (e) {
            cancelTokenRaf();
            if (abortRef.current !== ctrl) {
                pendingDelta = "";
                return;
            }
            if (ctrl.signal.aborted || (e instanceof Error && e.name === "AbortError")) {
                setError(t("aiPanel.interrupted"));
            } else {
                setError(e instanceof Error ? e.message : t("aiError.dropped"));
                if (e instanceof AISetupError) setSetupError(e.message);
            }
            if (replacingTranscript) {
                pendingDelta = "";
                restoreTranscript();
            } else {
                // New questions keep any useful partial answer; empty bubbles go.
                const flushedChunk = pendingDelta;
                pendingDelta = "";
                setMessages((prev) => {
                    const cur = prev[assistantIdx];
                    const combined = (cur?.content ?? "") + flushedChunk;
                    if (!combined.trim()) return prev.slice(0, assistantIdx);
                    const copy = prev.slice();
                    copy[assistantIdx] = { role: "assistant", content: combined, interrupted: true };
                    return copy;
                });
            }
        } finally {
            cancelTokenRaf();
            ctrl.signal.removeEventListener("abort", onAbort);
            if (abortRef.current === ctrl) {
                if (document.activeElement === stopButtonRef.current) inputRef.current?.focus();
                replacementTranscriptRef.current = null;
                setBusy(false);
                abortRef.current = null;
            }
        }
        // Finish cancellation bookkeeping first, so a synchronous unmount
        // cannot mark this complete reply as interrupted or restore a retry.
        if (proposal !== undefined) contextRef.current.onProposeEdit?.(proposal);
    }, [readOnly, scope, sessionId, input, busy, configured, messages, editingIndex, readNote, docKey, selectionText, selectionStart, aiConfig, mode, proposalBlocked, attachment, limit]);

    const sendRef = useRef(send);
    sendRef.current = send;

    const stop = useCallback(() => abortRef.current?.abort(), []);

    const resetRequest = useCallback(() => {
        const originalTranscript = replacementTranscriptRef.current ??
            (abortRef.current ? interruptedReply(messagesRef.current) : null);
        replacementTranscriptRef.current = null;
        const request = abortRef.current;
        abortRef.current = null;
        request?.abort();
        setBusy(false);
        setEditingIndex(null);
        setReplyReview(null);
        return originalTranscript;
    }, []);
    const editMessage = useCallback((index: number) => {
        if (busyRef.current || editingIndexRef.current != null) return;
        savedDraftRef.current = inputDraftRef.current;
        const msg = messagesRef.current[index];
        if (!msg) return;
        const text = msg.content;
        setEditingIndex(index);
        setInput(text);
        inputDraftRef.current = text;
        if (inputRef.current) { inputRef.current.value = text; inputRef.current.focus(); }
    }, []);
    const handleRegenerate = useCallback((text: string, idx: number) => {
        if (editingIndexRef.current != null) return;
        void sendRef.current({ text, history: messagesRef.current.slice(0, idx) });
    }, []);
    const cancelEdit = () => {
        saveQuestionDraft(scope, sessionId);
        setEditingIndex(null);
        setInput(savedDraftRef.current);
        inputDraftRef.current = savedDraftRef.current;
        if (inputRef.current) {
            inputRef.current.value = savedDraftRef.current;
            inputRef.current.focus();
        }
    };

    const copyReply = useCallback(async (index: number, content: string) => {
        // AI-41. Only the latest attempt owns feedback for the reply.
        // Keep clipboard errors separate from warnings about the chat.
        const pending = { index, state: "pending" } as const;
        setCopyFeedback(pending);
        try {
            await navigator.clipboard.writeText(content);
        } catch {
            setCopyFeedback(current => current === pending ? { index, state: "failed" } : current);
            return;
        }
        const copied = { index, state: "copied" } as const;
        setCopyFeedback(current => current === pending ? copied : current);
        window.setTimeout(() => setCopyFeedback(current => current === copied ? null : current), 1400);
    }, []);

    // Save the active chat once it settles. Gated on `busy` so a streaming reply
    // doesn't write to localStorage on every token; the transition back to idle
    // (success, error, or abort) is what persists the final transcript.
    useEffect(() => {
        if (busy) return;
        commitSession(sessionId, messages);
    }, [busy, messages, sessionId, commitSession]);

    const restoreDraft = useCallback((id: string, value: string, owner: string | undefined, edit?: ReturnType<typeof questionDraft>) => {
        setSessionScope(owner);
        setSessionId(id);
        setEditingIndex(edit?.index ?? null);
        setInput(edit?.text ?? value);
        inputDraftRef.current = edit?.text ?? value;
        savedDraftRef.current = value;
        setCopyFeedback(null);
        setSetupError(null);
        setError(null);
        setReplyReady(false);
        setConfirmDelete(null);
        stickToBottomRef.current = true;
    }, []);
    const newChat = useCallback(() => {
        const original = resetRequest();
        commitSession(sessionId, original ?? messages);
        restoreDraft(makeSessionId(), chatDraft(scope, ""), scope);
        setMessages([]);
        setHistoryOpen(false);
    }, [scope, commitSession, sessionId, messages, resetRequest, restoreDraft]);

    const selectSession = useCallback((id: string) => {
        setHistoryOpen(false);
        if (id === sessionId) {
            inputRef.current?.focus();
            return;
        }
        const target = sessionsRef.current.find((s) => s.id === id);
        if (!target) return;
        const original = resetRequest();
        commitSession(sessionId, original ?? messages);
        const storedArchive = storedRef.current.some((row) => row.id === id && !fitsChatHistory(row));
        const edit = target.scope === scope && !storedArchive ? questionDraft(scope, id, target.messages) : undefined;
        restoreDraft(id, target.scope === scope ? chatDraft(scope, id) : "", target.scope, edit);
        setMessages(target.messages);
    }, [scope, commitSession, sessionId, messages, resetRequest, restoreDraft]);

    const deleteSession = useCallback((id: string) => {
        if (confirmDelete !== id) { setConfirmDelete(id); return; }
        setConfirmDelete(null);
        const target = sessionsRef.current.find((session) => session.id === id);
        const next = removeSession(storedRef.current, id);
        if (!setChatSessions(next, storedRef.current, id)) { setHistoryError(true); return; }
        if (target?.scope) {
            saveChatDraft(target.scope, id, "");
            saveQuestionDraft(target.scope, id);
        }
        storedRef.current = next;
        unsavedRef.current.delete(id);
        refreshHistory();
        setHistoryOpen(false);
        if (id === sessionId) {
            resetRequest();
            restoreDraft(makeSessionId(), chatDraft(scope, ""), scope);
            setMessages([]);
        } else {
            historyButtonRef.current?.focus();
        }
    }, [scope, confirmDelete, sessionId, resetRequest, restoreDraft, refreshHistory]);

    // Close the history dropdown on Escape or a click elsewhere.
    const historyRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!historyOpen) { setConfirmDelete(null); return; }
        const items = () => Array.from(historyRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
        items()[0]?.focus();
        const onDown = (e: MouseEvent) => {
            if (!historyRef.current?.contains(e.target as Node)) setHistoryOpen(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || !historyRef.current?.contains(document.activeElement)) return;
            if (e.key === "Escape" || e.key === "Tab") {
                if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); }
                setHistoryOpen(false);
                historyButtonRef.current?.focus();
                return;
            }
            const buttons = items();
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            if (!buttons.length) return;
            let next = index;
            switch (e.key) {
                case "ArrowDown": case "ArrowRight": next++; break;
                case "ArrowUp": case "ArrowLeft": next--; break;
                case "Home": next = 0; break;
                case "End": next = buttons.length - 1; break;
                default: return;
            }
            e.preventDefault();
            e.stopPropagation();
            buttons[(next + buttons.length) % buttons.length].focus();
        };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey, true);
        return () => {
            document.removeEventListener("mousedown", onDown);
            document.removeEventListener("keydown", onKey, true);
        };
    }, [historyOpen]);

    // Deleted in Settings: this open chat must not be written back on close.
    useEffect(() => {
        const onCleared = () => {
            resetRequest();
            clearChatDrafts();
            sessionsRef.current = [];
            storedRef.current = [];
            unsavedRef.current.clear();
            latestTranscriptRef.current.messages = [];
            setSessions([]);
            restoreDraft(makeSessionId(), "", scope);
            setMessages([]);
            setHistoryError(false);
            setHistoryOpen(false);
        };
        window.addEventListener("paperling:ai-chats-cleared", onCleared);
        return () => window.removeEventListener("paperling:ai-chats-cleared", onCleared);
    }, [resetRequest, restoreDraft, scope]);

    const asideRef = useRef<HTMLElement>(null);
    useEffect(() => {
        if (!isOpen || historyOpen) return;
        const onKey = (e: KeyboardEvent) => {
            // Only from inside the panel. Escape in the find bar, in Settings or in
            // Vim's insert mode also closed it and stopped the answer. PANEL-03.
            if (!IS_MOBILE && !asideRef.current?.contains(document.activeElement)) return;
            if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229 && !e.defaultPrevented) {
                e.preventDefault();
                onClose();
            }
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [isOpen, historyOpen, onClose]);

    if (!isOpen) return null;

    let lastUserIdx = -1;
    for (let idx = messages.length - 1; idx >= 0; idx--) {
        if (messages[idx].role === "user") {
            lastUserIdx = idx;
            break;
        }
    }

    const priorLabel = (end: number) => t("aiPanel.priorTurns", {
        count: completedTurns(messages.slice(0, end), limit).length / 2,
    });
    const attached = t(attachment.selection ? "aiPanel.attachedSelection" : "aiPanel.attachedNote");
    const destination = aiDestination(aiConfig.endpoint);
    const clipped = attachment.document.clipped || attachment.selection?.clipped
        ? t("aiPanel.partialContext", { count: MAX_CONTEXT_CHARS.toLocaleString(locale) }) : "";
    const omitted = attachment.document.imagesOmitted || attachment.selection?.imagesOmitted
        ? t("aiPanel.imagesOmitted") : "";
    // Regenerate sends only the turns that preceded its question.
    const retryHint = lastUserIdx < 0 ? undefined :
        [destination, attached, priorLabel(lastUserIdx), clipped, omitted].filter(Boolean).join(" · ");

    // Enter-to-send is a desktop convention. On a phone the return key is where
    // newline lives (there is no Shift to hold), and Enter-that-sends posts
    // half a thought repeatedly — so on mobile Enter inserts a newline and the
    // always-visible send button is the send path.
    const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        // Enter that accepts a Japanese, Chinese or Korean word is not "send".
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (!IS_MOBILE && e.key === "Enter" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            if (!e.repeat) void send();
        }
    };

    return (
        <aside
            ref={asideRef}
            data-ai-panel=""
            role="complementary"
            aria-label={t("titleBar.aiAssistant")}
            data-panel="right"
            // Width is a persisted user setting dragged from the left edge (#111).
            // max-w keeps it on screen if the window is narrower than the stored px.
            // On mobile the shell CSS overrides this to a full-screen sheet
            // (100% width, no resize handle).
            style={{ width: `${width}px`, maxWidth }}
            className="fixed right-0 top-12 bottom-7 max-w-[90vw] z-50 flex flex-col bg-[var(--bg-secondary)] border-l border-[var(--border)] shadow-2xl"
        >
            {!IS_MOBILE && (
                <PanelResizeHandle
                    width={width}
                    min={AI_PANEL_WIDTH_MIN}
                    max={AI_PANEL_WIDTH_MAX}
                    onResize={onWidthChange}
                    onCommit={setAIPanelWidth}
                    label={t("aiPanel.resize")}
                />
            )}

            {/* Header */}
            <div className="h-10 shrink-0 px-3 flex items-center justify-between border-b border-[var(--border)] bg-[var(--bg-titlebar)]">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)] no-select tracking-tight">
                    <span>{t("aiPanel.title")}</span>
                </div>
                <div className="flex items-center gap-1">
                    {/* Chat history (#111): past chats stay reachable instead of
                        being discarded when the panel closes or a new chat starts. */}
                    <div ref={historyRef} className="relative">
                        <button
                            ref={historyButtonRef}
                            onClick={() => setHistoryOpen((v) => !v)}
                            title={t("aiPanel.history")}
                            aria-label={t("aiPanel.history")}
                            aria-haspopup="menu"
                            aria-expanded={historyOpen}
                            disabled={sessions.length === 0}
                            className="w-7 h-7 rounded-[var(--radius-sm)] enabled:hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] enabled:hover:text-[var(--text-primary)] flex items-center justify-center transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                        >
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">history</span>
                        </button>
                        {historyOpen && sessions.length > 0 && (
                            <div
                                role="menu"
                                aria-label={t("aiPanel.previousChats")}
                                className="absolute right-0 top-8 w-[min(16rem,65vw)] max-h-[min(20rem,65dvh)] overflow-y-auto z-20 bg-[var(--bg-secondary)] border border-[var(--border)] rounded-[var(--radius-md)] shadow-2xl py-1 animate-fade-in"
                            >
                                {sessions.map((s) => (
                                    <div
                                        key={s.id}
                                        className={`group flex items-center gap-1 px-1 ${s.id === sessionId ? "bg-[var(--bg-hover)]" : ""}`}
                                    >
                                        <button
                                            role="menuitem"
                                            tabIndex={-1}
                                            aria-current={s.id === sessionId ? "true" : undefined}
                                            onClick={() => selectSession(s.id)}
                                            title={s.title}
                                            className="flex-1 min-w-0 text-left px-2 py-1.5 text-xs rounded-[var(--radius-sm)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                                        >
                                            <span className="block truncate">{s.title}</span>
                                        </button>
                                        <button
                                            role="menuitem"
                                            tabIndex={-1}
                                            onClick={(e) => { if (e.detail <= 1) deleteSession(s.id); }}
                                            onKeyDown={(event) => {
                                                if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
                                            }}
                                            onBlur={() => setConfirmDelete(null)}
                                            title={t("aiPanel.deleteChat")}
                                            aria-label={`${confirmDelete === s.id ? t("search.confirm") + ": " : ""}${t("aiPanel.deleteChatNamed", { title: s.title })}`}
                                            className="shrink-0 min-w-7 h-7 px-1 text-xs rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:text-[var(--danger)] hover:bg-[var(--danger)]/10 flex items-center justify-center"
                                        >
                                            {confirmDelete === s.id ? t("search.confirm") : <span className="material-symbols-outlined text-[15px]" aria-hidden="true">delete</span>}
                                        </button>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                    {!readOnly && messages.length > 0 && (
                        <button onClick={newChat} title={t("aiPanel.newChat")} aria-label={t("aiPanel.newChat")} className="w-7 h-7 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center transition-colors">
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">add_comment</span>
                        </button>
                    )}
                    <button onClick={onClose} title={t("common.close")} aria-label={t("aiPanel.close")} className="panel-close w-7 h-7 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center transition-colors">
                        <CloseIcon />
                    </button>
                </div>
            </div>

            {/* Context indicator + Ask/Agent mode toggle */}
            <div className="px-3 py-1.5 shrink-0 border-b border-[var(--border-subtle)] flex flex-wrap items-center gap-1.5">
                <span className="material-symbols-outlined text-[13px] text-[var(--text-muted)]" aria-hidden="true">description</span>
                <span title={filePath || fileName} className="truncate text-[11px] text-[var(--text-muted)] min-w-0">{fileName || t("aiPanel.untitled")}</span>
                {attachment.selection && (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[var(--accent-ink)] text-[11px] shrink-0">{t("aiPanel.selection")}</span>
                )}
                <div className="ml-auto flex items-center gap-0.5 bg-[var(--bg-input)] rounded-[var(--radius-sm)] p-0.5 border border-[var(--border-subtle)] shrink-0">
                    {(["ask", "agent"] as const).map((md) => (
                        <button
                            key={md}
                            disabled={busy || readOnly || (md === "agent" && reviewActive)}
                            onClick={() => setMode(md)}
                            aria-pressed={mode === md}
                            title={md === "ask" ? t("aiPanel.askHint") : t("aiPanel.agentHint")}
                            className={`min-h-7 px-2 py-1 text-xs rounded-[var(--radius-sm)] capitalize disabled:opacity-60 transition-colors ${mode === md ? "bg-[var(--accent)] text-[var(--accent-text)]" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
                        >
                            {md === "ask" ? t("aiPanel.modeAsk") : t("aiPanel.modeAgent")}
                        </button>
                    ))}
                </div>
            </div>

            <span role="status" className="sr-only">{replyReady ? t("aiPanel.replyReady") : ""}</span>
            {reviewActive && <p role="status" className="px-3 py-1 text-xs text-[var(--text-secondary)]">{t("toast.reviewAiFirst")}</p>}
            {historyError && <p role="alert" className="px-3 py-1 text-xs text-[var(--danger)]">{t("aiPanel.historyFailed")}</p>}
            {/* Messages */}
            <div
                ref={scrollRef}
                data-ai-messages=""
                onScroll={(e) => {
                    const el = e.currentTarget;
                    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                }}
                tabIndex={0}
                className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-3"
            >
                {!configured && !messages.length ? (
                    <div className="flex flex-col items-center justify-center min-h-full text-center gap-3 text-sm text-[var(--text-secondary)]">
                        <span className="material-symbols-outlined text-[32px] opacity-40" aria-hidden="true">key</span>
                        <p>{t("aiPanel.connect")}</p>
                        <button
                            data-ai-next
                            onClick={() => window.dispatchEvent(new CustomEvent("paperling:open-settings", { detail: { section: "ai" } }))}
                            className="px-3 py-1.5 text-sm rounded-[var(--radius-md)] bg-[var(--accent)] text-[var(--accent-text)] hover:opacity-90"
                        >
                            {t("aiPanel.openSettings")}
                        </button>
                    </div>
                ) : messages.length === 0 ? (
                    <div className="flex flex-col items-center justify-center min-h-full text-center gap-1.5 px-6">
                        <img
                            src={mascotWizard}
                            alt=""
                            aria-hidden="true"
                            draggable={false}
                            className="w-24 h-24 object-contain select-none mb-1"
                        />
                        <p className="text-sm font-medium text-[var(--text-primary)]">
                            {mode === "agent" ? t("aiPanel.emptyAgentTitle") : t("aiPanel.emptyAskTitle")}
                        </p>
                        <p className="text-xs text-[var(--text-muted)] leading-relaxed">
                            {mode === "agent"
                                ? t("aiPanel.emptyAgentBody")
                                : t("aiPanel.emptyAskBody")}
                        </p>
                    </div>
                ) : (
                    messages.map((m, i) => (
                        <Fragment key={sessionId + "-" + i}>
                            <ChatMessageRow
                                m={m}
                                i={i}
                                busy={busy || (m.role === "user" && (editingIndex !== null || proposalBlocked))}
                                readOnly={readOnly || !configured}
                                streaming={archived || (busy && i === messages.length - 1)}
                                copied={copyFeedback?.index === i && copyFeedback.state === "copied"}
                                regenerateHint={i === lastUserIdx ? retryHint : undefined}
                                retryHistory={i === lastUserIdx ? priorLabel(i) : undefined}
                                onEdit={editMessage}
                                onRegenerate={handleRegenerate}
                                onCopy={copyReply}
                            />
                            {copyFeedback?.index === i && copyFeedback.state === "failed" && (
                                <p role="alert" className="px-3 py-1 text-xs text-[var(--danger)]">{t("mermaid.copyFailed")}</p>
                            )}
                            {!busy && replyReview?.index === i && (
                                <div className="px-3 py-2 text-xs text-[var(--text-secondary)] bg-[var(--bg-input)] rounded-[var(--radius-sm)]">
                                    <p role="status">{t(replyReview.partial ? "aiPanel.noEditsPartial" : "aiPanel.noEdits")}</p>
                                    {!replyReview.partial && <button disabled={reviewActive} className="mt-2 underline text-[var(--text-primary)] disabled:opacity-50" onClick={() => {
                                        if (contextRef.current.reviewActive) return;
                                        if (readNote() !== replyReview.note || contextRef.current.docKey !== replyReview.docKey) {
                                            setError(t("aiPanel.docChangedReview"));
                                            setReplyReview(null);
                                            inputRef.current?.focus();
                                            return;
                                        }
                                        onProposeEdit?.(replyReview.text);
                                        setReplyReview(null);
                                    }}>{t("aiPanel.reviewFull")}</button>}
                                </div>
                            )}
                        </Fragment>
                    ))
                )}
                {error && (
                    <div role="alert" className="px-3 py-2 text-xs text-[var(--danger)] bg-[var(--danger)]/10 rounded-[var(--radius-sm)] whitespace-pre-wrap break-words">
                        {error}
                        {error === setupError && (
                            <button
                                onClick={() => window.dispatchEvent(new CustomEvent("paperling:open-settings", { detail: { section: "ai" } }))}
                                className="block mt-1.5 underline text-[var(--text-primary)]"
                            >
                                {t("aiError.openSettings")}
                            </button>
                        )}
                    </div>
                )}
            </div>

            {/* Input */}
            {readOnly ? (
                <div className="shrink-0 p-3 text-xs text-[var(--text-secondary)]">
                    <p role="status">{t(archived ? "aiPanel.archived" : "aiPanel.otherContext")}</p>
                    <button data-ai-next onClick={newChat} className="mt-2 px-2 py-1.5 rounded-md bg-[var(--accent)] text-[var(--accent-text)]">{t("aiPanel.newChat")}</button>
                </div>
            ) : !configured && messages.length > 0 ? (
                <button data-ai-next onClick={() => window.dispatchEvent(new CustomEvent("paperling:open-settings", { detail: { section: "ai" } }))}
                    className="m-3 px-3 py-1.5 text-sm rounded-md bg-[var(--accent)] text-[var(--accent-text)]">{t("aiPanel.openSettings")}</button>
            ) : configured && (
                <div className="shrink-0 p-3 pt-2">
                    {editingIndex != null && <div className="text-xs mb-2 text-[var(--text-secondary)]">{t("aiPanel.editing")} <button onClick={cancelEdit} className="underline">{t("aiPanel.cancelEdit")}</button></div>}
                    <div className="ai-composer focus-within:ring-2 focus-within:ring-[var(--accent)] flex items-end gap-2 bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-lg)] px-3 py-2 shadow-sm transition-all duration-150">
                        {/* Uncontrolled on purpose: a controlled textarea has React
                            re-assign value/defaultValue on renders, which WebKitGTK
                            treats as a programmatic edit and purges the native undo
                            stack — Ctrl+Z stopped working on Linux (#111). `input`
                            is a read-only mirror kept via onChange. */}
                        <textarea
                            key={sessionId}
                            ref={inputRef}
                            defaultValue=""
                            aria-describedby="ai-destination"
                            onChange={(e) => {
                                const value = e.target.value;
                                inputDraftRef.current = value;
                                setInput(value);
                                if (editingIndex == null) saveChatDraft(scope, messages.length ? sessionId : "", value);
                                else saveQuestionDraft(scope, sessionId, {
                                    index: editingIndex, original: messages[editingIndex].content, text: value,
                                });
                            }}
                            onKeyDown={onKeyDown}
                            rows={1}
                            aria-label={mode === "agent" ? t("aiPanel.placeholderAgent") : t("aiPanel.placeholderAsk")}
                            placeholder={mode === "agent" ? t("aiPanel.placeholderAgent") : t("aiPanel.placeholderAsk")}
                            className="flex-1 min-w-0 block w-full bg-transparent text-sm text-[var(--text-primary)] outline-none focus:outline-none focus-visible:outline-none resize-none placeholder:text-[var(--text-muted)]"
                        />
                        {busy ? (
                            <button ref={stopButtonRef} onClick={stop} title={t("aiBubble.stop")} aria-label={t("aiBubble.stop")} className="ai-composer-action shrink-0 rounded-[var(--radius-md)] bg-[var(--bg-hover)] text-[var(--text-primary)] flex items-center justify-center hover:bg-[var(--border)] transition-colors">
                                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">stop</span>
                            </button>
                        ) : (
                            <button aria-describedby="ai-destination" onClick={() => void send()} disabled={proposalBlocked || !input.trim()} title={t(proposalBlocked ? "toast.reviewAiFirst" : "aiPanel.sendTitle")} aria-label={t("aiPanel.send")} className="ai-composer-action shrink-0 rounded-[var(--radius-md)] bg-[var(--accent)] text-[var(--accent-text)] flex items-center justify-center enabled:hover:opacity-90 enabled:active:scale-95 transition-all disabled:opacity-30 disabled:cursor-not-allowed">
                                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_upward</span>
                            </button>
                        )}
                    </div>
                    {/* Said before every message, not only in Settings. AI-18. */}
                    <div id="ai-destination" className="px-1 pt-1.5 text-[11px] break-words text-[var(--text-secondary)]">
                        <p>{destination}</p>
                        <p>{attached} · {priorLabel(editingIndex ?? (busy ? lastUserIdx : messages.length))}</p>
                        {clipped && <p>{clipped}</p>}
                        {omitted && <p>{omitted}</p>}
                    </div>
                    <p data-ai-hints="" className="px-1 pt-0.5 text-[10px] text-[var(--text-muted)] no-select">
                        {IS_MOBILE ? (
                            t("aiPanel.tapToSend")
                        ) : (
                            <>
                                <kbd className="font-sans">Enter</kbd> {t("aiPanel.hintSend")} · <kbd className="font-sans">Shift+Enter</kbd> {t("aiPanel.hintNewline")}
                            </>
                        )}
                    </p>
                </div>
            )}
        </aside>
    );
}

// AI-23: remount the conversation on a document or service change. Requests,
// drafts, streamed callbacks and pending review buttons cannot cross scopes.
export const AIPanel = memo(function AIPanel(props: AIPanelProps) {
    const [fallbackId] = useState(makeSessionId);
    if (!props.isOpen) return null;
    const scope = chatScope(props.aiConfig.endpoint, props.filePath, props.docKey || fallbackId);
    return <AIPanelImpl key={scope} scope={scope} {...props} />;
});
