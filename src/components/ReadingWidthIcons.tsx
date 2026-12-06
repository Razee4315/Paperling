type IconProps = { className?: string };

function ColumnIcon({ className, lines, guides }: IconProps & { lines: string; guides?: string }) {
    return (
        <svg className={className} width="16" height="16" viewBox="0 0 16 16"
            aria-hidden="true" focusable="false" fill="none" stroke="currentColor">
            <rect x="0.5" y="1.5" width="15" height="13" rx="2" opacity="0.35" />
            <path d={lines} />
            {guides && <path d={guides} />}
        </svg>
    );
}

export function ReadingWidthDefaultIcon({ className }: IconProps) {
    return <ColumnIcon className={className} lines="M5 5.5h6 M5 8.5h6 M5 11.5h4" />;
}

export function ReadingWidthFullIcon({ className }: IconProps) {
    return <ColumnIcon className={className} lines="M2 5.5h12 M2 8.5h12 M2 11.5h8" />;
}

export function ReadingWidthCustomIcon({ className }: IconProps) {
    return <ColumnIcon className={className} lines="M6 6.5h4 M6 9.5h3"
        guides="M3.5 4v8 M12.5 4v8 M2 8.5h2 M12 8.5h2" />;
}

type DiagramProps = {
    mode: "default" | "full" | "custom";
    customPx: number;
    minPx?: number;
    maxPx?: number;
    className?: string;
};

export function ReadingWidthDiagram({ mode, customPx, minPx = 480, maxPx = 1600, className }: DiagramProps) {
    // Model one viewport so a custom width of 800px matches the default column.
    const viewportPx = Number.isFinite(maxPx) && maxPx > 0 ? maxPx : 1600;
    const requestedPx = Number.isFinite(customPx) ? customPx : 800;
    const columnPx = mode === "custom" ? Math.max(Number.isFinite(minPx) ? minPx : 480, requestedPx) : 800;
    const percent = mode === "full" ? 100 : Math.max(30, Math.min(100, 100 * columnPx / viewportPx));
    const margin = (100 - percent) / 2;

    return (
        <svg className={className} width="100%" height="48" aria-hidden="true" focusable="false"
            style={{ display: "block", boxSizing: "border-box", border: "1px solid var(--border)",
                borderRadius: 5, background: "var(--bg-secondary)" }}>
            <svg x={`${margin}%`} width={`${percent}%`} height="100%">
                <rect y="5" width="100%" height="36" fill="var(--surface-hover, var(--bg-hover))" />
                <g stroke="var(--accent)" opacity={mode === "custom" ? 0.8 : 0.35}>
                    <path d="M0.5 3v40 M0 3.5h4 M0 42.5h4" />
                    <svg x="100%" overflow="visible">
                        <path d="M-0.5 3v40 M0 3.5h-4 M0 42.5h-4" />
                    </svg>
                </g>
                <rect x="6%" y="10" width="35%" height="3" rx="1" fill="var(--accent)" />
                <g fill="var(--text-muted)">
                    <rect x="6%" y="19" width="86%" height="2" rx="1" />
                    <rect x="6%" y="25" width="79%" height="2" rx="1" />
                    <rect x="6%" y="31" width="54%" height="2" rx="1" />
                </g>
            </svg>
        </svg>
    );
}
