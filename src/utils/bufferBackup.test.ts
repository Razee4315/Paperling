import { describe, it, expect, beforeEach, vi } from "vitest";
import { collectBufferBackups, type TabState } from "./tabsModel";
import { adoptBufferBackup, clearBufferBackups, loadBufferBackups, matchesBackupOriginal, saveBufferBackups, separatePendingBackup, type BufferBackup } from "./bufferBackup";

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

  it("protects every unseen draft after a failed startup read, even on exit", () => {
    const prior = [
      { filePath: "a.md", fileName: "a.md", content: "old A", originalContent: "" },
      { filePath: null, fileName: "b.md", content: "old B", originalContent: "" },
    ];
    expect(saveBufferBackups(prior)).toBe(true);
    const notify = vi.fn();
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("offline"); });
    try {
      expect(loadBufferBackups(notify)).toEqual([]);
      expect(notify).toHaveBeenCalledOnce();
      expect(saveBufferBackups([])).toBe(false);
    } finally { read.mockRestore(); }
    const fresh = { ...prior[0], content: "new" };
    expect(saveBufferBackups([], { pendingCount: 0 })).toBe(true);
    expect(saveBufferBackups([fresh], { liveIds: ["new"] })).toBe(true);
    expect(saveBufferBackups([fresh], { liveIds: ["new"] })).toBe(true);
    const restored = loadBufferBackups();
    expect(restored.map(({ content }) => content)).toEqual(["old A", "old B", "new"]);
    expect(restored.map(({ filePath }) => filePath)).toEqual([null, null, "a.md"]);
    expect(saveBufferBackups([])).toBe(true);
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

  it("retains the last recoverable draft when even the new smallest draft exceeds quota", () => {
    const draft = { filePath: "/book.md", fileName: "book.md", content: "last copy", originalContent: "disk" };
    expect(saveBufferBackups([draft])).toBe(true);
    const real = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (v.length > 1000) throw new DOMException("full", "QuotaExceededError");
      real.call(this, k, v);
    });
    try {
      expect(saveBufferBackups([{ ...draft, content: "new ".repeat(900) }])).toBe(false);
      expect(loadBufferBackups()[0]).toMatchObject({ content: "last copy", conflict: true });
      expect(saveBufferBackups([])).toBe(true);
      expect(loadBufferBackups()).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  it("enforces the total backup char budget while preserving smaller drafts first", () => {
    const chunk = "a".repeat(950_000);
    const tiny: BufferBackup = { filePath: null, fileName: "tiny.md", content: "important small draft", originalContent: "" };
    expect(saveBufferBackups([
      { filePath: "C:/1.md", fileName: "1.md", content: chunk, originalContent: "" },
      { filePath: "C:/2.md", fileName: "2.md", content: chunk, originalContent: "" },
      { filePath: "C:/3.md", fileName: "3.md", content: chunk, originalContent: "" },
      { filePath: "C:/4.md", fileName: "4.md", content: chunk, originalContent: "" },
      tiny,
    ])).toBe(false);
    const loaded = loadBufferBackups();
    expect(loaded.find((b) => b.fileName === tiny.fileName)?.content).toBe(tiny.content);
    // Three full manuscripts and the small draft fit the 3M character budget.
    const large = loaded.filter((b) => b.fileName !== tiny.fileName);
    expect(loaded.length).toBe(4);
    expect(new Set(large.map((b) => b.filePath)).size).toBe(3);
    for (const draft of large) expect(draft.content === chunk, draft.fileName).toBe(true);
  });
});

