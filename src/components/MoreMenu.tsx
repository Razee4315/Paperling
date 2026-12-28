import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { useDropdownKeyboard } from '../hooks/useDropdownKeyboard';
import { formatShortcut } from '../config/keybindings';
import { getRecentFiles, type RecentFile } from '../utils/persistence';
import { useI18n } from '../i18n';

interface MoreMenuProps {
    onOpenFolder?: () => void;
    onOpenRecent?: (path: string) => void;
    /** Open the find bar in the current view (editor or reader). */
    onFind: () => void;
    /** Open find-and-replace (editor). */
    onReplace: () => void;
    /** Open cross-file search. */
    onFindInFiles: () => void;
    onSaveAs?: () => void;
    onPrint?: () => void;
    /** Earlier versions of this note. */
    onFileHistory?: () => void;
    /** The command palette, for mouse users. */
    onAllCommands?: () => void;
    history?: {
        icon: string;
        label: string;
        shortcut: string;
        target?: string;
        run?: () => void;
    }[];
}

interface MoreMenuItem {
    label: string;
    icon: string;
    shortcut?: string;
    target?: string;
    action: () => void;
    /** Thin rule above this item: groups files / find / output. */
    dividerBefore?: boolean;
}

/**
 * The Options menu keeps actions discoverable at every width, even
 * when the title bar has room only for the most common shortcuts.
 * Recent expands in place if a second column would cover the commands.
 */
