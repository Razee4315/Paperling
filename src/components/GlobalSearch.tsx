import { CloseIcon } from "./CloseIcon";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { readTextFile, saveTextFile } from "../utils/fileIO";
import { isDocumentPath, isPathWithin } from "../utils/documentPaths";
import { pathKey } from "../utils/tabsModel";
import { invoke } from "@tauri-apps/api/core";
import { attachFocusTrap } from "../utils/focusTrap";
import { errMessage } from "../utils/errors";
import { describeFileError, ReadyMadeError } from "../utils/fileErrors";
import { useI18n } from "../i18n";
import { matchesBinding } from "../config/keybindings";
import { overlayOwnsKeys } from "../hooks/useGlobalShortcuts";
import {
    planLiteralReplacement, replaceLiteral, searchBuffer, type SearchMatch,
    SEARCH_MAX_RESULTS, SEARCH_MAX_FILES, SEARCH_MAX_FILE_BYTES,
} from "../utils/folderSearch";

export { replaceLiteral, searchBuffer };

interface FileResult {
    path: string;
    name: string;
    matches: SearchMatch[];
    match_count?: number;
    truncated?: boolean;
    revision?: string;
    /** The exact live buffer represented by these rows, if the tab was open. */
    searchedBuffer?: string;
    bufferOwner?: symbol;
}

type SearchResponse = FileResult[] | { files: FileResult[]; partial: boolean };

interface GlobalSearchProps {
    isOpen: boolean;
    /** Hide the compact controls under a phone sheet without losing Undo. */
    compactCovered?: boolean;
    /** Folder to search (the current file's directory), or null when no file is open. */
    directory: string | null;
    onClose: () => void;
    onOpenResult: (path: string, line: number) => void;
    /** The live buffer of a file that is open in a tab, else null. Replace
     *  edits open files IN THEIR BUFFER: writing the disk behind a tab's back
     *  was silently reverted by that tab's next autosave. GS-04. */
    getOpenBuffer?: (path: string) => string | null;
    /** Stable until the open document is closed, replaced or retargeted.
     * A search may display results without this proof, but cannot edit them. */
    getOpenBufferOwner?: (path: string) => symbol | null;
    /** Saved paths whose open drafts might contain hits absent from disk. */
    getDirtyPaths?: () => string[];
    /** Also cover notes saved between the native walk and the live merge. */
    getOpenPaths?: () => string[];
    /** Write a new buffer for an open file (marks the tab dirty; it saves
     *  through the normal, conflict-guarded save paths). */
    setOpenBuffer?: (path: string, text: string) => boolean;
    /** Pre-fill the query when the panel opens (e.g. a clicked #tag). */
    initialQuery?: string;
    /** Toast access for replace progress/errors. */
    onNotify?: (message: string, type: "success" | "error" | "info") => void;
}

const PAGE_SIZE = 150;
const EMPTY_RESULTS: FileResult[] = [];
// Two snapshots per note, at most 64 MiB of UTF-16. Check *before*
// allocating the expanded string or writing any member of the batch.
const MAX_UNDO_UNITS = 32 * 1024 * 1024;

// GS-15. Use the same directory boundary as the native walk. A sibling
// with a shared prefix, hidden folders and paths containing ".." are out.
// Split by component so Windows case folding cannot change the slice offset.
function draftName(path: string, directory: string): string | null {
    if (!directory || !isDocumentPath(path) || !isPathWithin(path, directory)) return null;
    const root = directory.replace(/\\/g, "/").replace(/\/+$/, "");
    const windows = root.startsWith("//") || /^[a-z]:/i.test(root);
    const parts = path.replace(/\\/g, "/").split("/").slice(root.split("/").length);
    if (!parts.length || parts.some((part) => !part || part.startsWith(".")
        || part === "node_modules" || part === "target" || part.includes("\0")
        || (windows && part.includes(":")))) return null;
    return parts.join("/");
}

function withinSearchLimit(buffer: string): boolean {
    // UTF-8 takes at most three bytes per UTF-16 unit. Most drafts need
    // neither an encoded copy nor a second pass over their contents.
    if (buffer.length <= SEARCH_MAX_FILE_BYTES / 3) return true;
    return buffer.length <= SEARCH_MAX_FILE_BYTES
        && new TextEncoder().encode(buffer).byteLength <= SEARCH_MAX_FILE_BYTES;
}

// GS-17. Only the native side can see symlinks and junctions. Check
// additional draft paths before accessing any buffer, then recheck the
// batch at confirmation and undo in case a path changed ownership.
async function validatePaths(directory: string, paths: string[], forUndo = false): Promise<Set<string>> {
    if (!paths.length) return new Set();
    // A replacement can grow beyond the initial search limit. Restore
    // such entries under the normal document-size guard on Undo.
    const allowed = await invoke<string[]>("validate_search_paths", {
        directory, paths, ...(forUndo ? { forUndo: true } : {}),
    });
    if (!Array.isArray(allowed)) throw new Error("Invalid search path response");
    return new Set(allowed);
}

/** GS-15. Drafts have priority inside the shared result cap. A disk row
 *  cannot reintroduce a stale hit after its open buffer stops matching.
 *  Only closed targets retain a disk revision for replace. */
