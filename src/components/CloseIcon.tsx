/** A symmetric mark stays centered independently of font ascent and hinting.
 * The parent button owns its accessible name and full hit target. */
export function CloseIcon({ size = 18, className }: { size?: number; className?: string }) {
    return (
        <svg aria-hidden="true" focusable="false" width={size} height={size}
            viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
            strokeLinecap="round" className={className} style={{ display: "block", flex: "none", pointerEvents: "none" }}>
            <path d="M3.5 3.5l9 9m0-9-9 9" />
        </svg>
    );
}
