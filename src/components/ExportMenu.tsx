import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import { useTheme } from '../context/ThemeContext';
import { useDropdownKeyboard } from '../hooks/useDropdownKeyboard';
import iconExportPdf from '../assets/mascot/icon-export-pdf.png';
import iconPaperPlane from '../assets/mascot/icon-paper-plane.png';
import { useI18n } from '../i18n';
import { describeExportError } from '../utils/fileErrors';

// The export module isn't needed for first paint, so we import it on demand to
// keep it out of the main chunk. Caching the promise means a second click — or
// HTML-then-PDF — reuses the first load.
type ExportModule = typeof import('../utils/exportUtils');
let exportModulePromise: Promise<ExportModule> | null = null;
const loadExportModule = (): Promise<ExportModule> => {
    if (!exportModulePromise) {
        exportModulePromise = import('../utils/exportUtils').catch((error) => {
            exportModulePromise = null;
            throw error;
        });
    }
    return exportModulePromise;
};

interface ExportMenuProps {
    fileName: string;
    getExportHtml?: () => Promise<string | null>;
    onSuccess?: (format: string) => void;
    /** Told why, in words for the user. EXPORT-08. */
    onError?: (message: string) => void;
    /** Copy the rendered document: rich text, or its HTML source. COPY-02. */
    onCopy?: (kind: "rich" | "html") => void;
}

type ExportFormat = 'html' | 'pdf' | 'docx';

