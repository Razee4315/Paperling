/** Match the shape of the native window action at small sizes. Restore
 * shows two overlapping windows without depending on an extra font glyph. */
export function WindowSizeIcon({ fullscreen, maximized }: { fullscreen: boolean; maximized: boolean }) {
    if (fullscreen) return <span className="material-symbols-outlined text-[16px]" aria-hidden="true">fullscreen_exit</span>;
    return (
        <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16"
            stroke="currentColor" fill="none" strokeLinejoin="round">
            {maximized ? <>
                <path d="M5.5 5.5v-3h8v8h-3" />
                <rect x="2.5" y="5.5" width="8" height="8" />
            </> : <rect x="3.5" y="3.5" width="9" height="9" />}
        </svg>
    );
}
