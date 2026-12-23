import { memo, useState, useRef, useEffect, useCallback } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import { streamChat, buildAskMessages, buildAgentMessages, parseEdits, type ChatMessage } from "../utils/aiChat";
import type { AIConfig } from "../utils/aiAssist";
import {
    getAIHistoryTurns,
    getChatSessions,
    setChatSessions,
    setAIPanelWidth,
    AI_PANEL_WIDTH_MIN,
    AI_PANEL_WIDTH_MAX,
} from "../utils/persistence";
import {
    deriveTitle,
    makeSessionId,
    upsertSession,
    removeSession,
    type ChatSession,
} from "../utils/chatSessions";
import { REPORT_AI_URL } from "../config/links";
import { aiDestination } from "../utils/aiConfig";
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
    /** Currently-selected text in the editor, if any. */
    selectionText: string;
    aiConfig: AIConfig;
    /** Called (Agent mode) with the proposed document to review in the editor. */
    onProposeEdit?: (proposedDoc: string) => void;
    onDiscardEdit?: () => void;
    docKey?: string | null;
    /** Live panel width in px; owned by App so the editor can reserve the space. */
    width: number;
    /** Fires continuously while the edge is dragged. */
    onWidthChange: (px: number) => void;
}

interface UIMessage {
    role: "user" | "assistant";
    content: string;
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
        if (allowed !== src) {
            return (
                <span className="inline-flex flex-wrap items-center gap-2 px-2 py-1 text-xs border border-[var(--border-subtle)] rounded-lg text-[var(--text-muted)]">
                    {t("aiPanel.remoteBlocked")}
                    <button type="button" title={src} onClick={() => setAllowed(src)} className="underline text-[var(--text-primary)]">{t("preview.loadImage")}</button>
                </span>
            );
        }
        return <img src={src} alt={alt || ""} loading="lazy" className="max-w-full h-auto rounded" />;
    }
    if (AI_SAFE_DATA_IMAGE_RE.test(src)) {
        return <img src={src} alt={alt || ""} loading="lazy" className="max-w-full h-auto rounded" />;
    }
    return null;
}

const AI_REMARK_PLUGINS = [remarkGfm];