export function ExportMenu({ fileName, getExportHtml, onSuccess, onError, onCopy }: ExportMenuProps) {
    const { t } = useI18n();
    const [isOpen, setIsOpen] = useState(false);
    const [isExporting, setIsExporting] = useState(false);
    const { theme, font, customFont, fontSize } = useTheme();
    const menuRef = useRef<HTMLDivElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const disabled = !getExportHtml || isExporting;
    const open = isOpen && !disabled;
    const onMenuKeyDown = useDropdownKeyboard(open, panelRef, () => setIsOpen(false));

    // The Mac traffic lights shift the trigger toward the right edge.
    // Fit translated labels within the visible viewport, including at zoom.
    useLayoutEffect(() => {
        const trigger = menuRef.current;
        const panel = panelRef.current;
        if (!open || !trigger || !panel) return;
        const visual = window.visualViewport;
        const fit = () => {
            const rect = trigger.getBoundingClientRect();
            const left = (visual?.offsetLeft ?? 0) + 8;
            const top = (visual?.offsetTop ?? 0) + 8;
            const width = Math.max(0, (visual?.width ?? window.innerWidth) - 16);
            const bottom = top + Math.max(0, (visual?.height ?? window.innerHeight) - 16);
            panel.style.minWidth = `min(12rem, ${width}px)`;
            panel.style.maxWidth = `min(24rem, ${width}px)`;
            const x = Math.max(left, Math.min(rect.left, left + width - panel.offsetWidth));
            const y = Math.max(top, Math.min(rect.bottom + 4, bottom - 80));
            panel.style.left = x + 'px';
            panel.style.top = y + 'px';
            panel.style.maxHeight = Math.max(0, bottom - y) + 'px';
        };
        fit();
        const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
        observer?.observe(panel);
        observer?.observe(trigger);
        window.addEventListener('resize', fit);
        visual?.addEventListener('resize', fit);
        visual?.addEventListener('scroll', fit);
        return () => {
            observer?.disconnect();
            window.removeEventListener('resize', fit);
            visual?.removeEventListener('resize', fit);
            visual?.removeEventListener('scroll', fit);
        };
    }, [open]);

    // Close menu when clicking outside or pressing Escape
    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
                setIsOpen(false);
            }
        };
        const handleKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) setIsOpen(false);
        };

        if (isOpen && disabled) setIsOpen(false);
        if (open) {
            document.addEventListener('mousedown', handleClickOutside);
            document.addEventListener('keydown', handleKey);
        }

        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            document.removeEventListener('keydown', handleKey);
        };
    }, [disabled, isOpen, open]);

    const exportingRef = useRef(false);

    const handleExport = async (format: ExportFormat) => {
        if (exportingRef.current || !getExportHtml) return;
        // From the first click: preparing a long note takes seconds, and until
        // now the menu stayed open and a second click exported twice. EXPORT-09.
        exportingRef.current = true;
        setIsExporting(true);
        setIsOpen(false);

        try {
            // Capture HTML on demand from the visible preview. The capture flushes
            // the preview debounce and waits a frame, so it's async (EXPORT-03).
            const htmlContent = await getExportHtml();
            if (htmlContent === null) return;
            if (!htmlContent) {
                onError?.(t("exportMenu.nothing"));
                return;
            }
            const mod = await loadExportModule();
            if (format === 'html') {
                // exportToHTML returns false when the save dialog is cancelled.
                if (await mod.exportToHTML(htmlContent, fileName, theme, font, fontSize, customFont)) {
                    onSuccess?.('HTML');
                }
            } else if (format === 'docx') {
                // exportToDocx returns false on a cancelled save dialog.
                if (await mod.exportToDocx(htmlContent, fileName, theme, font, fontSize, customFont)) {
                    onSuccess?.('DOCX');
                }
            } else {
                const result = await mod.exportToPDF(htmlContent, fileName, theme, font, fontSize, customFont);
                // Only the native save path (Windows/macOS) can confirm a
                // written file. The Linux print-dialog fallback ('printing') is
                // its own visible feedback, so we don't claim success there.
                // 'cancelled' → stay silent.
                if (result === 'saved') onSuccess?.('PDF');
            }
        } catch (error) {
            onError?.(describeExportError(error, format.toUpperCase()));
        } finally {
            exportingRef.current = false;
            setIsExporting(false);
        }
    };

    return (
        <div ref={menuRef} className="relative no-drag">
            {/* Export Button */}
            <button
                type="button"
                onClick={(event) => {
                    if (disabled || exportingRef.current) return;
                    if (!open) event.currentTarget.focus({ preventScroll: true });
                    setIsOpen(!open);
                }}
                onKeyDown={(event) => {
                    if (disabled || exportingRef.current || event.defaultPrevented || event.nativeEvent.isComposing
                        || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
                    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                        event.preventDefault();
                        setIsOpen(true);
                    }
                }}
                // The focus trap needs a focusable trigger while export is
                // busy. Guard pointer and key paths above.
                aria-disabled={disabled}
                aria-label={isExporting ? t("exportMenu.exporting") : t("exportMenu.ariaLabel")}
                aria-busy={isExporting}
                aria-expanded={open}
                aria-haspopup="menu"
                // Muted color at full opacity when disabled rather than a
                // faded button — keeps the label readable (a11y).
                className={`chrome-btn shrink-0 flex items-center justify-center gap-1 w-7 min-[420px]:w-8 min-[960px]:w-auto min-[960px]:px-2 h-8 text-xs ${disabled ? 'cursor-not-allowed !text-[var(--text-muted)] !bg-transparent !transform-none' : ''}`}
                title={t("exportMenu.ariaLabel")}
            >
                {isExporting ? (
                    <>
                        <span className="material-symbols-outlined text-[18px] animate-spin" aria-hidden="true">progress_activity</span>
                        <span className="hidden min-[960px]:inline truncate max-w-20">{t("exportMenu.exporting")}</span>
                    </>
                ) : (
                    <>
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">ios_share</span>
                        <span className="hidden min-[960px]:inline truncate max-w-20">{t("exportMenu.label")}</span>
                    </>
                )}
            </button>

            {/* Simple Dropdown Menu */}
            {open && (
                <div ref={panelRef} onKeyDown={onMenuKeyDown} role="menu" aria-label={t("exportMenu.formats")}
                    className="fixed w-max whitespace-normal [overflow-wrap:anywhere] py-1 bg-[var(--bg-secondary)] border border-[var(--border)] rounded-lg shadow-xl overflow-y-auto overscroll-contain z-[70] animate-fade-in-down [&>button:focus-visible]:-outline-offset-3">
                    <button
                        role="menuitem"
                        onClick={() => handleExport('html')}
                        className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left hover:bg-[var(--bg-hover)] transition-colors"
                    >
                        <img src={iconPaperPlane} alt="" aria-hidden="true" draggable={false} className="w-6 h-6 object-contain select-none" />
                        <span>HTML</span>
                    </button>
                    <button
                        role="menuitem"
                        onClick={() => handleExport('pdf')}
                        className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left hover:bg-[var(--bg-hover)] transition-colors"
                    >
                        <img src={iconExportPdf} alt="" aria-hidden="true" draggable={false} className="w-6 h-6 object-contain select-none" />
                        <span>PDF</span>
                    </button>
                    <button
                        role="menuitem"
                        onClick={() => handleExport('docx')}
                        className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left hover:bg-[var(--bg-hover)] transition-colors"
                    >
                        <span className="material-symbols-outlined text-[22px] w-6 text-center text-[var(--accent-ink)]" aria-hidden="true">description</span>
                        <span>{t("exportMenu.word")}</span>
                    </button>
                    {onCopy && (
                        <>
                            <button
                                role="menuitem"
                                onClick={() => { setIsOpen(false); onCopy("rich"); }}
                                title={t("exportMenu.copyRichTitle")}
                                className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left border-t border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors"
                            >
                                <span className="material-symbols-outlined text-[22px] w-6 text-center text-[var(--accent-ink)]" aria-hidden="true">content_copy</span>
                                <span>{t("exportMenu.copyRich")}</span>
                            </button>
                            <button
                                role="menuitem"
                                onClick={() => { setIsOpen(false); onCopy("html"); }}
                                className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left hover:bg-[var(--bg-hover)] transition-colors"
                            >
                                <span className="material-symbols-outlined text-[22px] w-6 text-center text-[var(--accent-ink)]" aria-hidden="true">code</span>
                                <span>{t("exportMenu.copyHtml")}</span>
                            </button>
                        </>
                    )}
                </div>
            )}
        </div>
    );
}
