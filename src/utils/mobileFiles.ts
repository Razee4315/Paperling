import { IS_MOBILE, initPlatformClass, isTauri } from "./platform";
import { isDocumentPath } from "./documentPaths";
import { joinPath } from "./saveName";

/**
 * Pure helpers behind the mobile save-as flow. On the phone there is no OS
 * save panel that yields a std::fs-readable path (SAF returns URI-form
 * identifiers), so saving means: ask for a NAME, write into the app-private
 * notes directory. These functions normalize that name and build the target
 * path so the flow is unit-testable without a device.
 */

/** Characters Android forbids in file names (the FAT-family blacklist). */
const ILLEGAL_FILENAME = /[\\/:*?"<>|\u0000-\u001f]/g;

/**
 * Turn free user input into a safe markdown file name.
 * - strips illegal characters (replaced with `-`, runs collapsed)
 * - trims whitespace, leading/trailing dots and dashes (Windows-style
 *   trailing-dot hazards, and a name of only dots is not a file)
 * - adds `.md` unless the name has a supported document extension
 * - falls back to `Untitled.md` when nothing usable remains
 */
export function normalizeMarkdownFileName(raw: string): string {
    const cleaned = raw
        .replace(ILLEGAL_FILENAME, "-")
        .replace(/-+/g, "-")
        // Trim a mixed run together. Removing just the dash from "- .note"
        // used to leave a hidden note the Files panel couldn't display.
        .replace(/^[.\s-]+/, "")
        .replace(/[.\s-]+$/, "");
    if (!cleaned) return "Untitled.md";
    // Keep all supported extensions in sync with the open and drop flows.
    return isDocumentPath(cleaned) ? cleaned : `${cleaned}.md`;
}

/**
 * Join a notes directory and a normalized file name into the save target.
 * MOB-08. Copy path uses the exact save target retained by the tab. Keep
 * the directory's separator even when storage accepts mixed separators.
 */
export function joinNotesPath(notesDir: string, fileName: string): string | null {
    const name = normalizeMarkdownFileName(fileName);
    const dir = (notesDir || "").trim();
    if (!dir) return null;
    return joinPath(dir, name);
}

/** Whether this session should offer the mobile save-as modal instead of the OS dialog. */
export function useMobileSaveFlow(): boolean {
    return isTauri() && IS_MOBILE;
}

// Re-exported so tests and App.tsx share one import site.
export { IS_MOBILE, initPlatformClass, isTauri };
