import { useRef, useState } from "react";
import { Modal } from "./Modal";
import mascotSad from "../assets/mascot/mascot-sad.png";
import { useI18n } from "../i18n";

type ConflictAction = () => void | Promise<void>;

interface ConflictDialogProps {
    isOpen: boolean;
    /** Name of the file that changed on disk (title/body text). */
    fileName: string;
    /** History may be unavailable or full. The resolver checks the actual write. */
    historyEnabled?: boolean;
    onDefer?: ConflictAction;
    /** Dismiss the dialog, keep editing; the next save overwrites the disk version. */
    onKeepMine: ConflictAction;
    /** Discard the unsaved edits and reload the file from disk. */
    onLoadFromDisk: ConflictAction;
    /** Write the current buffer to a new file the user picks; the conflicted
     *  file and the pending choice are left untouched ("keep both"). */
    onSaveCopy: ConflictAction;
    /**
     * Intentionally inert: Escape/backdrop must NOT resolve this dialog.
     * Mapping dismissal onto "keep my version" armed an overwrite of the
     * external changes without the user ever choosing (EXT-02). Any action,
     * including deferring the choice, needs an explicit request.
     */
    onClose: () => void;
}

export function ConflictDialog(props: ConflictDialogProps) {
    // A late failure belongs to the original prompt. Reopening or switching
    // to a different file also starts focus safely on the new panel.
    return props.isOpen ? <OpenConflictDialog key={props.fileName} {...props} /> : null;
}

function OpenConflictDialog({
    fileName,
    historyEnabled = false,
    onDefer,
    onKeepMine,
    onLoadFromDisk,
    onSaveCopy,
    onClose,
}: ConflictDialogProps) {
    const { t } = useI18n();
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    // EXT-26. Disabling a focused fieldset drops keyboard focus. Keep the
    // actions focusable and block overlapping clicks, even in the same turn
    // before React has rendered aria-disabled. Sync actions release at once.
    const pending = useRef(false);
    const run = async (action: ConflictAction) => {
        if (pending.current) return;
        pending.current = true;
        setFailed(false);
        try {
            const task = action();
            if (task) {
                setBusy(true);
                await task;
            }
        } catch {
            // Keep the choice open. Native errors can contain private paths.
            setFailed(true);
        } finally {
            pending.current = false;
            setBusy(false);
        }
    };
    const description = [
        "conflict-dialog-file",
        "conflict-dialog-desc",
        historyEnabled && "conflict-dialog-history",
        failed && "conflict-dialog-error",
    ].filter(Boolean).join(" ");

    return (
        <Modal
            isOpen
            onClose={() => { if (!pending.current) onClose(); }}
            role="alertdialog"
            labelledBy="conflict-dialog-title"
            describedBy={description}
            // Not a button: this appears while the user is typing, and the next
            // Space used to press "Keep my version". EXT-21.
            initialFocusRef="panel"
            closeOnBackdrop={false}
            panelClassName="w-[460px] max-w-[calc(100vw-2rem)]"
        >
            {/* Header */}
            <div className="px-5 pt-5 pb-3">
                <div className="flex items-center gap-3">
                    <img
                        src={mascotSad}
                        alt=""
                        aria-hidden="true"
                        draggable={false}
                        className="w-12 h-12 object-contain select-none shrink-0"
                    />
                    <div className="min-w-0 break-words">
                        <h2 id="conflict-dialog-title" className="text-base font-semibold text-[var(--text-primary)]">
                            {t("conflict.title")}
                        </h2>
                        <p id="conflict-dialog-file" className="text-sm text-[var(--text-secondary)]">
                            {t("conflict.subtitle", { name: fileName })}
                        </p>
                    </div>
                </div>
            </div>

            {/* Body */}
            <div className="px-5 pb-4">
                <p id="conflict-dialog-desc" className="text-sm text-[var(--text-secondary)] leading-relaxed">
                    {t("conflict.body")}
                </p>
                {historyEnabled && (
                    <p id="conflict-dialog-history" className="mt-2 text-sm text-[var(--text-secondary)] leading-relaxed">
                        {t("conflict.bothKept")}
                    </p>
                )}
                {failed && (
                    <p role="alert" id="conflict-dialog-error" className="mt-2 text-sm text-[var(--danger)]">
                        <strong>{t("explorer.actionFailed")}</strong>{" "}{t("toast.savePaused")}
                    </p>
                )}
            </div>

            {/* Actions */}
            <fieldset aria-busy={busy} className="modal-actions flex flex-wrap items-center justify-end gap-2 px-5 py-4 bg-[var(--bg-secondary)] border-t border-[var(--border)] aria-busy:opacity-70">
                {onDefer && (
                    <button
                        type="button"
                        aria-disabled={busy}
                        onClick={() => void run(onDefer)}
                        className="px-3 py-2 text-sm text-[var(--text-secondary)] rounded-lg hover:bg-[var(--bg-hover)]"
                    >
                        {t("conflict.keepEditing")}
                    </button>
                )}
                <button
                    type="button"
                    aria-disabled={busy}
                    onClick={() => void run(onSaveCopy)}
                    className="px-4 py-2 text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-lg transition-colors"
                >
                    {t("conflict.saveCopy")}
                </button>
                <button
                    type="button"
                    aria-disabled={busy}
                    onClick={() => void run(onLoadFromDisk)}
                    className="px-4 py-2 text-sm font-medium text-[var(--danger)] hover:bg-[var(--danger)]/10 rounded-lg transition-colors"
                >
                    {t("conflict.loadFromDisk")}
                </button>
                <button
                    type="button"
                    aria-disabled={busy}
                    onClick={() => void run(onKeepMine)}
                    className="px-4 py-2 text-sm font-medium text-[var(--accent-text)] bg-[var(--accent)] hover:bg-[var(--accent-hover)] rounded-lg transition-colors"
                >
                    {t("conflict.keepMine")}
                </button>
            </fieldset>
        </Modal>
    );
}
