import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readTextFile, saveTextFile } from "../utils/fileIO";
import { invoke } from "@tauri-apps/api/core";
import { attachFocusTrap } from "../utils/focusTrap";
import { errMessage } from "../utils/errors";
import { describeFileError } from "../utils/fileErrors";
import { useI18n } from "../i18n";

interface SearchMatch {
    line: number;
    text: string;
}
interface FileResult {
    path: string;
    name: string;
    matches: SearchMatch[];
}

interface GlobalSearchProps {
    isOpen: boolean;
    /** Folder to search (the current file's directory), or null when no file is open. */
    directory: string | null;
    onClose: () => void;
    onOpenResult: (path: string, line: number) => void;
    /** The live buffer of a file that is open in a tab, else null. Replace
     *  edits open files IN THEIR BUFFER: writing the disk behind a tab's back
     *  was silently reverted by that tab's next autosave. GS-04. */
    getOpenBuffer?: (path: string) => string | null;
    /** Write a new buffer for an open file (marks the tab dirty; it saves
     *  through the normal, conflict-guarded save paths). */
    setOpenBuffer?: (path: string, text: string) => boolean;
    /** Pre-fill the query when the panel opens (e.g. a clicked #tag). */
    initialQuery?: string;
    /** Toast access for replace progress/errors. */
    onNotify?: (message: string, type: "success" | "error" | "info") => void;
}

/** Literal (non-regex) matcher honoring the search's case toggle (GS-03).
 *  Counting and replacing share it, so the reported count can't disagree
 *  with what was actually replaced. */
function literalRegex(query: string, caseSensitive: boolean, wholeWord = false): RegExp {
    const esc = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Whole word mirrors the Rust search: not inside a run of letters,
    // digits or underscores (Unicode-aware). GS-05.
    const body = wholeWord ? `(?<![\\p{L}\\p{N}_])${esc}(?![\\p{L}\\p{N}_])` : esc;
    return new RegExp(body, (caseSensitive ? "g" : "gi") + "u");
}

/** Replace every occurrence; returns the new text and how many were replaced. */
export function replaceLiteral(
    content: string,
    query: string,
    replacement: string,
    caseSensitive: boolean,
    wholeWord = false,
): { text: string; count: number } {
    if (!query) return { text: content, count: 0 };
    let count = 0;
    const text = content.replace(literalRegex(query, caseSensitive, wholeWord), () => {
        count += 1;
        return replacement;
    });
    return { text, count };
}

/** Mirrors SEARCH_MAX_RESULTS in src-tauri/src/commands.rs: at this many
 *  files the result list is truncated, so a replace can't reach every file. */
const SEARCH_MAX_RESULTS = 300;

/** One file rewritten by the last replace, kept so it can be undone. */
interface ReplaceUndoEntry {
    path: string;
    before: string;
    after: string;
    inBuffer: boolean;
}

/** Flattened, keyboard-navigable view of one match. */
interface FlatItem {
    path: string;
    line: number;
}

const DISK_REPLACE_CONCURRENCY = 8;

async function runWithConcurrency<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    let nextIndex = 0;
    let firstError: unknown = null;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (nextIndex < items.length) {
            if (firstError !== null) return;
            const idx = nextIndex++;
            try {
                await worker(items[idx]);
            } catch (err) {
                if (firstError === null) firstError = err;
                return;
            }
        }
    });
    await Promise.all(workers);
    if (firstError !== null) throw firstError;
}

