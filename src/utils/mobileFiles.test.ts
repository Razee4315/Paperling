import { describe, it, expect } from "vitest";
import { normalizeMarkdownFileName, joinNotesPath } from "./mobileFiles";

describe("normalizeMarkdownFileName", () => {
    it("keeps openable extensions and adds .md for a plain name", () => {
        expect(normalizeMarkdownFileName("My Note")).toBe("My Note.md");
        expect(normalizeMarkdownFileName("My Note.md")).toBe("My Note.md");
        for (const ext of ["markdown", "mdown", "mkd", "mdx", "txt", "text", "htm", "html"]) {
            expect(normalizeMarkdownFileName(`note.${ext}`)).toBe(`note.${ext}`);
        }
        expect(normalizeMarkdownFileName("UPPER.MD")).toBe("UPPER.MD");
    });

    it("strips filesystem-illegal characters", () => {
        expect(normalizeMarkdownFileName('a/b:c*d?"e<f>g|h')).toBe("a-b-c-d-e-f-g-h.md");
        expect(normalizeMarkdownFileName("back\\slash")).toBe("back-slash.md");
        expect(normalizeMarkdownFileName("null\u0000byte")).toBe("null-byte.md");
    });

    it("trims whitespace and leading dots", () => {
        expect(normalizeMarkdownFileName("  spaced  ")).toBe("spaced.md");
        expect(normalizeMarkdownFileName("..hidden")).toBe("hidden.md");
        expect(normalizeMarkdownFileName("- .note.md . -")).toBe("note.md");
        expect(normalizeMarkdownFileName(" . - . ")).toBe("Untitled.md");
    });

    it("falls back to Untitled.md for unusable input", () => {
        expect(normalizeMarkdownFileName("")).toBe("Untitled.md");
        expect(normalizeMarkdownFileName("   ")).toBe("Untitled.md");
        expect(normalizeMarkdownFileName("..")).toBe("Untitled.md");
        expect(normalizeMarkdownFileName("*/:?")).toBe("Untitled.md");
    });

    it("keeps interior dots as part of the name", () => {
        expect(normalizeMarkdownFileName("2026.09.notes")).toBe("2026.09.notes.md");
    });
});

describe("joinNotesPath", () => {
    it("joins the notes dir with a normalized name", () => {
        expect(joinNotesPath("/data/data/app/files/notes", "Hello")).toBe("/data/data/app/files/notes/Hello.md");
    });

    it("keeps POSIX separators and treats a backslash as part of a POSIX folder name", () => {
        expect(joinNotesPath("/notes/", "Hello")).toBe("/notes/Hello.md");
        expect(joinNotesPath("/notes/drafts\\", "Hello")).toBe("/notes/drafts\\/Hello.md");
    });

    it("keeps the Windows Notes path intact for Copy path with or without a trailing separator", () => {
        expect(joinNotesPath("C:\\Notes", "Phone draft")).toBe("C:\\Notes\\Phone draft.md");
        expect(joinNotesPath("C:\\Notes\\", "Phone draft")).toBe("C:\\Notes\\Phone draft.md");
    });

    it("returns null without a directory (caller should keep the dialog closed)", () => {
        expect(joinNotesPath("", "Hello")).toBeNull();
        expect(joinNotesPath("   ", "Hello")).toBeNull();
    });

    it("never lets the name escape the directory", () => {
        const path = joinNotesPath("/notes", "../evil");
        // The traversal attempt is neutralized into an innocuous name inside
        // the notes dir (".." is stripped with any other leading dots).
        expect(path).toBe("/notes/evil.md");
        expect(path!.startsWith("/notes/")).toBe(true);
    });
});