export async function mergeSearchResults(
    disk: readonly FileResult[],
    options: {
        directory: string;
        query: string;
        caseSensitive: boolean;
        wholeWord: boolean;
        dirtyPaths: readonly string[];
        latestDirtyPaths?: GlobalSearchProps["getDirtyPaths"];
        onPartial?: () => void;
        getOpenBuffer?: GlobalSearchProps["getOpenBuffer"];
        getOpenBufferOwner?: GlobalSearchProps["getOpenBufferOwner"];
        isCurrent: () => boolean;
    },
    retries = 2,
): Promise<FileResult[] | null> {
    const { directory, query, caseSensitive, wholeWord, dirtyPaths, getOpenBuffer, isCurrent } = options;
    const byPath = new Map<string, FileResult>();
    for (const file of disk) {
        const key = pathKey(file.path);
        if (!byPath.has(key)) byPath.set(key, file);
    }
    const candidates = new Map<string, { path: string; name: string; disk?: FileResult }>();
    const rejected = new Set<string>();
    // GS-19. A second draft can appear while the first one is being
    // validated. Sample again after IPC, validating only new paths. Bound
    // repeated changes and disclose any unresolved coverage to the user.
    let pending = dirtyPaths;
    for (let pass = 0; pending.length; pass++) {
        const extra: string[] = [];
        for (const path of pending) {
            const key = pathKey(path);
            if (candidates.has(key)) continue;
            const name = draftName(path, directory);
            if (!name) continue;
            if (candidates.size >= SEARCH_MAX_FILES) { options.onPartial?.(); break; }
            const saved = byPath.get(key);
            candidates.set(key, { path, name, disk: saved });
            if (saved?.path !== path) extra.push(path);
        }
        if (!extra.length) break;
        if (pass >= 8) {
            options.onPartial?.();
            for (const path of extra) rejected.add(pathKey(path));
            break;
        }
        const allowed = await validatePaths(directory, extra);
        if (!isCurrent()) return null;
        for (const path of extra) {
            if (!allowed.has(path)) rejected.add(pathKey(path));
        }
        pending = options.latestDirtyPaths?.() ?? [];
    }
    for (const [key, file] of byPath) {
        if (!candidates.has(key)) candidates.set(key, { path: file.path, name: file.name, disk: file });
    }
    for (const key of rejected) candidates.delete(key);

    const results: FileResult[] = [];
    // GS-21. Text changes matter even on a tab with no hits. A displayed
    // hit also needs its owner rechecked if an equal-text reload occurred.
    type Snapshot = { path: string; text: string | null; owner?: symbol | null };
    const snapshots: Snapshot[] = [];
    let checkedBeforeYield = -1;
    let scanned = 0;
    let started = performance.now();
    let capped = false;
    for (const { path, name, disk: saved } of candidates.values()) {
        if (results.length === SEARCH_MAX_RESULTS) { capped = true; break; }
        // Yield between large buffers so query edits and closing the panel
        // can supersede this pass before it publishes any stale rows.
        if (performance.now() - started >= 16) {
            checkedBeforeYield = snapshots.length;
            await yieldToPanel();
            started = performance.now();
        }
        if (!isCurrent()) return null;
        const buffer = getOpenBuffer?.(path) ?? null;
        const snapshot: Snapshot = { path, text: buffer };
        if (getOpenBuffer) snapshots.push(snapshot);
        if (buffer == null) {
            if (saved) results.push(saved);
            continue;
        }
        if (++scanned > SEARCH_MAX_FILES || !withinSearchLimit(buffer)) {
            options.onPartial?.();
            continue;
        }
        const live = searchBuffer(buffer, query, caseSensitive, wholeWord);
        if (live.match_count) {
            const owner = options.getOpenBufferOwner?.(path);
            snapshot.owner = owner;
            results.push({ path, name, ...live, searchedBuffer: buffer, ...(owner ? { bufferOwner: owner } : {}) });
        }
    }
    if (!isCurrent()) return null;
    if (checkedBeforeYield >= 0) {
        // The last slice ran synchronously. Recheck only earlier owners,
        // then retry a bounded number of times under the same query.
        const stale = new Set<string>();
        for (let i = 0; i < checkedBeforeYield; i++) {
            const { path, text, owner } = snapshots[i];
            if ((getOpenBuffer?.(path) ?? null) !== text ||
                (owner !== undefined && options.getOpenBufferOwner?.(path) !== owner)) stale.add(pathKey(path));
        }
        const latest = options.latestDirtyPaths?.() ?? [];
        const arrived = latest.some((path) => {
            const key = pathKey(path);
            return !candidates.has(key) && !rejected.has(key) && !!draftName(path, directory);
        });
        if (arrived && candidates.size >= SEARCH_MAX_FILES) options.onPartial?.();
        if ((arrived && candidates.size < SEARCH_MAX_FILES) || stale.size > 0) {
            if (retries > 0) return mergeSearchResults(disk, {
                ...options, dirtyPaths: [...latest, ...dirtyPaths],
            }, retries - 1);
            options.onPartial?.();
            for (let i = results.length - 1; i >= 0; i--) {
                if (stale.has(pathKey(results[i].path))) results.splice(i, 1);
            }
        }
    }
    // Drafts can displace disk hits even when the native walk was complete.
    // Report only the accepted pass, and only if a candidate was left out.
    if (capped) options.onPartial?.();
    return results.sort((a, b) => {
        const left = a.name.toLowerCase();
        const right = b.name.toLowerCase();
        return left < right ? -1 : left > right ? 1 : 0;
    });
}

/** One file rewritten by the last replace, kept so it can be undone. */
interface ReplaceUndoEntry {
    directory: string;
    path: string;
    before: string;
    after: string;
    inBuffer: boolean;
    bufferOwner?: symbol;
    /** GS-22. Only the digest from the committed write identifies the
     * exact bytes we may undo. A later read of equal text isn't proof. */
    writtenRevision?: string;
}

/** Flattened, keyboard-navigable view of one match. */
interface FlatItem {
    path: string;
    name: string;
    line: number;
}

// GS-20. Promise continuations alone can run every open-tab edit before
// the browser gets to dispatch Cancel. Yield between bounded groups, and
// settle every started write before publishing Undo or reporting failure.
const BATCH_SIZE = 8;
const yieldToPanel = () => new Promise<void>((resolve) => window.setTimeout(resolve, 0));

async function runBatches<T>(
    items: readonly T[], cancelled: () => boolean, worker: (item: T) => Promise<void>,
): Promise<void> {
    for (let start = 0; start < items.length; start += BATCH_SIZE) {
        if (start > 0) await yieldToPanel();
        if (cancelled()) break;
        const batch = items.slice(start, start + BATCH_SIZE);
        const outcomes = await Promise.allSettled(batch.map(worker));
        for (const outcome of outcomes) {
            if (outcome.status === "rejected") throw outcome.reason;
        }
    }
}

