import { memo, useEffect, useMemo, useState, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useSidePanel } from "../hooks/useSidePanel";
import { IS_MOBILE } from "../utils/platform";
import { openSystemFilePicker } from "../utils/nativePicker";
import { errMessage } from "../utils/errors";
import { describeFileError } from "../utils/fileErrors";
import { readTextFile, saveTextFile } from "../utils/fileIO";
import { TabContextMenu } from "./TabContextMenu";
import { samePath } from "../utils/tabsModel";
import { isDocumentPath, isPathWithin, parentDirectory } from "../utils/documentPaths";
import mascotCarry from "../assets/mascot/mascot-carry.png";
import mascotShrug from "../assets/mascot/mascot-shrug.png";
import { useI18n } from "../i18n";

interface FileEntry {
    name: string;
    path: string;
    is_dir: boolean;
}

interface FileExplorerProps {
    isOpen: boolean;
    currentFilePath: string | null;
    /** Directory to browse when no file is open (the mobile notes root). */
    fallbackDirectory?: string | null;
    /** Explicit workspace stays rooted independently of the active note. */
    rootDirectory?: string | null;
    onOpenFolder?: () => void;
    onFileSelect: (path: string) => void;
    onClose: () => void;
    /** A file or folder was renamed/moved to the trash (newPath null): the
     *  shell re-points open tabs. FILES-01. */
    onPathChanged?: (oldPath: string, newPath: string | null) => void;
    onNotify?: (message: string, type: "success" | "error" | "info") => void;
}

/** The entries matching a filter, keeping the listing's order. FILES-12. */
export function filterEntries<T extends { name: string }>(entries: T[], query: string): T[] {
    const q = query.trim().toLowerCase();
    return q ? entries.filter((entry) => entry.name.toLowerCase().includes(q)) : entries;
}

/** Inline name editor state: creating a note/folder, or renaming an entry. */
type NameEdit =
    | { mode: "note"; value: string }
    | { mode: "folder"; value: string }
    | { mode: "rename"; entry: FileEntry; value: string };

/** A note name gets `.md` unless it already has an extension the app opens.
 *  A shorter hard-coded list renamed `page.html` to `page.html.md`. */
export function withNoteExtension(name: string): string {
    return isDocumentPath(name.trim()) ? name.trim() : `${name.trim()}.md`;
}

interface TrashedEntry { name: string; from: string; to: string }
/** The entry the panel offers to bring back; see `trashed` below. */
let lastTrashed: TrashedEntry | null = null;

