import { describe, it, expect, beforeEach, vi } from "vitest";
import { collectBufferBackups, type TabState } from "./tabsModel";
import { loadBufferBackups, matchesBackupOriginal, saveBufferBackups, type BufferBackup } from "./bufferBackup";

const tab = (over: Partial<TabState> & { id: string }): TabState => ({
  filePath: null,
  fileName: "Untitled.md",
  content: "",
  originalContent: "",
  fileSize: 0,
  knownMtime: 0,
  ...over,
});

describe("collectBufferBackups (HOT-01)", () => {
  it("collects only dirty tabs, reading the active tab from live state", () => {
    const tabs: TabState[] = [
      tab({ id: "a", filePath: "C:/clean.md", fileName: "clean.md", content: "x", originalContent: "x" }),
      tab({ id: "b", filePath: "C:/bg.md", fileName: "bg.md", content: "bg draft", originalContent: "bg" }),
      tab({ id: "c", filePath: null, fileName: "Untitled-1.md", content: "old", originalContent: "old" }),
    ];
    const backups = collectBufferBackups(
      tabs,
      "c",
      { filePath: null, fileName: "Untitled-1.md", content: "live typing", originalContent: "old" },
      7,
    );
    expect(backups).toEqual([
      { filePath: "C:/bg.md", fileName: "bg.md", content: "bg draft", originalContent: "bg", cursorLine: undefined },
      { filePath: null, fileName: "Untitled-1.md", content: "live typing", originalContent: "old", cursorLine: 7 },
    ]);
  });
});

describe("bufferBackup store", () => {
  beforeEach(() => localStorage.clear());

  it("round-trips through localStorage", () => {
    const list: BufferBackup[] = [
      { filePath: null, fileName: "Untitled-1.md", content: "draft", originalContent: "", cursorLine: 3 },
    ];
    saveBufferBackups(list);
    expect(loadBufferBackups()).toEqual(list);
  });

  it("is empty-safe and drops corrupted entries", () => {
    expect(loadBufferBackups()).toEqual([]);
    localStorage.setItem("paperling.buffer-backup.v1", "{not json");
    expect(loadBufferBackups()).toEqual([]);
  });

  it("clears the store when the backup list becomes empty", () => {
    saveBufferBackups([{ filePath: null, fileName: "u.md", content: "x", originalContent: "" }]);
    saveBufferBackups([]);
    expect(loadBufferBackups()).toEqual([]);
  });

  it("backs up a single long manuscript (HOT-09)", () => {
    const long = "x".repeat(2_500_000);
    saveBufferBackups([{ filePath: "C:/book.md", fileName: "book.md", content: long, originalContent: "" }]);
    expect(loadBufferBackups()[0]?.content.length).toBe(long.length);
  });

  it("skips oversized buffers instead of truncating them", () => {
    const big = "x".repeat(3_000_001);
    saveBufferBackups([
      { filePath: null, fileName: "big.md", content: big, originalContent: "" },
      { filePath: null, fileName: "ok.md", content: "small", originalContent: "" },
    ]);
    const loaded = loadBufferBackups();
    expect(loaded.map((b) => b.fileName)).toEqual(["ok.md"]);
  });

  it("compacts saved-path backups to a fingerprint while preserving legacy originalContent compatibility", () => {
    const original = "original baseline ".repeat(500);
    saveBufferBackups([
      { filePath: "C:/note.md", fileName: "note.md", content: "edited text", originalContent: original, cursorLine: 12 },
    ]);
    const raw = localStorage.getItem("paperling.buffer-backup.v1")!;
    expect(raw).not.toContain("original baseline");
    const [compact] = loadBufferBackups();
    expect(compact.originalContent).toBeUndefined();
    expect(compact.originalLength).toBe(original.length);
    expect(typeof compact.originalHash).toBe("string");
    expect(matchesBackupOriginal(compact, original)).toBe(true);
    expect(matchesBackupOriginal(compact, `${original}!`)).toBe(false);
    expect(matchesBackupOriginal(compact, `${original.slice(0, -1)}X`)).toBe(false);

    // Legacy backups carrying full originalContent still work seamlessly.
    const legacy: BufferBackup = { filePath: "C:/note.md", fileName: "note.md", content: "edited", originalContent: "base" };
    expect(matchesBackupOriginal(legacy, "base")).toBe(true);
    expect(matchesBackupOriginal(legacy, "changed")).toBe(false);
  });
});

describe("saveBufferBackups quota handling (HOT-05)", () => {
  beforeEach(() => localStorage.clear());

  it("drops the stale snapshot and keeps what fits when storage is full", () => {
    const small: BufferBackup = { filePath: null, fileName: "a.md", content: "small", originalContent: "" };
    const big: BufferBackup = { filePath: null, fileName: "b.md", content: "x".repeat(5000), originalContent: "" };
    saveBufferBackups([{ ...small, content: "OLD stale text" }]);
    const real = Storage.prototype.setItem;
    // Simulate a quota: anything over 1000 chars throws.
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (v.length > 1000) throw new DOMException("full", "QuotaExceededError");
      real.call(this, k, v);
    });
    saveBufferBackups([big, small]);
    spy.mockRestore();
    expect(loadBufferBackups().map((b) => b.content)).toEqual(["small"]);
  });

  it("enforces the total backup char budget while preserving smaller drafts first", () => {
    const chunk = "a".repeat(950_000);
    const tiny: BufferBackup = { filePath: null, fileName: "tiny.md", content: "important small draft", originalContent: "" };
    saveBufferBackups([
      { filePath: "C:/1.md", fileName: "1.md", content: chunk, originalContent: "" },
      { filePath: "C:/2.md", fileName: "2.md", content: chunk, originalContent: "" },
      { filePath: "C:/3.md", fileName: "3.md", content: chunk, originalContent: "" },
      { filePath: "C:/4.md", fileName: "4.md", content: chunk, originalContent: "" },
      tiny,
    ]);
    const loaded = loadBufferBackups();
    expect(loaded.some((b) => b.fileName === "tiny.md")).toBe(true);
    expect(loaded.length).toBeLessThan(5);
  });
});

it("keeps an unanswered conflict open across restarts (EXT-23)", () => {
  // After the restart the other program's text is the baseline, so only the mark tells.
  saveBufferBackups([{ filePath: "C:/a.md", fileName: "a.md", content: "mine", originalContent: "theirs", conflict: true }]);
  expect(matchesBackupOriginal(loadBufferBackups()[0], "theirs")).toBe(false);
  saveBufferBackups([{ filePath: "C:/a.md", fileName: "a.md", content: "mine", originalContent: "theirs" }]);
  expect(matchesBackupOriginal(loadBufferBackups()[0], "theirs")).toBe(true);
});
