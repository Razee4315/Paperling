import { invoke } from "@tauri-apps/api/core";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import mascotMagnify from "../assets/mascot/mascot-magnify.png";
import mascotReading from "../assets/mascot/mascot-reading.png";
import { useSidePanel } from "../hooks/useSidePanel";
import { IS_MOBILE } from "../utils/platform";
import { useI18n } from "../i18n";

interface BacklinkMatch {
    line: number;
    text: string;
}

interface BacklinkResult {
    path: string;
    name: string;
    matches: BacklinkMatch[];
}

interface BacklinksPanelProps {
    isOpen: boolean;
    directory: string;
    currentFilePath: string;
    onFileSelect: (path: string, line: number) => void;
    onClose: () => void;
}

function BacklinksPanelImpl({
    isOpen,
    directory,
    currentFilePath,
    onFileSelect,
    onClose,
}: BacklinksPanelProps) {
    const { t } = useI18n();
    const [results, setResults] = useState<BacklinkResult[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const panelRef = useRef<HTMLElement>(null);

    // Only the latest request may land: switching notes quickly let a slow
    // search for the PREVIOUS note overwrite this one's backlinks. A refresh
    // for the same note (window focus) keeps the list on screen instead of
    // flashing "Loading". FILES-02.
    const FOCUS_COOLDOWN_MS = 3000;
    const requestRef = useRef(0);
    const target = `${directory}\u0000${currentFilePath}`;
    const shownForRef = useRef<string | null>(null);
    const lastLoadedAtRef = useRef(0);
    const loadBacklinks = useCallback(async () => {
        const id = ++requestRef.current;
        lastLoadedAtRef.current = Date.now();
        if (shownForRef.current !== target) {
            setResults([]);
            setIsLoading(true);
        }
        setError(null);
        try {
            const next = await invoke<BacklinkResult[]>("find_backlinks", {
                directory,
                targetFile: currentFilePath,
            });
            if (id !== requestRef.current) return;
            shownForRef.current = target;
            setResults(next);
        } catch {
            if (id !== requestRef.current) return;
            setResults([]);
            shownForRef.current = null;
            setError(t("explorer.loadFailed"));
        } finally {
            if (id === requestRef.current) setIsLoading(false);
        }
    }, [currentFilePath, directory, target, t]);

    useEffect(() => {
        if (isOpen) void loadBacklinks();
        return () => { requestRef.current++; };
    }, [isOpen, loadBacklinks]);

    useEffect(() => {
        if (!isOpen) return;
        const refresh = () => {
            if (Date.now() - lastLoadedAtRef.current < FOCUS_COOLDOWN_MS) return;
            void loadBacklinks();
        };
        window.addEventListener("focus", refresh);
        return () => window.removeEventListener("focus", refresh);
    }, [isOpen, loadBacklinks]);

    // Escape / focus behaviour for a docked, non-modal panel. PANEL-01.
    useSidePanel(panelRef, isOpen, onClose);

    const matchCount = results.reduce((count, result) => count + result.matches.length, 0);

    // On the phone the backlinks panel is a full-screen sheet: once a result
    // is opened it must step aside so the user actually sees the note.
    const handleResultClick = (path: string, line: number) => {
        onFileSelect(path, line);
        if (IS_MOBILE) onClose();
    };

    return (
        <aside
            ref={panelRef}
            role="navigation"
            aria-label={t("backlinks.title")}
            tabIndex={-1}
            inert={!isOpen}
            aria-hidden={!isOpen}
            aria-busy={isLoading}
            data-panel={IS_MOBILE ? "left" : "right"}
            style={IS_MOBILE ? undefined : { width: "var(--sidebar-width)" }}
            className={`fixed ${IS_MOBILE ? "left-0 border-r" : "right-0 border-l"} top-12 bottom-7 w-72 bg-[var(--bg-secondary)] border-[var(--border)] z-50 shadow-2xl flex flex-col overflow-hidden transition-transform duration-200 ease-out ${isOpen ? "translate-x-0" : IS_MOBILE ? "-translate-x-full" : "translate-x-full"}`}
        >
            <div className="h-10 shrink-0 px-4 flex items-center justify-between border-b border-[var(--border)] bg-[var(--bg-titlebar)]">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)] no-select">
                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">link</span>
                    <span>{t("backlinks.title")}</span>
                    {!isLoading && !error && (
                        <span className="text-[10px] text-[var(--text-muted)]">{matchCount}</span>
                    )}
                </div>
                <div className="flex items-center gap-1">
                    <button
                        onClick={() => void loadBacklinks()}
                        aria-label={t("backlinks.refresh")}
                        className="btn-press flex items-center justify-center w-7 h-7 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">refresh</span>
                    </button>
                    <button
                        onClick={onClose}
                        aria-label={t("backlinks.close")}
                        className="btn-press flex items-center justify-center w-7 h-7 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                    >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
                    </button>
                </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto">
                {isLoading ? (
                    <div role="status" className="py-8 text-center text-sm text-[var(--text-secondary)]">{t("common.loading")}</div>
                ) : error ? (
                    <div className="flex flex-col items-center justify-center gap-3 py-8 px-4 text-center text-sm" role="alert">
                        <img src={mascotMagnify} alt="" aria-hidden="true" draggable={false} className="w-20 h-20 object-contain select-none opacity-90" />
                        <span className="text-[var(--danger)]">{error}</span>
                        <button type="button" onClick={() => void loadBacklinks()} className="px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]">
                            {t("dialog.tryAgain")}
                        </button>
                    </div>
                ) : results.length === 0 ? (
                    <div className="flex flex-col items-center justify-center gap-3 py-8 px-4 text-center text-sm text-[var(--text-secondary)]">
                        <img src={mascotReading} alt="" aria-hidden="true" draggable={false} className="w-20 h-20 object-contain select-none opacity-90" />
                        <span>{t("backlinks.empty")}</span>
                    </div>
                ) : (
                    <ul className="py-2" aria-label={t("backlinks.list")}>
                        {results.map((result) => (
                            <li key={result.path} className="border-b border-[var(--border-subtle)] last:border-b-0">
                                <div className="px-4 pt-2 pb-1 flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                                    <span className="material-symbols-outlined text-[14px]" aria-hidden="true">description</span>
                                    <span dir="auto" title={result.path} className="truncate">{result.name}</span>
                                </div>
                                <ul className="pb-2">
                                    {result.matches.map((match) => (
                                        <li key={`${result.path}:${match.line}`}>
                                            <button
                                                onClick={() => handleResultClick(result.path, match.line)}
                                                className="btn-press w-full px-4 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
                                                title={match.text}
                                                aria-label={t("backlinks.openAtLine", { name: result.name, line: match.line })}
                                                aria-description={match.text}
                                            >
                                                <span className="mr-2 text-[10px] text-[var(--text-muted)]">{match.line}</span>
                                                <span dir="auto" className="line-clamp-2 [overflow-wrap:anywhere]">{match.text}</span>
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </aside>
    );
}

export const BacklinksPanel = memo(BacklinksPanelImpl);