const SearchMatchRow = memo(function SearchMatchRow({
    path,
    name,
    line,
    text,
    flatIdx,
    isActive,
    onOpen,
}: {
    path: string;
    name: string;
    line: number;
    text: string;
    flatIdx: number;
    isActive: boolean;
    onOpen: (path: string, line: number) => void;
}) {
    const { t } = useI18n();
    return (
        <li>
            <button
                data-match-idx={flatIdx}
                aria-label={`${t("backlinks.openAtLine", { name, line })}. ${text}`}
                aria-current={isActive || undefined}
                tabIndex={isActive ? 0 : -1}
                onClick={() => onOpen(path, line)}
                className={`w-full text-left pl-10 pr-4 py-1 flex items-baseline gap-3 text-sm transition-colors ${isActive ? "bg-[var(--accent)] text-[var(--accent-text)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}
            >
                <span className={`shrink-0 tabular-nums text-xs ${isActive ? "" : "text-[var(--text-muted)]"}`}>{line}</span>
                <span className="truncate font-mono text-[13px]">{text}</span>
            </button>
        </li>
    );
});

const SearchFileGroup = memo(function SearchFileGroup({
    file,
    startIdx,
    activeLocalIdx,
    onOpen,
}: {
    file: FileResult;
    startIdx: number;
    activeLocalIdx: number;
    onOpen: (path: string, line: number) => void;
}) {
    const { t } = useI18n();
    return (
        <div className="mb-1">
            <div className="px-4 py-1 flex items-center gap-2 text-xs font-semibold text-[var(--text-secondary)]">
                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">description</span>
                <span title={file.path} className="truncate">{file.name}</span>
                {file.truncated && (
                    <span className="shrink-0" title={t("search.limitedLines")}>
                        {file.match_count ?? file.matches.length} …
                        <span className="sr-only"> {t("search.limitedLines")}</span>
                    </span>
                )}
            </div>
            <ul>
                {file.matches.map((m, idx) => (
                    <SearchMatchRow
                        key={`${file.path}:${m.line}:${idx}`}
                        path={file.path}
                        name={file.name}
                        line={m.line}
                        text={m.text}
                        flatIdx={startIdx + idx}
                        isActive={idx === activeLocalIdx}
                        onOpen={onOpen}
                    />
                ))}
            </ul>
        </div>
    );
});

function GlobalSearchImpl({ isOpen, compactCovered = false, directory, onClose, onOpenResult, getOpenBuffer, getOpenBufferOwner, getDirtyPaths, getOpenPaths, setOpenBuffer, initialQuery, onNotify }: GlobalSearchProps) {
    const { t } = useI18n();
    const [query, setQuery] = useState("");
    const [replacement, setReplacement] = useState("");
    const [confirmPending, setConfirmPending] = useState(false);
    const [replacing, setReplacing] = useState(false);
    const [caseSensitive, setCaseSensitive] = useState(false);
    const [wholeWord, setWholeWord] = useState(false);
    const [found, setFound] = useState<FileResult[]>([]);
    const [folderCapped, setFolderCapped] = useState(false);
    const [partial, setPartial] = useState(false);
    const [settledKey, setSettledKey] = useState("");
    const [pinnedDirectory, setPinnedDirectory] = useState<string | null>(null);
    const [compact, setCompact] = useState(false);
    const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
    const [refresh, setRefresh] = useState(0);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [active, setActive] = useState(0);
    // The last replace's per-file before/after, for "Undo replace". Cleared
    // when the panel reopens.
    const [undoEntries, setUndoEntries] = useState<ReplaceUndoEntry[] | null>(null);

    const panelRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const resumeRef = useRef<FlatItem | null>(null);
    const reqIdRef = useRef(0);
    const cancelSearchRef = useRef<(() => void) | null>(null);
    // Read live callbacks across IPC and conversion prompts without
    // restarting a search on every shell update.
    const buffers = useRef({ getOpenBuffer, getOpenBufferOwner, setOpenBuffer, getDirtyPaths, getOpenPaths });
    buffers.current = { getOpenBuffer, getOpenBufferOwner, setOpenBuffer, getDirtyPaths, getOpenPaths };
    const replaceAllRef = useRef<HTMLButtonElement>(null);
    const returnToReplace = useRef(false);
    // Same text in a reopened file does not grant permission to edit it.
    const ownsBuffer = ({ path, bufferOwner }: Pick<FileResult, "path" | "bufferOwner">) =>
        bufferOwner !== undefined && buffers.current.getOpenBufferOwner?.(path) === bufferOwner;
    const backButtonRef = useRef<HTMLButtonElement>(null);
    // Spaces around the query are part of it: they used to be dropped without a
    // word, so replacing "* " with "- " also turned **bold** into dashes. GS-07.
    const hasQuery = query.trim() !== "";
    const noChange = caseSensitive && replacement === query;
    // GS-22. Cancellation belongs to one operation. A closed or unmounted
    // panel retires it immediately, so later writes cannot resurrect its
    // Undo list, unlock another batch or publish a stale notification.
    const operation = useRef<{ origin: string; cancelled: boolean } | null>(null);
    useLayoutEffect(() => () => {
        if (operation.current) operation.current.cancelled = true;
        operation.current = null;
    }, [isOpen]);
    // GS-20. A directory change stops further work and keeps the original
    // directory visible, including for partial Undo.
    useLayoutEffect(() => {
        if (operation.current) {
            operation.current.cancelled = true;
            setPinnedDirectory(operation.current.origin);
        }
    }, [directory]);
    const scope = pinnedDirectory ?? directory;
    const searchKey = JSON.stringify([scope, query, caseSensitive, wholeWord, refresh]);
    const results = settledKey === searchKey ? found : EMPTY_RESULTS;

    // Flat list of every match, in render order, for arrow-key navigation,
    // plus each file group's starting offset so file groups can memoize cleanly.
    const { flat, fileStarts } = useMemo(() => {
        const items: FlatItem[] = [];
        const starts: number[] = [];
        for (const r of results) {
            starts.push(items.length);
            for (const m of r.matches) {
                items.push({ path: r.path, name: r.name, line: m.line });
            }
        }
        return { flat: items, fileStarts: starts };
    }, [results]);
    const totalMatches = flat.length;
    const limitedLines = results.some((file) => file.truncated);

    const occurrences = results.reduce((sum, file) => sum + (file.match_count ?? file.matches.length), 0);
    const shown = Math.max(visibleCount, Math.ceil((active + 1) / PAGE_SIZE) * PAGE_SIZE);

    useEffect(() => {
        if (!isOpen) {
            setReplacing(false);
            setConfirmPending(false);
            setLoading(false);
            setPartial(false);
            setUndoEntries(null);
            setPinnedDirectory(null);
            resumeRef.current = null;
            setCompact(false);
            setSettledKey("");
            setFound([]);
            return;
        }
        if (initialQuery && !operation.current) {
            setQuery(initialQuery);
            setCompact(false);
        }
    }, [isOpen, initialQuery]);

    useEffect(() => {
        if (!isOpen) return;
        if (compact) {
            backButtonRef.current?.focus();
            return;
        }
        const timer = window.setTimeout(() => {
            const input = inputRef.current;
            if (input?.disabled) panelRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
            else input?.focus();
        }, 0);
        const detachTrap = attachFocusTrap(panelRef.current);
        return () => { window.clearTimeout(timer); detachTrap(); };
    }, [isOpen, compact]);

    // GS-23. Back from the question is Cancel, even when the preceding
    // batch has an Undo. Focus the restored action without raising the IME.
    useLayoutEffect(() => {
        if (confirmPending || !returnToReplace.current) return;
        returnToReplace.current = false;
        if (isOpen && (document.activeElement === document.body || panelRef.current?.contains(document.activeElement))) {
            replaceAllRef.current?.focus();
        }
    }, [isOpen, confirmPending]);

    // Confirm and Cancel may disappear while focused. Keep keyboard users
    // in the panel after a batch settles so they can inspect or undo it.
    const wasReplacing = useRef(false);
    useLayoutEffect(() => {
        if (wasReplacing.current && !replacing && isOpen && document.activeElement === document.body) {
            inputRef.current?.focus();
        }
        wasReplacing.current = replacing;
    }, [isOpen, replacing]);

    useEffect(() => {
        panelRef.current?.querySelector<HTMLElement>(`[data-match-idx="${active}"]`)
            ?.scrollIntoView({ block: "nearest" });
    }, [active, results, compact]);

    // GS-12. Scope belongs to the request, including the debounce interval.
    // Clearing the query, closing or starting an undo invalidates in-flight IPC.
    useEffect(() => {
        const id = ++reqIdRef.current;
        if (!isOpen || replacing) return;
        setConfirmPending(false);
        setSettledKey("");
        setFound([]);
        setError(null);
        setPartial(false);
        setLoading(hasQuery && !!scope);
        if (!hasQuery || !scope) return;
        const resume = resumeRef.current;
        resumeRef.current = null;
        const args = { directory: scope, query, caseSensitive, wholeWord, includeCoverage: true };
        const isCurrent = () => reqIdRef.current === id;
        let nativePending = false;
        const timer = window.setTimeout(() => {
            // Keep the opening drafts too. Autosave can make one clean
            // after Rust has passed it but before its answer gets here.
            const opening = buffers.current.getDirtyPaths?.().slice() ?? [];
            const currentPaths = () => [
                ...(buffers.current.getDirtyPaths?.() ?? []),
                ...(buffers.current.getOpenPaths?.() ?? []),
            ];
            nativePending = true;
            invoke<SearchResponse>("search_files", args)
                .then(async (res) => {
                    nativePending = false;
                    if (!isCurrent()) return;
                    const disk = Array.isArray(res) ? res : res.files;
                    if (!Array.isArray(disk)) throw new Error("Invalid folder search response");
                    let incomplete = !Array.isArray(res) && res.partial;
                    const current = await mergeSearchResults(disk, {
                        directory: scope, query, caseSensitive, wholeWord, isCurrent,
                        getOpenBuffer: (path) => buffers.current.getOpenBuffer?.(path) ?? null,
                        getOpenBufferOwner: (path) => buffers.current.getOpenBufferOwner?.(path) ?? null,
                        dirtyPaths: [...currentPaths(), ...opening],
                        latestDirtyPaths: currentPaths,
                        onPartial: () => { incomplete = true; },
                    });
                    if (!current || !isCurrent()) return;
                    // A dirty tab can remove a disk hit. The underlying walk
                    // still stopped at the file cap even if fewer rows remain.
                    setFolderCapped(disk.length >= SEARCH_MAX_RESULTS || current.length >= SEARCH_MAX_RESULTS);
                    setPartial(incomplete);
                    setFound(current);
                    setSettledKey(searchKey);
                    let selected = 0;
                    if (resume) {
                        let offset = 0;
                        for (const file of current) {
                            if (pathKey(file.path) === pathKey(resume.path)) {
                                const idx = file.matches.findIndex((hit) => hit.line === resume.line);
                                selected = offset + Math.max(0, idx);
                                break;
                            }
                            offset += file.matches.length;
                        }
                    }
                    setActive(selected);
                    setVisibleCount(PAGE_SIZE);
                })
                .catch(() => {
                    if (reqIdRef.current === id) setError(t("search.searchFailed"));
                })
                .finally(() => {
                    nativePending = false;
                    if (isCurrent()) setLoading(false);
                });
        }, 200);
        const cancel = () => {
            if (!isCurrent()) return;
            ++reqIdRef.current;
            window.clearTimeout(timer);
            cancelSearchRef.current = null;
            if (nativePending) {
                // The native walker checks its generation between files.
                // Never send this after the next search has been started.
                void invoke("search_files", { ...args, query: "" }).catch(() => {});
            }
        };
        cancelSearchRef.current = cancel;
        return cancel;
    }, [isOpen, searchKey, replacing]);

    const openMatch = useCallback((path: string, line: number) => {
        if (operation.current) return;
        const idx = flat.findIndex((item) => item.path === path && item.line === line);
        if (idx < 0) return;
        setActive(idx);
        setPinnedDirectory(scope);
        setConfirmPending(false);
        setCompact(true);
        onOpenResult(path, line);
    }, [flat, onOpenResult, scope]);

    const startOperation = (origin: string) => {
        const pending = { origin, cancelled: false };
        operation.current = pending;
        setReplacing(true);
        const current = () => operation.current === pending;
        const cancelled = () => !current() || pending.cancelled;
        const stillClosed = (path: string) => !cancelled() && buffers.current.getOpenBuffer?.(path) == null;
        const cancelledSave = (err: unknown) => cancelled() && err instanceof ReadyMadeError
            && err.message === t("toast.editedDuringSave");
        const finish = () => {
            if (!current()) return;
            operation.current = null;
            setReplacing(false);
            setConfirmPending(false);
            setRefresh((n) => n + 1);
        };
        return { current, cancelled, stillClosed, cancelledSave, finish };
    };

    // GS-13. Validate every snapshot and the aggregate undo size before
    // changing the first file. Recheck tab ownership at the point of write.
    // The native writer compares the disk revision under its own save lock.
    const runReplaceAll = async () => {
        if (!scope || !confirmPending || loading || operation.current || !results.length || noChange) return;
        const { current, cancelled, stillClosed, cancelledSave, finish } = startOperation(scope);
        let totalReplaced = 0;
        const undo: ReplaceUndoEntry[] = [];
        const missingReceipts: string[] = [];
        const reportFailure = (detail?: string) => {
            // A successful write without a revision still counts toward
            // progress, but can never join the guarded Undo entries.
            const count = undo.length + missingReceipts.length;
            onNotify?.([
                detail,
                count ? t("search.replacedIn", { count }) : "",
                missingReceipts.length ? `${t("search.undoFailed")} (${missingReceipts.join(", ")})` : "",
            ].filter(Boolean).join(" "), "error");
        };
        const plan: (ReplaceUndoEntry & { revision?: string; count: number })[] = [];
        let units = 0;
        let writing = false;
        const changed = (name: string) => new Error(t("search.changed", { name }));
        try {
            const allowed = await validatePaths(scope, results.map((file) => file.path));
            if (cancelled()) {
                if (current()) onNotify?.(t("search.cancelled"), "info");
                return;
            }
            const invalid = results.find((file) => !allowed.has(file.path));
            if (invalid) throw changed(invalid.name);
            await runBatches(results, cancelled, async (file) => {
                if (cancelled()) return;
                const { path, name, searchedBuffer } = file;
                let before: string;
                let revision: string | undefined;
                const inBuffer = searchedBuffer !== undefined;
                if (inBuffer) {
                    if (!ownsBuffer(file) || buffers.current.getOpenBuffer?.(path) !== searchedBuffer) throw changed(name);
                    before = searchedBuffer;
                } else {
                    if (buffers.current.getOpenBuffer?.(path) != null) throw changed(name);
                    const data = await readTextFile<{ content: string; revision?: string }>(path);
                    if (cancelled()) return;
                    if (!data.revision || file.revision !== data.revision
                        || buffers.current.getOpenBuffer?.(path) != null) throw changed(name);
                    before = data.content;
                    revision = data.revision;
                }
                let result: ReturnType<typeof planLiteralReplacement>;
                try {
                    result = planLiteralReplacement(before, query, replacement, caseSensitive, wholeWord, MAX_UNDO_UNITS - units);
                } catch (err) {
                    if (err instanceof RangeError) throw new Error(t("search.limit"));
                    throw err;
                }
                const { text: after, count, changed: edits } = result;
                if (!count || (file.match_count != null && file.match_count !== count)) throw changed(name);
                if (!edits) return;
                units += before.length + after.length;
                plan.push({ directory: scope, path, before, after, inBuffer, bufferOwner: file.bufferOwner, revision, count: edits });
            });
            // A's draft can change while B's read is still pending. Check
            // every owner synchronously before any concurrent writer starts.
            if (!cancelled()) {
                for (const file of results) {
                    const live = buffers.current.getOpenBuffer?.(file.path) ?? null;
                    if (live !== (file.searchedBuffer ?? null) || (live !== null && !ownsBuffer(file))) throw changed(file.name);
                }
                const unwritable = plan.find((entry) => entry.inBuffer && !buffers.current.setOpenBuffer);
                if (unwritable) throw changed(unwritable.path);
            }
            writing = true;
            await runBatches(plan, () => cancelled() || missingReceipts.length > 0, async (entry) => {
                if (cancelled()) return;
                const { path, before, after, inBuffer, revision, count } = entry;
                if (inBuffer) {
                    if (!ownsBuffer(entry) || buffers.current.getOpenBuffer?.(path) !== before
                        || !buffers.current.setOpenBuffer?.(path, after)) throw changed(path);
                } else {
                    if (!revision || !stillClosed(path)) throw changed(path);
                    try {
                        await saveTextFile(path, after, {
                            expectedRevision: revision, isCurrent: () => stillClosed(path),
                            onSavedRevision: (written) => { entry.writtenRevision = written; },
                        });
                    } catch (err) {
                        if (cancelledSave(err)) return;
                        if (!cancelled() && !stillClosed(path)) throw changed(path);
                        throw new Error(describeFileError(err, path, "save"));
                    }
                    // No receipt means no safe undo, even if a later
                    // read happens to decode to exactly the same text.
                    if (!entry.writtenRevision) {
                        // Settle this group, retaining sibling errors and
                        // valid receipts. Do not start another group.
                        missingReceipts.push(path);
                        return;
                    }
                }
                undo.push(entry);
                totalReplaced += count;
            });
            if (!current()) return;
            if (missingReceipts.length) {
                reportFailure();
                return;
            }
            const openCount = undo.filter((u) => u.inBuffer).length;
            if (cancelled()) onNotify?.(undo.length ? t("search.stopped", { count: undo.length }) : t("search.cancelled"), "info");
            else if (!undo.length) onNotify?.(t("search.replacementEquals"), "info");
            else onNotify?.(
                t("search.replacedMatches", { matches: totalReplaced, files: undo.length }) +
                    (openCount > 0 ? t("search.openInTabs", { count: openCount }) : ""),
                "success",
            );
        } catch (err) {
            // A late preflight failure cannot describe a cancelled edit.
            // Once writes begin, always surface actual filesystem errors.
            if (current() && cancelled() && !writing) onNotify?.(t("search.cancelled"), "info");
            else if (current()) reportFailure(errMessage(err) || t("search.replaceFailed"));
        } finally {
            // A committed batch supersedes the previous Undo, even when
            // none of its writes returned a usable revision.
            if (current() && (undo.length > 0 || missingReceipts.length > 0)) {
                setUndoEntries(undo.length ? undo : null);
            }
            finish();
        }
    };

    const runUndoReplace = async () => {
        if (!undoEntries?.length || operation.current) return;
        const { current, cancelled, stillClosed, cancelledSave, finish } = startOperation(undoEntries[0].directory);
        setConfirmPending(false);
        let restored = 0;
        let inTabs = 0;
        let skipped = 0;
        const failed: ReplaceUndoEntry[] = [];
        let failure = "";
        try {
            const allowed = await validatePaths(undoEntries[0].directory, undoEntries.map((entry) => entry.path), true);
            if (cancelled()) {
                if (current()) onNotify?.(t("search.cancelled"), "info");
                return;
            }
            for (const [index, entry] of undoEntries.entries()) {
                if (index && index % BATCH_SIZE === 0 && !cancelled()) await yieldToPanel();
                if (cancelled()) {
                    failed.push(entry);
                    continue;
                }
                let reading = !entry.inBuffer;
                try {
                    const owner = entry.inBuffer ? buffers.current.getOpenBufferOwner?.(entry.path) : null;
                    if (entry.inBuffer && (owner == null || owner !== entry.bufferOwner)) {
                        // A closed tab or a different token permanently retires
                        // this edit. A readable tab mid-switch can be retried
                        // only if the original token becomes available again.
                        skipped++;
                        if (owner == null && entry.bufferOwner && buffers.current.getOpenBuffer?.(entry.path) != null) {
                            failed.push(entry);
                        }
                        continue;
                    }
                    if (!allowed.has(entry.path)) {
                        skipped++;
                        failed.push(entry);
                        continue;
                    }
                    // A disk result may now be open for inspection. Check
                    // both snapshots, then use normal tab editing so Undo
                    // never silently writes behind an editor's back.
                    const data = entry.inBuffer ? null
                        : await readTextFile<{ content: string; revision?: string }>(entry.path);
                    reading = false;
                    if (cancelled()) {
                        failed.push(entry);
                        continue;
                    }
                    const buffer = buffers.current.getOpenBuffer?.(entry.path);
                    if (data && (!data.revision || data.revision !== entry.writtenRevision || data.content !== entry.after)) {
                        skipped++;
                        failed.push(entry);
                        continue;
                    }
                    if (data?.revision && buffer == null) {
                        await saveTextFile(entry.path, entry.before, {
                            expectedRevision: data.revision, isCurrent: () => stillClosed(entry.path),
                        });
                    } else if (buffer === entry.after && buffers.current.setOpenBuffer?.(entry.path, entry.before)) {
                        inTabs++;
                    } else {
                        skipped++;
                        failed.push(entry);
                        continue;
                    }
                    restored++;
                } catch (err) {
                    failed.push(entry);
                    if (!(reading && cancelled()) && !cancelledSave(err)) {
                        failure ||= describeFileError(err, entry.path, reading ? "open" : "save");
                    }
                }
            }
            if (!current()) return;
            setUndoEntries(failed.length > 0 ? failed : null);
            // The shell shows one toast at a time. A second success toast
            // used to immediately hide failures in a partial or stopped Undo.
            const interrupted = cancelled() && !failure && restored + skipped < undoEntries.length;
            const summary = t(interrupted ? "search.stopped" : "search.undoneIn", { count: restored }) +
                (inTabs > 0 ? t("search.openInTabs", { count: inTabs }) : "") +
                (skipped > 0 ? t("search.undoneSkipped", { count: skipped }) : "");
            if (failure) onNotify?.(`${failure} ${summary}`, "error");
            else if (cancelled() && !restored && !skipped) onNotify?.(t("search.cancelled"), "info");
            else onNotify?.(summary, skipped > 0 || cancelled() ? "info" : "success");
        } catch (err) {
            if (current() && cancelled() && !restored) onNotify?.(t("search.cancelled"), "info");
            else if (current()) onNotify?.(errMessage(err) || t("search.undoFailed"), "error");
        } finally {
            finish();
        }
    };

    const requestClose = useCallback(() => {
        if (operation.current) operation.current.cancelled = true;
        else {
            cancelSearchRef.current?.();
            onClose();
        }
    }, [onClose]);

    const stepBack = useCallback(() => {
        if (!operation.current && confirmPending) {
            returnToReplace.current = true;
            setConfirmPending(false);
        } else requestClose();
    }, [confirmPending, requestClose]);

    const showResults = useCallback(() => {
        // Even a previously absent file can gain a hit and be saved
        // while browsing. A dirty-tab list alone cannot detect that.
        resumeRef.current = flat[active] ?? null;
        setCompact(false);
        setRefresh((n) => n + 1);
    }, [flat, active]);

    useEffect(() => {
        if (!isOpen) return;
        const onBack = (event: Event) => { event.preventDefault(); stepBack(); };
        const onReopen = (event: Event) => {
            if (!compact || operation.current) return;
            const seed = (event as CustomEvent).detail?.query;
            if (typeof seed === "string" && seed && seed !== query) {
                resumeRef.current = null;
                setQuery(seed);
                setCompact(false);
            } else showResults();
        };
        const onShortcut = (event: KeyboardEvent) => {
            if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
            // Replacing or disabling the initiating button can drop focus onto <body>.
            if ((operation.current || confirmPending) && event.key === "Escape" && event.target === document.body) {
                if (event.repeat) event.preventDefault(); else onBack(event);
                return;
            }
            if (!compact || compactCovered || overlayOwnsKeys(event)) return;
            if (matchesBinding(event, "searchInFolder")) {
                event.preventDefault();
                showResults();
            } else if (event.key === "Escape") {
                if (event.repeat) event.preventDefault(); else onBack(event);
            }
        };
        window.addEventListener("paperling:search-back", onBack);
        window.addEventListener("paperling:show-search-results", onReopen);
        // A focused control or popup gets first refusal on Escape. Closing
        // this strip also discards the last multi-file Undo.
        window.addEventListener("keydown", onShortcut);
        return () => {
            window.removeEventListener("paperling:search-back", onBack);
            window.removeEventListener("paperling:show-search-results", onReopen);
            window.removeEventListener("keydown", onShortcut);
        };
    }, [isOpen, compact, compactCovered, confirmPending, stepBack, showResults, query]);

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
            // Held Escape cancels the batch once. Its repeats must not
            // then close the panel and discard the just-published Undo.
            e.preventDefault();
            if (!e.repeat) stepBack();
            return;
        }
        if (operation.current) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            inputRef.current?.focus();
            setActive((i) => Math.min(Math.max(i + (e.key === "ArrowDown" ? 1 : -1), 0), Math.max(0, totalMatches - 1)));
        } else if (e.key === "Enter") {
            if ((e.target as HTMLElement).closest("button")) return;
            e.preventDefault();
            if ((e.target as HTMLElement).dataset.replaceInput !== undefined) {
                if (e.repeat || !results.length || loading || noChange) return;
                if (confirmPending) void runReplaceAll();
                else setConfirmPending(true);
                return;
            }
            const item = flat[active];
            if (item) openMatch(item.path, item.line);
        }
    };


    if (!isOpen) return null;
    const current = flat[active];
    const move = (step: number) => {
        const next = flat[(active + step + flat.length) % flat.length];
        if (next) openMatch(next.path, next.line);
    };
    // Keep the marker mounted. The Android Back handler uses it to
    // distinguish a covered strip from a full search over the document.
    if (compact && current) return (
        <div data-compact-search="" role="region" aria-label={t("search.ariaLabel")}
            inert={compactCovered} style={compactCovered ? { display: "none" } : undefined}
            className="fixed bottom-[max(2rem,var(--mobile-bottomnav-h,0px),var(--keyboard-inset,0px),env(safe-area-inset-bottom,0px))] right-[3vw] z-[60] flex items-center max-w-[94vw] gap-2 p-2 max-[400px]:gap-1 max-[400px]:p-1 rounded-xl shadow-xl bg-[var(--bg-secondary)] text-[var(--text-primary)] border border-[var(--border)]">
            <button ref={backButtonRef} onClick={showResults} title={t("search.backToResults")} aria-label={t("search.backToResults")} className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-[var(--bg-hover)]">
                <span className="material-symbols-outlined" aria-hidden="true">manage_search</span>
            </button>
            <span className="flex min-w-0 text-xs tabular-nums" role="status" title={current.path}>
                <span className="truncate">{current.name}</span>
                <span className="max-w-full shrink-0 truncate">:{current.line} ({active + 1}/{totalMatches}){limitedLines && (
                    <span title={t("search.limitedLines")}> …<span className="sr-only"> {t("search.limitedLines")}</span></span>
                )}</span>
            </span>
            <button onClick={() => move(-1)} aria-label={t("findBar.prevAria")} title={t("findBar.prevAria")} className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-[var(--bg-hover)]">
                <span className="material-symbols-outlined" aria-hidden="true">keyboard_arrow_up</span>
            </button>
            <button onClick={() => move(1)} aria-label={t("findBar.nextAria")} title={t("findBar.nextAria")} className="grid size-11 shrink-0 place-items-center rounded-md hover:bg-[var(--bg-hover)]">
                <span className="material-symbols-outlined" aria-hidden="true">keyboard_arrow_down</span>
            </button>
            <button onClick={requestClose} aria-label={t("search.close")} className="panel-close size-11 rounded-md">
                <CloseIcon size={20} />
            </button>
        </div>
    );

    return (
        <div
            className="fixed inset-0 z-[80] flex items-start justify-center pt-[5dvh] bg-black/40 animate-fade-in"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        // The default mousedown would blur the button focused by stepBack.
        e.preventDefault();
        stepBack();
      }}
        >
            <div
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-label={t("search.ariaLabel")}
                onKeyDown={handleKeyDown}
                className="w-[min(680px,92vw)] max-h-[calc(90dvh-var(--keyboard-inset,0px))] flex flex-col bg-[var(--bg-secondary)] border border-[var(--border)] rounded-xl shadow-2xl overflow-y-auto"
            >
                {/* Search input row */}
                <div className="flex items-center gap-2 px-4 max-[400px]:gap-1 max-[400px]:px-2 h-12 shrink-0 border-b border-[var(--border)]">
                    <span className="material-symbols-outlined text-[20px] text-[var(--text-muted)]" aria-hidden="true">search</span>
                    <input
                        type="text"
                        ref={inputRef}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={scope ? t("search.placeholderFolder") : t("search.placeholderNoFolder")}
                        aria-label={t("search.ariaLabel")}
                        disabled={!scope || replacing}
                        className="flex-1 min-w-0 bg-transparent outline-none text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                    />
                    <button
                        onClick={() => setCaseSensitive((v) => !v)}
                        disabled={replacing || !scope}
                        aria-pressed={caseSensitive}
                        title={t("search.matchCase")}
                        aria-label={`${t("search.matchCase")} (Aa)`}
                        className={`flex items-center justify-center w-7 h-7 rounded-md text-xs font-semibold transition-colors ${caseSensitive ? "bg-[var(--accent)] text-[var(--accent-text)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}
                    >
                        Aa
                    </button>
                    <button
                        onClick={() => setWholeWord((v) => !v)}
                        disabled={replacing || !scope}
                        aria-pressed={wholeWord}
                        title={t("search.matchWholeWord")}
                        aria-label={`${t("search.matchWholeWord")} (ab)`}
                        className={`flex items-center justify-center w-7 h-7 rounded-md text-xs font-semibold underline underline-offset-2 transition-colors ${wholeWord ? "bg-[var(--accent)] text-[var(--accent-text)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}
                    >
                        ab
                    </button>
                    <button onClick={requestClose} aria-label={t("search.close")} className="panel-close flex items-center justify-center w-7 h-7 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]">
                        <CloseIcon />
                    </button>
                </div>

                {scope && (
                    <div className="px-4 py-2 text-xs text-[var(--text-secondary)]">
                        <div title={scope} className="truncate font-medium" dir="auto">{scope}</div>
                        {t("search.scope")}
                    </div>
                )}

                {/* Replace row */}
                {(replacing || results.length > 0) && hasQuery && (
                    <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-2 border-b border-[var(--border)]">
                        <input
                            type="text"
                            value={replacement}
                            onChange={(e) => { setReplacement(e.target.value); setConfirmPending(false); }}
                            disabled={replacing}
                            placeholder={t("search.replacePlaceholder")}
                            aria-label={t("search.replaceAria")}
                            data-replace-input=""
                            className="flex-1 basis-40 min-w-0 bg-transparent outline-none text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                        />
                        {confirmPending ? (
                            <>
                                <span className="text-[11px] text-[var(--text-secondary)]">
                                    {replacement ? t("search.rewrite", { count: results.length }) : t("search.deleteMatches", { count: results.length })}
                                </span>
                                <button
                                    onClick={runReplaceAll}
                                    disabled={replacing}
                                    className="px-2 py-1 text-xs rounded bg-[var(--accent)] text-[var(--accent-text)] disabled:opacity-40 whitespace-nowrap"
                                >
                                    {replacing ? t("search.replacing") : t("search.confirm")}
                                </button>
                                <button
                                    onClick={stepBack}
                                    className="px-2 py-1 text-xs rounded border border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] whitespace-nowrap"
                                >
                                    {t("common.cancel")}
                                </button>
                            </>
                        ) : (
                            <button
                                ref={replaceAllRef}
                                onClick={() => setConfirmPending(true)}
                                disabled={!results.length || replacing || noChange}
                                title={noChange ? t("search.replacementEquals") : undefined}
                                className="px-2 py-1 text-xs rounded border border-[var(--border)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40 whitespace-nowrap"
                            >
                                {t("search.replaceAll")}
                            </button>
                        )}
                    </div>
                )}

                {settledKey === searchKey && folderCapped && (
                    <div className="px-4 py-1.5 text-[11px] text-[var(--text-secondary)] border-b border-[var(--border)] bg-[var(--bg-hover)]" role="note">
                        {t("search.capped", { max: SEARCH_MAX_RESULTS })}
                    </div>
                )}
                {settledKey === searchKey && partial && (
                    <div className="px-4 py-2 text-xs text-[var(--text-secondary)] border-b border-[var(--border)]" role="status">
                        {t("search.partial")}
                    </div>
                )}
                {undoEntries && (
                    <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-1.5 text-[11px] text-[var(--text-secondary)] border-b border-[var(--border)]">
                        <span id="folder-undo-origin" className="flex-1 min-w-0">
                            {t("search.undoAvailable", { count: undoEntries.length })}
                            {undoEntries[0].directory !== scope && (
                                <span className="block truncate" title={undoEntries[0].directory} dir="auto">{undoEntries[0].directory}</span>
                            )}
                        </span>
                        <button
                            onClick={runUndoReplace}
                            aria-describedby="folder-undo-origin"
                            title={undoEntries[0].directory}
                            disabled={replacing}
                            className="px-2 py-1 text-xs rounded border border-[var(--border)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] disabled:opacity-40"
                        >
                            {t("search.undoReplace")}
                        </button>
                        {replacing && !confirmPending && (
                            <button onClick={requestClose} className="px-2 py-1 text-xs rounded border border-[var(--border)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]">
                                {t("common.cancel")}
                            </button>
                        )}
                    </div>
                )}

                {/* Results */}
                <div className="flex-auto min-h-24 overflow-y-auto">
                    {error ? (
                        <div className="p-6 text-sm text-[var(--danger)]" role="alert">{error}</div>
                    ) : !hasQuery ? (
                        // With no folder the disabled field already says what to do.
                        scope && <div className="p-6 text-sm text-[var(--text-muted)]">{t("search.hint")}</div>
                    ) : loading && results.length === 0 ? (
                        <div role="status" className="p-6 text-sm text-[var(--text-secondary)]">{t("search.searching")}</div>
                    ) : totalMatches === 0 ? (
                        !(settledKey === searchKey && partial) &&
                        <div role="status" className="p-6 text-sm text-[var(--text-secondary)]">{t("search.noMatches")}</div>
                    ) : (
                        <div className="py-2">
                            <div role="status" className="px-4 pb-2 text-xs text-[var(--text-muted)]">
                                {t("search.matchesIn", { matches: occurrences, files: results.length })}
                            </div>
                            {results.map((file, fileIdx) => {
                                const startIdx = fileStarts[fileIdx] ?? 0;
                                if (startIdx >= shown) return null;
                                const activeLocalIdx =
                                    active >= startIdx && active < startIdx + file.matches.length
                                        ? active - startIdx
                                        : -1;
                                return (
                                    <SearchFileGroup
                                        key={file.path}
                                        file={startIdx + file.matches.length <= shown ? file : { ...file, matches: file.matches.slice(0, shown - startIdx) }}
                                        startIdx={startIdx}
                                        activeLocalIdx={activeLocalIdx}
                                        onOpen={openMatch}
                                    />
                                );
                            })}
                            {shown < totalMatches && (
                                <button className="w-full p-3 text-sm text-[var(--accent)]" onClick={() => setVisibleCount(shown + PAGE_SIZE)}>
                                    {t("search.more")}
                                </button>
                            )}
                            {current && <span className="sr-only" aria-live="polite">{t("backlinks.openAtLine", { name: current.name, line: current.line })}</span>}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

export const GlobalSearch = memo(GlobalSearchImpl);