const AI_MARKDOWN_COMPONENTS = {
    img: (props: React.ImgHTMLAttributes<HTMLImageElement>) => <AiMarkdownImage {...props} />,
    a: ({ href, children, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
        const external = typeof href === "string" && /^(https?:|mailto:)/i.test(href);
        return (
            <a
                {...rest}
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
    copied,
    canRegenerate,
    onEdit,
    onRegenerate,
    onCopy,
}: {
    m: UIMessage;
    i: number;
    busy: boolean;
    copied: boolean;
    canRegenerate: boolean;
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
                    <div className="flex gap-2 mt-1 text-xs">
                        <button disabled={busy} onClick={() => onEdit(i)} aria-label={t("aiPanel.editMessage", { number: i + 1 })} className="underline disabled:opacity-40">{t("modeToggle.code")}</button>
                        {canRegenerate && <button disabled={busy} onClick={() => onRegenerate(m.content, i)} aria-label={t("aiPanel.regenerateReply")} className="underline disabled:opacity-40">{t("aiPanel.regenerate")}</button>}
                    </div>
                </div>
            ) : (
                <div className="max-w-[92%] px-3 py-2 rounded-[var(--radius-md)] bg-[var(--bg-input)] border border-[var(--border-subtle)] text-sm w-full">
                    {m.content ? (
                        <>
                            <div className="markdown-body !text-sm [&_*]:!text-sm [&_h1]:!text-base [&_h2]:!text-sm [&_pre]:!text-xs">
                                <Markdown remarkPlugins={AI_REMARK_PLUGINS} components={AI_MARKDOWN_COMPONENTS}>{m.content}</Markdown>
                            </div>
                            {!busy && (
                                <div className="flex justify-end gap-1 mt-1">
                                    <button
                                        type="button"
                                        onClick={() => { openUrl(REPORT_AI_URL).catch(() => { /* opener unavailable */ }); }}
                                        title={t("aiPanel.reportHint")}
                                        aria-label={t("aiPanel.reportHint")}
                                        className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                                    >
                                        <span>{t("aiPanel.report")}</span>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => onCopy(i, m.content)}
                                        aria-label={t("aiPanel.copyReply", { number: i + 1 })}
                                        className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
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

function AIPanelImpl({ isOpen, onClose, note, getNote, fileName, selectionText, aiConfig, onProposeEdit, onDiscardEdit, docKey, width, onWidthChange, maxWidth }: AIPanelProps) {
    useI18n();
    // Stored chats (#111). Closing the panel unmounts it, so message state used
    // to die with it. Read the saved history once, then resume the most recent
    // chat, which makes close/reopen and app restarts non-destructive.
    const storedRef = useRef<ChatSession[] | null>(null);
    if (storedRef.current === null) storedRef.current = getChatSessions();
    const [sessions, setSessions] = useState<ChatSession[]>(() => storedRef.current ?? []);
    const [sessionId, setSessionId] = useState<string>(() => storedRef.current?.[0]?.id ?? makeSessionId());
    const [messages, setMessages] = useState<UIMessage[]>(() => storedRef.current?.[0]?.messages ?? []);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [input, setInput] = useState("");
    // Read by callbacks that must see the newest list without being rebuilt on
    // every change (and without a self-triggering effect dependency).
    const sessionsRef = useRef(sessions);
    sessionsRef.current = sessions;
    // Ref twin of `input` so the open-effect can restore the draft without
    // re-running on every keystroke.
    const inputDraftRef = useRef("");
    const [mode, setMode] = useState<"ask" | "agent">("ask");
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
    const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
    const [editingIndex, setEditingIndex] = useState<number | null>(null);
    const savedDraftRef = useRef("");
    const [replyReview, setReplyReview] = useState<{ text: string; note: string; docKey: string | null | undefined } | null>(null);
    const noteRef = useRef(note);
    noteRef.current = note;
    const getNoteRef = useRef(getNote);
    getNoteRef.current = getNote;
    const readNote = useCallback(() => (getNoteRef.current ? getNoteRef.current() : (noteRef.current ?? "")), []);
    const contextRef = useRef({ docKey });
    contextRef.current = { docKey };
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const busyRef = useRef(busy);
    busyRef.current = busy;
    const editingIndexRef = useRef(editingIndex);
    editingIndexRef.current = editingIndex;

    const configured = !!aiConfig.endpoint && !!aiConfig.model;

    // Auto-grow the composer (also when reopened with an existing draft).
    const AI_INPUT_MAX_PX = 168;
    const resizeComposer = useCallback(() => {
        const el = inputRef.current;
        if (!el) return;
        el.style.height = "auto";
        el.style.height = Math.min(el.scrollHeight, AI_INPUT_MAX_PX) + "px";
        el.style.overflowY = el.scrollHeight > AI_INPUT_MAX_PX ? "auto" : "hidden";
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
        }
    }, [isOpen, resizeComposer]);
    useEffect(() => {
        const el = scrollRef.current;
        if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
        // The error comes after the last message. Without it here, a long chat
        // hid the reason an answer stopped below the edge. AI-18.
    }, [messages, error]);
    useEffect(() => { resizeComposer(); }, [input, resizeComposer]);

    /** Write one chat into the stored history without changing updatedAt when unchanged. */
    const commitSession = useCallback((id: string, msgs: UIMessage[]) => {
        if (!msgs.length) return;
        const existing = sessionsRef.current.find((s) => s.id === id);
        const unchanged = existing && JSON.stringify(existing.messages) === JSON.stringify(msgs);
        const next = upsertSession(sessionsRef.current, {
            id,
            title: deriveTitle(msgs),
            updatedAt: unchanged ? existing.updatedAt : Date.now(),
            messages: msgs,
        });
        sessionsRef.current = next;
        setSessions(next);
        setChatSessions(next);
    }, []);

    const latestTranscriptRef = useRef({ sessionId, messages, commitSession });
    latestTranscriptRef.current = { sessionId, messages, commitSession };
    useEffect(() => () => {
        const cur = latestTranscriptRef.current;
        const snapshot = replacementTranscriptRef.current ?? cur.messages;
        if (snapshot.length > 0) cur.commitSession(cur.sessionId, snapshot);
        abortRef.current?.abort();
        abortRef.current = null;
    }, []);

    const send = useCallback(async (retry?: { text: string; history: UIMessage[] }) => {
        const text = (retry?.text ?? input).trim();
        if (!text || busy || abortRef.current) return;
        if (!configured) { setError(t("aiError.notSetUp")); return; }
        setError(null);
        // The textarea is uncontrolled (see below) — clear the DOM value directly
        // and keep the state mirror in sync for the send button / auto-grow.
        if (!retry) {
            if (inputRef.current) inputRef.current.value = "";
            inputDraftRef.current = "";
            setInput("");
        }
        const prior = retry?.history ?? (editingIndex == null ? messages : messages.slice(0, editingIndex));
        const replacingTranscript = !!retry || editingIndex != null;
        // AI-09 (#230): replacing an existing conversation is transactional.
        // A partial stream is useful for a new question, but must never erase a
        // completed answer/later turns when a retry fails or is cancelled.
        replacementTranscriptRef.current = replacingTranscript ? messages : null;
        const restoreTranscript = () => {
            setMessages(messages);
            if (editingIndex != null) {
                setEditingIndex(editingIndex);
                setInput(text);
                inputDraftRef.current = text;
                if (inputRef.current) inputRef.current.value = text;
            }
        };
        setEditingIndex(null);
        setReplyReview(null);
        onDiscardEdit?.();

        // Prior turns as plain Q/A (no document) — the doc is attached only to the
        // newest user turn by buildAskMessages.
        const turns = getAIHistoryTurns();
        const history: ChatMessage[] = turns > 0
            ? prior.slice(-turns * 2).map((m) => ({ role: m.role, content: m.content }))
            : [];

        const withUser: UIMessage[] = [...prior, { role: "user", content: text }, { role: "assistant", content: "" }];
        const assistantIdx = withUser.length - 1;
        stickToBottomRef.current = true;
        setMessages(withUser);
        setBusy(true);

        const ctrl = new AbortController();
        abortRef.current = ctrl;
        const currentNote = readNote();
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
        try {
            const msgs = mode === "agent"
                ? buildAgentMessages(history, currentNote, selectionText, text)
                : buildAskMessages(history, currentNote, selectionText, text);
            const full = await streamChat(msgs, aiConfig, {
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
            if (abortRef.current !== ctrl || ctrl.signal.aborted) {
                cancelTokenRaf();
                pendingDelta = "";
                return;
            }
            flushPendingTokens();
            if (!full.trim()) throw new AISetupError(t("aiError.empty"));
            // Agent mode: if the reply was edit blocks, apply them and hand the
            // proposed document to the editor for review (replacing the raw blocks
            // that briefly streamed into the bubble with a clean summary).
            if (mode === "agent") {
                if (readNote() !== currentNote || contextRef.current.docKey !== docKey) {
                    setError(t("aiPanel.docChangedDuring"));
                    return;
                }
                const res = parseEdits(full, currentNote);
                if (res.hasEdits) {
                    let summary: string;
                    if (res.applied > 0) {
                        onProposeEdit?.(res.proposedDoc);
                        summary = `${res.explanation ? res.explanation + "\n\n" : ""}${t("aiPanel.proposed", { count: res.applied })}${res.failed ? `\n\n${t("aiPanel.notApplied", { count: res.failed })}` : ""}`;
                    } else {
                        summary = t("aiPanel.noneMatched");
                    }
                    setMessages((prev) => {
                        const copy = prev.slice();
                        if (copy[assistantIdx]) copy[assistantIdx] = { role: "assistant", content: summary };
                        return copy;
                    });
                }
                else {
                    setError(t("aiPanel.noEdits"));
                    if (full.trim()) setReplyReview({ text: full, note: currentNote, docKey });
                }
            }
        } catch (e) {
            cancelTokenRaf();
            if (abortRef.current !== ctrl) {
                pendingDelta = "";
                return;
            }
            if ((e as Error).name !== "AbortError") {
                setError((e as Error).message);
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
                    if (!combined) return prev.slice(0, assistantIdx);
                    if (!flushedChunk) return prev;
                    const copy = prev.slice();
                    copy[assistantIdx] = { role: "assistant", content: combined };
                    return copy;
                });
            }
        } finally {
            cancelTokenRaf();
            ctrl.signal.removeEventListener("abort", onAbort);
            if (abortRef.current === ctrl) {
                // A late Stop may race with a successful transport completion.
                if (ctrl.signal.aborted && replacingTranscript) restoreTranscript();
                replacementTranscriptRef.current = null;
                setBusy(false);
                abortRef.current = null;
            }
        }
    }, [input, busy, configured, messages, editingIndex, readNote, docKey, selectionText, aiConfig, mode, onProposeEdit, onDiscardEdit]);

    const sendRef = useRef(send);
    sendRef.current = send;

    const stop = useCallback(() => abortRef.current?.abort(), []);

    const resetRequest = useCallback(() => {
        const originalTranscript = replacementTranscriptRef.current;
        replacementTranscriptRef.current = null;
        abortRef.current?.abort();
        abortRef.current = null;
        setBusy(false);
        setEditingIndex(null);
        setReplyReview(null);
        onDiscardEdit?.();
        return originalTranscript;
    }, [onDiscardEdit]);
    const editMessage = useCallback((index: number) => {
        if (busyRef.current) return;
        if (editingIndexRef.current == null) savedDraftRef.current = inputDraftRef.current;
        const msg = messagesRef.current[index];
        if (!msg) return;
        const text = msg.content;
        setEditingIndex(index);
        setInput(text);
        inputDraftRef.current = text;
        if (inputRef.current) { inputRef.current.value = text; inputRef.current.focus(); }
    }, []);
    const handleRegenerate = useCallback((text: string, idx: number) => {
        void sendRef.current({ text, history: messagesRef.current.slice(0, idx) });
    }, []);
    const cancelEdit = () => {
        setEditingIndex(null);
        setInput(savedDraftRef.current);
        inputDraftRef.current = savedDraftRef.current;
        if (inputRef.current) inputRef.current.value = savedDraftRef.current;
    };

    // Reset stick-to-bottom when starting a send so new replies follow automatically.
    const copyReply = useCallback((idx: number, content: string) => {
        void navigator.clipboard?.writeText(content).then(() => {
            setCopiedIdx(idx);
            window.setTimeout(() => setCopiedIdx((c) => (c === idx ? null : c)), 1400);
        }).catch(() => { /* clipboard unavailable */ });
    }, []);

    // Save the active chat once it settles. Gated on `busy` so a streaming reply
    // doesn't write to localStorage on every token; the transition back to idle
    // (success, error, or abort) is what persists the final transcript.
    useEffect(() => {
        if (busy) return;
        commitSession(sessionId, messages);
    }, [busy, messages, sessionId, commitSession]);

    // Start a fresh chat, keeping the current one in history. This is the button
    // that used to be "clear", which discarded the conversation outright (#111).
    const newChat = useCallback(() => {
        const originalTranscript = resetRequest();
        commitSession(sessionId, originalTranscript ?? messages);
        setSessionId(makeSessionId());
        setMessages([]);
        setError(null);
        setHistoryOpen(false);
    }, [commitSession, sessionId, messages, resetRequest]);

    const selectSession = useCallback((id: string) => {
        setHistoryOpen(false);
        if (id === sessionId) return;
        const originalTranscript = resetRequest();
        // Save where we are before moving, so switching away mid-conversation
        // (or mid-stream) doesn't lose it.
        commitSession(sessionId, originalTranscript ?? messages);
        const target = sessionsRef.current.find((s) => s.id === id);
        if (!target) return;
        setSessionId(id);
        setMessages(target.messages);
        setError(null);
    }, [commitSession, sessionId, messages, resetRequest]);

    const deleteSession = useCallback((id: string) => {
        const next = removeSession(sessionsRef.current, id);
        sessionsRef.current = next;
        setSessions(next);
        setChatSessions(next);
        // Deleting the open chat leaves an empty one rather than a stale view.
        if (id === sessionId) {
            resetRequest();
            setSessionId(makeSessionId());
            setMessages([]);
            setError(null);
        }
    }, [sessionId, resetRequest]);

    // Close the history dropdown on Escape or a click elsewhere.
    const historyRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!historyOpen) return;
        const onDown = (e: MouseEvent) => {
            if (!historyRef.current?.contains(e.target as Node)) setHistoryOpen(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") { e.stopPropagation(); setHistoryOpen(false); }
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
            setSessions([]);
            setSessionId(makeSessionId());
            setMessages([]);
        };
        window.addEventListener("paperling:ai-chats-cleared", onCleared);
        return () => window.removeEventListener("paperling:ai-chats-cleared", onCleared);
    }, [resetRequest]);

    const asideRef = useRef<HTMLElement>(null);
    useEffect(() => {
        if (!isOpen || historyOpen) return;
        const onKey = (e: KeyboardEvent) => {
            // Only from inside the panel. Escape in the find bar, in Settings or in
            // Vim's insert mode also closed it and stopped the answer. PANEL-03.
            if (!IS_MOBILE && !asideRef.current?.contains(document.activeElement)) return;
            if (e.key === "Escape") {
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

    // Enter-to-send is a desktop convention. On a phone the return key is where
    // newline lives (there is no Shift to hold), and Enter-that-sends posts
    // half a thought repeatedly — so on mobile Enter inserts a newline and the
    // always-visible send button is the send path.
    const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        // Enter that accepts a Japanese, Chinese or Korean word is not "send".
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (!IS_MOBILE && e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            send();
        }
    };

    return (
        <aside
            ref={asideRef}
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
                                className="absolute right-0 top-8 w-64 max-h-80 overflow-y-auto z-20 bg-[var(--bg-secondary)] border border-[var(--border)] rounded-[var(--radius-md)] shadow-2xl py-1 animate-fade-in"
                            >
                                {sessions.map((s) => (
                                    <div
                                        key={s.id}
                                        className={`group flex items-center gap-1 px-1 ${s.id === sessionId ? "bg-[var(--bg-hover)]" : ""}`}
                                    >
                                        <button
                                            role="menuitem"
                                            onClick={() => selectSession(s.id)}
                                            title={s.title}
                                            className="flex-1 min-w-0 text-left px-2 py-1.5 text-xs rounded-[var(--radius-sm)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                                        >
                                            <span className="block truncate">{s.title}</span>
                                        </button>
                                        <button
                                            onClick={() => deleteSession(s.id)}
                                            title={t("aiPanel.deleteChat")}
                                            aria-label={t("aiPanel.deleteChatNamed", { title: s.title })}
                                            className={`shrink-0 w-6 h-6 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger)]/10 flex items-center justify-center focus:opacity-100 transition-opacity ${
                                                // A hover-only delete is unreachable on
                                                // touch — keep it permanently visible there.
                                                IS_MOBILE ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                                            }`}
                                        >
                                            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">delete</span>
                                        </button>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                    {messages.length > 0 && (
                        <button onClick={newChat} title={t("aiPanel.newChat")} aria-label={t("aiPanel.newChat")} className="w-7 h-7 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center transition-colors">
                            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">add_comment</span>
                        </button>
                    )}
                    <button onClick={onClose} title={t("common.close")} aria-label={t("aiPanel.close")} className="w-7 h-7 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center transition-colors">
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
                    </button>
                </div>
            </div>

            {/* Context indicator + Ask/Agent mode toggle */}
            <div className="px-3 py-1.5 shrink-0 border-b border-[var(--border-subtle)] flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[13px] text-[var(--text-muted)]" aria-hidden="true">description</span>
                <span className="truncate text-[11px] text-[var(--text-muted)] min-w-0">{fileName || t("aiPanel.untitled")}</span>
                {selectionText.trim() && (
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] text-[var(--accent-ink)] text-[11px] shrink-0">{t("aiPanel.selection")}</span>
                )}
                <div className="ml-auto flex items-center gap-0.5 bg-[var(--bg-input)] rounded-[var(--radius-sm)] p-0.5 border border-[var(--border-subtle)] shrink-0">
                    {(["ask", "agent"] as const).map((md) => (
                        <button
                            key={md}
                            onClick={() => setMode(md)}
                            aria-pressed={mode === md}
                            title={md === "ask" ? t("aiPanel.askHint") : t("aiPanel.agentHint")}
                            className={`px-2 py-0.5 text-[11px] rounded-[var(--radius-sm)] capitalize transition-colors ${mode === md ? "bg-[var(--accent)] text-[var(--accent-text)]" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
                        >
                            {md === "ask" ? t("aiPanel.modeAsk") : t("aiPanel.modeAgent")}
                        </button>
                    ))}
                </div>
            </div>

            {/* Messages */}
            <div
                ref={scrollRef}
                onScroll={(e) => {
                    const el = e.currentTarget;
                    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                }}
                className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-3"
            >
                {!configured ? (
                    <div className="flex flex-col items-center justify-center h-full text-center gap-3 text-sm text-[var(--text-secondary)]">
                        <span className="material-symbols-outlined text-[32px] opacity-40" aria-hidden="true">key</span>
                        <p>{t("aiPanel.connect")}</p>
                        <button
                            onClick={() => window.dispatchEvent(new CustomEvent("paperling:open-settings", { detail: { section: "ai" } }))}
                            className="px-3 py-1.5 text-sm rounded-[var(--radius-md)] bg-[var(--accent)] text-[var(--accent-text)] hover:opacity-90"
                        >
                            {t("aiPanel.openSettings")}
                        </button>
                    </div>
                ) : messages.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-full text-center gap-1.5 px-6">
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
                        <ChatMessageRow
                            key={i}
                            m={m}
                            i={i}
                            busy={busy}
                            copied={copiedIdx === i}
                            canRegenerate={i === lastUserIdx}
                            onEdit={editMessage}
                            onRegenerate={handleRegenerate}
                            onCopy={copyReply}
                        />
                    ))
                )}
                {error && (
                    <div role="alert" className="px-3 py-2 text-xs text-[var(--danger)] bg-[var(--danger)]/10 rounded-[var(--radius-sm)] whitespace-pre-wrap">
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
                {replyReview && <button className="text-xs underline text-[var(--text-primary)]" onClick={() => {
                    if (readNote() !== replyReview.note || contextRef.current.docKey !== replyReview.docKey) {
                        setError(t("aiPanel.docChangedReview"));
                        setReplyReview(null);
                        return;
                    }
                    onProposeEdit?.(replyReview.text);
                    setReplyReview(null);
                }}>{t("aiPanel.reviewFull")}</button>}
            </div>

            {/* Input */}
            {configured && (
                <div className="shrink-0 p-3 pt-2">
                    {editingIndex != null && <div className="text-xs mb-2 text-[var(--text-secondary)]">{t("aiPanel.editing")} <button onClick={cancelEdit} className="underline">{t("aiPanel.cancelEdit")}</button></div>}
                    <div className="ai-composer flex items-end gap-2 bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-lg)] px-3 py-2 shadow-sm transition-all duration-150">
                        {/* Uncontrolled on purpose: a controlled textarea has React
                            re-assign value/defaultValue on renders, which WebKitGTK
                            treats as a programmatic edit and purges the native undo
                            stack — Ctrl+Z stopped working on Linux (#111). `input`
                            is a read-only mirror kept via onChange. */}
                        <textarea
                            ref={inputRef}
                            defaultValue=""
                            onChange={(e) => { inputDraftRef.current = e.target.value; setInput(e.target.value); }}
                            onKeyDown={onKeyDown}
                            rows={1}
                            aria-label={mode === "agent" ? t("aiPanel.placeholderAgent") : t("aiPanel.placeholderAsk")}
                            placeholder={mode === "agent" ? t("aiPanel.placeholderAgent") : t("aiPanel.placeholderAsk")}
                            className="flex-1 block w-full bg-transparent text-sm leading-relaxed text-[var(--text-primary)] outline-none focus:outline-none focus-visible:outline-none resize-none placeholder:text-[var(--text-muted)] py-0.5"
                        />
                        {busy ? (
                            <button onClick={stop} title={t("aiBubble.stop")} aria-label={t("aiBubble.stop")} className="shrink-0 w-8 h-8 rounded-[var(--radius-md)] bg-[var(--bg-hover)] text-[var(--text-primary)] flex items-center justify-center hover:bg-[var(--border)] transition-colors">
                                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">stop</span>
                            </button>
                        ) : (
                            <button onClick={() => void send()} disabled={!input.trim()} title={t("aiPanel.sendTitle")} aria-label={t("aiPanel.send")} className="shrink-0 w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent)] text-[var(--accent-text)] flex items-center justify-center enabled:hover:opacity-90 enabled:active:scale-95 transition-all disabled:opacity-30 disabled:cursor-not-allowed">
                                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_upward</span>
                            </button>
                        )}
                    </div>
                    {/* Said before every message, not only in Settings. AI-18. */}
                    <p className="px-1 pt-1.5 text-[11px] text-[var(--text-secondary)]">{aiDestination(aiConfig.endpoint)}</p>
                    <p className="px-1 pt-0.5 text-[10px] text-[var(--text-muted)] no-select">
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

export const AIPanel = memo(AIPanelImpl);
