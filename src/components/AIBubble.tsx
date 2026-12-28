import { CloseIcon } from "./CloseIcon";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { runAIAction, type AIAction, type AIConfig } from "../utils/aiAssist";
import { overlapsEmbeddedImage } from "../utils/aiChat";
import { openUrl } from "@tauri-apps/plugin-opener";
import { REPORT_AI_URL } from "../config/links";
import { aiDestination } from "../utils/aiConfig";
import { attachFocusTrap, dismissOnEscape } from "../utils/focusTrap";
import { AISetupError } from "../utils/aiErrors";
import { useI18n, type TKey } from "../i18n";
import { IS_MOBILE } from "../utils/platform";

interface AIBubbleProps {
    /** Anchor pixel position (top-left of selection or caret). Null hides bubble. */
    anchor: { x: number; y: number } | null;
    /** Selection captured by the editor when the bubble opened. */
    selectedText: string;
    /** Read the current mapped range only when an action is requested. */
    getSelectionContext?: () => { note: string; start: number } | null;
    config: AIConfig;
    /** Replace the selection with `result`. */
    onReplace: (result: string) => void;
    /** Insert `result` after the selection without replacing. */
    onInsert: (result: string) => void;
    onClose: () => void;
}

const ACTIONS: Array<{ id: AIAction; labelKey: TKey; icon: string; needsSelection: boolean }> = [
    { id: "rewrite", labelKey: "aiBubble.rewrite", icon: "edit", needsSelection: true },
    { id: "shorten", labelKey: "aiBubble.shorten", icon: "compress", needsSelection: true },
    { id: "expand", labelKey: "aiBubble.expand", icon: "expand", needsSelection: true },
    { id: "translate", labelKey: "aiBubble.translate", icon: "translate", needsSelection: true },
    { id: "explain", labelKey: "aiBubble.explain", icon: "help", needsSelection: true },
];

const TRANSLATE_LANGUAGES = [
    "English",
    "简体中文",
    "繁體中文",
    "Español",
    "Français",
    "Deutsch",
    "日本語",
    "한국어",
    "Português",
] as const;