describe("protecting existing recovery copies under pressure (HOT-11/12)", () => {
  const key = "paperling.buffer-backup.v1";
  const old = { filePath: "/old.md", fileName: "old.md", content: "my first draft", originalContent: "disk" };
  const small = { filePath: null, fileName: "new.md", content: "new work", originalContent: "" };
  beforeEach(() => { localStorage.clear(); clearBufferBackups(); });

  function limitStorage(limit: number) {
    const real = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === key && v.length > limit) throw new DOMException("full", "QuotaExceededError");
      real.call(this, k, v);
    });
  }

  it("never drops an unseen 2.9M draft to fit a new 200k note", () => {
    const unseen = { ...old, content: "B".repeat(2_900_000) };
    expect(saveBufferBackups([unseen])).toBe(true);
    const live = { ...small, content: "A".repeat(200_000) };
    expect(saveBufferBackups([...loadBufferBackups(), live], { pendingCount: 1, liveIds: ["A"] })).toBe(false);
    const stored = loadBufferBackups();
    expect(stored).toHaveLength(1);
    expect(stored[0].content).toBe(unseen.content);
    expect(matchesBackupOriginal(stored[0], "disk")).toBe(true);
  });

  it("keeps unread notes ahead of live drafts at the browser's smaller quota too", () => {
    expect(saveBufferBackups([old])).toBe(true);
    const previous = localStorage.getItem(key)!;
    const quota = limitStorage(previous.length);
    try {
      expect(saveBufferBackups([...loadBufferBackups(), small], { pendingCount: 1 })).toBe(false);
      expect(localStorage.getItem(key)).toBe(previous);
    } finally { quota.mockRestore(); }
  });

  it("does not confuse an unread untitled note with a restored tab containing identical text", () => {
    const untitled = { ...small, content: old.content };
    expect(saveBufferBackups([old, untitled])).toBe(true);
    adoptBufferBackup("A", old);
    const quota = limitStorage(500);
    try {
      const live = { ...old, content: "a".repeat(1000) };
      expect(saveBufferBackups([untitled, live], { pendingCount: 1, liveIds: ["A"] })).toBe(false);
      expect(loadBufferBackups()).toEqual([untitled, expect.objectContaining({
        filePath: null, fileName: old.fileName, content: old.content,
      })]);
    } finally { quota.mockRestore(); }
  });

  it.each([false, true])("can detach the last good copy with no room for a conflict marker (rename: %s)", (rename) => {
    const options = { liveIds: ["stable-A"] };
    expect(saveBufferBackups([old], options)).toBe(true);
    const previous = localStorage.getItem(key)!;
    expect(previous).not.toContain("stable-A");
    const quota = limitStorage(previous.length);
    try {
      const target = rename ? { filePath: "/next.md", fileName: "next.md" } : {};
      const current = { ...old, ...target, content: old.content + "!" };
      expect(saveBufferBackups([current], options)).toBe(false);
      const [detached] = loadBufferBackups();
      expect(detached).toMatchObject({ filePath: null, content: old.content, conflict: true });
      expect(matchesBackupOriginal(detached, "disk")).toBe(false);
      expect(localStorage.getItem(key)!.length).toBeLessThan(previous.length);
      // A second failed attempt still belongs to the renamed tab.
      expect(saveBufferBackups([current], options)).toBe(false);
      expect(loadBufferBackups()[0]).toEqual(detached);
      expect(saveBufferBackups([], options)).toBe(true);
      expect(loadBufferBackups()).toEqual([]);
    } finally { quota.mockRestore(); }
  });

  it("remembers a legacy restored tab renamed before the first backup timer, even when its edit was a deletion", () => {
    const previous = JSON.stringify([{ filePath: "/a", fileName: "a", content: "", originalContent: "x" }]);
    localStorage.setItem(key, previous);
    adoptBufferBackup("restored", loadBufferBackups()[0]);
    const quota = limitStorage(previous.length);
    try {
      expect(saveBufferBackups([old], { liveIds: ["restored"] })).toBe(false);
      const [detached] = loadBufferBackups();
      expect(detached.filePath).toBeNull();
      expect(detached.content).toBe("");
      expect(detached.content).not.toBe(detached.originalContent);
      expect(matchesBackupOriginal(detached, "x")).toBe(false);
    } finally { quota.mockRestore(); }
  });

  it("retains an older version alongside the other fresh notes, without reviving a closed tab", () => {
    expect(saveBufferBackups([old, small], { liveIds: ["A", "closed"] })).toBe(true);
    const quota = limitStorage(500);
    try {
      const oversized = { ...old, filePath: null, content: "x".repeat(800) };
      const current = { ...small, content: "recent" };
      expect(saveBufferBackups([current, oversized], { liveIds: ["fresh", "A"] })).toBe(false);
      expect(loadBufferBackups().map(({ filePath, content }) => [filePath, content]))
        .toEqual([[null, "recent"], [null, old.content]]);
    } finally { quota.mockRestore(); }
  });

  it("never associates a discarded draft with a different tab reusing its name", () => {
    expect(saveBufferBackups([small], { liveIds: ["old"] })).toBe(true);
    const quota = limitStorage(500);
    try {
      expect(saveBufferBackups([{ ...small, content: "x".repeat(800) }], { liveIds: ["new"] })).toBe(false);
      expect(loadBufferBackups()).toEqual([]);
    } finally { quota.mockRestore(); }
  });

  it("protects the correct copy after same-path drafts split and the first one is closed", () => {
    const b = { ...old, content: "the second draft" };
    expect(saveBufferBackups([old, b])).toBe(true);
    const [a, second] = loadBufferBackups();
    adoptBufferBackup("second", second);
    adoptBufferBackup("first", a);
    const quota = limitStorage(500);
    try {
      expect(saveBufferBackups([{ ...small, content: "x".repeat(800) }], { liveIds: ["second"] })).toBe(false);
      expect(loadBufferBackups()).toEqual([expect.objectContaining({ filePath: null, content: b.content })]);
    } finally { quota.mockRestore(); }
  });

  it("retains a pending draft's identity across an intermediate detached write", () => {
    expect(saveBufferBackups([small, old])).toBe(true);
    const pending = loadBufferBackups()[1];
    expect(saveBufferBackups([separatePendingBackup(pending)], { pendingCount: 1 })).toBe(true);
    adoptBufferBackup("second", pending);
    const quota = limitStorage(500);
    try {
      expect(saveBufferBackups([{ ...old, content: "x".repeat(800) }], { liveIds: ["second"] })).toBe(false);
      expect(loadBufferBackups()).toEqual([expect.objectContaining({ filePath: null, content: old.content })]);
    } finally { quota.mockRestore(); }
  });

  it("can retire a discarded deletion while a second deletion and manuscript fill the budget", () => {
    const book = { ...old, content: "a".repeat(3_000_000) };
    const deletion = { ...old, filePath: "/b", content: "" };
    const closed = { ...deletion, filePath: "/c", fileName: "c.md" };
    expect(saveBufferBackups([book, deletion, closed], { liveIds: ["A", "B", "C"] })).toBe(true);
    expect(saveBufferBackups([{ ...book, content: book.content + "!" }, deletion], { liveIds: ["A", "B"] })).toBe(false);
    const restored = loadBufferBackups();
    expect(restored).toHaveLength(2);
    expect(restored[0]).toMatchObject({ filePath: null, content: book.content });
    expect(restored[1].filePath).toBe("/b");
  });

  it("leaves the previous copy alone if storage cannot even be read", () => {
    expect(saveBufferBackups([old])).toBe(true);
    const quota = limitStorage(0);
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("offline"); });
    try {
      expect(saveBufferBackups([small])).toBe(false);
    } finally { read.mockRestore(); quota.mockRestore(); }
    expect(loadBufferBackups()[0].content).toBe(old.content);
  });
});

it("keeps an unanswered conflict open across restarts (EXT-23)", () => {
  // After the restart the other program's text is the baseline, so only the mark tells.
  saveBufferBackups([{ filePath: "C:/a.md", fileName: "a.md", content: "mine", originalContent: "theirs", conflict: true }]);
  expect(matchesBackupOriginal(loadBufferBackups()[0], "theirs")).toBe(false);
  saveBufferBackups([{ filePath: "C:/a.md", fileName: "a.md", content: "mine", originalContent: "theirs" }]);
  expect(matchesBackupOriginal(loadBufferBackups()[0], "theirs")).toBe(true);
});
