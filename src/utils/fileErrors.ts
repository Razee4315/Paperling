import { t } from "../i18n";
import { errMessage } from "./errors";

/**
 * Turns a failed open or save into a sentence a person can act on. ERR-01.
 *
 * The Rust commands report the operating system's own words ("Failed to write
 * file: Access is denied. (os error 5)"), which reached the user as they were:
 * English in every language, and silent about what to do. The number in
 * "(os error N)" is the stable part, so that is what is read here.
 */
export type FileErrorKind =
    | "missing"
    | "denied"
    | "readOnly"
    | "inUse"
    | "diskFull"
    | "tooLarge"
    | "notText"
    | "unreachable"
    | "unknown";

const onWindows = (): boolean => typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

// The same number means different things per system: 5 is "access denied" on
// Windows and "input/output error" elsewhere, 32 "in use" and "broken pipe".
const WINDOWS_CODES: Record<number, FileErrorKind> = {
    2: "missing", 3: "missing",
    5: "denied", 1224: "denied",
    19: "readOnly", // the disk itself is write-protected
    32: "inUse", 33: "inUse",
    39: "diskFull", 112: "diskFull",
    15: "unreachable", 21: "unreachable", 53: "unreachable", 55: "unreachable", 59: "unreachable",
    64: "unreachable", 65: "unreachable", 67: "unreachable", 121: "unreachable", 1167: "unreachable",
    1231: "unreachable", 1232: "unreachable",
};
const UNIX_CODES: Record<number, FileErrorKind> = {
    2: "missing", 20: "missing",
    1: "denied", 13: "denied",
    16: "inUse", 26: "inUse",
    28: "diskFull", 69: "diskFull", 122: "diskFull",
    30: "readOnly",
    5: "unreachable", 6: "unreachable", 19: "unreachable", 107: "unreachable", 116: "unreachable",
};

export function fileErrorKind(message: string, windows = onWindows()): FileErrorKind {
    if (/^File not found\b/i.test(message)) return "missing";
    if (/^File too large\b/i.test(message)) return "tooLarge";
    if (/\bread-only\b/i.test(message)) return "readOnly";
    if (/binary file/i.test(message)) return "notText";
    const code = /\(os error (\d+)\)/.exec(message);
    return (code && (windows ? WINDOWS_CODES : UNIX_CODES)[Number(code[1])]) || "unknown";
}

/** A refusal already written for people, in the UI's language: shown as it is.
 *  The class says so, not the wording, which differs per language. ENC-04. */
export class ReadyMadeError extends Error {
    constructor(message: string, readonly needsUser = false) {
        super(message);
    }
}

/** Legacy Android errors could include a provider URI after this prefix. */
const NATIVE_COPY_BACK = /^Could not save back /;

/** ANDR-15. A provider is free to send arbitrary text in an exception.
 * Only a known status or app-generated recovery filename reaches the UI.
 * Older bridges may send the English size and read-only refusals. */
export function describeDeviceError(error: unknown, action: "open" | "sync" | "downloads"): string {
    const code = typeof error === "string" ? error : "";
    if (code === "file-too-large" || code === "File too large (maximum is 50 MB)") return t("fileError.deviceTooLarge");
    if (action === "open") return t("toast.deviceFileOpenError");
    if (code === "source-unverified") return t("fileError.unverified");
    if (action === "downloads") return t(code === "write-timeout" ? "fileError.downloadsTimeout" : "fileError.downloadsFailed");
    switch (code) {
        case "source-changed": return t("fileError.sourceChanged");
        case "source-unavailable": return t("fileError.writeBackUnavailable");
        case "write-timeout": return t("fileError.writeBackTimeout");
        case "source-read-only":
        case "This file was opened read-only":
        case "Read-only document": return t("fileError.sourceReadOnly");
    }
    const recovered = /^source-recovered:(Recovered-[a-z0-9-]{1,64}\.(?:md|markdown|mdown|mdx|mkd|txt|text|html|htm))$/i.exec(code);
    return recovered ? t("fileError.recovered", { name: recovered[1] }) : t("fileError.writeBackFailed");
}

/** Only the user can settle these, so trying again by itself is pointless, and
 *  "Paperling keeps trying" under "it is read-only" was a false promise. The next
 *  edit tries once more anyway. */
export const needsTheUser = (error: unknown): boolean =>
    // Never reinterpret translated copy or a quoted filename as an OS error.
    error instanceof ReadyMadeError ? error.needsUser : ["readOnly", "tooLarge"].includes(fileErrorKind(errMessage(error)));

const baseName = (path: string): string => path.replace(/\\/g, "/").split("/").pop() || path;

/** The sentence for a file that would not open or save. `path` may be a bare name. */
export function describeFileError(error: unknown, path: string, action: "open" | "save"): string {
    const message = errMessage(error);
    if (error instanceof ReadyMadeError) return message;
    if (NATIVE_COPY_BACK.test(message)) return t("fileError.writeBackFailed");
    const name = baseName(path);
    const kind = fileErrorKind(message);
    if (action === "open") {
        switch (kind) {
            case "missing": return t("fileError.openMissing", { name });
            case "denied": return t("fileError.openDenied", { name });
            case "inUse": return t("fileError.openInUse", { name });
            case "unreachable": return t("fileError.openUnreachable", { name });
            case "tooLarge": return t("fileError.openTooLarge", { name });
            case "notText": return t("fileError.openNotText", { name });
        }
    } else {
        if (/^File already exists\b/i.test(message)) return t("explorer.nameTaken", { name });
        switch (kind) {
            case "missing":
            case "unreachable": return t("fileError.saveMissing", { name });
            // Windows answers "access denied" for both a protected file and one
            // that another program holds open, so the advice covers both.
            case "denied":
            case "inUse": return t("fileError.saveDenied", { name });
            case "readOnly": return t("fileError.saveReadOnly", { name });
            case "diskFull": return t("fileError.saveDiskFull", { name });
            case "tooLarge": return t("fileError.saveTooLarge", { name });
        }
    }
    const reason = message.replace(/^Failed to (read|write) file: /, "").replace(/\s*\(os error \d+\)$/, "").trim();
    // Another sentence may follow (autosave's "keeps trying").
    const detail = reason && !/[.!?。！？]$/.test(reason) ? `${reason}.` : reason;
    if (!detail) return t(action === "open" ? "toast.failedToOpenFile" : "toast.failedToSaveFile");
    return t(action === "open" ? "fileError.openFailed" : "fileError.saveFailed", { name, message: detail });
}

/** The same for an export, whose file name only the save dialog knew. Writing
 *  over a PDF that is still open in a reader is the usual cause, and "Failed to
 *  export PDF" did not say so. EXPORT-08. */
export function describeExportError(error: unknown, format: string): string {
    const message = errMessage(error);
    if (error instanceof ReadyMadeError) return message;
    if (/^File (changed|already exists):/i.test(message)) return t("toast.exportDestinationChanged", { format });
    // WebView2 gives no reason when it can't write the PDF.
    if (/WebView2 reported the PDF export failed/.test(message)) return t("toast.exportBlocked", { format });
    switch (fileErrorKind(message)) {
        case "denied":
        case "inUse":
        case "readOnly": return t("toast.exportBlocked", { format });
        case "diskFull": return t("toast.exportDiskFull", { format });
        default: return t("toast.exportFailed", { format });
    }
}
