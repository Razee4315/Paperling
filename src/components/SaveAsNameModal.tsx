import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "./Modal";
import { normalizeMarkdownFileName } from "../utils/mobileFiles";
import { downloadsSaveAvailable } from "../utils/nativePicker";
import { useI18n } from "../i18n";

export interface SaveAsChoice {
    /** notes = the app-private notes folder; downloads = the shared Downloads folder. */
    destination: "notes" | "downloads";
    name: string;
}

interface SaveAsNameModalProps {
    isOpen: boolean;
    /** The buffer's current (untitled) name, used as the starting value. */
    defaultName?: string | null;
    /** Full path the note will get in the notes folder, shown to the user. */
    notesPath?: string | null;
    /** Resolves with the chosen destination (already normalized name), or null on cancel. */
    onConfirm: (choice: SaveAsChoice | null) => void;
    onNameChange?: () => void;
}

/**
 * Mobile Save As. The OS save panel is unusable on Android (it returns a SAF
 * URI the Rust file commands can't read), so saving an untitled buffer asks
 * for a NAME and a DESTINATION; the caller owns the writing (and the note
 * content — this modal never sees it):
 *   - notes: written into the app-private notes folder (the caller builds the
 *     path via joinNotesPath) — the folder the in-app Files browser lists.
 *   - downloads: written to the user-visible Downloads folder through the
 *     native MediaStore bridge and mirrored into the app cache, so the note
 *     still ends up with a real path (recents, autosave).
 * The notes path is shown in full because "where did my file go" was the
 * number-one confusion in on-device testing.
 */
export function SaveAsNameModal({ isOpen, defaultName, notesPath, onConfirm, onNameChange }: SaveAsNameModalProps) {
    const { t } = useI18n();
    const [value, setValue] = useState(defaultName ?? "");
    const inputRef = useRef<HTMLInputElement>(null);
    const downloads = useMemo(() => isOpen && downloadsSaveAvailable(), [isOpen]);

    // Re-seed each open so a second untitled buffer doesn't inherit the last name.
    useEffect(() => {
        if (isOpen) {
            setValue(defaultName ?? "");
            // Let the field mount before focusing; the keyboard should come up
            // right away — naming the note IS the task on this screen.
            const timer = window.setTimeout(() => {
                const input = inputRef.current;
                // Never select over text typed immediately after opening, or
                // pull focus back from a chosen destination.
                if (input && document.activeElement === input && input.value === (defaultName ?? "")) input.select();
            }, 50);
            return () => window.clearTimeout(timer);
        }
    }, [isOpen, defaultName]);

    const normalized = normalizeMarkdownFileName(value);
    const valid = value.trim().length > 0;
    // The filename changes with every keystroke. Describe it on the
    // field and the destination buttons instead of interrupting typing.
    const preview = valid && normalized !== value ? "saveas-filename" : undefined;
    const description = (hint?: string) => [preview, hint].filter(Boolean).join(" ") || undefined;

    return (
        <Modal
            isOpen={isOpen}
            onClose={() => onConfirm(null)}
            labelledBy="saveas-title"
            initialFocusRef={inputRef}
            describedBy="saveas-description"
            panelClassName="w-[min(420px,calc(100vw-1.5rem))]"
        >
            <div className="px-5 pt-5 pb-4">
                <h2 id="saveas-title" className="text-base font-semibold text-[var(--text-primary)]">
                    {t("dialog.saveNoteTitle")}
                </h2>
                <p id="saveas-description" className="text-sm text-[var(--text-secondary)] mt-1">
                    {t("dialog.saveNoteBody")}
                </p>
                <input
                    ref={inputRef}
                    type="text"
                    value={value}
                    onChange={(e) => { onNameChange?.(); setValue(e.target.value); }}
                    onKeyDown={(e) => {
                        // Escape is handled once by Modal. Enter accepting a
                        // conversion candidate must not save the note.
                        if (e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return;
                        if (e.key === "Enter" && valid) {
                            e.preventDefault();
                            onConfirm({ destination: "notes", name: normalized });
                        }
                    }}
                    placeholder={t("dialog.noteName")}
                    aria-label={t("dialog.noteName")}
                    aria-describedby={preview}
                    enterKeyHint="done"
                    className="mt-3 w-full px-3 py-2 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-md)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
                {preview && (
                    <p id={preview} className="text-xs text-[var(--text-muted)] mt-1.5 break-all">{t("dialog.willSaveAs", { name: normalized })}</p>
                )}
                {notesPath && (
                    <div id="saveas-folder" className="mt-3 text-xs text-[var(--text-muted)]">
                        <span className="font-medium text-[var(--text-secondary)]">{t("dialog.notesFolder")}</span>
                        <code className="block mt-1 px-2 py-1.5 rounded-[var(--radius-sm)] bg-[var(--bg-input)] border border-[var(--border-subtle)] font-mono text-[11px] break-all select-text">
                            {notesPath}
                        </code>
                    </div>
                )}
                {downloads && (
                    <p id="saveas-downloads" className="text-xs text-[var(--text-muted)] mt-2">
                        {t("dialog.downloadsHintBefore")}<span className="font-medium text-[var(--text-secondary)]">{t("dialog.downloads")}</span>{t("dialog.downloadsHintAfter")}
                    </p>
                )}
            </div>
            <div className="flex items-center justify-end gap-2 px-5 py-4 bg-[var(--bg-secondary)] border-t border-[var(--border)] flex-wrap">
                <button
                    type="button"
                    onClick={() => onConfirm(null)}
                    className="min-h-11 max-w-full px-4 py-2 text-sm font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-lg transition-colors"
                >
                    {t("common.cancel")}
                </button>
                {downloads && (
                    <button
                        type="button"
                        aria-describedby={description("saveas-downloads")}
                        onClick={() => valid && onConfirm({ destination: "downloads", name: normalized })}
                        disabled={!valid}
                        className="min-h-11 max-w-full px-4 py-2 text-sm font-medium text-[var(--text-secondary)] border border-[var(--border)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                        {t("dialog.saveToDownloads")}
                    </button>
                )}
                <button
                    type="button"
                    aria-describedby={description(notesPath ? "saveas-folder" : undefined)}
                    onClick={() => valid && onConfirm({ destination: "notes", name: normalized })}
                    disabled={!valid}
                    className="min-h-11 max-w-full px-4 py-2 text-sm font-medium text-[var(--accent-text)] bg-[var(--accent)] hover:bg-[var(--accent-hover)] rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                    {t("dialog.saveToNotes")}
                </button>
            </div>
        </Modal>
    );
}
