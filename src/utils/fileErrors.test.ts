import { describe, expect, it } from "vitest";
import { describeExportError, describeFileError, fileErrorKind, needsTheUser, ReadyMadeError } from "./fileErrors";

describe("fileErrorKind (ERR-01)", () => {
    it("reads the operating system's number, which differs per system", () => {
        expect(fileErrorKind("Failed to write file: Access is denied. (os error 5)", true)).toBe("denied");
        expect(fileErrorKind("Failed to read file: Input/output error (os error 5)", false)).toBe("unreachable");
        expect(fileErrorKind("Failed to write file: ... (os error 32)", true)).toBe("inUse");
        expect(fileErrorKind("Failed to write file: ... (os error 112)", true)).toBe("diskFull");
        expect(fileErrorKind("Failed to write file: No space left on device (os error 28)", false)).toBe("diskFull");
        expect(fileErrorKind("Failed to write file: Permission denied (os error 13)", false)).toBe("denied");
    });

    it("knows the app's own refusals", () => {
        expect(fileErrorKind("File not found: C:\\a.md", true)).toBe("missing");
        expect(fileErrorKind("File too large: File is 60 MB; maximum is 50 MB", true)).toBe("tooLarge");
        expect(fileErrorKind("Failed to read file: it looks like a binary file, not text", true)).toBe("notText");
        expect(fileErrorKind("Failed to write file: the file is read-only", true)).toBe("readOnly");
    });
});

describe("describeFileError (ERR-01)", () => {
    it("names the file, not its path, and says what to do next", () => {
        const text = describeFileError("File not found: C:\\Notes\\Plan.md", "C:\\Notes\\Plan.md", "open");
        expect(text).toContain("\"Plan.md\"");
        expect(text).not.toContain("C:\\Notes");
        expect(describeFileError("Failed to write file: the file is read-only", "/n/a.md", "save")).toMatch(/Save As/);
    });

    it("keeps the reason of an error it does not know, without the jargon around it", () => {
        expect(describeFileError("Failed to read file: Something odd (os error 9999)", "a.md", "open"))
            .toBe("Couldn't open \"a.md\": Something odd.");
        expect(describeFileError(undefined, "a.md", "save")).toBe("Failed to save file");
    });

    it("leaves sentences alone that were already written for people", () => {
        // Any language: the class marks it, not the words.
        const message = "Nicht gespeichert: \"a.md\" ist als Windows-1252 gespeichert";
        expect(describeFileError(new ReadyMadeError(message, true), "a.md", "save")).toBe(message);
        expect(needsTheUser(new ReadyMadeError(message, true))).toBe(true);
        // A copy back that failed is shown as it is, and may still be retried.
        expect(describeFileError(new ReadyMadeError(message), "a.md", "save")).toBe(message);
        expect(needsTheUser(new ReadyMadeError(message))).toBe(false);
        const native = "Could not save back to the original file";
        expect(describeFileError(native, "a.md", "save")).toBe(native);
        expect(needsTheUser("Failed to write file: the file is read-only")).toBe(true);
        expect(needsTheUser("Failed to write file: busy")).toBe(false);
    });

    it("explains an export over a file that is open elsewhere", () => {
        expect(describeExportError("Failed to write file: the file is read-only", "PDF")).toMatch(/open in another program/);
        expect(describeExportError(new Error("boom"), "PDF")).toBe("Failed to export PDF");
    });
});
