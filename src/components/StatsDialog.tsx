import { CloseIcon } from "./CloseIcon";
import { useMemo, useRef } from "react";
import { computeStats } from "../utils/documentStats";
import { Modal } from "./Modal";
import iconClock from "../assets/mascot/icon-clock.png";
import { formatNumber, useI18n } from "../i18n";

interface StatsDialogProps {
    isOpen: boolean;
    content: string;
    onClose: () => void;
}

const formatReadingTime = (min: number, t: ReturnType<typeof useI18n>["t"]): string => {
    if (min < 1) return t("stats.readingTimeLessThanMin");
    const rounded = Math.round(min);
    if (rounded < 60) return t("stats.readingTimeMin", { min: rounded });
    const hours = Math.floor(rounded / 60);
    const rem = rounded % 60;
    return rem === 0 ? t("stats.readingTimeHours", { hours }) : t("stats.readingTimeHoursMin", { hours, min: rem });
};

export function StatsDialog({ isOpen, content, onClose }: StatsDialogProps) {
    const { t } = useI18n();
    const closeButtonRef = useRef<HTMLButtonElement>(null);

    const stats = useMemo(() => (isOpen ? computeStats(content) : null), [isOpen, content]);

    if (!isOpen || !stats) return null;

    const rows: Array<[string, string]> = [
        [t("stats.words"), formatNumber(stats.words)],
        [t("stats.characters"), formatNumber(stats.chars)],
        [t("stats.charactersNoSpaces"), formatNumber(stats.charsNoSpaces)],
        [t("stats.sentences"), formatNumber(stats.sentences)],
        [t("stats.paragraphs"), formatNumber(stats.paragraphs)],
        [t("stats.lines"), formatNumber(stats.lines)],
        [t("stats.headings"), formatNumber(stats.headings)],
        [t("stats.links"), formatNumber(stats.links)],
        [t("stats.images"), formatNumber(stats.images)],
        [t("stats.codeBlocks"), formatNumber(stats.codeBlocks)],
        [t("stats.readingTime"), formatReadingTime(stats.readingTimeMin, t)],
    ];

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            labelledBy="stats-title"
            describedBy="stats-footnote"
            initialFocusRef={closeButtonRef}
            panelClassName="w-[420px] max-w-[92vw] overscroll-contain"
        >
            <div className="stats-heading sticky top-0 bg-[var(--bg-primary)] flex items-center justify-between px-5 py-3 border-b border-[var(--border)]">
                <div className="flex min-w-0 items-center gap-3">
                    <img src={iconClock} alt="" aria-hidden="true" draggable={false} className="w-8 h-8 shrink-0 object-contain select-none" />
                    <h2 id="stats-title" className="text-base font-semibold text-[var(--text-primary)]">{t("stats.title")}</h2>
                </div>
                <button
                    ref={closeButtonRef}
                    type="button"
                    onClick={onClose}
                    aria-label={t("stats.close")}
                    className="panel-close shrink-0 w-7 h-7 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:h-11 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center transition-colors"
                >
                    <CloseIcon />
                </button>
            </div>
            <dl className="stats-counts px-5 py-4 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                {rows.map(([label, value]) => (
                    <div key={label} className="contents">
                        <dt className="text-[var(--text-secondary)]">{label}</dt>
                        <dd className="text-right font-mono text-[var(--text-primary)] tabular-nums">{value}</dd>
                    </div>
                ))}
            </dl>
            <footer id="stats-footnote" className="px-5 py-2 text-[11px] text-[var(--text-muted)] border-t border-[var(--border-subtle)] bg-[var(--bg-secondary)]">
                {t("stats.footnote")}
            </footer>
        </Modal>
    );
}