export function MoreMenu({
    onOpenFolder,
    onOpenRecent,
    onFind,
    onReplace,
    onFindInFiles,
    onSaveAs,
    onPrint,
    onFileHistory,
    onAllCommands,
    history = [],
}: MoreMenuProps) {
    const { t } = useI18n();
    const [isOpen, setIsOpen] = useState(false);
    const [isRecentOpen, setIsRecentOpen] = useState(false);
    const [recentFocusNonce, setRecentFocusNonce] = useState(0);
    const [recentFiles, setRecentFiles] = useState<RecentFile[]>([]);
    const [submenuSide, setSubmenuSide] = useState<'right' | 'left' | 'inline'>('right');
    const inline = submenuSide === 'inline';
    const [submenuStyle, setSubmenuStyle] = useState<React.CSSProperties>({});

    const menuRef = useRef<HTMLDivElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const recentItemRef = useRef<HTMLDivElement>(null);
    const recentButtonRef = useRef<HTMLButtonElement>(null);
    const submenuRef = useRef<HTMLDivElement>(null);
    const closeTimerRef = useRef<number | null>(null);
    const focusRecentRef = useRef(false);

    const onMenuKeyDown = useDropdownKeyboard(isOpen, panelRef, () => {
        setIsRecentOpen(false);
        setIsOpen(false);
    });

    const clearCloseTimer = useCallback(() => {
        if (closeTimerRef.current !== null) {
            clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
        }
    }, []);

    useLayoutEffect(() => {
        const panel = panelRef.current;
        if (!isOpen || !panel) return;
        const visual = window.visualViewport;
        const fit = () => {
            panel.style.marginRight = "";
            const left = (visual?.offsetLeft ?? 0) + 8;
            const width = Math.max(0, (visual?.width ?? window.innerWidth) - 16);
            panel.style.minWidth = `min(15rem, ${width}px)`;
            panel.style.maxWidth = width + "px";
            const rect = panel.getBoundingClientRect();
            const x = Math.max(left, Math.min(rect.left, left + width - rect.width));
            panel.style.marginRight = (rect.left - x) + "px";
            const bottom = (visual?.offsetTop ?? 0) + (visual?.height ?? window.innerHeight) - 8;
            panel.style.maxHeight = Math.max(0, bottom - rect.top) + "px";
        };
        fit();
        window.addEventListener('resize', fit);
        visual?.addEventListener('resize', fit);
        visual?.addEventListener('scroll', fit);
        return () => {
            window.removeEventListener('resize', fit);
            visual?.removeEventListener('resize', fit);
            visual?.removeEventListener('scroll', fit);
        };
    }, [isOpen]);

    // CHROME-06. A clamped second column concealed commands like Find.
    // Use one scrolling surface when neither side has room. Measuring
    // the row's top still works while its inline contents are expanded.
    const updateSubmenuPosition = useCallback(() => {
        const row = recentItemRef.current;
        if (!row) return false;
        const rect = row.getBoundingClientRect();
        const visual = window.visualViewport;
        const left = (visual?.offsetLeft ?? 0) + 8;
        const right = left + (visual?.width ?? window.innerWidth) - 16;
        const width = 288;
        const fitsRight = rect.right + 4 + width <= right;
        if (!fitsRight && rect.left - width - 4 < left) {
            clearCloseTimer();
            setSubmenuSide('inline');
            return true;
        }
        const y = visual?.offsetTop ?? 0;
        const bottom = y + (visual?.height ?? window.innerHeight) - 8;
        const top = Math.max(y + 8, Math.min(rect.top, bottom - 128));
        setSubmenuSide(fitsRight ? 'right' : 'left');
        setSubmenuStyle({
            left: fitsRight ? rect.right + 4 : rect.left - 4 - width,
            top, width, maxHeight: Math.max(0, Math.min(320, bottom - top)),
        });
        return false;
    }, [clearCloseTimer]);

    const openRecentSubmenu = useCallback((focus = false) => {
        clearCloseTimer();
        // Never change the layout while a pointer is passing over Recent.
        if (updateSubmenuPosition() && !focus) return;
        focusRecentRef.current = focus;
        if (focus) setRecentFocusNonce((n) => n + 1);
        setRecentFiles(getRecentFiles());
        setIsRecentOpen(true);
    }, [clearCloseTimer, updateSubmenuPosition]);

    useLayoutEffect(() => {
        if (!isRecentOpen || !focusRecentRef.current) return;
        focusRecentRef.current = false;
        const submenu = submenuRef.current;
        (submenu?.querySelector<HTMLButtonElement>('button:not([disabled])') ?? submenu)?.focus();
    }, [isRecentOpen, recentFocusNonce]);

    useLayoutEffect(() => {
        // A resize can move the same focused file into a new scrollport.
        const active = document.activeElement;
        if (isRecentOpen && active instanceof HTMLElement && submenuRef.current?.contains(active)) {
            active.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }
    }, [isRecentOpen, inline]);

    useLayoutEffect(() => {
        if (!isOpen) return;
        updateSubmenuPosition();
        let frame: number | null = null;
        const handleResize = () => {
            updateSubmenuPosition();
            // CHROME-06: the title-bar controls can reflow after the resize
            // event (responsive labels / host viewport updates). Measure again
            // on the next frame so the offset uses their settled position.
            if (frame !== null) cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                frame = null;
                updateSubmenuPosition();
            });
        };
        window.addEventListener('resize', handleResize);
        window.visualViewport?.addEventListener('resize', handleResize);
        window.visualViewport?.addEventListener('scroll', handleResize);
        return () => {
            window.removeEventListener('resize', handleResize);
            window.visualViewport?.removeEventListener('resize', handleResize);
            window.visualViewport?.removeEventListener('scroll', handleResize);
            if (frame !== null) cancelAnimationFrame(frame);
        };
    }, [isOpen, isRecentOpen, updateSubmenuPosition]);

    const closeRecentSubmenu = useCallback(() => {
        clearCloseTimer();
        focusRecentRef.current = false;
        // A pointer departure must not strand keyboard focus in a removed menu.
        if (submenuRef.current?.contains(document.activeElement)) recentButtonRef.current?.focus();
        setIsRecentOpen(false);
    }, [clearCloseTimer]);

    const handleRecentMouseEnter = useCallback(() => {
        openRecentSubmenu();
    }, [openRecentSubmenu]);

    const handleRecentMouseLeave = useCallback(() => {
        if (inline) return;
        clearCloseTimer();
        closeTimerRef.current = window.setTimeout(closeRecentSubmenu, 150);
    }, [clearCloseTimer, closeRecentSubmenu, inline]);

    // Diagonal travel can cross a neighbouring item before reaching a
    // clamped fly-out. Give it the same grace period as leaving Recent.
    const handleOtherItemMouseEnter = () => {
        if (isRecentOpen) handleRecentMouseLeave();
    };

    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
                clearCloseTimer();
                setIsRecentOpen(false);
                setIsOpen(false);
            }
        };
        const handleKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                clearCloseTimer();
                setIsRecentOpen(false);
                setIsOpen(false);
            }
        };
        if (isOpen) {
            document.addEventListener('mousedown', handleClickOutside);
            document.addEventListener('keydown', handleKey);
        }
        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            document.removeEventListener('keydown', handleKey);
            clearCloseTimer();
        };
    }, [isOpen, clearCloseTimer]);

    const run = (action: () => void) => {
        clearCloseTimer();
        setIsRecentOpen(false);
        setIsOpen(false);
        action();
    };

    const handleSelectRecent = (path: string) => {
        clearCloseTimer();
        setIsRecentOpen(false);
        setIsOpen(false);
        onOpenRecent?.(path);
    };

    const modified = (e: React.KeyboardEvent) =>
        e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey;

    const handleRecentKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (modified(e)) return;
        if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            if (inline && isRecentOpen && e.key !== 'ArrowRight') closeRecentSubmenu();
            else openRecentSubmenu(true);
        }
    };

    // CHROME-06: only navigate the current menu level. The shared dropdown
    // hook intentionally supports flat panels; its recursive button query
    // would otherwise include this fly-out and send Home/End to the parent.
    const navigateMenu = (e: React.KeyboardEvent, menu: HTMLDivElement | null) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || !menu) return false;
        e.preventDefault();
        e.stopPropagation();
        const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not([disabled])'))
            .filter((item) => item.closest('[role="menu"]') === menu);
        if (items.length === 0) return true;
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === 'Home' ? 0
            : e.key === 'End' ? items.length - 1
            : e.key === 'ArrowDown' ? (current + 1) % items.length
            : current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
        items[next].focus();
        return true;
    };

    const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (modified(e)) return;
        if (navigateMenu(e, panelRef.current)) {
            closeRecentSubmenu();
            return;
        }
        onMenuKeyDown(e);
    };

    const handleSubmenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (modified(e)) return;
        if (e.key === 'ArrowLeft' || e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeRecentSubmenu();
            recentButtonRef.current?.focus();
            return;
        }
        navigateMenu(e, submenuRef.current);
    };

    const findAndOutputItems: MoreMenuItem[] = isOpen
        ? [
              ...history.flatMap(({ label, icon, shortcut, target, run }) => target && run
                  ? [{ label, icon, shortcut, target, action: run }] : []),
              { label: t('moreMenu.find'), icon: 'search', shortcut: formatShortcut('find'), action: onFind,
                dividerBefore: history.some((item) => item.target && item.run) },
              { label: t('moreMenu.findReplace'), icon: 'find_replace', shortcut: formatShortcut('replace'), action: onReplace },
              { label: t('moreMenu.findInFiles'), icon: 'manage_search', shortcut: formatShortcut('searchInFolder'), action: onFindInFiles },
              ...(onSaveAs ? [{ label: t('moreMenu.saveAs'), icon: 'save_as', shortcut: formatShortcut('saveAs'), action: onSaveAs, dividerBefore: true }] : []),
              ...(onPrint ? [{ label: t('moreMenu.print'), icon: 'print', action: onPrint, dividerBefore: !onSaveAs }] : []),
              // CHROME-09: both could only be reached by knowing Ctrl+P, and
              // File history is what someone looks for in a panic.
              ...(onFileHistory ? [{ label: t('history.menuLabel'), icon: 'history', action: onFileHistory }] : []),
              ...(onAllCommands ? [{ label: t('moreMenu.allCommands'), icon: 'list', shortcut: formatShortcut('palette'), action: onAllCommands, dividerBefore: true }] : []),
          ]
        : [];

    return (
        <div ref={menuRef} className="relative no-drag">
            <button
                onClick={(event) => {
                    const next = !isOpen;
                    if (next) event.currentTarget.focus({ preventScroll: true });
                    if (!next) {
                        clearCloseTimer();
                        setIsRecentOpen(false);
                    }
                    setIsOpen(next);
                }}
                aria-label={t('moreMenu.options')}
                aria-expanded={isOpen}
                aria-haspopup="menu"
                aria-controls={isOpen ? "more-options" : undefined}
                onKeyDown={(e) => {
                    if (modified(e) || e.key !== "ArrowDown") return;
                    e.preventDefault();
                    setIsOpen(true);
                }}
                className={`chrome-btn flex items-center justify-center w-8 h-8${isOpen ? " chrome-btn-on" : ""}`}
                title={t(onPrint ? 'moreMenu.optionsTitle' : 'moreMenu.options')}
            >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">more_horiz</span>
            </button>

            {isOpen && (
                <div
                    ref={panelRef}
                    id="more-options"
                    onScroll={(e) => {
                        if (inline || !isRecentOpen || e.target !== e.currentTarget) return;
                        const row = recentItemRef.current?.getBoundingClientRect();
                        const panel = e.currentTarget.getBoundingClientRect();
                        if (row && (row.bottom <= panel.top || row.top >= panel.bottom)) closeRecentSubmenu();
                        else updateSubmenuPosition();
                    }}
                    onKeyDown={handleMenuKeyDown}
                    role="menu"
                    aria-label={t('moreMenu.options')}
                    className="absolute right-0 top-full mt-1 min-w-[min(15rem,calc(100vw-1rem))] w-max max-w-[calc(100vw-1rem)] p-1 [overflow-wrap:anywhere] bg-[var(--bg-secondary)] border border-[var(--border)] rounded-xl shadow-xl z-[70] overflow-y-auto overscroll-contain"
                >
                    {onOpenFolder && (
                        <button
                            role="menuitem"
                            onMouseEnter={handleOtherItemMouseEnter}
                            onClick={() => run(onOpenFolder)}
                            className="w-full flex items-center gap-2.5 px-2.5 py-1.5 text-sm text-left rounded-lg hover:bg-[var(--bg-hover)] transition-colors"
                        >
                            <span className="material-symbols-outlined text-[18px] w-5 text-center text-[var(--text-secondary)]" aria-hidden="true">
                                folder_open
                            </span>
                            <span className="flex-1 min-w-0">{t('moreMenu.openFolder')}</span>
                        </button>
                    )}

                    {/* Recent item directly below Open folder */}
                    {onOpenRecent && <div
                        ref={recentItemRef}
                        className="relative"
                        onMouseEnter={handleRecentMouseEnter}
                        onMouseLeave={handleRecentMouseLeave}
                    >
                        <button
                            ref={recentButtonRef}
                            role="menuitem"
                            aria-haspopup="menu"
                            aria-controls={isRecentOpen ? "more-recent-files" : undefined}
                            aria-expanded={isRecentOpen}
                            // Click toggles inline. In two columns a pointer
                            // may already have opened the list by hovering.
                            onClick={() => inline && isRecentOpen ? closeRecentSubmenu() : openRecentSubmenu(true)}
                            onKeyDown={handleRecentKeyDown}
                            className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 text-sm text-left rounded-lg transition-colors ${
                                isRecentOpen ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]' : 'hover:bg-[var(--bg-hover)]'
                            }`}
                        >
                            <span className="material-symbols-outlined text-[18px] w-5 text-center text-[var(--text-secondary)]" aria-hidden="true">
                                schedule
                            </span>
                            <span className="flex-1">{t('moreMenu.recent')}</span>
                            <span className="material-symbols-outlined text-[16px] text-[var(--text-muted)]" aria-hidden="true">
                                {inline ? (isRecentOpen ? 'expand_less' : 'expand_more') : submenuSide === 'left' ? 'chevron_left' : 'chevron_right'}
                            </span>
                        </button>

                        {/* Secondary Submenu displaying list of recent files */}
                        {isRecentOpen && (
                            <div
                                ref={submenuRef}
                                id="more-recent-files"
                                role="menu"
                                tabIndex={-1}
                                aria-label={t('moreMenu.recentFiles')}
                                onKeyDown={handleSubmenuKeyDown}
                                onMouseEnter={clearCloseTimer}
                                onMouseLeave={handleRecentMouseLeave}
                                style={inline ? { contain: "inline-size" } : submenuStyle}
                                className={inline
                                    ? "recent-inline ml-3 border-l-2 border-[var(--border)]"
                                    : "fixed overflow-y-auto overscroll-contain p-1 bg-[var(--bg-secondary)] border border-[var(--border)] rounded-xl shadow-2xl z-[80]"}
                            >
                                {recentFiles.length === 0 ? (
                                    <div role="menuitem" aria-disabled="true" className="px-3 py-3 text-xs text-[var(--text-muted)] italic text-center">
                                        {t('moreMenu.noRecentFiles')}
                                    </div>
                                ) : (
                                    recentFiles.map((file) => (
                                        <button
                                            key={file.path}
                                            role="menuitem"
                                            onClick={() => handleSelectRecent(file.path)}
                                            title={file.path}
                                            className="w-full flex items-center gap-2.5 px-2.5 py-1.5 text-left rounded-lg hover:bg-[var(--bg-hover)] transition-colors group"
                                        >
                                            <span
                                                className={`material-symbols-outlined text-[18px] w-5 text-center shrink-0 ${
                                                    file.pinned ? 'text-[var(--accent-ink)]' : 'text-[var(--text-secondary)]'
                                                }`}
                                                aria-hidden="true"
                                            >
                                                {file.pinned ? 'push_pin' : 'description'}
                                            </span>
                                            <div className="flex-1 min-w-0">
                                                <div dir="auto" className="truncate text-sm font-medium text-[var(--text-primary)] leading-snug">
                                                    {file.name}
                                                </div>
                                                <div className="truncate text-[11px] text-[var(--text-muted)] font-mono leading-tight">
                                                    {file.path}
                                                </div>
                                            </div>
                                        </button>
                                    ))
                                )}
                            </div>
                        )}
                    </div>}

                    {(onOpenFolder || onOpenRecent) && <div className="h-px my-1 bg-[var(--border)]" role="separator" />}

                    {findAndOutputItems.map((it) => (
                        <div key={it.label}>
                            {it.dividerBefore && <div className="h-px my-1 bg-[var(--border)]" role="separator" />}
                            <button
                                role="menuitem"
                                aria-description={it.target}
                                title={it.target}
                                onMouseEnter={handleOtherItemMouseEnter}
                                onClick={() => run(it.action)}
                                className="w-full flex items-center gap-2.5 px-2.5 py-1.5 text-sm text-left rounded-lg hover:bg-[var(--bg-hover)] transition-colors"
                            >
                                <span className="material-symbols-outlined text-[18px] w-5 text-center text-[var(--text-secondary)]" aria-hidden="true">
                                    {it.icon}
                                </span>
                                <span className="flex-1 min-w-0">
                                    {it.label}
                                    {it.target && <bdi aria-hidden="true" dir="auto" className="block max-w-44 truncate text-xs text-[var(--text-secondary)]">{it.target}</bdi>}
                                </span>
                                {it.shortcut && (
                                    <kbd className="text-[11px] font-mono text-[var(--text-muted)] tabular-nums">
                                        {it.shortcut}
                                    </kbd>
                                )}
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