function FileExplorerImpl({
    isOpen,
    currentFilePath,
    fallbackDirectory,
    rootDirectory,
    onOpenFolder,
    onFileSelect,
    onClose,
    onPathChanged,
    onNotify,
}: FileExplorerProps) {
    const { t } = useI18n();
    const [files, setFiles] = useState<FileEntry[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [currentViewDir, setCurrentViewDir] = useState<string | null>(null);
    const panelRef = useRef<HTMLElement>(null);
    const [nameEdit, setNameEdit] = useState<NameEdit | null>(null);
    const [menu, setMenu] = useState<{ entry: FileEntry; x: number; y: number } | null>(null);
    const [expandedDirs, setExpandedDirs] = useState<Record<string, FileEntry[]>>({});
    const [filter, setFilter] = useState("");
    // A filter belongs to the folder it was typed in.
    useEffect(() => setFilter(""), [currentViewDir]);
    useEffect(() => setExpandedDirs({}), [currentViewDir, isOpen]);
    // The last thing deleted here, offered back until the next delete or a
    // dismissal. A toast would be gone before the mistake is seen, and .trash is
    // a hidden folder most people never find. It outlives a folder change:
    // deleting the open note can move this list to the next note's folder. FILES-13.
    // And it outlives the panel: closing it, or tapping a note on a phone, unmounts
    // this component, and the promised Undo went with it.
    const [trashed, setTrashedState] = useState(lastTrashed);
    const setTrashed = (next: TrashedEntry | null) => { lastTrashed = next; setTrashedState(next); };
    const visibleFiles = useMemo(() => filterEntries(files, filter), [files, filter]);
    const filesRef = useRef(files);
    filesRef.current = files;

    // Get directory from current file path
    const getDirectory = parentDirectory;

    // Initialize the view directory when opening the panel, and FOLLOW the
    // active note: switching tabs (or opening a note elsewhere) moves the
    // list to that note's folder and refreshes it, so a note just created by
    // Save As shows up too. It used to keep showing the folder it opened
    // with until the panel was closed and reopened. FILES-02. Manual
    // navigation (up / into folders) is kept until the active note changes.
    const activeDir = getDirectory(currentFilePath);
    useEffect(() => {
        if (isOpen) {
            // Falls back to the provided root (e.g. the mobile notes folder)
            // when there is no open file to derive a directory from.
            setCurrentViewDir((prev) => rootDirectory ? prev ?? rootDirectory : activeDir ?? prev ?? fallbackDirectory ?? null);
        } else {
            // Reset view when closed so it snaps back to the active file next time
            setCurrentViewDir(null);
            listedDirRef.current = null;
        }
    }, [isOpen, activeDir, currentFilePath, fallbackDirectory, rootDirectory]);
    useEffect(() => { if (rootDirectory) setCurrentViewDir(rootDirectory); }, [rootDirectory]);

    // Load files whenever the view directory changes. When switching tabs
    // within the already-listed folder, skip the redundant IPC unless the new
    // active file isn't in the current listing yet (e.g. freshly created via Save As).
    useEffect(() => {
        if (!isOpen || !currentViewDir) return;
        if (listedDirRef.current !== currentViewDir) {
            loadFiles(currentViewDir);
            return;
        }
        if (
            currentFilePath &&
            getDirectory(currentFilePath) === currentViewDir &&
            !filesRef.current.some((f) => samePath(f.path, currentFilePath))
        ) {
            loadFiles(currentViewDir);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, currentViewDir, currentFilePath]);

    // Keep the active note's row in view after a switch.
    useEffect(() => {
        if (!isOpen) return;
        panelRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
    }, [isOpen, currentFilePath, files]);

    // Refresh when the window regains focus — files may have been created or
    // deleted in another app while the explorer sat open. Mirrors App's
    // external-change-on-focus detection so the list never goes stale.
    useEffect(() => {
        if (!isOpen || !currentViewDir) return;
        const onFocus = () => loadFiles(currentViewDir);
        window.addEventListener("focus", onFocus);
        return () => window.removeEventListener("focus", onFocus);
    }, [isOpen, currentViewDir]);

    // Escape / focus behaviour for a docked, non-modal panel. PANEL-01.
    useSidePanel(panelRef, isOpen, onClose);

    // Which folder `files` currently lists. A refresh of the SAME folder keeps
    // the list on screen (no "Loading..." swap, no replayed entrance
    // animation), so window focus or a tab switch doesn't make it flash.
    // FILES-02.
    const listedDirRef = useRef<string | null>(null);
    const [animateList, setAnimateList] = useState(true);
    // Only the latest listing may land (quick folder/tab switches). FILES-02.
    const loadSeqRef = useRef(0);
    const loadFiles = async (directory: string) => {
        const seq = ++loadSeqRef.current;
        const sameFolder = listedDirRef.current === directory;
        if (!sameFolder) setIsLoading(true);
        setError(null);
        try {
            const entries = await invoke<FileEntry[]>("list_directory_files", {
                directory,
            });
            if (seq !== loadSeqRef.current) return;
            setAnimateList(!sameFolder);
            listedDirRef.current = directory;
            setFiles((prev) =>
                sameFolder && prev.length === entries.length && prev.every((f, i) => f.path === entries[i].path && f.is_dir === entries[i].is_dir)
                    ? prev
                    : entries,
            );
        } catch (err) {
            if (seq !== loadSeqRef.current) return;
            console.error("Failed to load directory:", err);
            setError(t("explorer.loadFailed"));
        } finally {
            if (seq === loadSeqRef.current) setIsLoading(false);
        }
    };

    const joinPath = (dir: string, name: string) => {
        const sep = dir.includes("\\") ? "\\" : "/";
        return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
    };

    const refreshExpanded = async (dirPath: string) => {
        try {
            const entries = await invoke<FileEntry[]>("list_directory_files", { directory: dirPath });
            setExpandedDirs((prev) => (dirPath in prev ? { ...prev, [dirPath]: entries } : prev));
        } catch {
            setExpandedDirs((prev) => {
                if (!(dirPath in prev)) return prev;
                const next = { ...prev };
                delete next[dirPath];
                return next;
            });
        }
    };

    const refreshViewAndExpanded = async (viewDir: string) => {
        await loadFiles(viewDir);
        const openDirs = Object.keys(expandedDirs);
        if (openDirs.length > 0) {
            await Promise.all(openDirs.map((d) => refreshExpanded(d)));
        }
    };

    const toggleExpand = async (entry: FileEntry) => {
        if (entry.path in expandedDirs) {
            setExpandedDirs((prev) => {
                const next = { ...prev };
                delete next[entry.path];
                return next;
            });
            return;
        }
        try {
            const entries = await invoke<FileEntry[]>("list_directory_files", { directory: entry.path });
            setExpandedDirs((prev) => ({ ...prev, [entry.path]: entries }));
        } catch (err) {
            console.error("Failed to expand directory:", err);
            onNotify?.(t("explorer.loadFailed"), "error");
        }
    };

    const duplicateEntry = async (entry: FileEntry) => {
        if (!currentViewDir || entry.is_dir) return;
        const parent = getDirectory(entry.path) ?? currentViewDir;
        const dot = entry.name.lastIndexOf(".");
        const stem = dot > 0 ? entry.name.slice(0, dot) : entry.name;
        const ext = dot > 0 ? entry.name.slice(dot) : "";
        try {
            const data = await readTextFile<{ content: string }>(entry.path, { recordHistory: false });
            const knownEntries = parent === currentViewDir ? files : expandedDirs[parent];
            const knownNames = knownEntries ? new Set(knownEntries.map((e) => e.name.toLowerCase())) : null;
            let candidateName = "";
            let candidatePath = "";
            for (let n = 1; n <= 99; n++) {
                candidateName = n === 1 ? `${stem} (copy)${ext}` : `${stem} (copy ${n})${ext}`;
                if (knownNames?.has(candidateName.toLowerCase())) continue;
                const nextPath = joinPath(parent, candidateName);
                const exists = await invoke("get_file_info", { path: nextPath }).then(() => true, () => false);
                if (!exists) {
                    candidatePath = nextPath;
                    break;
                }
            }
            if (!candidatePath) {
                onNotify?.(t("explorer.actionFailed"), "error");
                return;
            }
            await saveTextFile(candidatePath, data.content);
            await refreshViewAndExpanded(currentViewDir);
            onNotify?.(t("explorer.duplicated", { name: candidateName }), "success");
        } catch (err) {
            onNotify?.(describeFileError(err, entry.path, "open"), "error");
        }
    };

    const copyEntryPath = (entry: FileEntry) => {
        navigator.clipboard
            .writeText(entry.path)
            .then(() => onNotify?.(t("toast.pathCopied"), "success"))
            .catch(() => onNotify?.(t("toast.couldNotCopyPath"), "error"));
    };

    const revealEntry = (entry: FileEntry) => {
        revealItemInDir(entry.path).catch(() => onNotify?.(t("toast.couldNotReveal"), "error"));
    };

    // Commit the inline name editor: create a note / folder, or rename.
    // Enter commits, and so does the blur that follows when the field
    // unmounts — one commit per edit.
    const committingRef = useRef(false);
    const commitNameEdit = async () => {
        const edit = nameEdit;
        if (!edit || !currentViewDir || committingRef.current) return;
        committingRef.current = true;
        try {
            await runNameEdit(edit, currentViewDir);
        } finally {
            committingRef.current = false;
        }
    };
    const runNameEdit = async (edit: NameEdit, currentViewDir: string) => {
        const raw = edit.value.trim();
        if (!raw) {
            setNameEdit(null);
            return;
        }
        try {
            if (edit.mode === "note") {
                const name = withNoteExtension(raw);
                const path = joinPath(currentViewDir, name);
                // Never overwrite: an existing file is opened instead.
                const exists = await invoke("get_file_info", { path }).then(() => true, () => false);
                if (!exists) await saveTextFile(path, "");
                setNameEdit(null);
                await loadFiles(currentViewDir);
                onFileSelect(path);
                if (IS_MOBILE) onClose();
                return;
            }
            if (edit.mode === "folder") {
                await invoke<string>("create_folder", { parent: currentViewDir, name: raw });
                setNameEdit(null);
                await loadFiles(currentViewDir);
                return;
            }
            const entry = edit.entry;
            const newName = entry.is_dir ? raw : withNoteExtension(raw);
            if (newName === entry.name) {
                setNameEdit(null);
                return;
            }
            const newPath = await invoke<string>("rename_path", { path: entry.path, newName });
            setNameEdit(null);
            onPathChanged?.(entry.path, newPath);
            await refreshViewAndExpanded(currentViewDir);
        } catch (err) {
            // The one refusal people meet all the time gets its own words; the
            // others name a rule the typed name broke.
            const taken = /"(.+)" already exists/.exec(errMessage(err));
            onNotify?.(
                taken ? t("explorer.nameTaken", { name: taken[1] })
                    : errMessage(err).replace(/^Failed to write file: /, "").replace(/\s*\(os error \d+\)$/, "") || t("explorer.actionFailed"),
                "error",
            );
        }
    };

    const trashEntry = async (entry: FileEntry) => {
        if (!currentViewDir) return;
        const question = t(entry.is_dir ? "explorer.trashAskFolder" : "explorer.trashAskFile", { name: entry.name });
        const { ask } = await import("@tauri-apps/plugin-dialog");
        const ok = await ask(question, { title: t("explorer.trashTitle"), kind: "warning" }).catch(() => window.confirm(question));
        if (!ok) return;
        try {
            const to = await invoke<string>("trash_path", { path: entry.path });
            onPathChanged?.(entry.path, null);
            setTrashed({ name: entry.name, from: entry.path, to });
            await refreshViewAndExpanded(currentViewDir);
        } catch (err) {
            console.error("Failed to move to the trash:", err);
            onNotify?.(t("explorer.deleteFailed"), "error");
        }
    };

    const undoTrash = async () => {
        if (!trashed || !currentViewDir) return;
        setTrashed(null);
        try {
            await invoke("restore_path", { trashed: trashed.to, original: trashed.from });
            onNotify?.(t("explorer.untrashed", { name: trashed.name }), "success");
        } catch (err) {
            // Nothing is overwritten: a new file under the old name stays, and
            // the deleted one is still in the trash.
            const taken = /already exists/.test(errMessage(err));
            onNotify?.(taken ? t("explorer.nameTaken", { name: trashed.name }) : t("explorer.actionFailed"), "error");
            setTrashed(trashed);
        }
        await refreshViewAndExpanded(currentViewDir);
    };

    const handleEntryClick = (entry: FileEntry) => {
        if (entry.is_dir) {
            // Navigate into the folder
            setCurrentViewDir(entry.path);
        } else {
            // FILES-03 (#225): the desktop dock stays available for the next
            // note; the phone sheet yields its screen to the opened note.
            onFileSelect(entry.path);
            if (IS_MOBILE) onClose();
        }
    };
    
    const parent = currentViewDir ? getDirectory(currentViewDir) : null;
    const parentDir = parent && (!rootDirectory || isPathWithin(parent, rootDirectory)) ? parent : null;

    const handleGoUp = () => {
        if (parentDir) setCurrentViewDir(parentDir);
    };

    // System document picker (mobile): the in-app browser is rooted where the
    // Rust file commands can read — on Android that's the app-private notes
    // area — so "go up" dead-ends in app data. Opening a note from anywhere
    // else on the phone goes through the SAF bridge (see nativePicker.ts).
    const handleOpenFromDevice = () => {
        if (!openSystemFilePicker()) {
            setError(t("explorer.pickerUnavailable"));
        }
    };

    const directoryName = currentViewDir
        ? currentViewDir.replace(/\\/g, "/").split("/").pop()
        : t("mobileNav.files");

    return (
        <aside
            ref={panelRef}
            role="navigation"
            aria-label={t("explorer.ariaLabel")}
            tabIndex={-1}
            data-panel="left"
            style={IS_MOBILE ? undefined : { width: "var(--sidebar-width)" }}
            className={`fixed left-0 top-12 bottom-7 w-72 bg-[var(--bg-secondary)] border-r border-[var(--border)] z-50 shadow-2xl flex flex-col overflow-hidden transition-transform duration-200 ease-out ${
                isOpen ? "translate-x-0" : "-translate-x-full"
            }`}
        >
            {/* Header */}
            {onOpenFolder && !IS_MOBILE && <button onClick={onOpenFolder} className="px-4 py-2 text-left text-sm hover:bg-[var(--bg-hover)]">{t("moreMenu.openFolder")}</button>}
            <div className="h-10 shrink-0 px-4 flex items-center justify-between border-b border-[var(--border)] bg-[var(--bg-titlebar)]">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)] no-select">
                    <button
                        onClick={handleGoUp}
                        disabled={!parentDir}
                        aria-label={t("explorer.up")}
                        title={t("explorer.upTitle")}
                        className="btn-press flex items-center justify-center w-6 h-6 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] transition-colors mr-1 disabled:opacity-40 disabled:pointer-events-none"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                            arrow_upward
                        </span>
                    </button>
                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                        folder_open
                    </span>
                    <span className="truncate max-w-[140px]" title={directoryName}>{directoryName}</span>
                </div>
                <div className="flex items-center gap-1">
                    <button
                        onClick={() => setNameEdit({ mode: "note", value: "" })}
                        disabled={!currentViewDir}
                        aria-label={t("explorer.newNote")}
                        title={t("explorer.newNoteTitle")}
                        className="btn-press flex items-center justify-center w-7 h-7 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors disabled:opacity-40"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">note_add</span>
                    </button>
                    <button
                        onClick={() => setNameEdit({ mode: "folder", value: "" })}
                        disabled={!currentViewDir}
                        aria-label={t("explorer.newFolder")}
                        title={t("explorer.newFolder")}
                        className="btn-press flex items-center justify-center w-7 h-7 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors disabled:opacity-40"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">create_new_folder</span>
                    </button>
                    <button
                        onClick={() => currentViewDir && void refreshViewAndExpanded(currentViewDir)}
                        aria-label={t("explorer.refresh")}
                        title={t("explorer.refreshTitle")}
                        className="btn-press flex items-center justify-center w-7 h-7 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                            refresh
                        </span>
                    </button>
                    <button
                        onClick={onClose}
                        aria-label={t("explorer.close")}
                        className="btn-press flex items-center justify-center w-7 h-7 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                            close
                        </span>
                    </button>
                </div>
            </div>

            {/* Filter this folder. Only worth the row once it can't be scanned
                at a glance; a typed filter keeps it open. */}
            {(files.length > 7 || filter) && (
                <div className="shrink-0 px-3 py-2 border-b border-[var(--border-subtle)]">
                    <input
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === "Enter") {
                                const first = visibleFiles.find((entry) => !entry.is_dir) ?? visibleFiles[0];
                                if (first) handleEntryClick(first);
                            } else if (e.key === "Escape" && filter) {
                                // First Escape clears; the next one closes the panel.
                                e.preventDefault();
                                e.stopPropagation();
                                e.nativeEvent.stopImmediatePropagation();
                                setFilter("");
                            }
                        }}
                        placeholder={t("explorer.filterPlaceholder")}
                        aria-label={t("explorer.filterAria")}
                        className="w-full px-2 py-1 text-sm bg-[var(--bg-input)] border border-[var(--border)] rounded-[var(--radius-sm)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                </div>
            )}

            {/* Content */}
            <div className="flex-1 min-h-0 overflow-y-auto">
                {/* System document picker (mobile). A labeled row, not a header
                    icon — on-device testing showed an ambiguous icon got
                    confused with the folder browser itself. The in-app list is
                    rooted where the Rust file commands can read (the notes
                    folder / the open file's directory); this reaches the rest
                    of the device through the SAF bridge. */}
                {IS_MOBILE && (
                    <button
                        onClick={handleOpenFromDevice}
                        className="btn-press w-full flex items-center gap-3 px-4 py-2.5 text-left text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] border-b border-[var(--border-subtle)] transition-colors"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">drive_file_move</span>
                        {t("explorer.openFromDevice")}
                    </button>
                )}
                {nameEdit && nameEdit.mode !== "rename" && (
                    <NameInput
                        icon={nameEdit.mode === "folder" ? "folder" : "description"}
                        value={nameEdit.value}
                        placeholder={nameEdit.mode === "folder" ? t("explorer.folderName") : t("explorer.noteName")}
                        onChange={(value) => setNameEdit({ ...nameEdit, value })}
                        onCommit={commitNameEdit}
                        onCancel={() => setNameEdit(null)}
                    />
                )}
                {isLoading ? (
                    <div className="flex items-center justify-center h-32 text-[var(--text-secondary)] text-sm">
                        {t("common.loading")}
                    </div>
                ) : error ? (
                    <div className="flex flex-col items-center justify-center gap-3 py-10 text-sm" role="alert">
                        <img src={mascotShrug} alt="" aria-hidden="true" draggable={false} className="w-20 h-20 object-contain select-none opacity-90" />
                        <span className="text-[var(--danger)]">{error}</span>
                        <button type="button" onClick={() => currentViewDir && void refreshViewAndExpanded(currentViewDir)} className="px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]">
                            {t("dialog.tryAgain")}
                        </button>
                    </div>
                ) : files.length === 0 ? (
                    <div className="flex flex-col items-center justify-center gap-3 py-10 text-sm text-[var(--text-secondary)]">
                        <img src={mascotCarry} alt="" aria-hidden="true" draggable={false} className="w-20 h-20 object-contain select-none opacity-90" />
                        {currentViewDir || IS_MOBILE || !onOpenFolder ? <span>{t("explorer.empty")}</span> : (
                            // Nothing is empty here: no folder has been chosen yet.
                            <button type="button" onClick={() => onOpenFolder()} className="px-3 py-1.5 rounded-[var(--radius-md)] bg-[var(--accent)] text-[var(--accent-text)] hover:opacity-90">
                                {t("welcome.openFolder")}
                            </button>
                        )}
                    </div>
                ) : visibleFiles.length === 0 ? (
                    <div className="py-8 text-center text-sm text-[var(--text-secondary)]">{t("explorer.noMatches", { query: filter.trim() })}</div>
                ) : (
                    <ul className="py-2" role="listbox" aria-label={t("explorer.list")}>
                        {(() => {
                            const renderEntries = (entries: FileEntry[], depth: number): React.ReactNode =>
                                entries.map((file, index) => {
                                    const isActive = !file.is_dir && samePath(file.path, currentFilePath);
                                    const isExpanded = file.is_dir && expandedDirs[file.path] !== undefined;
                                    if (nameEdit?.mode === "rename" && nameEdit.entry.path === file.path) {
                                        return (
                                            <li key={file.path} style={depth > 0 ? { paddingLeft: depth * 12 } : undefined}>
                                                <NameInput
                                                    icon={file.is_dir ? "folder" : "description"}
                                                    value={nameEdit.value}
                                                    placeholder={t("explorer.newName")}
                                                    onChange={(value) => setNameEdit({ ...nameEdit, value })}
                                                    onCommit={commitNameEdit}
                                                    onCancel={() => setNameEdit(null)}
                                                />
                                            </li>
                                        );
                                    }
                                    return (
                                        <li
                                            key={file.path}
                                            className={animateList && depth === 0 && index < 15 ? "stagger-item" : undefined}
                                            style={animateList && depth === 0 && index < 15 ? { animationDelay: `${index * 0.03}s` } : undefined}
                                        >
                                            <div
                                                className="group/entry relative flex items-center"
                                                style={depth > 0 ? { paddingLeft: depth * 12 } : undefined}
                                            >
                                                {file.is_dir && depth < 4 && (
                                                    <button
                                                        type="button"
                                                        aria-expanded={isExpanded}
                                                        aria-label={
                                                            isExpanded
                                                                ? t("explorer.collapseFolder", { name: file.name })
                                                                : t("explorer.expandFolder", { name: file.name })
                                                        }
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            void toggleExpand(file);
                                                        }}
                                                        className="ml-1 w-5 h-6 shrink-0 flex items-center justify-center rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
                                                    >
                                                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                                                            {isExpanded ? "expand_more" : "chevron_right"}
                                                        </span>
                                                    </button>
                                                )}
                                                <button
                                                    onClick={() => handleEntryClick(file)}
                                                    onContextMenu={(e) => {
                                                        e.preventDefault();
                                                        setMenu({ entry: file, x: e.clientX, y: e.clientY });
                                                    }}
                                                    onKeyDown={(e) => {
                                                        // F2 renames, Delete trashes — the usual file-manager keys.
                                                        if (e.key === "F2") { e.preventDefault(); setNameEdit({ mode: "rename", entry: file, value: file.name }); }
                                                        else if (e.key === "Delete") { e.preventDefault(); void trashEntry(file); }
                                                    }}
                                                    role="option"
                                                    aria-selected={isActive}
                                                    className={`btn-press flex-1 min-w-0 ${file.is_dir && depth < 4 ? "pl-1" : "pl-4"} pr-9 py-2 text-left text-sm flex items-center gap-2 transition-colors ${
                                                        isActive
                                                            ? "bg-[var(--accent)] text-[var(--accent-text)]"
                                                            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                                    }`}
                                                >
                                                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                                                        {file.is_dir ? "folder" : "description"}
                                                    </span>
                                                    <span className="truncate">{file.name}</span>
                                                </button>
                                                <button
                                                    aria-label={t("explorer.moreActions", { name: file.name })}
                                                    title={t("explorer.more")}
                                                    onClick={(e) => {
                                                        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                                                        setMenu({ entry: file, x: r.left, y: r.bottom });
                                                    }}
                                                    className={`absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center rounded ${IS_MOBILE ? "opacity-100" : "opacity-0 group-hover/entry:opacity-100 focus:opacity-100"} ${isActive ? "text-[var(--accent-text)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}
                                                >
                                                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">more_horiz</span>
                                                </button>
                                            </div>
                                            {isExpanded && !filter.trim() && (
                                                <ul role="group" aria-label={file.name}>
                                                    {renderEntries(expandedDirs[file.path], depth + 1)}
                                                </ul>
                                            )}
                                        </li>
                                    );
                                });
                            return renderEntries(visibleFiles, 0);
                        })()}
                    </ul>
                )}
            </div>
            {trashed && (
                <div className="shrink-0 flex items-center gap-2 px-3 py-2 border-t border-[var(--border)] bg-[var(--bg-titlebar)] text-sm text-[var(--text-primary)]">
                    <span role="status" className="flex-1 min-w-0 truncate" title={trashed.name}>{t("explorer.trashed", { name: trashed.name })}</span>
                    <button
                        onClick={() => void undoTrash()}
                        className="btn-press shrink-0 px-2 py-1 rounded-[var(--radius-sm)] font-medium text-[var(--accent-ink)] hover:bg-[var(--bg-hover)]"
                    >
                        {t("explorer.undoTrash")}
                    </button>
                    <button
                        onClick={() => setTrashed(null)}
                        aria-label={t("explorer.undoTrashDismiss")}
                        className="btn-press shrink-0 w-6 h-6 flex items-center justify-center rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
                    >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">close</span>
                    </button>
                </div>
            )}
            {menu && (
                <TabContextMenu
                    x={menu.x}
                    y={menu.y}
                    onClose={() => setMenu(null)}
                    actions={[
                        ...(!menu.entry.is_dir
                            ? [
                                { label: t("titleBar.openLabel"), icon: "open_in_new", onClick: () => handleEntryClick(menu.entry) },
                                { label: t("explorer.duplicate"), icon: "content_copy", onClick: () => void duplicateEntry(menu.entry) },
                            ]
                            : []),
                        {
                            label: t("common.rename"),
                            icon: "edit",
                            onClick: () => setNameEdit({ mode: "rename", entry: menu.entry, value: menu.entry.name }),
                        },
                        {
                            label: t("explorer.copyPath"),
                            icon: "link",
                            onClick: () => copyEntryPath(menu.entry),
                        },
                        ...(!IS_MOBILE
                            ? [
                                {
                                    label: t("explorer.revealInFolder"),
                                    icon: "folder_open",
                                    onClick: () => revealEntry(menu.entry),
                                },
                            ]
                            : []),
                        {
                            label: t("explorer.moveToTrash"),
                            icon: "delete",
                            dividerBefore: true,
                            onClick: () => void trashEntry(menu.entry),
                        },
                    ]}
                />
            )}
        </aside>
    );
}

/** Inline name field for new notes/folders and renames: Enter commits,
 *  Escape cancels without closing the explorer, blur commits. */
function NameInput({
    icon,
    value,
    placeholder,
    onChange,
    onCommit,
    onCancel,
}: {
    icon: string;
    value: string;
    placeholder: string;
    onChange: (value: string) => void;
    onCommit: () => void;
    onCancel: () => void;
}) {
    const ref = useRef<HTMLInputElement>(null);
    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        // Select the stem so typing replaces the name but keeps ".md".
        const dot = el.value.lastIndexOf(".");
        el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
    }, []);
    return (
        <div className="px-3 py-1.5 flex items-center gap-2">
            <span className="material-symbols-outlined text-[16px] text-[var(--text-secondary)]" aria-hidden="true">{icon}</span>
            <input
                ref={ref}
                value={value}
                placeholder={placeholder}
                aria-label={placeholder}
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={(e) => {
                    // Enter that accepts a Japanese or Chinese word is not done yet.
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") { e.preventDefault(); onCommit(); }
                    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); onCancel(); }
                }}
                onBlur={onCommit}
                className="flex-1 min-w-0 px-2 py-1 text-sm bg-[var(--bg-input)] border border-[var(--accent)] rounded-[var(--radius-sm)] text-[var(--text-primary)] outline-none"
            />
        </div>
    );
}

export const FileExplorer = memo(FileExplorerImpl);