export function AIBubble({ anchor, selectedText, getSelectionContext, config, onReplace, onInsert, onClose }: AIBubbleProps) {
    const { t } = useI18n();
    const destinationId = useId();
    const [busy, setBusy] = useState<AIAction | null>(null);
    const [result, setResult] = useState<string | null>(null);
    const [copyFeedback, setCopyFeedback] = useState<"pending" | "copied" | "failed" | null>(null);
    const [error, setError] = useState<{ message: string; setup: boolean } | null>(null);
    const [targetLang, setTargetLang] = useState<string>("English");
    const abortRef = useRef<AbortController | null>(null);
    const bubbleRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const stopRef = useRef<HTMLButtonElement>(null);
    const copyRef = useRef<HTMLButtonElement>(null);
    const suggestionRef = useRef<HTMLDivElement>(null);
    const nextFocus = useRef<"stop" | "suggestion" | "retry" | null>(null);
    const copyAttempt = useRef(0);
    const [adjusted, setAdjusted] = useState<{ left: number; top: number } | null>(null);

    const visible = !!anchor;
    const placed = adjusted !== null;
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    useLayoutEffect(() => {
        setResult(null);
        setError(null);
        setBusy(null);
        setCopyFeedback(null);
        return () => {
            // A suggestion belongs to the captured selection and provider.
            // A late callback must never become the next selection's edit.
            abortRef.current?.abort();
            abortRef.current = null;
            nextFocus.current = null;
            copyAttempt.current++;
        };
    }, [visible, selectedText, config.endpoint, config.model, config.apiKey]);

    // AI-38: the invoking button becomes disabled while streaming. Focus
    // Stop, then move only if the user hasn't navigated somewhere else.
    useLayoutEffect(() => {
        const next = nextFocus.current;
        if (!visible || !next) return;
        nextFocus.current = null;
        const target = next === "stop" ? stopRef : next === "retry" ? triggerRef : suggestionRef;
        target.current?.focus();
    }, [busy, visible, result, error]);

    // Trap keyboard focus when the bubble opens, support Escape & outside click
    // dismissal, and restore focus cleanly on unmount.
    useEffect(() => {
        if (!visible || !placed) return;
        const el = bubbleRef.current;
        if (!el) return;
        // Do not remember a typing field as the Back target on a phone.
        // Restoring it on dismissal would reopen the keyboard immediately.
        const active = document.activeElement;
        if (IS_MOBILE && active instanceof HTMLElement && active.matches('input, textarea, .cm-content, [contenteditable="true"]')) active.blur();
        const detachTrap = attachFocusTrap(el);
        const firstBtn = el.querySelector<HTMLButtonElement>("button:not([disabled])");
        firstBtn?.focus();
        const onKeyDown = (e: KeyboardEvent) => {
            if (dismissOnEscape(e, el)) {
                onCloseRef.current();
            } else if (!e.defaultPrevented && !e.isComposing && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
                const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
                const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
                if (idx >= 0 && buttons.length > 0) {
                    e.preventDefault();
                    const next = e.key === "ArrowRight"
                        ? (idx + 1) % buttons.length
                        : (idx - 1 + buttons.length) % buttons.length;
                    buttons[next].focus();
                }
            }
        };
        const onPointerDown = (e: PointerEvent) => {
            if (!el.contains(e.target as Node)) onCloseRef.current();
        };
        const onBack = (event: Event) => {
            if (event.defaultPrevented || !bubbleRef.current) return;
            event.preventDefault();
            onCloseRef.current();
        };
        window.addEventListener("paperling:overlay-back", onBack, true);
        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("pointerdown", onPointerDown, true);
        return () => {
            window.removeEventListener("paperling:overlay-back", onBack, true);
            detachTrap();
            document.removeEventListener("keydown", onKeyDown);
            document.removeEventListener("pointerdown", onPointerDown, true);
        };
    }, [visible, placed]);

    // Observe actual size changes rather than forcing layout for each token.
    useLayoutEffect(() => {
        if (!anchor || !bubbleRef.current) return;
        const bubble = bubbleRef.current;
        const viewport = window.visualViewport;
        const place = () => {
            const x = (viewport?.offsetLeft ?? 0) + 8;
            const y = (viewport?.offsetTop ?? 0) + 8;
            const width = Math.max(0, (viewport?.width ?? window.innerWidth) - 16);
            const height = Math.max(0, (viewport?.height ?? window.innerHeight) - 16);
            bubble.style.maxWidth = `${Math.min(440, width)}px`;
            bubble.style.maxHeight = `${height}px`;
            const rect = bubble.getBoundingClientRect();
            const left = Math.max(x, Math.min(anchor.x, x + width - rect.width));
            const above = anchor.y - rect.height - 24;
            const flip = anchor.y + rect.height > y + height && above >= y;
            const top = Math.max(y, Math.min(flip ? above : anchor.y, y + height - rect.height));
            setAdjusted((old) => old?.left === left && old.top === top ? old : { left, top });
        };
        place();
        const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
        observer?.observe(bubble);
        window.addEventListener("resize", place);
        viewport?.addEventListener("resize", place);
        viewport?.addEventListener("scroll", place);
        return () => {
            observer?.disconnect();
            window.removeEventListener("resize", place);
            viewport?.removeEventListener("resize", place);
            viewport?.removeEventListener("scroll", place);
        };
    }, [anchor]);

    if (!anchor) return null;

    const selectionProblem = (applying: boolean) => {
        if (!getSelectionContext) return null;
        const stale = t(applying ? "editor.aiTextChanged" : "aiPanel.docChangedDuring");
        try {
            const live = getSelectionContext();
            if (!live || !Number.isInteger(live.start) || live.start < 0 || !live.note.startsWith(selectedText, live.start)) {
                return stale;
            }
            return overlapsEmbeddedImage(live.note, live.start, live.start + selectedText.length)
                ? t("aiError.imageSelection") : null;
        } catch { return stale; }
    };

    const resetCopy = () => {
        copyAttempt.current++;
        setCopyFeedback(null);
    };

    const apply = (commit: (text: string) => void) => {
        if (busy || result === null) return;
        resetCopy();
        const problem = selectionProblem(true);
        if (!problem) {
            commit(result);
            return;
        }
        setError({ message: problem, setup: false });
        copyRef.current?.focus();
    };

    const copy = async () => {
        if (busy || result === null) return;
        // AI-41: clipboard permission prompts may settle out of order.
        // A retry supersedes only clipboard feedback. Keep any warning
        // that the original selection can no longer be edited.
        const attempt = ++copyAttempt.current;
        const trigger = copyRef.current;
        const focused = trigger !== null && document.activeElement === trigger;
        setCopyFeedback("pending");
        try {
            await navigator.clipboard.writeText(result);
            if (copyAttempt.current === attempt) setCopyFeedback("copied");
        } catch {
            if (copyAttempt.current !== attempt) return;
            setCopyFeedback("failed");
            if (focused && document.activeElement === trigger) suggestionRef.current?.focus();
        }
    };

    const run = async (action: AIAction, trigger: HTMLButtonElement) => {
        if (abortRef.current) return;
        resetCopy();
        const problem = selectionProblem(result !== null);
        if (problem) {
            setError({ message: problem, setup: false });
            copyRef.current?.focus();
            return;
        }
        triggerRef.current = trigger;
        nextFocus.current = "stop";
        const keepFocus = () => nextFocus.current === "stop" || document.activeElement === stopRef.current ||
            document.activeElement === suggestionRef.current;
        const ctrl = new AbortController();
        abortRef.current = ctrl;
        setBusy(action);
        setError(null);
        setResult(null);
        try {
            const out = await runAIAction(
                action,
                selectedText,
                config,
                ctrl.signal,
                (delta) => {
                    if (!ctrl.signal.aborted) setResult((previous) => ((previous ?? "") + delta).slice(0, 200_000));
                },
                action === "translate" ? targetLang : undefined,
            );
            if (abortRef.current !== ctrl) return;
            if (ctrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
            if (keepFocus()) nextFocus.current = "suggestion";
            setResult(out);
        } catch (e) {
            if (abortRef.current !== ctrl) return;
            // Previewing a partial stream is fine. Enabling Replace after a
            // cancellation, timeout or broken stream is destructive.
            if (keepFocus()) nextFocus.current = "retry";
            setResult(null);
            const message = ctrl.signal.aborted || !(e instanceof Error) || e.name === "AbortError"
                ? t("aiPanel.interrupted") : e.message;
            setError({ message, setup: e instanceof AISetupError });
        } finally {
            if (abortRef.current === ctrl) { setBusy(null); abortRef.current = null; }
        }
    };

    return (
        <div
            ref={bubbleRef}
            role="dialog"
            aria-label={t("aiBubble.ariaLabel")}
            className="fixed z-[90] bg-[var(--bg-secondary)] border border-[var(--border)] rounded-[var(--radius-md)] shadow-2xl animate-fade-in"
            style={{
                left: adjusted?.left ?? anchor.x,
                top: adjusted?.top ?? anchor.y,
                overflowY: "auto",
                overflowWrap: "anywhere",
                // Hide flicker on first measure: if we haven't adjusted yet,
                // render off-screen-but-painted so the layout pass can size us.
                visibility: adjusted ? "visible" : "hidden",
            }}
        >
            <div className="flex flex-wrap items-center gap-1 px-1 py-1 border-b border-[var(--border-subtle)]">
                {ACTIONS.filter((a) => !a.needsSelection || selectedText).map((a) => {
                    const label = t(a.labelKey);
                    return (
                    <button
                        key={a.id}
                        onClick={(event) => run(a.id, event.currentTarget)}
                        disabled={busy !== null}
                        title={label}
                        aria-label={label}
                        aria-describedby={destinationId}
                        className={`flex items-center gap-1 px-2 py-1 text-xs rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors disabled:opacity-50 ${busy === a.id ? "bg-[var(--bg-hover)]" : ""}`}
                    >
                        <span className={`material-symbols-outlined text-[14px] ${busy === a.id ? "animate-spin" : ""}`} aria-hidden="true">
                            {busy === a.id ? "progress_activity" : a.icon}
                        </span>
                        <span>{label}</span>
                    </button>
                    );
                })}
                {selectedText && (
                    <select
                        value={targetLang}
                        onChange={(e) => setTargetLang(e.target.value)}
                        disabled={busy !== null}
                        aria-label={t("aiBubble.translateTarget")}
                        className={`${IS_MOBILE ? "min-h-11" : ""} px-1.5 py-0.5 text-xs rounded-[var(--radius-sm)] bg-[var(--bg-input)] border border-[var(--border-subtle)] text-[var(--text-secondary)] outline-none focus:border-[var(--accent)] disabled:opacity-50`}
                    >
                        {TRANSLATE_LANGUAGES.map((lang) => (
                            <option key={lang} value={lang}>
                                {lang}
                            </option>
                        ))}
                    </select>
                )}
                <button
                    onClick={onClose}
                    aria-label={t("aiBubble.close")}
                    className="panel-close ml-auto w-6 h-6 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center"
                >
                    <CloseIcon size={16} />
                </button>
            </div>

            <span role="status" className="sr-only">{copyFeedback === "copied" ? t("common.copied") : !copyFeedback && result !== null && !busy ? t("aiPanel.replyReady") : ""}</span>
            <p id={destinationId} className="px-3 py-1 text-[11px] text-[var(--text-secondary)]">{aiDestination(config.endpoint)}</p>
            {busy && <button ref={stopRef} onClick={() => abortRef.current?.abort()} aria-label={t("aiBubble.stop")} className="px-3 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">{t("aiBubble.stop")}</button>}
            {(error || copyFeedback === "failed") && (
                <div role="alert" className="px-3 py-2 max-w-[440px] text-xs text-[var(--danger)] bg-[var(--danger)]/10 whitespace-pre-wrap">
                    {error?.message}
                    {copyFeedback === "failed" && <p>{t("mermaid.copyFailed")}</p>}
                    {error?.setup && (
                        <button
                            onClick={() => {
                                onClose();
                                window.dispatchEvent(new CustomEvent("paperling:open-settings", { detail: { section: "ai" } }));
                            }}
                            className="block mt-1.5 underline text-[var(--text-primary)]"
                        >
                            {t("aiError.openSettings")}
                        </button>
                    )}
                </div>
            )}

            {result !== null && (
                <div className="p-2 max-w-[440px]">
                    <div className="text-[11px] uppercase tracking-wider text-[var(--text-muted)] mb-1">{t("aiBubble.suggestion")}</div>
                    <div ref={suggestionRef} tabIndex={0} role="region" aria-label={t("aiBubble.suggestion")} aria-busy={!!busy} className="select-text px-2 py-1.5 text-sm text-[var(--text-primary)] bg-[var(--bg-input)] border border-[var(--border-subtle)] rounded-[var(--radius-sm)] max-h-40 overflow-y-auto whitespace-pre-wrap">
                        {result}
                    </div>
                    <div className="flex flex-wrap gap-1 mt-2 justify-end">
                        <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => { openUrl(REPORT_AI_URL).catch(() => { /* opener unavailable */ }); }}
                            title={t("aiPanel.reportHint")}
                            aria-label={t("aiPanel.reportHint")}
                            className="mr-auto px-2 py-1 text-xs rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-muted)]"
                        >
                            {t("aiPanel.report")}
                        </button>
                        <button
                            type="button"
                            ref={copyRef}
                            disabled={busy !== null}
                            onClick={copy}
                            className="px-2 py-1 text-xs rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
                        >
                            {t(copyFeedback === "copied" ? "common.copied" : "common.copy")}
                        </button>
                        <button
                            disabled={busy !== null}
                            onClick={() => apply(onInsert)}
                            className="px-2 py-1 text-xs rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
                        >
                            {t("aiBubble.insertBelow")}
                        </button>
                        <button
                            disabled={busy !== null}
                            onClick={() => apply(onReplace)}
                            className="px-2 py-1 text-xs rounded-[var(--radius-sm)] bg-[var(--accent)] text-[var(--accent-text)] hover:opacity-90"
                        >
                            {t("aiBubble.replace")}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}
