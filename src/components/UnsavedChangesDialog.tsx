import { useEffect, useRef, useState } from "react";
import { Modal } from "./Modal";
import mascotSad from "../assets/mascot/mascot-sad.png";
import { useI18n } from "../i18n";
import { IS_MOBILE } from "../utils/platform";

interface UnsavedChangesDialogProps {
    isOpen: boolean;
    onClose: () => void;
    onDiscard: () => void;
    /** A promise keeps the buttons off until it settles. */
    onSave: () => unknown;
    /** Names of the files with unsaved changes. When more than one is present the
     *  dialog lists them and the buttons read "Save all" / "Discard all". Omit or
     *  pass a single name for the original single-file wording. */
    dirtyNames?: string[];
    /** Asked before an update restarts the app, not before closing. UPD-05. */
    beforeUpdate?: boolean;
}

export function UnsavedChangesDialog({
    isOpen,
    onClose,
    onDiscard,
    onSave,
    dirtyNames,
    beforeUpdate = false,
}: UnsavedChangesDialogProps) {
    const { t } = useI18n();
    const saveButtonRef = useRef<HTMLButtonElement>(null);
    // Save has focus and a slow drive takes its time: holding Enter or a double
    // click saved twice, and the second one reported a conflict on whichever
    // note had become active. DLG-04.
    const [saving, setSaving] = useState(false);
    const savingRef = useRef(false);
    const [failed, setFailed] = useState(false);
    useEffect(() => { if (!isOpen) setFailed(false); }, [isOpen]);
    const handleSave = async () => {
        if (savingRef.current) return;
        savingRef.current = true;
        setSaving(true);
        setFailed(false);
        try {
            await onSave();
        } catch {
            // Preserve the prompt and user's work if a caller rejects. The
            // backend exception can include a full path or private contents.
            setFailed(true);
        } finally {
            savingRef.current = false;
            setSaving(false);
        }
    };
    const handleClose = () => {
        if (!savingRef.current) onClose();
    };
    const many = (dirtyNames?.length ?? 0) > 1;
    // With several tabs open, "You have unsaved changes" didn't say WHICH
    // file the answer applies to. DLG-01.
    const single = !many && dirtyNames?.[0] ? dirtyNames[0] : null;

    return (
        <Modal
            isOpen={isOpen}
            onClose={handleClose}
            role="alertdialog"
            labelledBy="unsaved-dialog-title"
            describedBy="unsaved-dialog-warning unsaved-dialog-desc"
            // Opening at the last button can scroll the entire warning above a short phone viewport.
            initialFocusRef={beforeUpdate || IS_MOBILE ? "panel" : saveButtonRef}
            panelClassName="w-[min(380px,calc(100vw-1.5rem))]"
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
                    <div className="min-w-0">
                        <h2 id="unsaved-dialog-title" className="text-base font-semibold text-[var(--text-primary)]">
                            {t("dialog.unsavedTitle")}
                        </h2>
                        <p id="unsaved-dialog-warning" className="text-sm text-[var(--text-secondary)]">
                            {beforeUpdate ? t("dialog.updateRestart") : many ? t("dialog.filesUnsaved", { count: dirtyNames!.length }) : t("dialog.changesLost")}
                        </p>
                    </div>
                </div>
            </div>

            {/* Body */}
            <div className="px-5 pb-4">
                <p id="unsaved-dialog-desc" className="text-sm text-[var(--text-secondary)] leading-relaxed">
                    {many
                        ? t(beforeUpdate ? "dialog.saveThemUpdate" : "dialog.saveThem")
                        : single
                            ? <>{t("dialog.saveOneBefore")}<strong className="font-semibold text-[var(--text-primary)] break-words">{single}</strong>{t("dialog.saveOneAfter")}</>
                            : t(beforeUpdate ? "dialog.saveThemUpdate" : "dialog.saveThemOne")}
                </p>
                {many && (
                    <ul tabIndex={0} aria-label={t("dialog.filesUnsaved", { count: dirtyNames!.length })} className="mt-3 max-h-40 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] divide-y divide-[var(--border)]">
                        {dirtyNames!.map((name, i) => (
                            <li key={`${name}-${i}`} className="flex items-center gap-2 px-3 py-1.5 text-sm text-[var(--text-primary)]">
                                <span className="material-symbols-outlined text-[14px] text-[var(--accent-ink)] shrink-0" aria-hidden="true">circle</span>
                                <span className="min-w-0 break-all select-text" dir="auto">{name}</span>
                            </li>
                        ))}
                    </ul>
                )}
                {failed && <p role="alert" className="mt-2 text-sm text-[var(--danger)]">{t("toast.failedToSaveFile")}</p>}
            </div>

            {/* Actions */}
            <div aria-busy={saving} className="modal-actions flex flex-wrap items-center justify-end gap-2 px-5 py-4 bg-[var(--bg-secondary)] border-t border-[var(--border)]">
                <button
                    onClick={handleClose}
                    disabled={saving}
                    className="disabled:opacity-50 px-4 py-2 text-sm font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-lg transition-colors"
                >
                    {t("common.cancel")}
                </button>
                <button
                    onClick={() => { if (!savingRef.current) onDiscard(); }}
                    disabled={saving}
                    className="disabled:opacity-50 px-4 py-2 text-sm font-medium text-[var(--danger)] hover:bg-[var(--danger)]/10 rounded-lg transition-colors"
                >
                    {many ? t("dialog.discardAll") : t("dialog.dontSave")}
                </button>
                <button
                    ref={saveButtonRef}
                    onClick={() => void handleSave()}
                    disabled={saving}
                    className="disabled:opacity-60 px-4 py-2 text-sm font-medium text-[var(--accent-text)] bg-[var(--accent)] hover:bg-[var(--accent-hover)] rounded-lg transition-colors"
                >
                    {saving ? t("common.loading") : many ? t("dialog.saveAll") : t("common.save")}
                </button>
            </div>
        </Modal>
    );
}
