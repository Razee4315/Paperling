import { useEffect, useMemo, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { unifiedMergeView } from "@codemirror/merge";
import { Modal } from "./Modal";
import { useI18n } from "../i18n";
import { fileHistory, type Snapshot, type SnapshotReason } from "../utils/fileHistory";
import { IS_MOBILE } from "../utils/platform";

interface FileHistoryDialogProps {
    isOpen: boolean;
    path: string;
    fileName: string;
    /** The live buffer: what a restore would replace. */
    current: string;
    onRestore: (content: string) => void;
    onClose: () => void;
}

function lineCount(text: string): number {
    // Count in place. Splitting up to forty large snapshots allocated a
    // temporary array of every line before the comparison could be shown.
    let lines = text ? 1 : 0;
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lines++;
    return lines;
}

/** Read-only view of `current` with what `original` had marked inline. */
function VersionDiff({ original, current, label }: { original: string; current: string; label: string }) {
    const hostRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!hostRef.current) return;
        const view = new EditorView({
            parent: hostRef.current,
            state: EditorState.create({
                doc: current,
                extensions: [
                    EditorState.readOnly.of(true),
                    EditorView.editable.of(false),
                    EditorView.contentAttributes.of({
                        tabindex: "0",
                        "aria-readonly": "true",
                        "aria-label": label,
                        "aria-describedby": "file-history-hint",
                    }),
                    EditorView.lineWrapping,
                    unifiedMergeView({ original, mergeControls: false }),
                    EditorView.theme({
                        "&": { height: "100%", color: "var(--text-primary)", backgroundColor: "var(--bg-editor)", fontSize: "12px" },
                        ".cm-scroller": { overflow: "auto", fontFamily: "'JetBrains Mono', ui-monospace, Consolas, monospace" },
                        ".cm-gutters": { backgroundColor: "transparent", border: "none" },
                    }),
                ],
            }),
        });
        return () => view.destroy();
    }, [original, current, label]);
    return <div ref={hostRef} className="h-full" />;
}

/**
 * Earlier versions of the open file, each shown against the current text. A
 * restore puts the version in the editor as a normal edit: Ctrl+Z takes it back
 * and nothing reaches the disk until the file is saved. HIST-01.
 */
export function FileHistoryDialog(props: FileHistoryDialogProps) {
    // Previous results must not be selectable for even one render when the
    // target changes or the same dialog is reopened. HIST-05.
    return props.isOpen ? <OpenHistory key={props.path} {...props} /> : null;
}

function OpenHistory({ isOpen, path, fileName, current, onRestore, onClose }: FileHistoryDialogProps) {
    const { t, locale } = useI18n();
    const [snapshots, setSnapshots] = useState<Snapshot[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [selectedId, setSelectedId] = useState<number | null>(null);

    const lines = useMemo(() => new Map(snapshots?.map((snapshot) => [snapshot, lineCount(snapshot.content)])), [snapshots]);

    // Dates follow the UI language, not just the operating system's locale.
    const whenFormat = useMemo(
        () => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }),
        [locale],
    );

    const reasonLabel = (reason: SnapshotReason) =>
        reason === "opened" ? t("history.opened")
            : reason === "saved" ? t("history.saved")
                : t("history.beforeRestore");

    useEffect(() => {
        if (!isOpen) return;
        let cancelled = false;
        setSnapshots(null);
        setFailed(false);
        fileHistory.list(path).then(
            (list) => {
                if (cancelled) return;
                setSnapshots(list);
                setSelectedId(list.find((s) => s.content !== current)?.id ?? list[0]?.id ?? null);
            },
            () => { if (!cancelled) { setSnapshots([]); setFailed(true); } },
        );
        return () => { cancelled = true; };
        // `current` only picks the first selection; the list doesn't depend on it.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, path]);

    const selected = snapshots?.find((s) => s.id === selectedId) ?? null;

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            labelledBy="file-history-title"
            describedBy={IS_MOBILE ? "file-history-path file-history-hint" : "file-history-hint"}
            initialFocusRef={IS_MOBILE ? "panel" : undefined}
            panelClassName="history-modal w-[min(920px,95vw)] h-[min(620px,90dvh)] flex flex-col"
        >
            <div className="px-4 py-3 border-b border-[var(--border)] shrink-0">
                <h2 id="file-history-title" title={path} className={`text-sm font-semibold text-[var(--text-primary)] ${IS_MOBILE ? "" : "truncate"}`}>
                    {t("history.title", { name: fileName })}
                </h2>
                {IS_MOBILE && (
                    <code id="file-history-path" dir="auto" className="block mt-1 text-xs text-[var(--text-secondary)] break-all select-text">{path}</code>
                )}
                <p id="file-history-hint" className="text-[11px] text-[var(--text-muted)] mt-0.5">{t("history.hint")}</p>
            </div>

            {!snapshots?.length ? (
                <div role="status" className="flex-1 flex items-center justify-center px-8 text-center text-sm text-[var(--text-secondary)]">
                    {snapshots === null ? t("common.loading") : failed ? t("history.failed") : t("history.empty")}
                </div>
            ) : (
                <div className="history-comparison flex-1 min-h-0 flex flex-col sm:flex-row">
                    <ul aria-label={t("history.versions")} className="sm:w-56 max-h-[min(9rem,32%)] sm:max-h-none shrink-0 overflow-y-auto border-b sm:border-b-0 sm:border-r border-[var(--border)]">
                        {snapshots.map((snapshot) => (
                            <li key={snapshot.id}>
                                <button
                                    type="button"
                                    aria-pressed={snapshot.id === selectedId}
                                    onClick={() => setSelectedId(snapshot.id ?? null)}
                                    className={`w-full px-3 py-2 text-left border-b border-[var(--border-subtle)] transition-colors ${snapshot.id === selectedId ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-hover)]"}`}
                                >
                                    <span className="block text-xs text-[var(--text-primary)]">{whenFormat.format(snapshot.savedAt)}</span>
                                    <span className="block text-[11px] text-[var(--text-muted)]">
                                        {reasonLabel(snapshot.reason)} · {t("history.lines", { count: lines.get(snapshot) ?? 0 })}{snapshot.content === current ? ` · ${t("history.current")}` : ""}
                                    </span>
                                </button>
                            </li>
                        ))}
                    </ul>
                    <div className="flex-1 min-w-0 min-h-0">
                        {selected && <VersionDiff original={selected.content} current={current}
                            label={fileName + " · " + whenFormat.format(selected.savedAt)} />}
                    </div>
                </div>
            )}

            <div className="modal-actions px-4 py-3 border-t border-[var(--border)] shrink-0 flex flex-wrap items-center justify-end gap-2">
                {selected?.content === current && <span role="status" className="mr-auto text-xs text-[var(--text-muted)]">{t("history.sameAsCurrent")}</span>}
                <button type="button" onClick={onClose} className="px-3 py-1.5 text-sm rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">{t("history.close")}</button>
                <button
                    type="button"
                    disabled={!selected || selected.content === current}
                    onClick={() => { if (selected) onRestore(selected.content); }}
                    className="px-3 py-1.5 text-sm font-medium rounded-[var(--radius-sm)] bg-[var(--accent)] text-[var(--accent-text)] disabled:opacity-40 disabled:cursor-not-allowed"
                >
                    {t("history.restore")}
                </button>
            </div>
        </Modal>
    );
}