const SearchMatchRow = memo(function SearchMatchRow({
    path,
    line,
    text,
    flatIdx,
    isActive,
    onOpen,
}: {
    path: string;
    line: number;
    text: string;
    flatIdx: number;
    isActive: boolean;
    onOpen: (path: string, line: number) => void;
}) {
    return (
        <li>
            <button
                data-match-idx={flatIdx}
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
    return (
        <div className="mb-1">
            <div className="px-4 py-1 flex items-center gap-2 text-xs font-semibold text-[var(--text-secondary)]">
                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">description</span>
                <span className="truncate">{file.name}</span>
            </div>
            <ul>
                {file.matches.map((m, idx) => (
                    <SearchMatchRow
                        key={`${file.path}:${m.line}:${idx}`}
                        path={file.path}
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

function GlobalSearchImpl({ isOpen, directory, onClose, onOpenResult, getOpenBuffer, setOpenBuffer, initialQuery, onNotify }: GlobalSearchProps) {
    const { t } = useI18n();
    const [query, setQuery] = useState("");
    const [replacement, setReplacement] = useState("");
    const [confirmPending, setConfirmPending] = useState(false);
    const [replacing, setReplacing] = useState(false);
    const [caseSensitive, setCaseSensitive] = useState(false);
    const [wholeWord, setWholeWord] = useState(false);
    const [results, setResults] = useState<FileResult[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [active, setActive] = useState(0);
    // The last replace's per-file before/after, for "Undo replace". Cleared
    // when the panel reopens.
    const [undoEntries, setUndoEntries] = useState<ReplaceUndoEntry[] | null>(null);

    const panelRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const reqIdRef = useRef(0);
    const settledKeyRef = useRef("");
    // Spaces around the query are part of it: they used to be dropped without a
    // word, so replacing "* " with "- " also turned **bold** into dashes. GS-07.
    const hasQuery = query.trim() !== "";
    // Set by Cancel; the replace stops before the next file. GS-08.
    const cancelRef = useRef(false);
    /** Set at once, where the state follows only with the next drawing. */
    const replacingRef = useRef(false);
    const searchKey = `${query}\u0000${caseSensitive}\u0000${wholeWord}`;

    // Flat list of every match, in render order, for arrow-key navigation,
    // plus each file group's starting offset so file groups can memoize cleanly.
    const { flat, fileStarts } = useMemo(() => {
        const items: FlatItem[] = [];
        const starts: number[] = [];
        for (const r of results) {
            starts.push(items.length);
            for (const m of r.matches) {
                items.push({ path: r.path, line: m.line });
            }
        }
        return { flat: items, fileStarts: starts };
    }, [results]);
    const totalMatches = flat.length;

    // Reset transient state each time the panel opens/closes; focus the input.
    useEffect(() => {
        if (!isOpen) {
            setUndoEntries(null);
            return;
        }
        setActive(0);
        setConfirmPending(false);
        setReplacing(false);
        setUndoEntries(null);
        if (initialQuery) setQuery(initialQuery);
        const t = window.setTimeout(() => inputRef.current?.focus(), 0);
        const detachTrap = attachFocusTrap(panelRef.current);
        return () => { window.clearTimeout(t); detachTrap(); };
        // Seed only on open; typing afterwards is the user's.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, initialQuery]);

    // Keep the keyboard-active match in view (same pattern as the command
    // palette). Without this, arrow-key navigation silently disappeared below
    // the fold of the results list. GS-02.
    useEffect(() => {
        if (active < 0) return;
        panelRef.current
            ?.querySelector<HTMLElement>(`[data-match-idx="${active}"]`)
            ?.scrollIntoView({ block: "nearest" });
    }, [active, results]);

    // Debounced search. A monotonic request id guards against out-of-order
    // responses (a slow early query resolving after a faster later one).
    useEffect(() => {
        if (!isOpen) return;
        setConfirmPending(false);
        const q = query;
        if (!q.trim() || !directory) {
            settledKeyRef.current = "";
            setResults([]);
            setLoading(false);
            setError(null);
            return;
        }
        const id = ++reqIdRef.current;
        const keyForReq = `${q}\u0000${caseSensitive}\u0000${wholeWord}`;
        setLoading(true);
        const handle = window.setTimeout(() => {
            invoke<FileResult[]>("search_files", { directory, query: q, caseSensitive, wholeWord })
                .then((res) => {
                    if (reqIdRef.current !== id) return;
                    settledKeyRef.current = keyForReq;
                    setResults(res);
                    setError(null);
                    setActive(0);
                })
                .catch((err) => {
                    if (reqIdRef.current !== id) return;
                    setResults([]);
                    console.error("Search failed:", err);
                    setError(t("search.searchFailed"));
                })
                .finally(() => {
                    if (reqIdRef.current === id) setLoading(false);
                });
        }, 200);
        return () => window.clearTimeout(handle);
    }, [isOpen, query, caseSensitive, wholeWord, directory]);

    const openMatch = useCallback((path: string, line: number) => {
        // Stay OPEN: closing (which unmounts the component and reset the
        // query) meant every match iteration required reopening the panel and
        // retyping the query. Obsidian/VS Code keep results docked while you
        // hop through them. GS-01.
        onOpenResult(path, line);
    }, [onOpenResult]);

    const openItem = (item: FlatItem | undefined) => {
        if (!item) return;
        openMatch(item.path, item.line);
    };

    const refreshResults = async () => {
        const id = ++reqIdRef.current;
        const res = await invoke<FileResult[]>("search_files", { directory, query, caseSensitive, wholeWord });
        if (reqIdRef.current === id) {
            setResults(res);
            setActive(0);
        }
    };

    // Replace across files (GS-03/04). A file open in a tab is edited in its
    // buffer (it then saves through the normal guarded paths); every other
    // file goes through read_file/save_file so the atomic-write and EOL
    // handling applies. Each file's before/after is kept for "Undo replace".
    const runReplaceAll = async () => {
        if (loading || replacingRef.current || settledKeyRef.current !== searchKey) return;
        replacingRef.current = true;
        setReplacing(true);
        cancelRef.current = false;
        let totalReplaced = 0;
        const undo: ReplaceUndoEntry[] = [];
        const q = query;
        try {
            const diskFiles: FileResult[] = [];
            for (const file of results) {
                if (file.matches.length === 0) continue;
                const buffered = getOpenBuffer?.(file.path) ?? null;
                if (buffered !== null) {
                    const { text, count } = replaceLiteral(buffered, q, replacement, caseSensitive, wholeWord);
                    if (count === 0 || !setOpenBuffer?.(file.path, text)) continue;
                    undo.push({ path: file.path, before: buffered, after: text, inBuffer: true });
                    totalReplaced += count;
                    continue;
                }
                diskFiles.push(file);
            }
            if (diskFiles.length > 0) {
                await runWithConcurrency(diskFiles, DISK_REPLACE_CONCURRENCY, async (file) => {
                    if (cancelRef.current) return;
                    const data = await readTextFile<{ content: string }>(file.path);
                    const { text, count } = replaceLiteral(data.content, q, replacement, caseSensitive, wholeWord);
                    if (count === 0) return;
                    try {
                        await saveTextFile(file.path, text);
                    } catch (err) {
                        // Say which of the files stopped the replace. ERR-01.
                        throw new Error(describeFileError(err, file.path, "save"));
                    }
                    undo.push({ path: file.path, before: data.content, after: text, inBuffer: false });
                    totalReplaced += count;
                });
            }
            const files = undo.length;
            const openCount = undo.filter((u) => u.inBuffer).length;
            onNotify?.(
                t("search.replacedMatches", { matches: totalReplaced, files }) +
                    (openCount > 0 ? t("search.openInTabs", { count: openCount }) : ""),
                "success",
            );
            setUndoEntries(undo.length > 0 ? undo : null);
            await refreshResults();
        } catch (err) {
            // Files rewritten before the failure can still be undone.
            if (undo.length > 0) setUndoEntries(undo);
            onNotify?.(errMessage(err) || t("search.replaceFailed"), "error");
        } finally {
            replacingRef.current = false;
            setReplacing(false);
            setConfirmPending(false);
        }
    };

    // Undo the last replace. A file is only restored while it still holds
    // exactly what the replace wrote — anything edited since is left alone
    // (and reported) rather than clobbered.
    const runUndoReplace = async () => {
        if (!undoEntries || replacingRef.current) return;
        replacingRef.current = true;
        cancelRef.current = false;
        setReplacing(true);
        let restored = 0;
        let skipped = 0;
        // One locked file used to end the undo there, and every retry stopped at
        // the same one. The rest is restored, and these can be tried again. GS-09.
        const failed: ReplaceUndoEntry[] = [];
        let failure = "";
        try {
            for (const entry of undoEntries) {
                // Stopped by the user: the rest can still be undone later.
                if (cancelRef.current) {
                    failed.push(entry);
                    continue;
                }
                if (entry.inBuffer) {
                    if (getOpenBuffer?.(entry.path) === entry.after && setOpenBuffer?.(entry.path, entry.before)) restored += 1;
                    else skipped += 1;
                    continue;
                }
                try {
                    const data = await readTextFile<{ content: string }>(entry.path);
                    if (data.content !== entry.after) {
                        skipped += 1;
                        continue;
                    }
                    await saveTextFile(entry.path, entry.before);
                    restored += 1;
                } catch (err) {
                    failed.push(entry);
                    failure ||= describeFileError(err, entry.path, "save");
                }
            }
            setUndoEntries(failed.length > 0 ? failed : null);
            if (failure) onNotify?.(failure, "error");
            if (restored > 0 || skipped > 0) onNotify?.(
                t("search.undoneIn", { count: restored }) +
                    (skipped > 0 ? t("search.undoneSkipped", { count: skipped }) : ""),
                skipped > 0 ? "info" : "success",
            );
            await refreshResults();
        } catch (err) {
            onNotify?.(errMessage(err) || t("search.undoFailed"), "error");
        } finally {
            replacingRef.current = false;
            setReplacing(false);
        }
    };

    // Closing while files are being rewritten let that go on unseen and threw
    // away "Undo replace". It stops first, and the panel stays to say how far it
    // got. GS-08.
    const requestClose = () => {
        if (replacing) cancelRef.current = true;
        else onClose();
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") { e.preventDefault(); requestClose(); return; }
        if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(i + 1, Math.max(0, totalMatches - 1))); }
        else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
        else if (e.key === "Enter") {
            // On a button, Enter presses that button. KEY-01.
            if ((e.target as HTMLElement).closest("button")) return;
            // Enter in the replace field arms / confirms the replace instead of
            // opening a search result.
            if ((e.target as HTMLElement).dataset.replaceInput !== undefined) {
                e.preventDefault();
                // Holding the key down must not answer the question it just raised.
                if (e.repeat) return;
                if (replacing || loading || settledKeyRef.current !== searchKey || replacement === query) return;
                if (confirmPending) void runReplaceAll();
                else setConfirmPending(true);
                return;
            }
            e.preventDefault();
            openItem(flat[active]);
        }
    };

    if (!isOpen) return null;

    return (
        <div
            className="fixed inset-0 z-[80] flex items-start justify-center pt-[10vh] bg-black/40 animate-fade-in"
            onMouseDown={(e) => { if (e.target === e.currentTarget) requestClose(); }}
        >
            <div
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-label={t("search.ariaLabel")}
                onKeyDown={handleKeyDown}
                className="w-[min(680px,92vw)] max-h-[70vh] flex flex-col bg-[var(--bg-secondary)] border border-[var(--border)] rounded-xl shadow-2xl overflow-hidden"
            >
                {/* Search input row */}
                <div className="flex items-center gap-2 px-4 h-12 border-b border-[var(--border)]">
                    <span className="material-symbols-outlined text-[20px] text-[var(--text-muted)]" aria-hidden="true">search</span>
                    <input
                        ref={inputRef}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={directory ? t("search.placeholderFolder") : t("search.placeholderNoFolder")}
                        aria-label={t("search.ariaLabel")}
                        disabled={!directory}
                        className="flex-1 min-w-0 bg-transparent outline-none text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                    />
                    <button
                        onClick={() => setCaseSensitive((v) => !v)}
                        aria-pressed={caseSensitive}
                        title={t("search.matchCase")}
                        aria-label={t("search.matchCase")}
                        className={`flex items-center justify-center w-7 h-7 rounded-md text-xs font-semibold transition-colors ${caseSensitive ? "bg-[var(--accent)] text-[var(--accent-text)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}
                    >
                        Aa
                    </button>
                    <button
                        onClick={() => setWholeWord((v) => !v)}
                        aria-pressed={wholeWord}
                        title={t("search.matchWholeWord")}
                        aria-label={t("search.matchWholeWord")}
                        className={`flex items-center justify-center w-7 h-7 rounded-md text-xs font-semibold underline underline-offset-2 transition-colors ${wholeWord ? "bg-[var(--accent)] text-[var(--accent-text)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"}`}
                    >
                        ab
                    </button>
                    <button onClick={requestClose} aria-label={t("search.close")} className="flex items-center justify-center w-7 h-7 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]">
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
                    </button>
                </div>

                {/* Replace row (GS-03) — offered whenever the folder search has matches. */}
                {(replacing || results.length > 0) && hasQuery && (
                    <div className="flex items-center gap-2 px-4 py-2 border-b border-[var(--border)]">
                        <input
                            value={replacement}
                            onChange={(e) => { setReplacement(e.target.value); setConfirmPending(false); }}
                            disabled={replacing}
                            placeholder={t("search.replacePlaceholder")}
                            aria-label={t("search.replaceAria")}
                            data-replace-input=""
                            className="flex-1 bg-transparent outline-none text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                        />
                        {confirmPending ? (
                            <>
                                <span className="text-[11px] text-[var(--text-secondary)] whitespace-nowrap">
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
                                    onClick={() => { if (replacing) cancelRef.current = true; else setConfirmPending(false); }}
                                    className="px-2 py-1 text-xs rounded border border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] whitespace-nowrap"
                                >
                                    {t("common.cancel")}
                                </button>
                            </>
                        ) : (
                            <button
                                onClick={() => setConfirmPending(true)}
                                disabled={replacing || replacement === query}
                                title={replacement === query ? t("search.replacementEquals") : undefined}
                                className="px-2 py-1 text-xs rounded border border-[var(--border)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40 whitespace-nowrap"
                            >
                                {t("search.replaceAll")}
                            </button>
                        )}
                    </div>
                )}

                {results.length >= SEARCH_MAX_RESULTS && (
                    <div className="px-4 py-1.5 text-[11px] text-[var(--text-secondary)] border-b border-[var(--border)] bg-[var(--bg-hover)]" role="note">
                        {t("search.capped", { max: SEARCH_MAX_RESULTS })}
                    </div>
                )}
                {undoEntries && (
                    <div className="flex items-center gap-2 px-4 py-1.5 text-[11px] text-[var(--text-secondary)] border-b border-[var(--border)]">
                        <span className="flex-1">{t("search.replacedIn", { count: undoEntries.length })}</span>
                        <button
                            onClick={runUndoReplace}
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
                <div className="flex-1 min-h-0 overflow-y-auto">
                    {error ? (
                        <div className="p-6 text-sm text-[var(--danger)]" role="alert">{error}</div>
                    ) : !hasQuery ? (
                        // With no folder the disabled field already says what to do.
                        directory && <div className="p-6 text-sm text-[var(--text-muted)]">{t("search.hint")}</div>
                    ) : loading && results.length === 0 ? (
                        <div role="status" className="p-6 text-sm text-[var(--text-secondary)]">{t("search.searching")}</div>
                    ) : totalMatches === 0 ? (
                        <div role="status" className="p-6 text-sm text-[var(--text-secondary)]">{t("search.noMatches")}</div>
                    ) : (
                        <div className="py-2">
                            <div role="status" className="px-4 pb-2 text-xs text-[var(--text-muted)]">
                                {t("search.matchesIn", { matches: totalMatches, files: results.length })}
                            </div>
                            {results.map((file, fileIdx) => {
                                const startIdx = fileStarts[fileIdx] ?? 0;
                                const activeLocalIdx =
                                    active >= startIdx && active < startIdx + file.matches.length
                                        ? active - startIdx
                                        : -1;
                                return (
                                    <SearchFileGroup
                                        key={file.path}
                                        file={file}
                                        startIdx={startIdx}
                                        activeLocalIdx={activeLocalIdx}
                                        onOpen={openMatch}
                                    />
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

export const GlobalSearch = memo(GlobalSearchImpl);
