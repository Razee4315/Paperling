import { describe, it, expect } from "vitest";
import { isRelativeNoteHref, resolveRelativePath } from "./resolveRelativePath";

describe("resolveRelativePath", () => {
  it("resolves a sibling file", () => {
    expect(resolveRelativePath("/notes/a.md", "b.md")).toBe("/notes/b.md");
  });

  it("resolves into a subfolder", () => {
    expect(resolveRelativePath("/notes/a.md", "sub/b.md")).toBe("/notes/sub/b.md");
  });

  it("walks up with ..", () => {
    expect(resolveRelativePath("/notes/deep/a.md", "../b.md")).toBe("/notes/b.md");
    expect(resolveRelativePath("/notes/deep/a.md", "../../b.md")).toBe("/b.md");
  });

  it("keeps literal POSIX backslashes in the base path without splitting names (NAV-22)", () => {
    expect(resolveRelativePath("/notes/a\\b.md", "next.md")).toBe("/notes/next.md");
    expect(resolveRelativePath("/notes/a\\b/page.md", "next.md")).toBe("/notes/a\\b/next.md");
    expect(resolveRelativePath("/notes/a\\b/page.md", "../next.md")).toBe("/notes/next.md");
    expect(resolveRelativePath("/notes/maps\\/page.md", "next.md")).toBe("/notes/maps\\/next.md");
  });

  it("does not pop above the root", () => {
    expect(resolveRelativePath("/a.md", "../../../b.md")).toBe("/b.md");
  });

  it("keeps Windows backslash separators", () => {
    expect(resolveRelativePath("C:\\notes\\a.md", "sub\\b.md")).toBe("C:\\notes\\sub\\b.md");
    expect(resolveRelativePath("C:\\notes\\a.md", "b.md")).toBe("C:\\notes\\b.md");
    expect(resolveRelativePath("C:/notes\\sub/a.md", "../b.md")).toBe("C:\\notes\\b.md");
    expect(resolveRelativePath("\\\\server\\share/sub\\a.md", "../../b.md")).toBe("\\\\server\\share\\b.md");
  });

  it("drops a #fragment", () => {
    expect(resolveRelativePath("/notes/a.md", "b.md#section")).toBe("/notes/b.md");
  });

  it("drops URL metadata before decoding and routing a note", () => {
    const href = "sub/a%23b%3Fc.md?v=2#Installation%20notes";
    expect(isRelativeNoteHref(href)).toBe(true);
    expect(resolveRelativePath("/notes/index.md", href)).toBe("/notes/sub/a#b?c.md");
    expect(resolveRelativePath("C:\\notes\\index.md", "guide.md?x=folder/next.md")).toBe("C:\\notes\\guide.md");
    expect(resolveRelativePath("/notes/index.md", "guide.md#heading?x=1")).toBe("/notes/guide.md");
    expect(resolveRelativePath("/notes/index.md", "?page=other.md")).toBeNull();
    expect(isRelativeNoteHref("assets/logo.svg?x=fake.md#title")).toBe(false);
    expect(isRelativeNoteHref("%2Fetc/readme.md?v=1")).toBe(false);
  });

  it("decodes percent-encoded segments", () => {
    expect(resolveRelativePath("/notes/a.md", "my%20note.md")).toBe("/notes/my note.md");
  });

  it("ignores ./ and empty segments", () => {
    expect(resolveRelativePath("/notes/a.md", "./b.md")).toBe("/notes/b.md");
  });

  it("returns null for empty or NUL-bearing input", () => {
    expect(resolveRelativePath("/notes/a.md", "")).toBeNull();
    expect(resolveRelativePath("/notes/a.md", "#only-anchor")).toBeNull();
    expect(resolveRelativePath("/notes/a.md", "b\0.md")).toBeNull();
  });

  it("returns null without a base file", () => {
    expect(resolveRelativePath("", "b.md")).toBeNull();
  });

  it("never climbs past a Windows drive or network share root", () => {
    expect(resolveRelativePath("D:\\notes\\a.md", "../../../b.md")).toBe("D:\\b.md");
    expect(resolveRelativePath("\\\\server\\share\\a.md", "../b.md")).toBe("\\\\server\\share\\b.md");
    expect(resolveRelativePath("D:/a.md", "%2e%2e/b.md")).toBe("D:/b.md");
  });

  it("keeps the whole extended Windows drive and network share root (NAV-21)", () => {
    const unc = "\\\\?\\UNC\\server\\share\\deep\\file.md";
    expect(resolveRelativePath(unc, "../../../../other.md")).toBe("\\\\?\\UNC\\server\\share\\other.md");
    expect(resolveRelativePath("//?/unc/server/share/file.md", "%2E%2E/%2e%2e/b.md"))
      .toBe("//?/unc/server/share/b.md");
    expect(resolveRelativePath("\\\\?\\C:\\notes\\a.md", "../../../../other.md"))
      .toBe("\\\\?\\C:\\other.md");
    for (const invalid of ["//?/UNC/server/file.md", "//?/GLOBALROOT/device/a.md", "//./pipe/a.md", "//server/a.md"]) {
      expect(resolveRelativePath(invalid, "../b.md")).toBeNull();
    }
  });

  it("rejects absolute paths, encoded separators, schemes and control characters", () => {
    for (const href of ["/b.md", "C:\\b.md", "//host/b.md", "http://host/b.md", "%2Fb.md", "x%5Cb.md", "b%00.md"]) {
      expect(resolveRelativePath("/notes/a.md", href)).toBeNull();
      expect(isRelativeNoteHref(href)).toBe(false);
    }
  });

  it("routes all supported document types and keeps fragments separate", () => {
    for (const name of ["plain.txt#title", "a.mdown", "b.mdx", "a.htm", "a.mkd", "a.markdown", "c.text"]) {
      expect(isRelativeNoteHref(name)).toBe(true);
    }
    expect(isRelativeNoteHref("a.pdf#fake.md")).toBe(false);
  });
});
