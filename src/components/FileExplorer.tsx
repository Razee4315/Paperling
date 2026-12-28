import { memo, useEffect, useLayoutEffect, useSyncExternalStore, useMemo, useState, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useSidePanel } from "../hooks/useSidePanel";
import { IS_MOBILE } from "../utils/platform";
import { isAndroidCachePath, openSystemFilePicker } from "../utils/nativePicker";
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
    getOpenBuffer?: (path: string) => string | null;
    /** Includes descendants and pending saves, opens and Save As reservations.
     *  A source may already be open. A destination must be unclaimed. */
    isPathInUse?: (path: string, includeOpen: boolean) => boolean;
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

/** FILES-16. New notes go through save_file, so validate the leaf just
 * like create_folder and rename_path before composing a full path. */
export function validEntryName(name: string): boolean {
    if (!name || name.startsWith(".") || name.endsWith(".") || /[\/\\:*?"<>|\p{Cc}]/u.test(name)) return false;
    if (new TextEncoder().encode(name).length > 255) return false;
    return !/^(?:CON|PRN|AUX|NUL|LPT[1-9]|COM[1-9])$/i.test(name.split(".")[0].trimEnd());
}

interface TrashedEntry { name: string; from: string; to: string }
// FILES-20. Native moves can finish after Files has closed and reopened.
// Keep the current Undo and the changed path together until the next update.
interface TrashSnapshot { entry: TrashedEntry | null; changedPath?: string }
let trashSnapshot: TrashSnapshot = { entry: null };
const trashListeners = new Set<() => void>();
const getTrash = () => trashSnapshot;
function subscribeTrash(listener: () => void) {
    trashListeners.add(listener);
    return () => { trashListeners.delete(listener); };
}
function setTrashed(entry: TrashedEntry | null, changedPath?: string) {
    trashSnapshot = { entry, changedPath };
    for (const listener of trashListeners) listener();
}

// FILES-18. Preserve a descendant's relative components, including the
// real name inside .trash, when an ancestor is renamed. Counting components
// also handles Windows slash aliases and different letter casing.
function moveUnder(path: string, oldRoot: string, newRoot: string): string {
    const depth = oldRoot.split(/[\\/]/).length;
    const suffix = path.split(/[\\/]/).slice(depth);
    return [newRoot, ...suffix].join(newRoot.includes("\\") ? "\\" : "/");
}

function FileExplorerImpl({
    isOpen,
    currentFilePath,
    fallbackDirectory,
    rootDirectory,
    onOpenFolder,
    onFileSelect,
    onClose,
    onPathChanged,
    getOpenBuffer,
    isPathInUse,
    onNotify,
}: FileExplorerProps) {
    const { t } = useI18n();
    const [files, setFiles] = useState<FileEntry[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [currentViewDir, setCurrentViewDir] = useState<string | null>(null);
    const panelRef = useRef<HTMLElement>(null);
    const [nameEdit, setNameEdit] = useState<(NameEdit & { id: number }) | null>(null);
    const [submitting, setSubmitting] = useState<NameEdit | null>(null);
    const cancelledEdit = useRef<NameEdit | null>(null);
    const [menu, setMenu] = useState<{ entry: FileEntry; x: number; y: number } | null>(null);
    const [expandedDirs, setExpandedDirs] = useState<Record<string, FileEntry[]>>({});
    const [filter, setFilter] = useState("");
    // A filter belongs to the folder it was typed in.
    useLayoutEffect(() => setFilter(""), [currentViewDir]);
    const activeViewRef = useRef<string | null>(null);
    const expansionRequests = useRef(new Map<string, symbol>());
    const loadSeqRef = useRef(0);
    // FILES-19. An inline creation can finish after a click, tab switch
    // or round trip to a different folder. Respect the newer selection.
    const navigation = useRef(0);
    useEffect(() => { ++navigation.current; }, [isOpen, currentFilePath, currentViewDir, rootDirectory]);
    const beginEdit = (edit: NameEdit) => {
        setNameEdit({ ...edit, id: ++navigation.current });
    };
    const cancelEdit = () => {
        ++navigation.current;
        cancelledEdit.current = nameEdit;
        setNameEdit(null);
    };
    // FILES-21. Escape unmounts the textbox. Return focus to the entry
    // in its new DOM location so the next arrow or Escape stays in Files.
    useLayoutEffect(() => {
        const edit = cancelledEdit.current;
        if (!edit || nameEdit) return;
        cancelledEdit.current = null;
        const panel = panelRef.current;
        if (!panel || !isOpen) return;
        const button = edit.mode === "rename"
            ? Array.from(panel.querySelectorAll<HTMLButtonElement>("[data-file-entry]"))
                .find((item) => item.title === edit.entry.path)
            : panel.querySelector<HTMLButtonElement>(`[data-new-entry="${edit.mode}"]`);
        (button ?? panel).focus();
    }, [nameEdit, isOpen]);
    activeViewRef.current = isOpen ? currentViewDir : null;
    useEffect(() => {
        activeViewRef.current = isOpen ? currentViewDir : null;
        setExpandedDirs({});
        setMenu(null);
        setNameEdit(null);
        return () => {
            activeViewRef.current = null;
            expansionRequests.current.clear();
            ++loadSeqRef.current;
        };
    }, [currentViewDir, isOpen]);
    // The last thing deleted here, offered back until the next delete or a
    // dismissal. A toast would be gone before the mistake is seen, and .trash is
    // a hidden folder most people never find. It outlives a folder change:
    // deleting the open note can move this list to the next note's folder. FILES-13.
    // And it outlives the panel: closing it, or tapping a note on a phone, unmounts
    // this component, and the promised Undo went with it.
    const trash = useSyncExternalStore(subscribeTrash, getTrash);
    const trashed = trash.entry;
    const seenTrash = useRef(trash);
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
    // SAF copies live in an internal cache. Even while the notes root
    // is loading it must never become the target of Files actions.
    const activeDir = IS_MOBILE && currentFilePath && isAndroidCachePath(currentFilePath)
        ? null : getDirectory(currentFilePath);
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
    useLayoutEffect(() => { if (isOpen && rootDirectory) setCurrentViewDir(rootDirectory); }, [isOpen, rootDirectory]);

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
        panelRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" });
    }, [isOpen, currentFilePath, files]);

    // Refresh when the window regains focus — files may have been created or
    // deleted in another app while the explorer sat open. Mirrors App's
    // external-change-on-focus detection so the list never goes stale.
    useEffect(() => {
        if (!isOpen || !currentViewDir) return;
        const onFocus = () => refreshViewAndExpanded(currentViewDir);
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
    // FILES-22. A filter must never activate entries from a previous
    // directory while the requested listing is pending or has failed.
    const listingCurrent = isOpen && !!currentViewDir && !isLoading && !error &&
        listedDirRef.current === currentViewDir && (!rootDirectory || isPathWithin(currentViewDir, rootDirectory));
    const [animateList, setAnimateList] = useState(true);
    // Only the latest listing may land (quick folder/tab switches). FILES-02.
    const loadFiles = async (directory: string) => {
        if (activeViewRef.current !== directory) return;
        const seq = ++loadSeqRef.current;
        const sameFolder = listedDirRef.current === directory;
        if (!sameFolder) {
            listedDirRef.current = null;
            setIsLoading(true);
        }
        setError(null);
        try {
            const entries = await invoke<FileEntry[]>("list_directory_files", {
                directory,
            });
            if (seq !== loadSeqRef.current || activeViewRef.current !== directory) return;
            setAnimateList(!sameFolder);
            listedDirRef.current = directory;
            setFiles((prev) =>
                sameFolder && prev.length === entries.length && prev.every((f, i) => f.path === entries[i].path && f.is_dir === entries[i].is_dir)
                    ? prev
                    : entries,
            );
        } catch {
            if (seq !== loadSeqRef.current || activeViewRef.current !== directory) return;
            setError(t("explorer.loadFailed"));
        } finally {
            if (seq === loadSeqRef.current) setIsLoading(false);
        }
    };

    const joinPath = (dir: string, name: string) => {
        const sep = dir.includes("\\") ? "\\" : "/";
        return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
    };

    // FILES-17. A missing destination may still own an unsaved tab or
    // a pending Save As, even when its directory no longer exists on disk.
    const pathBusy = (path: string, includeOpen = true) =>
        !!isPathInUse?.(path, includeOpen) || (includeOpen && getOpenBuffer?.(path) != null);
    const explainBusy = () => onNotify?.(t("explorer.pathInUse"), "error");

    // FILES-14. Never replay an old refresh or delayed folder expansion
    // into a new workspace. Collapsing a pending expansion cancels it too.
    const refreshExpanded = async (dirPath: string) => {
        const request = Symbol();
        expansionRequests.current.set(dirPath, request);
        try {
            const entries = await invoke<FileEntry[]>("list_directory_files", { directory: dirPath });
            if (expansionRequests.current.get(dirPath) !== request) return;
            setExpandedDirs((prev) => (dirPath in prev ? { ...prev, [dirPath]: entries } : prev));
        } catch {
            if (expansionRequests.current.get(dirPath) !== request) return;
            setExpandedDirs((prev) => {
                const next = { ...prev };
                delete next[dirPath];
                return next;
            });
            onNotify?.(t("explorer.loadFailed"), "error");
        } finally {
            if (expansionRequests.current.get(dirPath) === request) expansionRequests.current.delete(dirPath);
        }
    };

    const expandedRef = useRef(expandedDirs);
    expandedRef.current = expandedDirs;
    const moveExpanded = (from: string, to: string | null) => {
        const next: Record<string, FileEntry[]> = {};
        for (const [dir, entries] of Object.entries(expandedRef.current)) {
            if (!isPathWithin(dir, from)) {
                next[dir] = entries;
                continue;
            }
            expansionRequests.current.delete(dir);
            // Refresh under the new paths, never the old folder names.
            if (to) next[moveUnder(dir, from, to)] = [];
        }
        expandedRef.current = next;
        setExpandedDirs(next);
    };
    const refreshViewAndExpanded = async (viewDir: string) => {
        if (activeViewRef.current !== viewDir) return;
        await loadFiles(viewDir);
        if (activeViewRef.current !== viewDir) return;
        await Promise.all(Object.keys(expandedRef.current).map(refreshExpanded));
    };

    useEffect(() => {
        if (seenTrash.current === trash) return;
        seenTrash.current = trash;
        if (currentViewDir && trash.changedPath && isPathWithin(trash.changedPath, currentViewDir)) {
            void refreshViewAndExpanded(currentViewDir);
        }
    }, [trash, currentViewDir]);

    const toggleExpand = (entry: FileEntry) => {
        if (entry.path in expandedDirs) {
            expansionRequests.current.delete(entry.path);
            setExpandedDirs((prev) => {
                const next = { ...prev };
                delete next[entry.path];
                return next;
            });
            return;
        }
        setExpandedDirs((prev) => ({ ...prev, [entry.path]: [] }));
        void refreshExpanded(entry.path);
    };

    const duplicateEntry = async (entry: FileEntry) => {
        if (!currentViewDir || entry.is_dir) return;
        const parent = getDirectory(entry.path) ?? currentViewDir;
        const dot = entry.name.lastIndexOf(".");
        const stem = dot > 0 ? entry.name.slice(0, dot) : entry.name;
        const ext = dot > 0 ? entry.name.slice(dot) : "";
        try {
            const content = getOpenBuffer?.(entry.path) ??
                (await readTextFile<{ content: string }>(entry.path, { recordHistory: false })).content;
            const knownEntries = parent === currentViewDir ? files : expandedDirs[parent];
            const knownNames = new Set(knownEntries?.map((e) => e.name.toLowerCase()));
            // FILES-15. A native create-if-absent is the authority, even
            // when two concurrent copies start with the same listing.
            for (let n = 1; n <= 99; n++) {
                const name = n === 1 ? `${stem} (copy)${ext}` : `${stem} (copy ${n})${ext}`;
                const path = joinPath(parent, name);
                if (knownNames.has(name.toLowerCase()) || pathBusy(path)) continue;
                try {
                    await saveTextFile(path, content, { createOnly: true });
                } catch (err) {
                    if (/^File already exists/i.test(errMessage(err))) continue;
                    onNotify?.(describeFileError(err, path, "save"), "error");
                    return;
                }
                await refreshViewAndExpanded(currentViewDir);
                onNotify?.(t("explorer.duplicated", { name }), "success");
                return;
            }
            onNotify?.(t("explorer.actionFailed"), "error");
        } catch (err) {
            onNotify?.(describeFileError(err, entry.path, "open"), "error");
        }
    };

    const copyEntryPath = async (entry: FileEntry) => {
        try {
            await navigator.clipboard.writeText(entry.path);
            onNotify?.(t("toast.pathCopied"), "success");
        } catch {
            onNotify?.(t("toast.couldNotCopyPath"), "error");
        }
    };

    const revealEntry = (entry: FileEntry) => {
        revealItemInDir(entry.path).catch(() => onNotify?.(t("toast.couldNotReveal"), "error"));
    };

    // Commit the inline name editor: create a note / folder, or rename.
    // Enter commits, and so does the blur that follows when the field
    // unmounts — one commit per edit.
    // A second New note gets its own submission while the first one's
    // native write is pending. Enter followed by blur is still one request.
    const committing = useRef(new WeakSet<NameEdit>());
    const commitNameEdit = async (activate = true) => {
        const edit = nameEdit;
        if (!edit || !currentViewDir || activeViewRef.current !== currentViewDir || committing.current.has(edit)) return;
        committing.current.add(edit);
        setSubmitting(edit);
        try {
            await runNameEdit(edit, currentViewDir, activate ? navigation.current : null);
        } finally {
            committing.current.delete(edit);
            setSubmitting((current) => current === edit ? null : current);
        }
    };
    const runNameEdit = async (edit: NameEdit, currentViewDir: string, request: number | null) => {
        const raw = edit.value.trim();
        if (!raw) {
            setNameEdit(null);
            return;
        }
        const leaf = edit.mode === "folder" || (edit.mode === "rename" && edit.entry.is_dir)
            ? raw : withNoteExtension(raw);
        if (raw.endsWith(".") || !validEntryName(leaf)) {
            onNotify?.(t("explorer.invalidName"), "error");
            return;
        }
        try {
            if (edit.mode === "note") {
                const name = leaf;
                const path = joinPath(currentViewDir, name);
                // Keep "open existing" without ever truncating its content.
                if (getOpenBuffer?.(path) == null) {
                    if (isPathInUse?.(path, true)) { explainBusy(); return; }
                    try {
                        await saveTextFile(path, "", { createOnly: true });
                    } catch (err) {
                        if (!/^File already exists/i.test(errMessage(err))) throw err;
                    }
                }
                setNameEdit((current) => current === edit ? null : current);
                await loadFiles(currentViewDir);
                if (navigation.current !== request || activeViewRef.current !== currentViewDir) return;
                onFileSelect(path);
                if (IS_MOBILE) onClose();
                return;
            }
            if (edit.mode === "folder") {
                if (pathBusy(joinPath(currentViewDir, raw))) { explainBusy(); return; }
                await invoke<string>("create_folder", { parent: currentViewDir, name: raw });
                setNameEdit((current) => current === edit ? null : current);
                await loadFiles(currentViewDir);
                return;
            }
            const entry = edit.entry;
            const newName = entry.is_dir ? raw : withNoteExtension(raw);
            if (newName === entry.name) {
                setNameEdit((current) => current === edit ? null : current);
                return;
            }
            const target = joinPath(getDirectory(entry.path) ?? currentViewDir, newName);
            if (pathBusy(entry.path, false) || (!samePath(entry.path, target) && pathBusy(target))) {
                explainBusy();
                return;
            }
            const newPath = await invoke<string>("rename_path", { path: entry.path, newName });
            setNameEdit((current) => current === edit ? null : current);
            if (entry.is_dir) {
                if (activeViewRef.current === currentViewDir) moveExpanded(entry.path, newPath);
                const lastTrashed = trashSnapshot.entry;
                if (lastTrashed && isPathWithin(lastTrashed.from, entry.path) && isPathWithin(lastTrashed.to, entry.path)) {
                    setTrashed({
                        ...lastTrashed,
                        from: moveUnder(lastTrashed.from, entry.path, newPath),
                        to: moveUnder(lastTrashed.to, entry.path, newPath),
                    });
                }
            }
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
        let ok: boolean;
        try {
            const { ask } = await import("@tauri-apps/plugin-dialog");
            ok = await ask(question, { title: t("explorer.trashTitle"), kind: "warning" });
        } catch {
            ok = window.confirm(question);
        }
        if (!ok || activeViewRef.current !== currentViewDir) return;
        if (pathBusy(entry.path, false)) { explainBusy(); return; }
        try {
            const to = await invoke<string>("trash_path", { path: entry.path });
            if (entry.is_dir && activeViewRef.current === currentViewDir) moveExpanded(entry.path, null);
            onPathChanged?.(entry.path, null);
            setTrashed({ name: entry.name, from: entry.path, to }, entry.path);
        } catch {
            onNotify?.(t("explorer.deleteFailed"), "error");
        }
    };

    const undoTrash = async () => {
        if (!trashed || trashSnapshot.entry !== trashed) return;
        if (pathBusy(trashed.from)) { explainBusy(); return; }
        setTrashed(null);
        const pending = trashSnapshot;
        try {
            await invoke("restore_path", { trashed: trashed.to, original: trashed.from });
            setTrashed(trashSnapshot.entry, trashed.from);
            onNotify?.(t("explorer.untrashed", { name: trashed.name }), "success");
        } catch (err) {
            // Nothing is overwritten: a new file under the old name stays, and
            // the deleted one is still in the trash.
            const taken = /already exists/.test(errMessage(err));
            onNotify?.(taken ? t("explorer.nameTaken", { name: trashed.name }) : t("explorer.actionFailed"), "error");
            if (trashSnapshot === pending) setTrashed(trashed);
        }
    };

    const handleEntryClick = (entry: FileEntry) => {
        if (!listingCurrent || activeViewRef.current !== currentViewDir || listedDirRef.current !== currentViewDir) return;
        ++navigation.current;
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
        if (parentDir) { ++navigation.current; setCurrentViewDir(parentDir); }
    };

    // System document picker (mobile): the in-app browser is rooted where the
    // Rust file commands can read — on Android that's the app-private notes
    // area — so "go up" dead-ends in app data. Opening a note from anywhere
    // else on the phone goes through the SAF bridge (see nativePicker.ts).
    const handleOpenFromDevice = () => {
        ++navigation.current;
        if (!openSystemFilePicker()) {
            setError(t("explorer.pickerUnavailable"));
        }
    };

    const directoryName = currentViewDir
        ? currentViewDir.replace(/\\/g, "/").split("/").pop() || currentViewDir
        : t("mobileNav.files");

    return (
        <nav
            ref={panelRef}
            onKeyDownCapture={(event) => {
                if (event.key === "Escape" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.stopPropagation();
            }}
            aria-label={t("explorer.ariaLabel")}
            tabIndex={-1}
            data-panel="left"
            style={IS_MOBILE ? undefined : { width: "var(--sidebar-width)" }}
            className={`fixed left-0 top-12 bottom-7 w-72 bg-[var(--bg-secondary)] border-r border-[var(--border)] z-50 shadow-2xl flex flex-col overflow-hidden transition-transform duration-200 ease-out ${
                isOpen ? "translate-x-0" : "-translate-x-full"
            }`}
        >
            {/* Header */}
            {onOpenFolder && !IS_MOBILE && <button onClick={() => { ++navigation.current; onOpenFolder(); }} className="px-4 py-2 text-left text-sm hover:bg-[var(--bg-hover)]">{t("moreMenu.openFolder")}</button>}
            <div className="min-h-10 shrink-0 px-2 flex items-center justify-between border-b border-[var(--border)] bg-[var(--bg-titlebar)]">
                <div className="flex min-w-0 items-center gap-1 text-sm font-semibold text-[var(--text-primary)] no-select">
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
                    <span className="truncate max-w-[140px]" title={currentViewDir ?? directoryName}>{directoryName}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                    <button
                        data-new-entry="note"
                        onClick={() => beginEdit({ mode: "note", value: "" })}
                        disabled={!currentViewDir}
                        aria-label={t("explorer.newNote")}
                        title={t("explorer.newNoteTitle")}
                        className="btn-press flex items-center justify-center w-7 h-7 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors disabled:opacity-40"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">note_add</span>
                    </button>
                    <button
                        data-new-entry="folder"
                        onClick={() => beginEdit({ mode: "folder", value: "" })}
                        disabled={!currentViewDir}
                        aria-label={t("explorer.newFolder")}
                        title={t("explorer.newFolder")}
                        className="btn-press flex items-center justify-center w-7 h-7 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors disabled:opacity-40"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">create_new_folder</span>
                    </button>
                    <button
                        disabled={!currentViewDir}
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
            {listingCurrent && (files.length > 7 || filter) && (
                <div className="shrink-0 px-3 py-2 border-b border-[var(--border-subtle)]">
                    <input
                        type="text"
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
                        key={nameEdit.id}
                        busy={submitting === nameEdit}
                        icon={nameEdit.mode === "folder" ? "folder" : "description"}
                        value={nameEdit.value}
                        placeholder={nameEdit.mode === "folder" ? t("explorer.folderName") : t("explorer.noteName")}
                        onChange={(value) => setNameEdit({ ...nameEdit, value })}
                        onCommit={commitNameEdit}
                        onCancel={cancelEdit}
                    />
                )}
                {isLoading || (currentViewDir && !error && listedDirRef.current !== currentViewDir) ? (
                    <div role="status" className="flex items-center justify-center h-32 text-[var(--text-secondary)] text-sm">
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
                ) : !listingCurrent || files.length === 0 ? (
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
                    <ul className="py-2" aria-label={t("explorer.list")}>
                        {(() => {
                            const renderEntries = (entries: FileEntry[], depth: number): React.ReactNode =>
                                entries.map((file, index) => {
                                    const isActive = !file.is_dir && samePath(file.path, currentFilePath);
                                    const isExpanded = file.is_dir && expandedDirs[file.path] !== undefined;
                                    if (nameEdit?.mode === "rename" && nameEdit.entry.path === file.path) {
                                        return (
                                            <li key={file.path} style={depth > 0 ? { paddingLeft: depth * 12 } : undefined}>
                                                <NameInput
                                                    key={nameEdit.id}
                                                    busy={submitting === nameEdit}
                                                    icon={file.is_dir ? "folder" : "description"}
                                                    value={nameEdit.value}
                                                    placeholder={t("explorer.newName")}
                                                    onChange={(value) => setNameEdit({ ...nameEdit, value })}
                                                    onCommit={commitNameEdit}
                                                    onCancel={cancelEdit}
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
                                                {file.is_dir && depth < 4 && !filter.trim() && (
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
                                                        className={`ml-1 ${IS_MOBILE ? "w-11 h-11" : "w-6 h-6"} shrink-0 flex items-center justify-center rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]`}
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
                                                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                                        if (e.key === "F2") {
                                                            e.preventDefault();
                                                            beginEdit({ mode: "rename", entry: file, value: file.name });
                                                        } else if (e.key === "Delete" && !e.repeat) {
                                                            e.preventDefault();
                                                            void trashEntry(file);
                                                        } else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
                                                            e.preventDefault();
                                                            const rows = Array.from(panelRef.current?.querySelectorAll<HTMLButtonElement>("[data-file-entry]") ?? []);
                                                            const index = rows.indexOf(e.currentTarget);
                                                            const target = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1
                                                                : index + (e.key === "ArrowUp" ? -1 : 1);
                                                            rows[target]?.focus();
                                                        }
                                                    }}
                                                    data-file-entry=""
                                                    title={file.path}
                                                    aria-current={isActive ? "page" : undefined}
                                                    className={`btn-press flex-1 min-w-0 ${file.is_dir && depth < 4 && !filter.trim() ? "pl-1" : "pl-4"} ${IS_MOBILE ? "min-h-11 pr-12" : "pr-9"} py-2 text-left text-sm flex items-center gap-2 transition-colors ${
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
                                                    className={`absolute top-1/2 -translate-y-1/2 flex items-center justify-center rounded ${IS_MOBILE ? "right-0 w-11 h-11 opacity-100" : "right-2 w-6 h-6 opacity-0 group-hover/entry:opacity-100 focus:opacity-100"} ${isActive ? "text-[var(--accent-text)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}
                                                >
                                                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">more_horiz</span>
                                                </button>
                                            </div>
                                            {isExpanded && !filter.trim() && (
                                                <ul aria-label={file.name}>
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
                    label={t("explorer.moreActions", { name: menu.entry.name })}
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
                            onClick: () => beginEdit({ mode: "rename", entry: menu.entry, value: menu.entry.name }),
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
        </nav>
    );
}

/** Inline name field for new notes/folders and renames: Enter commits,
 *  Escape cancels without closing the explorer, blur commits. */
function NameInput({
    busy,
    icon,
    value,
    placeholder,
    onChange,
    onCommit,
    onCancel,
}: {
    busy: boolean;
    icon: string;
    value: string;
    placeholder: string;
    onChange: (value: string) => void;
    onCommit: (activate?: boolean) => void;
    onCancel: () => void;
}) {
    const ref = useRef<HTMLInputElement>(null);
    const cancelled = useRef(false);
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
                type="text"
                readOnly={busy}
                aria-busy={busy}
                ref={ref}
                value={value}
                placeholder={placeholder}
                aria-label={placeholder}
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={(e) => {
                    // Enter that accepts a Japanese or Chinese word is not done yet.
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") { e.preventDefault(); onCommit(); }
                    else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        e.nativeEvent.stopImmediatePropagation();
                        cancelled.current = true;
                        onCancel();
                    }
                }}
                onBlur={(e) => {
                    if (cancelled.current || busy) return;
                    // A pointer press blurs this field before the row's click.
                    // Even a fast save must not preempt that navigation.
                    const target = e.relatedTarget;
                    onCommit(!(target instanceof Element && target.closest("button, [data-file-entry]")));
                }}
                className="flex-1 min-w-0 px-2 py-1 text-sm bg-[var(--bg-input)] border border-[var(--accent)] rounded-[var(--radius-sm)] text-[var(--text-primary)] outline-none"
            />
        </div>
    );
}

export const FileExplorer = memo(FileExplorerImpl);
