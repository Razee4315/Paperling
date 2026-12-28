import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import { setSkippedUpdateVersion } from "../utils/persistence";
import { attachFocusTrap, dismissOnEscape } from "../utils/focusTrap";
import { useI18n } from "../i18n";

type Phase = "available" | "preparing" | "downloading" | "checking" | "installing" | "installed" | "restartFailed" | "error";

interface Attempt {
    installing: boolean;
    handedOff: boolean;
}

/** Where a copy that can't update itself gets the new version. UPD-04. */
const DOWNLOAD_PAGE = "https://github.com/Razee4315/Paperling/releases/latest";

/**
 * The GitHub release body is what `update.body` carries. Older releases shipped
 * a generic install blurb ("A minimal… markdown editor" + an Installation list
 * + a CHANGELOG link); newer ones inject the actual changelog section. This
 * strips the boilerplate either way so the dialog only ever shows real changes,
 * degrading gracefully on old releases instead of dumping raw text at the user.
 */
function cleanReleaseNotes(raw: string): string {
    let s = raw.replace(/\r\n/g, "\n").trim();
    // Cut the generic install instructions (and everything after) if present.
    const inst = s.search(/^#{1,6}\s+Installation\b/im);
    if (inst >= 0) s = s.slice(0, inst).trim();
    // UPD-03: the dialog is a prompt, not the release page. Credits and anything
    // after them stay on GitHub (one click away via the "Full release notes"
    // link), so the list here never needs scrolling.
    const thanks = s.search(/^#{1,6}\s+Thank you\b/im);
    if (thanks >= 0) s = s.slice(0, thanks).trim();
    // The dialog header already names the version, so drop a redundant leading
    // "## What's new…" / "## Paperling vX" title line.
    s = s.replace(/^#{1,6}\s+(What's new|Paperling)\b.*\n+/i, "");
    // Drop the marketing tagline and the "see the changelog" footer line.
    s = s.replace(/^A minimal,? distraction-free markdown editor\.?\s*$/im, "");
    s = s.replace(/^See the \[CHANGELOG\].*$/im, "");
    return s.trim();
}

function ReleaseLink({ children, href }: { children?: ReactNode; href?: string }) {
    const [failed, setFailed] = useState(false);
    if (!href || !/^https?:\/\//i.test(href)) return <span>{children}</span>;
    return (
        <>
            <button type="button" onClick={() => { void openUrl(href).catch(() => setFailed(true)); }}
                title={href} className="text-[var(--accent-ink)] hover:underline">
                {children}
            </button>
            {failed && <code tabIndex={0} role="alert" className="block break-all select-text">{href}</code>}
        </>
    );
}

// Compact, theme-aware renderers for the release notes. No rehype-raw, so any
// HTML in the notes is inert — and links open in the OS browser, not the
// webview. Headings collapse to small section labels; list items get an accent
// dot. Kept module-level for a stable component identity.
const NOTES_COMPONENTS: Components = {
    h1: ({ children }) => <p className="mt-3 mb-1 first:mt-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">{children}</p>,
    h2: ({ children }) => <p className="mt-3 mb-1 first:mt-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">{children}</p>,
    h3: ({ children }) => <p className="mt-3 mb-1 first:mt-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">{children}</p>,
    h4: ({ children }) => <p className="mt-3 mb-1 first:mt-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">{children}</p>,
    p: ({ children }) => <p className="my-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">{children}</p>,
    ul: ({ children }) => <ul className="my-1 space-y-1">{children}</ul>,
    ol: ({ children }) => <ol className="my-1 space-y-1 list-decimal pl-5 text-[12px] text-[var(--text-secondary)]">{children}</ol>,
    li: ({ children }) => (
        <li className="relative pl-4 text-[12px] leading-relaxed text-[var(--text-secondary)] before:absolute before:left-0 before:top-[8px] before:h-1 before:w-1 before:rounded-full before:bg-[var(--accent)]">
            {children}
        </li>
    ),
    strong: ({ children }) => <strong className="font-semibold text-[var(--text-primary)]">{children}</strong>,
    code: ({ children }) => <code className="rounded bg-[var(--bg-hover)] px-1 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">{children}</code>,
    // Checking for an update should not contact an image host. Relative,
    // file and custom-scheme links are never handed to the OS opener.
    img: ({ alt }) => alt ? <span>{alt}</span> : null,
    a: ReleaseLink,
};

const NOTES_REMARK_PLUGINS = [remarkGfm];

/**
 * Offers the newer signed build that App's startup check found: Update /
 * Skip-this-version / Later. "Skip" is remembered per version; "Later" just
 * dismisses until the next launch. The check lives in App (PERF-BOOT), so this
 * component and its `react-markdown` dependency load only when there is one,
 * and a store copy never gets here at all (STORE-01).
 */
interface UpdateDialogProps {
    initialUpdate?: Update | null;
    /** A portable or Scoop copy: point to the download instead of installing. UPD-04. */
    portable?: boolean;
    /** While the unsaved-changes dialog is on screen instead. UPD-05. */
    hidden?: boolean;
    onDismiss?: () => void;
    /** Asks about unsaved text; false means some is left, so don't install. UPD-05. */
    readyToInstall?: () => Promise<boolean>;
    /** True right before the installer may end the app, false when it failed. */
    onInstalling?: (installing: boolean) => void;
    /** Release the attempt's save guard and discard decision exactly once on
     * cancellation or failure, including when a download never settles. */
    onAbort?: () => void;
}

export function UpdateDialog({ initialUpdate, ...props }: UpdateDialogProps = {}) {
    return initialUpdate ? <UpdateOffer key={initialUpdate.version} update={initialUpdate} {...props} /> : null;
}

function UpdateOffer({ update, portable = false, hidden = false, onDismiss, readyToInstall, onInstalling, onAbort }:
    Omit<UpdateDialogProps, "initialUpdate"> & { update: Update }) {
    const { t } = useI18n();
    const [phase, setPhase] = useState<Phase>("available");
    const [dismissed, setDismissed] = useState(false);
    // 0..1 once the content length is known; -1 = indeterminate.
    const [progress, setProgress] = useState(0);
    const [error, setError] = useState("");
    const dialogRef = useRef<HTMLDivElement>(null);
    const active = useRef<Attempt | null>(null);
    const mounted = useRef(false);
    const closed = useRef(false);
    const transferring = useRef(false);
    const actions = useRef({ onAbort, onInstalling, readyToInstall, onDismiss });
    useLayoutEffect(() => {
        actions.current = { onAbort, onInstalling, readyToInstall, onDismiss };
    });

    // UPD-09: each retry is a new decision. Revoke immediately, before
    // dismissing or showing an error. A late download or prompt response
    // cannot revoke another attempt or start its installer.
    const abortAttempt = useCallback((attempt: Attempt) => {
        if (active.current !== attempt) return;
        active.current = null;
        try {
            if (attempt.installing) actions.current.onInstalling?.(false);
        } finally {
            actions.current.onAbort?.();
        }
    }, []);
    useLayoutEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            const attempt = active.current;
            // An installer already running can still exit this process. Only
            // an actual install/relaunch failure may restore the backups.
            if (attempt && !attempt.handedOff) abortAttempt(attempt);
        };
    }, [abortAttempt]);

    const checking = phase === "preparing" || phase === "checking";
    const downloading = phase === "downloading";
    const cancellable = downloading || phase === "checking";
    const busy = checking || downloading || phase === "installing" || phase === "installed";
    const [yieldedToSave, setYieldedToSave] = useState(false);
    useLayoutEffect(() => {
        // Once a save prompt takes focus, keep the update out of the way
        // while its asynchronous save, picker or conflict check finishes.
        if (!checking) setYieldedToSave(false);
        else if (hidden) setYieldedToSave(true);
    }, [checking, hidden]);

    // Boilerplate-stripped release notes. Empty when the body is only the
    // generic install blurb (old releases) — the dialog then just shows the
    // version line, never a wall of raw markdown.
    const notes = useMemo(() => (update.body ? cleanReleaseNotes(update.body) : ""), [update]);

    const released = useRef(false);
    const release = useCallback(async () => {
        // Dropping a JS reference alone need not free the native download.
        if (released.current) return;
        released.current = true;
        try { if ("close" in update && typeof update.close === "function") await update.close(); }
        catch { /* the installer or process may already have released it */ }
    }, [update]);
    useEffect(() => () => {
        // React can immediately replay a setup/cleanup pair in Strict Mode.
        // A transfer still owns the handle until its promise settles.
        queueMicrotask(() => {
            if (!mounted.current && !transferring.current && !active.current?.handedOff) void release();
        });
    }, [release]);
    const dismiss = useCallback(() => {
        if (closed.current || active.current || !mounted.current) return;
        closed.current = true;
        if (!transferring.current) void release();
        setDismissed(true);
        actions.current.onDismiss?.();
    }, [release]);

    // Tab stays inside the dialog for as long as it is on screen, a running
    // download included: letting go then sent Tab into the editor behind it.
    // The trap is attached BEFORE focus moves in, so closing gives focus back to
    // the note and not to a button that no longer exists. It lands on the dialog,
    // not on "Update now": this appears by itself while someone may be typing,
    // and the next Space started the update and restarted the app. UPD-07.
    const open = !dismissed && !hidden && !(checking && yieldedToSave);
    useEffect(() => {
        if (!open) return;
        const detach = attachFocusTrap(dialogRef.current);
        dialogRef.current?.focus();
        return detach;
    }, [open]);

    // The buttons change with the phase, and the focused one may be gone.
    useEffect(() => {
        const dialog = dialogRef.current;
        if (open && dialog && !dialog.contains(document.activeElement)) dialog.focus();
    }, [open, phase]);

    // Escape dismisses like "Later". Not while the installer is about to run or
    // files are being saved; a download has its own Cancel.
    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => {
            if (dismissOnEscape(e, dialogRef.current) && !busy) dismiss();
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [open, busy, dismiss]);

    if (!open) return null;

    const skipVersion = () => {
        if (closed.current || active.current) return;
        setSkippedUpdateVersion(update.version);
        dismiss();
    };

    const openDownloadPage = async () => {
        try {
            await openUrl(DOWNLOAD_PAGE);
            dismiss();
        } catch (e) {
            if (closed.current || active.current || !mounted.current) return;
            setError(e instanceof Error ? e.message : String(e));
            setPhase("error");
        }
    };

    // The updater can't stop a transfer, but nobody has to wait for it: the app
    // is usable again at once and the finished file is simply never installed.
    // A stalled download used to lock the whole window. UPD-07.
    const cancelDownload = () => {
        const attempt = active.current;
        if (!attempt || attempt.installing) return;
        abortAttempt(attempt);
        dismiss();
    };

    const install = async () => {
        if (closed.current || active.current || !mounted.current) return;
        const attempt = { installing: false, handedOff: false };
        active.current = attempt;
        const ready = () => actions.current.readyToInstall ? actions.current.readyToInstall() : true;
        const proceed = (allowed: boolean) => {
            if (active.current !== attempt) return false;
            if (allowed) return true;
            // The user cancelled, or saving failed. Return to the note.
            abortAttempt(attempt);
            dismiss();
            return false;
        };
        setProgress(-1);
        let total = 0;
        let received = 0;
        let installed = false;
        try {
            // Busy from the first click: with files still being saved, "Later" only
            // hid the dialog and the update went ahead, and a second click
            // started a second one. UPD-06.
            setPhase("preparing");
            // Disk or document state may change during the download. Read
            // the latest guard both times, with no wait after final approval.
            if (!proceed(await ready())) return;
            setPhase("downloading");
            transferring.current = true;
            await update.download((event) => {
                if (active.current !== attempt || !transferring.current) return;
                if (event.event === "Started") {
                    total = event.data.contentLength ?? 0;
                    setProgress(total ? 0 : -1);
                } else if (event.event === "Progress") {
                    received += event.data.chunkLength;
                    if (total) setProgress(Math.min(received / total, 1));
                } else if (event.event === "Finished") {
                    setProgress(1);
                }
            });
            if (active.current !== attempt) return;
            transferring.current = false;
            setPhase("checking");
            if (!proceed(await ready())) return;
            setPhase("installing");
            attempt.installing = true;
            actions.current.onInstalling?.(true);
            if (active.current !== attempt) return;
            attempt.handedOff = true;
            await update.install();
            installed = true;
            if (mounted.current) setPhase("installed");
            await relaunch();
            active.current = null;
        } catch (e) {
            if (active.current !== attempt) return;
            abortAttempt(attempt);
            if (!mounted.current) return;
            if (installed) {
                // UPD-08: the installer succeeded. A blocked relaunch needs
                // a manual restart, not another download and installation.
                setPhase("restartFailed");
                return;
            }
            setError(e instanceof Error ? e.message : String(e));
            setPhase("error");
        } finally {
            transferring.current = false;
            if (closed.current || !mounted.current) void release();
        }
    };

    return (
        <div className="fixed inset-0 z-[120] flex items-center justify-center">
            <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={busy ? undefined : dismiss} aria-hidden="true" />

            <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("dialog.updateTitle")} className="outline-none relative z-10 w-[440px] max-w-[92vw] max-h-[90vh] overflow-y-auto bg-[var(--bg-primary)] border border-[var(--border)] rounded-[var(--radius-lg)] shadow-2xl animate-fade-in">
                <div className="px-5 pt-5 pb-4">
                    <div className="flex items-start gap-3">
                        <div className="w-10 h-10 shrink-0 rounded-[var(--radius-md)] bg-[var(--bg-hover)] flex items-center justify-center">
                            <span className="material-symbols-outlined text-[22px] text-[var(--accent-ink)]" aria-hidden="true">system_update_alt</span>
                        </div>
                        <div className="min-w-0">
                            <h2 className="text-base font-semibold text-[var(--text-primary)]">{t("dialog.updateTitle")}</h2>
                            <p className="text-sm text-[var(--text-secondary)] mt-0.5">
                                {t("dialog.updateBodyBefore")}<span className="font-semibold text-[var(--text-primary)]">v{update.version}</span>{t("dialog.updateBodyMid")}{update.currentVersion}{t("dialog.updateBodyEnd")}
                            </p>
                        </div>
                    </div>

                    {notes && phase === "available" && (
                        <div className="mt-4">
                            <div className="flex items-center gap-1.5 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                                <span className="material-symbols-outlined text-[14px] text-[var(--accent-ink)]" aria-hidden="true">description</span>
                                {t("dialog.whatsNew")}
                            </div>
                            <div tabIndex={0} role="region" aria-label={t("dialog.whatsNew")} className="max-h-52 overflow-y-auto pr-1 -mr-1">
                                <Markdown remarkPlugins={NOTES_REMARK_PLUGINS} components={NOTES_COMPONENTS}>
                                    {notes}
                                </Markdown>
                            </div>
                        </div>
                    )}

                    {busy && (
                        <div className="mt-4">
                            <div role="progressbar" aria-label={t("dialog.updateTitle")}
                                aria-valuenow={downloading && progress >= 0 ? Math.round(progress * 100) : undefined}
                                className="h-1.5 w-full rounded-full bg-[var(--bg-hover)] overflow-hidden">
                                <div
                                    className={`h-full rounded-full bg-[var(--accent)] transition-[width] duration-200 ${progress < 0 || checking ? "w-full animate-pulse" : ""}`}
                                    style={progress >= 0 && !checking ? { width: `${Math.round(progress * 100)}%` } : undefined}
                                />
                            </div>
                            <p role="status" className="mt-2 text-[12px] text-[var(--text-muted)]">
                                {checking
                                    ? t("common.loading")
                                    : phase === "installing"
                                        ? t("dialog.installing")
                                    : phase === "installed"
                                        ? t("dialog.installedRestarting")
                                    : progress >= 0
                                        ? t("dialog.downloadingPercent", { percent: Math.round(progress * 100) })
                                        : t("dialog.downloading")}
                            </p>
                        </div>
                    )}

                    {portable && phase === "available" && (
                        <div className="mt-4 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                            <p>{t("dialog.updatePortable")}</p>
                            {/Windows/.test(navigator.userAgent) && (
                                <p className="mt-1.5 text-[var(--text-muted)]">
                                    {t("dialog.updateScoop")}{" "}
                                    <code className="whitespace-nowrap rounded bg-[var(--bg-hover)] px-1 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">scoop update paperling</code>
                                </p>
                            )}
                        </div>
                    )}

                    {phase === "restartFailed" && (
                        <p className="mt-3 text-sm text-[var(--text-primary)]" role="alert">{t("dialog.restartFailed")}</p>
                    )}
                    {phase === "error" && (
                        <div className="mt-3 text-[12px] leading-relaxed break-words" role="alert">
                            <p className="text-[var(--danger)]">{t("dialog.updateFailed", { message: error })}</p>
                            <p className="mt-1 text-[var(--text-secondary)]">{t("dialog.updateFailedNext")}</p>
                        </div>
                    )}
                </div>

                {(!busy || cancellable) && (
                <div className="flex flex-wrap items-center justify-end gap-2 [&>button]:min-h-[34px] px-5 py-3 bg-[var(--bg-secondary)] border-t border-[var(--border)]">
                    {phase === "restartFailed" && (
                        <button type="button" onClick={dismiss} className="px-3 py-1.5 text-sm rounded-md bg-[var(--accent)] text-[var(--accent-text)]">
                            {t("common.close")}
                        </button>
                    )}
                    {cancellable && (
                        <button
                            type="button"
                            onClick={cancelDownload}
                            className="px-3 py-1.5 text-sm rounded-[var(--radius-md)] border border-[var(--border)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                        >
                            {t("common.cancel")}
                        </button>
                    )}
                    {phase === "available" && (
                        <>
                            <button
                                type="button"
                                onClick={skipVersion}
                                className="px-3 py-1.5 text-sm rounded-[var(--radius-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
                            >
                                {t("dialog.skipVersion")}
                            </button>
                            <button
                                type="button"
                                onClick={dismiss}
                                className="px-3 py-1.5 text-sm rounded-[var(--radius-md)] border border-[var(--border)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                            >
                                {t("dialog.later")}
                            </button>
                            <button
                                type="button"
                                onClick={portable ? openDownloadPage : install}
                                className="px-3.5 py-1.5 text-sm font-medium rounded-[var(--radius-md)] bg-[var(--accent)] text-[var(--accent-text)] hover:opacity-90 transition-opacity"
                            >
                                {portable ? t("dialog.openDownloadPage") : t("dialog.updateNow")}
                            </button>
                        </>
                    )}
                    {phase === "error" && (
                        <>
                            <button
                                type="button"
                                onClick={dismiss}
                                className="px-3 py-1.5 text-sm rounded-[var(--radius-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
                            >
                                {t("common.close")}
                            </button>
                            <button
                                type="button"
                                onClick={openDownloadPage}
                                className="px-3 py-1.5 text-sm rounded-[var(--radius-md)] border border-[var(--border)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                            >
                                {t("dialog.openDownloadPage")}
                            </button>
                            {!portable && (
                                <button
                                    type="button"
                                    onClick={install}
                                    className="px-3.5 py-1.5 text-sm font-medium rounded-[var(--radius-md)] bg-[var(--accent)] text-[var(--accent-text)] hover:opacity-90 transition-opacity"
                                >
                                    {t("dialog.tryAgain")}
                                </button>
                            )}
                        </>
                    )}
                </div>
                )}
            </div>
        </div>
    );
}
