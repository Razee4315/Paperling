import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ask, open } from "@tauri-apps/plugin-dialog";

import { __resetBootForTests, useFileSession, type UseFileSessionOptions } from "./useFileSession";
import { getLastFile, getSession, setReopenSession } from "../utils/persistence";
import { loadBufferBackups, matchesBackupOriginal, saveBufferBackups } from "../utils/bufferBackup";
import { saveTextFile } from "../utils/fileIO";
import { fileHistory } from "../utils/fileHistory";
import { makeDownloadsSentinel } from "../utils/nativePicker";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn(), save: vi.fn() }));

afterEach(() => {
  try {
    cleanup();
  } finally {
    if (vi.isFakeTimers()) vi.useRealTimers();
  }
});

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

const files = new Map([
  ["C:/a.md", { path: "C:/a.md", name: "a.md", content: "alpha", size: 5, line_count: 1, modified: 10 }],
  ["C:/b.md", { path: "C:/b.md", name: "b.md", content: "bravo", size: 5, line_count: 1, modified: 20 }],
]);

function options(overrides: Partial<UseFileSessionOptions> = {}): UseFileSessionOptions {
  return {
    currentLine: 1,
    autoSaveEnabled: false,
    isReviewActive: false,
    clearReview: vi.fn(),
    setMode: vi.fn(),
    showToast: vi.fn(),
    restoreOnMount: false,
    ...overrides,
  };
}

describe("useFileSession", () => {
  beforeEach(() => {
    localStorage.clear();
    (invoke as Mock).mockReset().mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) return Promise.resolve(files.get(args.path));
      return Promise.resolve(30);
    });
  });

  it("opens a file into an active tab", async () => {
    const { result } = renderHook(() => useFileSession(options()));

    await act(() => result.current.loadFile("C:/a.md"));

    expect(result.current.filePath).toBe("C:/a.md");
    expect(result.current.fileName).toBe("a.md");
    expect(result.current.content).toBe("alpha");
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTabId).toBe(result.current.tabs[0].id);
  });

  it("unlocks Save As after a synchronous picker error", async () => {
    const picker = vi.fn().mockImplementationOnce(() => { throw new Error("offline"); }).mockResolvedValue(null);
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ promptSavePath: picker, showToast })));
    await act(() => result.current.loadFile("C:/a.md"));
    await act(() => result.current.handleSaveAs());
    expect(showToast).toHaveBeenCalledWith(expect.any(String), "error");
    await act(() => result.current.handleSaveAs());
    expect(picker).toHaveBeenCalledTimes(2);
    expect(result.current.filePath).toBe("C:/a.md");
  });

  it("preserves edits while switching between tabs", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    const firstId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/b.md"));
    const secondId = result.current.activeTabId!;

    act(() => result.current.setContent("edited bravo"));
    act(() => result.current.activateTab(firstId));
    expect(result.current.content).toBe("alpha");

    act(() => result.current.activateTab(secondId));
    expect(result.current.content).toBe("edited bravo");
    expect(result.current.isDirty).toBe(true);
  });

  it("can read the incoming snapshot during a switch and edit the live destination immediately afterward (NAV-12)", async () => {
    const restoreTabMode = vi.fn();
    const settings = options({ restoreTabMode });
    const { result } = renderHook(() => useFileSession(settings));
    const a = "C:/a.md", b = "C:/b.md";
    await act(() => result.current.loadFile(a));
    const aId = result.current.activeTabId!;
    await act(() => result.current.loadFile(b));
    const bId = result.current.activeTabId!;
    const owner = result.current.getOpenBufferOwner(b);
    expect(owner).toBeTypeOf("symbol");
    act(() => result.current.activateTab(aId));
    expect(result.current.getLiveNote()).toBe("alpha");

    // Probe the synchronous callback between selecting B and committing
    // its text. A disk Undo must not report a write to A as a success.
    restoreTabMode.mockClear().mockImplementationOnce(() => ({
      target: result.current.getOpenBuffer(b),
      owner: result.current.getOpenBufferOwner(b),
      accepted: result.current.setOpenBuffer(b, "too early"),
      live: result.current.getLiveNote(),
    }));
    await act(async () => {
      const shown = result.current.loadFile(b);
      expect(result.current.getLiveNote()).toBe("bravo");
      expect(result.current.getOpenBuffer(b)).toBe("bravo");
      expect(result.current.getOpenBufferOwner(b)).toBe(owner);
      expect(result.current.setOpenBuffer(b, "undo")).toBe(true);
      expect(await shown).toBe(true);
    });
    expect(restoreTabMode).toHaveBeenCalledExactlyOnceWith(bId);
    expect(restoreTabMode).toHaveReturnedWith({ target: "bravo", owner: null, accepted: false, live: "alpha" });
    expect(result.current.activeTabId).toBe(bId);
    expect(result.current.content).toBe("undo");
    expect(result.current.getOpenBuffer(a)).toBe("alpha");
  });

  it("keeps a draft identity through switches and saves, but retires it on close", async () => {
    const path = "C:/a.md";
    let saved = { ...files.get(path)!, revision: "initial" };
    (invoke as Mock).mockImplementation(async (command: string, args?: { path?: string; content?: string }) => {
      const file = args?.path === path ? saved : args?.path ? files.get(args.path) : undefined;
      if (command === "read_file") return file;
      if (command === "get_file_info") return { modified: file?.modified };
      if (command === "save_file" && args?.path === path && args.content !== undefined) {
        saved = { ...saved, content: args.content, modified: 30, revision: "written" };
        return { modified: saved.modified, revision: saved.revision, encoding: "utf-8" };
      }
      return null;
    });
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile(path));
    const id = result.current.activeTabId!;
    const owner = result.current.getOpenBufferOwner(path);
    expect(owner).toBeTypeOf("symbol");
    act(() => { expect(result.current.setOpenBuffer(path, "first edit")).toBe(true); });
    expect(result.current.content).toBe("first edit");
    await act(() => result.current.loadFile("C:/b.md"));
    expect(result.current.filePath).toBe("C:/b.md");
    expect(result.current.getOpenBuffer("c:\\A.md")).toBe("first edit");
    expect(result.current.getOpenBufferOwner("c:\\A.md")).toBe(owner);
    act(() => { expect(result.current.setOpenBuffer(path, "saved")).toBe(true); });
    expect(result.current.content).toBe("bravo");
    act(() => result.current.activateTab(id));
    expect(result.current.activeTabId).toBe(id);
    expect(result.current.content).toBe("saved");
    expect(result.current.isDirty).toBe(true);
    expect(result.current.getOpenBufferOwner(path)).toBe(owner);
    await act(() => result.current.handleSaveFile());
    expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({
      path, content: "saved", expectedRevision: "initial",
    }));
    expect(result.current.originalContent).toBe("saved");
    expect(result.current.isDirty).toBe(false);
    expect(result.current.getOpenBufferOwner(path)).toBe(owner);

    act(() => result.current.closeTab(id));
    expect(result.current.getOpenBufferOwner(path)).toBeNull();
    await act(() => result.current.loadFile(path));
    expect(result.current.activeTabId).not.toBe(id);
    expect(result.current.getOpenBuffer(path)).toBe("saved");
    expect(result.current.getOpenBufferOwner(path)).toBeTypeOf("symbol");
    expect(result.current.getOpenBufferOwner(path)).not.toBe(owner);
  });

  it.each(["rename", "save as"])("retires a draft identity even if a %s returns it to the same path", async (action) => {
    const path = "C:/a.md";
    const next = "C:/moved.md";
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile(path));
    const id = result.current.activeTabId!;
    const owner = result.current.getOpenBufferOwner(path);
    act(() => {
      if (action === "rename") {
        result.current.retargetPaths(path, next);
        result.current.retargetPaths(next, path);
      } else {
        result.current.markTabSaved(id, next, "alpha", 40);
        result.current.markTabSaved(id, path, "alpha", 50);
      }
    });
    expect(result.current.activeTabId).toBe(id);
    expect(result.current.getOpenBuffer(path)).toBe("alpha");
    expect(result.current.getOpenBufferOwner(path)).toBeTypeOf("symbol");
    expect(result.current.getOpenBufferOwner(path)).not.toBe(owner);
  });

  it("opening a file replaces an untouched empty Untitled tab (TABS-22)", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    act(() => result.current.handleNewFile());
    const untitledId = result.current.activeTabId;
    await act(() => result.current.loadFile("C:/a.md"));
    expect(result.current.tabs.map((t) => t.fileName)).toEqual(["a.md"]);
    // A fresh id, so the editor can't carry the blank buffer's history over.
    expect(result.current.activeTabId).not.toBe(untitledId);

    // A typed-in Untitled tab is kept.
    act(() => result.current.handleNewFile());
    act(() => result.current.setContent("draft"));
    await act(() => result.current.loadFile("C:/b.md"));
    expect(result.current.tabs.map((t) => t.fileName)).toEqual(["a.md", expect.stringMatching(/^Untitled/), "b.md"]);
  });

  it("a tab switch during Save stamps the saved tab, not the new one; onSaved replaces the toast (SAVE-06/07)", async () => {
    const onSaved = vi.fn();
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ onSaved, showToast })));
    await act(() => result.current.loadFile("C:/a.md"));
    const aId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/b.md"));
    const bId = result.current.activeTabId!;
    act(() => result.current.setContent("bravo edited"));
    act(() => result.current.activateTab(aId));
    act(() => result.current.setContent("alpha edited"));

    let signalStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    (invoke as Mock).mockImplementation(async (command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) return files.get(args.path);
      if (command === "get_file_info" && args?.path) return { modified: files.get(args.path)?.modified };
      if (command === "save_file") {
        signalStarted();
        await gate;
        return 40;
      }
      return 30;
    });
    let saving!: Promise<void>;
    await act(async () => {
      saving = result.current.handleSaveFile();
      // A refused save should fail the assertion without hanging on the gate.
      await Promise.race([started, saving]);
    });
    try {
      expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({ path: "C:/a.md", content: "alpha edited" }));
      expect(result.current.isDirty).toBe(true);
      expect(onSaved).not.toHaveBeenCalled();
      act(() => result.current.activateTab(bId));
    } finally {
      await act(async () => { release(); await saving; });
    }

    expect(result.current.filePath).toBe("C:/b.md");
    expect(result.current.content).toBe("bravo edited");
    expect(result.current.isDirty).toBe(true);
    expect(result.current.collectDirtyTabs()).toMatchObject([{ id: bId, filePath: "C:/b.md", content: "bravo edited" }]);
    act(() => result.current.activateTab(aId));
    expect(result.current.content).toBe("alpha edited");
    expect(result.current.isDirty).toBe(false);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(showToast).not.toHaveBeenCalledWith("File saved", "success");
  });

  it("closes a clean tab and activates its neighbour", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    const firstId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/b.md"));

    act(() => result.current.closeTab(result.current.activeTabId!));

    expect(result.current.tabs.map((tab) => tab.fileName)).toEqual(["a.md"]);
    expect(result.current.activeTabId).toBe(firstId);
    expect(result.current.filePath).toBe("C:/a.md");
  });

  it("keeps a dirty tab open and requests confirmation before closing", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    act(() => result.current.setContent("edited alpha"));

    act(() => result.current.closeTab(result.current.activeTabId!));

    await waitFor(() => expect(result.current.closeTabPrompt?.fileName).toBe("a.md"));
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.isDirty).toBe(true);
  });

  it("New File opens a second tab after typing in a fresh Untitled tab (TABS-17)", () => {
    const { result } = renderHook(() => useFileSession(options()));
    act(() => result.current.handleNewFile());
    act(() => result.current.setContent("my first note"));
    act(() => result.current.handleNewFile());
    expect(result.current.tabs).toHaveLength(2);
    expect(result.current.content).toBe("");
    act(() => result.current.activateTab(result.current.tabs[0].id));
    expect(result.current.content).toBe("my first note");
  });

  it("keeps a file's encoding through a rename (ENC-03)", async () => {
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) return Promise.resolve({ ...files.get(args.path), encoding: "utf-16le" });
      if (command === "get_file_info") return Promise.resolve({ modified: 10 });
      return Promise.resolve(30);
    });
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    act(() => result.current.setContent("edited"));

    act(() => {
      result.current.retargetPaths("C:/a.md", "C:/renamed.md");
    });
    await act(() => result.current.handleSaveFile());

    expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/renamed.md", content: "edited", encoding: "utf-16le" });
  });

  it("a background tab's autosave never asks about its encoding (ENC-04)", async () => {
    vi.useFakeTimers();
    (ask as Mock).mockReset();
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) return Promise.resolve({ ...files.get(args.path), encoding: "windows-1252" });
      if (command === "get_file_info" && args?.path) return Promise.resolve({ modified: files.get(args.path)?.modified });
      if (command === "save_file") return Promise.reject("Unrepresentable text: windows-1252 cannot store U+4E2D");
      return Promise.resolve(30);
    });
    const settings = options({ autoSaveEnabled: true });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/a.md"));
    act(() => result.current.setContent("中"));
    await act(() => result.current.loadFile("C:/b.md"));

    await pass(1499);
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
    await pass(1);
    expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/a.md", content: "中", encoding: "windows-1252" });
    expect(settings.showToast).toHaveBeenCalledWith(expect.any(String), "error");
    expect(ask).not.toHaveBeenCalled();
    expect(result.current.tabs.find((tab) => tab.filePath === "C:/a.md")?.content).toBe("中");
    expect(result.current.collectDirtyTabs()).toMatchObject([{ filePath: "C:/a.md", content: "中" }]);
  });

  it("a save that finds the file changed on disk raises the conflict, and leaving the tab parks it (EXT-04/06)", async () => {
    let diskMtime = 20;
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) {
        const data = files.get(args.path);
        return Promise.resolve(args.path === "C:/b.md" ? { ...data, modified: diskMtime } : data);
      }
      if (command === "get_file_info") return Promise.resolve({ modified: diskMtime });
      return Promise.resolve(30);
    });
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    const aId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/b.md"));
    const bId = result.current.activeTabId!;
    act(() => result.current.setContent("my bravo edits"));

    diskMtime = 99; // another program saved b.md
    await act(() => result.current.handleSaveFile());
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
    expect(result.current.conflictPrompt?.fileName).toBe("b.md");

    // Switching away must not count as "keep mine".
    act(() => result.current.activateTab(aId));
    expect(result.current.isAutosaveParked("C:/b.md")).toBe(true);
    act(() => result.current.activateTab(bId));
    expect(result.current.conflictPrompt?.fileName).toBe("b.md");

    // Keep mine absorbs the change, so the next save goes through.
    (ask as Mock).mockResolvedValueOnce(true); // storage unavailable in jsdom
    await act(() => result.current.handleConflictKeepMine());
    await act(() => result.current.handleSaveFile());
    expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/b.md", content: "my bravo edits" });
  });

  it("a save on a file that never reports mtime compares content instead of writing blind (EXT-10)", async () => {
    // FAT/network-style filesystem: the file's mtime comes back 0 from open,
    // stat AND save. The mtime guard can't decide, so the pre-write check
    // reads the file: identical content writes, an external edit raises the
    // conflict, and Keep mine covers just the reviewed version.
    let diskText = "base";
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path === "C:/m.md") {
        return Promise.resolve({
          path: "C:/m.md",
          name: "m.md",
          content: diskText,
          size: 4,
          line_count: 1,
          modified: 0,
        });
      }
      if (command === "get_file_info") return Promise.resolve({ modified: 0 });
      if (command === "save_file") return Promise.resolve(0); // even saves can't report mtime
      return Promise.resolve(30);
    });
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/m.md"));
    act(() => result.current.setContent("my edits"));

    // No external change: the content comparison passes and the write lands.
    await act(() => result.current.handleSaveFile());
    expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/m.md", content: "my edits" });

    // An external edit on the mtime-less file must NOT be silently
    // overwritten by the next save — the exact hole EXT-10 closed.
    diskText = "external";
    act(() => result.current.setContent("my edits v2"));
    await act(() => result.current.handleSaveFile());
    expect(result.current.conflictPrompt?.fileName).toBe("m.md");
    expect(invoke).not.toHaveBeenCalledWith("save_file", { path: "C:/m.md", content: "my edits v2" });

    // The legacy shell supplies no revision. A second external change
    // after Keep mine must be caught by content before the next write.
    (ask as Mock).mockResolvedValueOnce(true);
    await act(() => result.current.handleConflictKeepMine());
    diskText = "changed again";
    await act(() => result.current.handleSaveFile());
    expect(result.current.conflictPrompt?.fileName).toBe("m.md");
    expect(invoke).not.toHaveBeenCalledWith("save_file", { path: "C:/m.md", content: "my edits v2" });
    (ask as Mock).mockResolvedValueOnce(true);
    await act(() => result.current.handleConflictKeepMine());
    await act(() => result.current.handleSaveFile());
    expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/m.md", content: "my edits v2" });
  });

  it("an external reload keeps what the user typed while the file was being read (EXT-09)", async () => {
    let releaseRead: (() => void) | null = null;
    let diskMtime = 10;
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_file_info") return Promise.resolve({ modified: diskMtime });
      if (command === "read_file" && args?.path) {
        const data = diskMtime === 10 ? files.get(args.path) : { ...files.get(args.path)!, content: "alpha from agent", modified: diskMtime };
        if (diskMtime === 10 || releaseRead) return Promise.resolve(data);
        return new Promise((resolve) => { releaseRead = () => resolve(data); });
      }
      return Promise.resolve(30);
    });
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));

    diskMtime = 50; // an agent rewrote a.md
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(releaseRead).not.toBeNull();
    act(() => result.current.setContent("alpha, typed during the read"));
    await act(async () => {
      releaseRead!();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(result.current.content).toBe("alpha, typed during the read");
    expect(result.current.originalContent).toBe("alpha");
    expect(result.current.isDirty).toBe(true);
    // The focus check itself should raise this, before the next 1.5 s tick.
    await waitFor(() => expect(result.current.conflictPrompt).toMatchObject({
      fileName: "a.md", diskMtime: 50,
    }), { timeout: 800 });
  });

  const tick = () => new Promise((r) => setTimeout(r, 0));
  const fireFocus = () => act(async () => { window.dispatchEvent(new Event("focus")); await tick(); });

  it.each([false, true])("retires the old draft on an equal-text reload (background=%s)", async (background) => {
    const path = "C:/a.md";
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile(path));
    const id = result.current.activeTabId!;
    const owner = result.current.getOpenBufferOwner(path);
    if (background) await act(() => result.current.loadFile("C:/b.md"));
    expect(result.current.getOpenBufferOwner(path)).toBe(owner);
    (invoke as Mock).mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd === "get_file_info") return { modified: args?.path === path ? 50 : 20 };
      if (cmd === "read_file" && args?.path === path) return { ...files.get(path)!, modified: 50 };
      return 30;
    });
    await fireFocus();
    await waitFor(() => expect(result.current.tabs.find((tab) => tab.id === id)?.knownMtime).toBe(50));
    expect(result.current.getOpenBuffer(path)).toBe("alpha");
    expect(result.current.getOpenBufferOwner(path)).toBeTypeOf("symbol");
    expect(result.current.getOpenBufferOwner(path)).not.toBe(owner);
  });

  it("a tab switch during the disk check keeps the left tab's unsaved text and stays put (EXT-11)", async () => {
    // b.md is newer than a.md, so its stat compared against a.md's mtime looked
    // like a change on disk: the app jumped back and reloaded b.md over the edits.
    let answerStat: ((info: { modified: number }) => void) | null = null;
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_file_info" && args?.path === "C:/b.md") {
        return new Promise((resolve) => { answerStat = resolve; });
      }
      if (command === "read_file" && args?.path) return Promise.resolve(files.get(args.path));
      return Promise.resolve({ modified: 10 });
    });
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    const aId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/b.md"));
    const bId = result.current.activeTabId!;
    act(() => result.current.setContent("bravo, not saved yet"));

    await fireFocus();
    expect(answerStat).not.toBeNull();
    act(() => result.current.activateTab(aId));
    (invoke as Mock).mockClear();
    await act(async () => { answerStat!({ modified: 20 }); await tick(); });

    expect(result.current.activeTabId).toBe(aId);
    expect(result.current.conflictPrompt).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("read_file", expect.anything());
    expect(result.current.tabs.find((tab) => tab.id === bId)?.content).toBe("bravo, not saved yet");
  });

  it.each(["stat", "read"])("stops an in-flight background %s on unmount", async (stage) => {
    const { result, unmount } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    await act(() => result.current.loadFile("C:/b.md"));
    const getBuffer = result.current.getOpenBuffer;
    let release!: () => void;
    let started = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    (invoke as Mock).mockClear().mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (args?.path !== "C:/a.md") return { modified: 20 };
      if (cmd === (stage === "stat" ? "get_file_info" : "read_file")) {
        started = true;
        await gate;
      }
      if (cmd === "get_file_info") return { modified: 50 };
      return { ...files.get("C:/a.md")!, modified: 50, content: "new disk version" };
    });
    await fireFocus();
    expect(started).toBe(true);
    unmount();
    await act(async () => { release(); await tick(); });
    expect(getBuffer("C:/a.md")).toBe("alpha");
    if (stage === "stat") expect(invoke).not.toHaveBeenCalledWith("read_file", { path: "C:/a.md" });
  });

  it("does not turn a dismissed watcher read into a conflict on a reopened tab", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    const path = "C:/a.md";
    await act(() => result.current.loadFile(path));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let waiting = false;
    (invoke as Mock).mockImplementation(async (cmd: string) => {
      if (cmd === "get_file_info") return { modified: waiting ? 10 : 50 };
      if (cmd !== "read_file") return null;
      if (waiting) return files.get(path);
      waiting = true;
      await gate;
      return { ...files.get(path)!, modified: 50, content: "transient revision" };
    });
    await fireFocus();
    expect(waiting).toBe(true);
    act(() => result.current.closeTab(result.current.activeTabId!));
    await act(() => result.current.loadFile(path));
    await act(async () => { release(); await tick(); });
    expect(result.current.content).toBe("alpha");
    expect(result.current.conflictPrompt).toBeNull();
  });

  it("a watcher reload still reading when the user leaves the tab is dropped (EXT-11)", async () => {
    let releaseRead: (() => void) | null = null;
    let diskMtime = 10;
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_file_info") return Promise.resolve({ modified: args?.path === "C:/a.md" ? diskMtime : 20 });
      if (command === "read_file" && args?.path) {
        if (diskMtime === 10 || args.path !== "C:/a.md") return Promise.resolve(files.get(args.path));
        return new Promise((resolve) => {
          releaseRead = () => resolve({ ...files.get(args.path!)!, content: "alpha from agent", modified: diskMtime });
        });
      }
      return Promise.resolve(30);
    });
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/b.md"));
    const bId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/a.md"));

    diskMtime = 50;
    await fireFocus();
    expect(releaseRead).not.toBeNull();
    act(() => result.current.activateTab(bId));
    await act(async () => { releaseRead!(); await tick(); });

    expect(result.current.activeTabId).toBe(bId);
    expect(result.current.content).toBe("bravo");
  });

  it("a save judges its own file even if the user switches tabs during the stat (EXT-11)", async () => {
    // a.md was edited outside (15, newer than its known 10), but older than
    // b.md's 20. Measured against b.md's baseline the guard saw no change and
    // the save overwrote the external edit.
    let answerStat: ((info: { modified: number }) => void) | null = null;
    let armed = false;
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_file_info" && armed) return new Promise((resolve) => { answerStat = resolve; });
      if (command === "read_file" && args?.path) return Promise.resolve(files.get(args.path));
      return Promise.resolve(30);
    });
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/b.md"));
    const bId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/a.md"));
    act(() => result.current.setContent("alpha edited"));

    armed = true;
    let saving: Promise<unknown> | undefined;
    await act(async () => { saving = result.current.handleSaveFile(); await tick(); });
    expect(answerStat).not.toBeNull();
    armed = false;
    act(() => result.current.activateTab(bId));
    await act(async () => { answerStat!({ modified: 15 }); await saving; await tick(); });

    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.objectContaining({ path: "C:/a.md" }));
  });
});

describe("useFileSession crash recovery (HOT-02/04)", () => {
  beforeEach(() => {
    localStorage.clear();
    __resetBootForTests();
    (invoke as Mock).mockReset().mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_cli_file") return Promise.resolve(null);
      if (command === "read_file" && args?.path) return Promise.resolve(files.get(args.path));
      return Promise.resolve(30);
    });
  });
  it("preserves both drafts from legacy duplicate-path recovery records", async () => {
    saveBufferBackups(["one", "two"].map((content) =>
      ({ filePath: "C:/a.md", fileName: "a.md", content, originalContent: "alpha" })));
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.collectDirtyTabs().map((tab) => tab.content).sort()).toEqual(["one", "two"]);
    expect(result.current.tabs.filter((tab) => tab.filePath)).toHaveLength(1);
  });


  it.each([{ conflict: true }, { originalContent: "a different baseline" }])(
    "keeps conflict evidence when legacy duplicate records have the same text (%o)", async (overrides) => {
      const draft = { filePath: "C:/a.md", fileName: "a.md", content: "one", originalContent: "alpha" };
      saveBufferBackups([draft, { ...draft, ...overrides }]);
      const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
      await waitFor(() => expect(result.current.booting).toBe(false));
      expect(result.current.tabs).toHaveLength(1);
      expect(result.current.conflictPrompt?.fileName).toBe("a.md");
      act(() => result.current.backUpUnsaved());
      expect(loadBufferBackups()[0].conflict).toBe(true);
    },
  );

  it("keeps a trashed draft unsaved even when editing it back to the old disk text", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    act(() => result.current.setContent("changed"));
    act(() => { result.current.retargetPaths("C:/a.md", null); });
    act(() => result.current.setContent("alpha"));
    expect(result.current.filePath).toBeNull();
    expect(result.current.isDirty).toBe(true);
    act(() => result.current.backUpUnsaved());
    expect(loadBufferBackups()[0]).toMatchObject({ content: "alpha", filePath: null });
  });

  it("ignores Close Others from a menu whose tab has already gone away", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    await act(() => result.current.loadFile("C:/b.md"));
    act(() => result.current.handleTabMenuAction("closeOthers", "stale"));
    expect(result.current.tabs).toHaveLength(2);
  });

  const seedBackup = (originalContent: string) =>
    localStorage.setItem(
      "paperling.buffer-backup.v1",
      JSON.stringify([{ filePath: "C:/a.md", fileName: "a.md", content: "alpha plus unsaved work", originalContent }]),
    );

  // BOOT-03. Settle the initial read, then paint the first tab. A pending
  // background read stays behind its own gate while the backup clock runs.
  const restoreFirstFrame = async (autoSaveEnabled = false) => {
    const settings = options({ restoreOnMount: true, autoSaveEnabled });
    const hook = renderHook(() => useFileSession(settings));
    await pass(0);
    await pass(16);
    return hook;
  };

  it("backs up the latest text after five seconds of uninterrupted typing", async () => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: false });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/a.md"));
    act(() => result.current.setContent("draft 0"));
    for (let i = 1; i <= 7; i++) {
      await pass(700);
      act(() => result.current.setContent("draft " + i));
    }
    await pass(99);
    expect(loadBufferBackups()).toEqual([]);
    await pass(1);
    expect(loadBufferBackups()).toMatchObject([{ filePath: "C:/a.md", content: "draft 7" }]);
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
    expect(result.current.isDirty).toBe(true);
  });

  it("restores a recovered buffer as DIRTY and keeps its backup", async () => {
    vi.useFakeTimers();
    seedBackup("alpha");
    const { result } = await restoreFirstFrame();
    expect(result.current.booting).toBe(false);
    expect(result.current.content).toBe("alpha plus unsaved work");
    expect(result.current.isDirty).toBe(true);
    expect(result.current.conflictPrompt).toBeNull();
    // The untouched legacy seed has the same draft text. Require the
    // first mirror to publish its compact, still-matching disk baseline.
    await pass(799);
    expect(loadBufferBackups()[0]?.originalContent).toBe("alpha");
    await pass(1);
    const mirrored = loadBufferBackups();
    expect(mirrored).toMatchObject([{
      filePath: "C:/a.md", content: "alpha plus unsaved work", originalLength: "alpha".length,
    }]);
    expect(mirrored[0].originalContent).toBeUndefined();
    expect(matchesBackupOriginal(mirrored[0], "alpha")).toBe(true);

    const edited = "alpha plus unsaved work and another edit";
    act(() => result.current.setContent(edited));
    expect(result.current.content).toBe(edited);
    await pass(799);
    expect(loadBufferBackups()[0]?.content).toBe("alpha plus unsaved work");
    await pass(1);
    expect(loadBufferBackups()).toMatchObject([{ filePath: "C:/a.md", content: edited }]);
  });

  it("never discards a buffer the user started while the session was restoring (BOOT-01)", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/a.md" }, { path: "C:/b.md" }], activeIndex: 0 }));
    // Hold the restore's file reads until the user has acted.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    (invoke as Mock).mockImplementation(async (command: string, args?: { path?: string }) => {
      if (command === "get_cli_file") return null;
      if (command === "read_file" && args?.path) { await gate; return files.get(args.path); }
      return 30;
    });
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    act(() => result.current.handleNewFile());
    act(() => result.current.setContent("typed during boot"));
    const userTab = result.current.activeTabId;

    await act(async () => { release(); });
    await waitFor(() => expect(result.current.booting).toBe(false));

    expect(result.current.activeTabId).toBe(userTab);
    expect(result.current.content).toBe("typed during boot");
    expect(result.current.tabs.map((t) => t.fileName)).toEqual(["a.md", "b.md", expect.stringMatching(/^Untitled/)]);
  });

  it("raises the conflict when the file changed on disk after the crash", async () => {
    seedBackup("an older alpha");
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.isDirty).toBe(true);
    expect(result.current.conflictPrompt?.fileName).toBe("a.md");
    expect(result.current.isAutosaveParked("C:/a.md")).toBe(true);
  });

  it.each([true, false])("asks again when the app ends before that conflict is answered, autosave %s (EXT-23)", async (autoSaveEnabled) => {
    vi.useFakeTimers();
    seedBackup("an older alpha");
    const first = await restoreFirstFrame(autoSaveEnabled);
    expect(first.result.current.booting).toBe(false);
    expect(first.result.current.conflictPrompt?.fileName).toBe("a.md");
    await pass(799);
    const before = loadBufferBackups();
    expect(before).toMatchObject([{ filePath: "C:/a.md", originalContent: "an older alpha" }]);
    expect(before[0].conflict).toBeUndefined();
    await pass(1);
    expect(loadBufferBackups()).toMatchObject([{
      filePath: "C:/a.md", content: "alpha plus unsaved work", conflict: true,
    }]);
    first.unmount();
    __resetBootForTests();
    const second = await restoreFirstFrame(autoSaveEnabled);
    expect(second.result.current.booting).toBe(false);
    expect(second.result.current.conflictPrompt?.fileName).toBe("a.md");
    await pass(1500);
    expect(second.result.current.isAutosaveParked("C:/a.md")).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
  });

  it("skips clean session tabs when disabled but always recovers unsaved work (#228)", async () => {
    setReopenSession(false);
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/b.md" }], activeIndex: 0 }));
    seedBackup("alpha");
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.tabs.map((t) => t.filePath)).toEqual(["C:/a.md"]);
    expect(result.current.isDirty).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith("read_file", { path: "C:/b.md" });
  });

  it("shows the CLI file while a heavy background tab is still loading (#228)", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/a.md" }], activeIndex: 0 }));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "get_cli_file") return "C:/b.md";
      if (command === "read_file") {
        const path = (args as { path: string }).path;
        if (path === "C:/a.md") await gate;
        return files.get(path);
      }
      return 30;
    });
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.content).toBe("bravo"));
    expect(result.current.booting).toBe(true);
    act(() => result.current.setContent("edited during restore"));
    await act(async () => { release(); });
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.content).toBe("edited during restore");
    expect(result.current.tabs.map((t) => t.filePath)).toEqual(["C:/a.md", "C:/b.md"]);
  });

  it("preserves a live tab reorder and protects background reads before recording history on demand", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({
      tabs: [{ path: "C:/a.md" }, { path: "C:/b.md" }], activeIndex: 0,
    }));
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    (invoke as Mock).mockImplementation(async (command: string, args?: { path?: string }) => {
      if (command !== "read_file" || !args?.path) return null;
      if (args.path === "C:/b.md") await wait;
      return files.get(args.path);
    });
    const record = vi.spyOn(fileHistory, "record").mockResolvedValue(true);
    const restoreTabMode = vi.fn();
    try {
      const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true, restoreTabMode })));
      await waitFor(() => expect(result.current.content).toBe("alpha"));
      expect(result.current.isPathInUse("C:/b.md", false)).toBe(true);
      expect(result.current.isPathInUse("C:/b", false)).toBe(false);
      act(() => result.current.handleNewFile());
      const draftId = result.current.activeTabId;
      act(() => result.current.setContent("keep"));
      act(() => result.current.handleReorderTab(1, 0));
      await act(async () => { release(); });
      await waitFor(() => expect(result.current.booting).toBe(false));
      expect(result.current.tabs.map(t => t.filePath)).toEqual([null, "C:/a.md", "C:/b.md"]);
      expect(result.current.activeTabId).toBe(draftId);
      expect(result.current.content).toBe("keep");
      expect(result.current.isPathInUse("C:/b.md", false)).toBe(false);
      expect(result.current.isPathInUse("C:/b.md", true)).toBe(true);
      expect(record).not.toHaveBeenCalledWith("C:/b.md", "bravo", "opened");
      const other = result.current.tabs[2].id;
      act(() => result.current.activateTab(other));
      expect(restoreTabMode).toHaveBeenLastCalledWith(other);
      expect(record).toHaveBeenCalledWith("C:/b.md", "bravo", "opened");
    } finally { release(); record.mockRestore(); }
  });

  it("recomputes the active index after dropping an expired tab of an offline session", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({
      tabs: [{ path: "N:/expired.md", misses: 5 }, { path: "N:/active.md" }, { path: "N:/other.md" }],
      activeIndex: 1,
    }));
    (invoke as Mock).mockImplementation(async (command: string) => {
      if (command === "read_file") throw new Error("device offline");
      return null;
    });
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.booting).toBe(false));
    const saved = getSession();
    expect(saved?.tabs.map(tab => tab.path)).toEqual(["N:/active.md", "N:/other.md"]);
    expect(saved?.tabs[saved.activeIndex].path).toBe("N:/active.md");
  });

  it("keeps the saved tabs when none of them can be read at launch, e.g. an offline drive (BOOT-05)", async () => {
    const session = { tabs: [{ path: "N:/notes/one.md" }, { path: "N:/notes/two.md" }], activeIndex: 1 };
    localStorage.setItem("paperling:session", JSON.stringify(session));
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_cli_file") return Promise.resolve(null);
      if (command === "read_file" && args?.path?.startsWith("N:")) return Promise.reject("File not found");
      if (command === "read_file" && args?.path) return Promise.resolve(files.get(args.path));
      return Promise.resolve(30);
    });
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.tabs).toHaveLength(0);
    expect(getSession()?.tabs.map((tab) => tab.path)).toEqual(["N:/notes/one.md", "N:/notes/two.md"]);

    // Opening something starts a new session, and closing it clears it as usual.
    await act(() => result.current.loadFile("C:/a.md"));
    expect(getSession()?.tabs.map((tab) => tab.path)).toEqual(["C:/a.md"]);
    act(() => result.current.closeTab(result.current.activeTabId!));
    expect(getSession()).toBeNull();
  });

  it("names the tabs it could not reopen, and Ctrl+Shift+T can still find them (BOOT-06)", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "N:/notes/one.md" }, { path: "C:/a.md" }], activeIndex: 1 }));
    let online = false;
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_cli_file") return Promise.resolve(null);
      if (command === "read_file" && args?.path?.startsWith("N:")) {
        return online ? Promise.resolve({ ...files.get("C:/b.md"), path: args.path, name: "one.md" }) : Promise.reject("File not found: N:/notes/one.md");
      }
      if (command === "read_file" && args?.path) return Promise.resolve(files.get(args.path));
      return Promise.resolve(30);
    });
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true, showToast })));
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.tabs.map((tab) => tab.fileName)).toEqual(["a.md"]);
    expect(showToast.mock.calls).toEqual([[expect.stringMatching(/Couldn't reopen "one\.md"/), "error"]]);

    online = true;
    await act(() => result.current.reopenClosedTab());
    expect(result.current.filePath).toBe("N:/notes/one.md");
  });

  it("keeps a tab on an offline drive for the next launches, but not a deleted file (BOOT-05)", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "N:/notes/one.md", cursorLine: 7 }, { path: "C:/a.md" }, { path: "C:/gone.md" }], activeIndex: 1 }));
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_cli_file") return Promise.resolve(null);
      if (args?.path?.startsWith("N:")) return Promise.reject("File not found");
      if (command === "read_file") return files.has(args!.path!) ? Promise.resolve(files.get(args!.path!)) : Promise.reject("File not found");
      return Promise.resolve({ modified: 30 });
    });
    const paths = () => getSession()?.tabs.map((tab) => tab.path);
    const start = () => renderHook(() => useFileSession(options({ restoreOnMount: true })));
    const first = start();
    await waitFor(() => expect(first.result.current.booting).toBe(false));
    await waitFor(() => expect(paths()).toEqual(["C:/a.md", "N:/notes/one.md"]));
    expect(getSession()?.tabs[1]).toMatchObject({ cursorLine: 7, misses: 1 });
    expect(getSession()?.activeIndex).toBe(0);
    first.unmount();

    // It is given up after five starts, so a drive that is gone for good stops asking.
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/a.md" }, { path: "N:/notes/one.md", misses: 5 }], activeIndex: 0 }));
    __resetBootForTests();
    const last = start();
    await waitFor(() => expect(last.result.current.booting).toBe(false));
    await waitFor(() => expect(paths()).toEqual(["C:/a.md"]));
  });

  it("does not let a drive that was away last time hold back the other tabs (BOOT-05)", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "N:/notes/one.md", cursorLine: 7, misses: 1 }, { path: "C:/a.md" }], activeIndex: 0 }));
    let answer!: (ok: boolean) => void;
    const share = new Promise<unknown>((resolve, reject) => {
      answer = (ok) => (ok ? resolve({ ...files.get("C:/b.md"), path: "N:/notes/one.md", name: "one.md" }) : reject("File not found"));
    });
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_cli_file") return Promise.resolve(null);
      if (args?.path?.startsWith("N:")) return command === "read_file" ? share : Promise.reject("File not found");
      if (command === "read_file") return Promise.resolve(files.get(args!.path!));
      return Promise.resolve({ modified: 30 });
    });
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true, showToast })));
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.tabs.map((tab) => tab.fileName)).toEqual(["a.md"]);
    expect(getSession()?.tabs).toMatchObject([{ path: "C:/a.md" }, { path: "N:/notes/one.md", misses: 2 }]);

    await act(async () => { answer(true); });
    await waitFor(() => expect(result.current.tabs.map((tab) => tab.fileName)).toEqual(["a.md", "one.md"]));
    expect(result.current.fileName).toBe("a.md"); // comes back beside, not in front
    expect(getSession()?.tabs[1]).toEqual({ path: "N:/notes/one.md", cursorLine: 7 });
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each(["clean", "discard", "cancel", "queued"])("respects a later decision on an offline retry (%s, TABS-27)", async (choice) => {
    const a = "C:/a.md";
    const b = "C:/b.md";
    const held = choice === "queued" ? "N:/slow.md" : b;
    const late = held === b ? [b] : [held, b];
    localStorage.setItem("paperling:session", JSON.stringify({
      tabs: [{ path: a }, ...late.map((path) => ({ path, misses: 1 }))], activeIndex: 0,
    }));
    let finish!: () => void;
    let waiting = true;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    (invoke as Mock).mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd === "get_cli_file") return null;
      if (cmd === "read_file" && args?.path === held && waiting) {
        waiting = false;
        await gate;
        return { ...files.get(b), path: held, content: "obsolete" };
      }
      if (cmd === "read_file") return files.get(args!.path!);
      return { modified: 10 };
    });
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.isPathInUse(held, false)).toBe(true));
    await act(() => result.current.loadFile(b));
    if (choice === "cancel" || choice === "discard") act(() => result.current.setContent("mine"));
    act(() => result.current.closeTab(result.current.activeTabId!));
    if (choice === "discard") act(() => result.current.handleDiscardCloseTab());
    if (choice === "cancel") act(() => result.current.cancelCloseTab());
    await act(async () => { finish(); await gate; });
    await waitFor(() => expect(result.current.isPathInUse(held, false)).toBe(false));
    expect(result.current.filePath).toBe(choice === "cancel" ? b : a);
    expect(result.current.getOpenBuffer(b)).toBe(choice === "cancel" ? "mine" : null);
    expect(getSession()?.tabs.some((tab) => tab.path === b)).toBe(choice === "cancel");
    if (choice === "queued") {
      expect(result.current.getOpenBuffer(held)).toBe("obsolete");
      const reads = (invoke as Mock).mock.calls.filter(([cmd, args]) => cmd === "read_file" && args.path === b);
      expect(reads).toHaveLength(1);
    }
  });

  it("reads tabs on a dead drive one at a time, and forgets a deleted note for good (BOOT-05)", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [1, 2, 3].map((n) => ({ path: `N:/${n}.md`, misses: 1 })), activeIndex: 0 }));
    localStorage.setItem("paperling:lastFile", JSON.stringify("N:/1.md"));
    let reading = 0;
    let most = 0;
    (invoke as Mock).mockImplementation(async (command: string) => {
      if (command === "get_cli_file") return null;
      if (command === "read_file") {
        most = Math.max(most, ++reading);
        await new Promise((resolve) => setTimeout(resolve, 5));
        reading--;
        throw "File not found";
      }
      return { modified: 30 }; // the folder answers, so the files were deleted
    });
    renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(getSession()).toBeNull());
    expect(most).toBe(1);
    expect(getLastFile()).toBeNull();
  });

  it.each([false, true])("retires an initial failed read after a successful retry during boot (closed=%s)", async (closed) => {
    const a = "C:/a.md";
    const b = "C:/b.md";
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: a }, { path: b }], activeIndex: 0 }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let failed = false;
    let waiting = false;
    (invoke as Mock).mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd !== "read_file" || !args?.path) return null;
      if (args.path === a && !failed) {
        failed = true;
        throw new Error("temporarily busy");
      }
      if (args.path === b) {
        waiting = true;
        await gate;
      }
      return files.get(args.path);
    });
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true, showToast })));
    await waitFor(() => expect(waiting).toBe(true));
    expect(result.current.hasFile).toBe(false);
    await act(() => result.current.loadFile(a));
    expect(result.current.content).toBe("alpha");
    if (closed) act(() => result.current.closeTab(result.current.activeTabId!));
    await act(async () => { release(); });
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(showToast).not.toHaveBeenCalled();
    expect(getSession()?.tabs.map((tab) => tab.path)).toEqual(closed ? [b] : [a, b]);
    // Only an actual close belongs in the reopen stack.
    if (closed) await act(() => result.current.reopenClosedTab());
    expect(result.current.filePath).toBe(a);
    act(() => result.current.activateTab(result.current.tabs.find((tab) => tab.filePath === b)!.id));
    await act(() => result.current.reopenClosedTab());
    expect(result.current.filePath).toBe(b);
  });

  it.each([false, true])("keeps unseen recovery text when closing during a slow launch (HOT-09, dirty=%s)", async (dirty) => {
    vi.useFakeTimers();
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/a.md" }, { path: "N:/slow.md" }], activeIndex: 0 }));
    const visible = { filePath: "C:/a.md", fileName: "a.md", content: "published draft", originalContent: "alpha" };
    const unseen = { filePath: null, fileName: "Untitled-1.md", content: "draft from the crash", originalContent: "" };
    expect(saveBufferBackups(dirty ? [visible, unseen] : [unseen])).toBe(true);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    (invoke as Mock).mockImplementation(async (command: string, args?: { path?: string }) => {
      if (command === "get_cli_file") return null;
      if (command === "read_file" && args?.path === "N:/slow.md") {
        await gate;
        return { ...files.get("C:/b.md"), path: args.path, name: "slow.md" };
      }
      if (command === "read_file" && args?.path) return files.get(args.path);
      return { modified: 10 };
    });
    const { result, unmount } = await restoreFirstFrame();
    try {
      expect(invoke).toHaveBeenCalledWith("read_file", { path: "N:/slow.md" });
      expect(result.current.booting).toBe(true);
      expect(result.current.tabs.map((tab) => tab.filePath)).toEqual(["C:/a.md"]);
      expect(result.current.collectDirtyTabs()).toEqual(dirty
        ? [expect.objectContaining({ filePath: visible.filePath, content: visible.content })] : []);
      expect(loadBufferBackups()).toHaveLength(dirty ? 2 : 1);
      act(() => result.current.forgetBackups());
      expect(loadBufferBackups()).toEqual([unseen]);
      // Neither the queued mirror nor a late pagehide may revive the discarded tab.
      await pass(800);
      act(() => { window.dispatchEvent(new Event("pagehide")); });
      expect(loadBufferBackups()).toEqual([unseen]);
    } finally {
      unmount();
      await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    }
  });

  it("honors discard of an already-published recovery tab during launch (HOT-08)", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/a.md" }, { path: "C:/b.md" }], activeIndex: 0 }));
    seedBackup("alpha");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let readingBackground = false;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "get_cli_file") return null;
      if (command === "read_file") {
        const path = (args as { path: string }).path;
        if (path === "C:/b.md") { readingBackground = true; await gate; }
        return files.get(path);
      }
      return 30;
    });
    vi.useFakeTimers();
    const { result } = await restoreFirstFrame();
    expect(readingBackground).toBe(true);
    expect(result.current.content).toBe("alpha plus unsaved work");
    act(() => result.current.closeTab(result.current.activeTabId!));
    act(() => result.current.handleDiscardCloseTab());
    expect(localStorage.getItem("paperling.buffer-backup.v1")).toBeNull();
    await pass(800);
    expect(localStorage.getItem("paperling.buffer-backup.v1")).toBeNull();
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.booting).toBe(false);
    expect(result.current.tabs.map((tab) => tab.filePath)).toEqual(["C:/b.md"]);
    expect(result.current.content).toBe("bravo");
  });

  it.each(["C:/a.md", "C:/b.md"])(
    "backs up editable launch work before background reads finish (HOT-08; edit=%s)",
    async (editPath) => {
      localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/a.md" }, { path: "C:/b.md" }], activeIndex: 0 }));
      localStorage.setItem("paperling.buffer-backup.v1", JSON.stringify([
        { filePath: "C:/b.md", fileName: "b.md", content: "older recovered bravo", originalContent: "bravo" },
      ]));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let backgroundReads = 0;
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === "get_cli_file") return null;
        if (command === "read_file") {
          const path = (args as { path: string }).path;
          if (path === "C:/b.md" && ++backgroundReads === 1) await gate;
          return files.get(path);
        }
        return 30;
      });
      vi.useFakeTimers();
      const { result } = await restoreFirstFrame();
      expect(backgroundReads).toBe(1);
      if (editPath === "C:/b.md") await act(() => result.current.loadFile(editPath));
      act(() => result.current.setContent("new work before restore finishes"));
      expect(result.current.content).toBe("new work before restore finishes");
      await pass(799);
      expect(loadBufferBackups()).toMatchObject([{ filePath: "C:/b.md", content: "older recovered bravo" }]);
      await pass(1);
      expect(result.current.booting).toBe(true);
      const backups = loadBufferBackups();
      expect(backups).toHaveLength(2);
      expect(backups).toEqual(expect.arrayContaining([
        expect.objectContaining({ filePath: editPath, content: "new work before restore finishes" }),
        expect.objectContaining({ filePath: editPath === "C:/b.md" ? null : "C:/b.md", content: "older recovered bravo" }),
      ]));
      // A restart must recover both versions even if they shared a path.
      await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.booting).toBe(false);
      expect(result.current.content).toBe("new work before restore finishes");
    },
  );

  it.each([false, true])("rechecks the first unpublished reply after a later close (backup=%s)", async (backup) => {
    const a = "C:/a.md";
    const b = "C:/b.md";
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: a }, { path: b }], activeIndex: 0 }));
    if (backup) saveBufferBackups([{ filePath: a, fileName: "a.md", content: "unseen", originalContent: "alpha" }]);
    let releaseFirst!: () => void;
    let releaseRest!: () => void;
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const rest = new Promise<void>((resolve) => { releaseRest = resolve; });
    let readingFirst = false;
    let readingRest = false;
    (invoke as Mock).mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd !== "read_file" || !args?.path) return null;
      if (args.path === a && !readingFirst) {
        readingFirst = true;
        await first;
      } else if (args.path === b) {
        readingRest = true;
        await rest;
      }
      return files.get(args.path);
    });
    const record = vi.spyOn(fileHistory, "record").mockResolvedValue(true);
    try {
      const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
      await waitFor(() => expect(readingFirst).toBe(true));
      act(() => result.current.handleNewFile());
      await act(async () => { releaseFirst(); });
      await waitFor(() => expect(readingRest).toBe(true));
      expect(result.current.getOpenBuffer(a)).toBeNull();
      // Opening A reuses the empty note. Closing it leaves no live tabs.
      await act(() => result.current.loadFile(a));
      act(() => result.current.closeTab(result.current.activeTabId!));
      expect(result.current.tabs).toHaveLength(0);
      await act(async () => { releaseRest(); });
      await waitFor(() => expect(result.current.booting).toBe(false));
      expect(result.current.getOpenBuffer(a)).toBeNull();
      expect(result.current.getOpenBuffer(b)).toBe("bravo");
      expect(result.current.isPathInUse(a, false)).toBe(false);
      expect(result.current.collectDirtyTabs()).toEqual(backup
        ? [expect.objectContaining({ filePath: null, content: "unseen" })] : []);
      if (!backup) {
        expect(result.current.filePath).toBe(b);
        expect(record).toHaveBeenCalledWith(b, "bravo", "opened");
      }
    } finally {
      releaseFirst();
      releaseRest();
      record.mockRestore();
    }
  });

  it("detaches an unpublished draft even if the window closes before its read returns", async () => {
    const a = "C:/a.md";
    const b = "C:/b.md";
    localStorage.setItem("paperling:session", JSON.stringify({
      tabs: [{ path: b }, { path: a, cursorLine: 7 }], activeIndex: 1,
    }));
    saveBufferBackups([{ filePath: b, fileName: "b.md", content: "unseen", originalContent: "bravo" }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    (invoke as Mock).mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd !== "read_file" || !args?.path) return null;
      if (args.path === b && ++reads === 1) await gate;
      return files.get(args.path);
    });
    const first = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(reads).toBe(1));
    await act(() => first.result.current.loadFile(b));
    act(() => first.result.current.closeTab(first.result.current.activeTabId!));
    expect(first.result.current.booting).toBe(true);
    expect(getSession()).toEqual({ tabs: [{ path: a, cursorLine: 7 }], activeIndex: 0 });
    const detached = [expect.objectContaining({ filePath: null, content: "unseen" })];
    expect(loadBufferBackups()).toEqual(detached);
    act(() => first.result.current.forgetBackups());
    expect(loadBufferBackups()).toEqual(detached);
    first.unmount();
    await act(async () => { release(); });

    __resetBootForTests();
    const second = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(second.result.current.booting).toBe(false));
    expect(second.result.current.filePath).toBe(a);
    expect(second.result.current.getOpenBuffer(b)).toBeNull();
    expect(second.result.current.collectDirtyTabs()).toEqual(detached);
    expect(reads).toBe(2);
  });

  it.each([false, true])("respects a close during startup and detaches any unseen draft (backup=%s)", async (backup) => {
    const a = "C:/a.md";
    const b = "C:/b.md";
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: a }, { path: b }], activeIndex: 0 }));
    if (backup) saveBufferBackups([{ filePath: b, fileName: "b.md", content: "unseen", originalContent: "bravo" }]);
    let release!: () => void;
    let waiting = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    (invoke as Mock).mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd !== "read_file" || !args?.path) return null;
      if (args.path === b && !waiting) {
        waiting = true;
        await gate;
      }
      return files.get(args.path);
    });
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(waiting).toBe(true));
    await act(() => result.current.loadFile(b));
    act(() => result.current.closeTab(result.current.activeTabId!));
    await act(async () => { release(); });
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.filePath).toBe(a);
    expect(result.current.getOpenBuffer(b)).toBeNull();
    expect(result.current.isPathInUse(b, false)).toBe(false);
    expect(result.current.collectDirtyTabs()).toEqual(backup
      ? [expect.objectContaining({ filePath: null, content: "unseen" })] : []);
  });

  it.each(["bravo", "new edits during launch", "recovered bravo"])(
    "preserves a pending recovered draft when its note is opened during launch (HOT-07; live=%s)",
    async (liveContent) => {
      localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/a.md" }, { path: "C:/b.md" }], activeIndex: 0 }));
      localStorage.setItem("paperling.buffer-backup.v1", JSON.stringify([
        { filePath: "C:/b.md", fileName: "b.md", content: "recovered bravo", originalContent: "bravo" },
      ]));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let backgroundReads = 0;
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === "get_cli_file") return null;
        if (command === "read_file") {
          const path = (args as { path: string }).path;
          if (path === "C:/b.md" && ++backgroundReads === 1) await gate;
          return files.get(path);
        }
        return 30;
      });
      vi.useFakeTimers();
      const { result } = await restoreFirstFrame();
      expect(backgroundReads).toBe(1);
      expect(result.current.content).toBe("alpha");
      expect(result.current.booting).toBe(true);
      await act(() => result.current.loadFile("C:/b.md"));
      act(() => result.current.setContent(liveContent));
      const userTab = result.current.activeTabId;
      await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.booting).toBe(false);
      expect(result.current.activeTabId).toBe(userTab);
      expect(result.current.content).toBe(liveContent);
      expect(result.current.tabs.filter((tab) => tab.filePath === "C:/b.md")).toHaveLength(1);
      const recovered = result.current.tabs.filter((tab) => tab.filePath === null);
      if (liveContent === "recovered bravo") {
        expect(recovered).toHaveLength(0);
      } else {
        expect(recovered).toEqual([expect.objectContaining({
          filePath: null, fileName: "Recovered b.md", content: "recovered bravo", originalContent: "", knownMtime: 0,
        })]);
        expect(result.current.collectDirtyTabs()).toContainEqual(expect.objectContaining({
          id: recovered[0].id, filePath: null, content: "recovered bravo",
        }));
      }
      // The next mirror must retain both versions. Even when the live text
      // matches, replacing the legacy full baseline proves a mirror ran.
      await pass(799);
      expect(loadBufferBackups()).toMatchObject([{ filePath: "C:/b.md", originalContent: "bravo" }]);
      await pass(1);
      const backups = loadBufferBackups();
      if (liveContent === "recovered bravo") {
        expect(backups).toMatchObject([{ originalHash: expect.any(String), originalLength: "bravo".length }]);
      }
      expect(backups).toContainEqual(expect.objectContaining({
        filePath: liveContent === "recovered bravo" ? "C:/b.md" : null, content: "recovered bravo",
      }));
      if (liveContent !== "bravo") expect(backups.some((backup) => backup.content === liveContent)).toBe(true);
    },
  );

  it("recovers a backup with an unreadable disk path as a dirty untitled buffer (HOT-05)", async () => {
    seedBackup("alpha");
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === "read_file") throw new Error("file missing");
      return null;
    });
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.content).toBe("alpha plus unsaved work");
    expect(result.current.filePath).toBeNull();
    expect(result.current.isDirty).toBe(true);
  });
});

describe("useFileSession Android write-back & dirty guard (#305, ANDR-02)", () => {
  const CACHE_PATH = "/data/user/0/com.paperling/cache/open/deadbeef/tmp.md";
  const win = window as unknown as {
    PaperlingAndroid?: { syncToSource?: (path: string, text: string, id: string, expected: string) => void };
    __paperlingOnSyncResult?: (ok: boolean, error: string | null, id: string, revision?: string) => boolean;
  };

  afterEach(() => {
    delete win.PaperlingAndroid;
    delete win.__paperlingOnSyncResult;
  });

  it.each(["resume", "switch"])("revokes a background write during Android encoding (%s, CLOSE-07)", async (change) => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const encoding = new Promise<void>((resolve) => { release = resolve; });
      let encodes = 0;
      (invoke as Mock).mockReset().mockImplementation(async (command: string) => {
        if (command === "read_file") {
          return { path: CACHE_PATH, name: "tmp.md", content: "before", size: 6, line_count: 1, modified: 10 };
        }
        if (command === "get_file_info") return { modified: 10 };
        if (command === "encode_document") {
          if (++encodes === 1) await encoding;
          return null;
        }
        return 30;
      });
      const synced: string[] = [];
      win.PaperlingAndroid = {
        syncToSource: (_path, text, id) => {
          synced.push(text);
          win.__paperlingOnSyncResult!(true, null, id);
        },
      };
      const showToast = vi.fn();
      const settings = options({ autoSaveEnabled: true, showToast });
      const { result } = renderHook(() => useFileSession(settings));
      await act(() => result.current.loadFile(CACHE_PATH));
      const id = result.current.activeTabId!;
      act(() => { result.current.setContent("draft"); result.current.handleNewFile(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(encodes).toBe(1);

      if (change === "switch") act(() => result.current.activateTab(id));
      await act(async () => {
        if (change === "resume") {
          result.current.pauseAutosave(true);
          result.current.pauseAutosave(false);
        }
        release();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(synced).toEqual([]);
      expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
      expect(showToast).not.toHaveBeenCalledWith(expect.any(String), "error");
      expect(result.current.collectDirtyTabs()).toHaveLength(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(encodes).toBe(2);
      expect(synced).toEqual(["draft"]);
      expect(result.current.collectDirtyTabs()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["manual", "active", "background", "retarget", "overlap"])("guards the owner of an Undo after a provider-only save (%s, ANDR-22)", async (source) => {
    localStorage.clear();
    vi.useFakeTimers();
    const cache = "a".repeat(64);
    const provider = "b".repeat(64);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let writes = 0;
    (invoke as Mock).mockReset().mockImplementation(async (command: string) => {
      if (command === "read_file") {
        return { path: CACHE_PATH, name: "tmp.md", content: "A", size: 1, line_count: 1, modified: 10, revision: cache };
      }
      if (command === "get_file_info") return { modified: 10 };
      if (command === "encode_document") return null;
      if (command === "save_file" && ++writes === 1) {
        await pending;
        throw new Error("Cache unavailable");
      }
      return { modified: 11, revision: cache, encoding: "utf-8" };
    });
    const sync = vi.fn((_path: string, text: string, id: string, _expected: string) => {
      win.__paperlingOnSyncResult!(true, null, id, text === "B" ? provider : cache);
    });
    win.PaperlingAndroid = { syncToSource: sync };
    const copy = "/data/user/0/com.paperling/notes/copy.md";
    const settings = options({ autoSaveEnabled: source !== "manual", promptSavePath: async () => copy });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile(CACHE_PATH));
    const owner = result.current.activeTabId!;
    act(() => result.current.setContent("B"));
    if (source === "background") act(() => result.current.handleNewFile());
    let manual: Promise<void> | undefined;
    if (source === "manual") act(() => { manual = result.current.handleSaveFile(); });
    await pass(1500);
    expect(writes).toBe(1);
    expect(sync).toHaveBeenCalledWith(CACHE_PATH, "B", expect.any(String), cache);

    // Undo cancels an autosave effect. The provider has already committed B.
    if (source === "background") act(() => result.current.activateTab(owner));
    if (source === "overlap") {
      // Let the background batch start its stat behind the active write.
      // Only the original write may warn. The tab still owns its last edit.
      act(() => result.current.handleNewFile());
      await pass(1500);
      (settings.showToast as Mock).mockClear();
      await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
      expect(settings.showToast).toHaveBeenCalledTimes(1);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(writes).toBe(1);
      act(() => result.current.activateTab(owner));
    }
    act(() => result.current.setContent("A"));
    if (source === "active") act(() => result.current.handleNewFile());
    if (source === "retarget") await act(() => result.current.handleSaveAs());
    if (source !== "overlap") await act(async () => { release(); await manual; await vi.advanceTimersByTimeAsync(0); });
    if (source === "retarget") {
      expect(result.current.filePath).toBe(copy);
      expect(result.current.isDirty).toBe(false);
      expect(result.current.collectDirtyTabs()).toEqual([]);
      return;
    }
    expect(settings.showToast).toHaveBeenCalledWith(expect.stringContaining("Use Save As"), "error");
    expect(result.current.isSaving()).toBe(false);
    expect(result.current.collectDirtyTabs()).toEqual([{ id: owner, filePath: CACHE_PATH, fileName: "tmp.md", content: "A" }]);
    await pass(800);
    expect(loadBufferBackups()).toEqual([expect.objectContaining({ filePath: null, content: "A" })]);
    if (source === "active") {
      expect(result.current.isDirty).toBe(false);
      act(() => result.current.handleTabMenuAction("closeOthers", result.current.activeTabId!));
      expect(result.current.tabs).toHaveLength(2);
      act(() => result.current.activateTab(owner));
    }
    expect(result.current.isDirty).toBe(true);
    act(() => result.current.closeTab(owner));
    expect(result.current.closeTabPrompt?.id).toBe(owner);
    act(() => result.current.cancelCloseTab());
    act(() => result.current.setContent("C"));
    if (source === "background") act(() => result.current.handleNewFile());
    await pass(2000);
    expect(sync).toHaveBeenCalledTimes(1);
    if (source === "background") act(() => result.current.activateTab(owner));
    act(() => result.current.setContent("A"));
    await act(() => result.current.handleSaveFile());
    expect(sync).toHaveBeenLastCalledWith(CACHE_PATH, "A", expect.any(String), `${cache}:${provider}`);
    expect(writes).toBe(2);
    expect(result.current.isDirty).toBe(false);
    expect(result.current.collectDirtyTabs()).toEqual([]);
    await pass(800);
    expect(loadBufferBackups()).toEqual([]);
  });

  it.each(["older", "A"])("preserves the Android Undo's recovery slot after a delayed boot read of %s (ANDR-22)", async (delayed) => {
    vi.useFakeTimers();
    __resetBootForTests();
    localStorage.clear();
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/a.md" }, { path: CACHE_PATH }], activeIndex: 0 }));
    saveBufferBackups([{ filePath: CACHE_PATH, fileName: "tmp.md", content: "A", originalContent: "older" }]);
    const cache = "a".repeat(64);
    const provider = "b".repeat(64);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    let writes = 0;
    (invoke as Mock).mockReset().mockImplementation(async (command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) {
        if (args.path !== CACHE_PATH) return files.get(args.path);
        const live = { path: CACHE_PATH, name: "tmp.md", content: "A", size: 1, line_count: 1, modified: 10, revision: cache };
        if (++reads > 1) return live;
        await gate;
        return { ...live, content: delayed, modified: 9, revision: "c".repeat(64) };
      }
      if (command === "get_file_info") return { modified: 10 };
      if (command === "save_file") {
        if (++writes === 1) throw new Error("Cache unavailable");
        return { modified: 11, revision: cache, encoding: "utf-8" };
      }
      return null;
    });
    const sync = vi.fn((_path: string, text: string, id: string, _expected: string) => {
      win.__paperlingOnSyncResult!(true, null, id, text === "B" ? provider : cache);
    });
    win.PaperlingAndroid = { syncToSource: sync };
    const copy = "/data/user/0/com.paperling/notes/copy.md";
    const settings = options({ restoreOnMount: true, promptSavePath: async () => copy });
    const { result } = renderHook(() => useFileSession(settings));
    await pass(0);
    await pass(16);
    expect(reads).toBe(1);
    await act(() => result.current.loadFile(CACHE_PATH));
    act(() => result.current.setContent("B"));
    await act(() => result.current.handleSaveFile());
    act(() => result.current.setContent("A"));
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.booting).toBe(false);
    expect(result.current.conflictPrompt).toBeNull();
    expect(result.current.collectDirtyTabs()).toHaveLength(1);

    // Only the older, smaller recovery row fits. It must follow this tab
    // even though recovery now stores it as a detached draft.
    const real = Storage.prototype.setItem;
    const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === "paperling.buffer-backup.v1" && value.length > 500) throw new DOMException("full", "QuotaExceededError");
      real.call(this, key, value);
    });
    try {
      act(() => result.current.setContent("C".repeat(1000)));
      await pass(800);
      expect(loadBufferBackups()).toEqual([expect.objectContaining({ content: "A", filePath: null })]);
    } finally { quota.mockRestore(); }
    act(() => result.current.setContent("A"));
    if (delayed === "older") {
      await act(() => result.current.handleSaveFile());
      expect(sync).toHaveBeenLastCalledWith(CACHE_PATH, "A", expect.any(String), `${cache}:${provider}`);
    } else {
      act(() => { result.current.retargetPaths(CACHE_PATH, null); });
      expect(result.current.filePath).toBeNull();
      expect(result.current.tabs.find((tab) => tab.id === result.current.activeTabId)?.providerPending).toBeFalsy();
      expect(result.current.isDirty).toBe(true);
      await act(() => result.current.handleSaveAs());
      expect(result.current.filePath).toBe(copy);
      expect(sync).toHaveBeenCalledTimes(1);
    }
    expect(result.current.isDirty).toBe(false);
  });

  it("keeps the tab dirty and warns on close when Android write-back fails, and writes back when it succeeds", async () => {
    (invoke as Mock).mockReset().mockImplementation(async (command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path === CACHE_PATH) {
        return { path: CACHE_PATH, name: "tmp.md", content: "test", size: 4, line_count: 1, modified: 10 };
      }
      if (command === "get_file_info") return { modified: 10 };
      return 30;
    });

    const synced: string[] = [];
    let failSync = true;
    let attempts = 0;
    win.PaperlingAndroid = {
      syncToSource: (_path, text, id) => {
        attempts++;
        if (failSync) {
          win.__paperlingOnSyncResult!(false, "Could not write back to device file", id);
        } else {
          synced.push(text);
          win.__paperlingOnSyncResult!(true, null, id);
        }
      },
    };

    vi.useFakeTimers();
    const showToast = vi.fn();
    const settings = options({ autoSaveEnabled: true, showToast });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile(CACHE_PATH));
    act(() => result.current.setContent("test\nadd line"));

    // A failed provider write must leave the cache untouched and the tab dirty.
    await pass(1499);
    expect(attempts).toBe(0);
    await pass(1);
    expect(attempts).toBe(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Could not save back to the original file"), "error");
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
    expect(result.current.isDirty).toBe(true);

    act(() => result.current.closeTab(result.current.activeTabId!));
    expect(result.current.closeTabPrompt?.fileName).toBe("tmp.md");
    act(() => result.current.cancelCloseTab());

    // Once write-back succeeds, manual save / autosave syncs back and clears isDirty.
    failSync = false;
    await act(() => result.current.handleSaveFile());
    expect(attempts).toBe(2);
    expect(synced).toEqual(["test\nadd line"]);
    expect(invoke).toHaveBeenCalledWith("save_file", { path: CACHE_PATH, content: "test\nadd line" });
    expect(result.current.isDirty).toBe(false);

    act(() => result.current.closeTab(result.current.activeTabId!));
    expect(result.current.closeTabPrompt).toBeNull();
    expect(result.current.tabs).toHaveLength(0);
  });

  it("handles same-tick setContent + handleNewFile, checks disk conflict on Save-and-close, and leaves switched-to tabs intact during Save As (TABS-21)", async () => {
    let releasePrompt!: (p: string | null) => void;
    const promptSavePath = vi.fn(() => new Promise<string | null>((r) => { releasePrompt = r; }));
    (invoke as Mock).mockReset().mockImplementation(async (command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) return files.get(args.path);
      if (command === "get_file_info") return { modified: 10 };
      return 30;
    });

    const { result } = renderHook(() => useFileSession(options({ promptSavePath })));
    // 1. Same-tick setContent -> handleNewFile must preserve the typed untitled text in tab 0.
    act(() => {
      result.current.handleNewFile();
      result.current.setContent("same-tick draft");
      result.current.handleNewFile();
    });
    expect(result.current.tabs).toHaveLength(2);
    expect(result.current.tabs[0].content).toBe("same-tick draft");

    // 2. Switching away while Save As prompt is open must update origin tab, not the switched-to tab.
    await act(() => result.current.loadFile("C:/b.md"));
    const bId = result.current.activeTabId!;
    act(() => result.current.activateTab(result.current.tabs[0].id));
    let savingAs: Promise<void> = Promise.resolve();
    act(() => { savingAs = result.current.handleSaveAs(); });
    act(() => result.current.activateTab(bId));
    await act(async () => { releasePrompt("C:/saved-draft.md"); await savingAs; });
    expect(result.current.activeTabId).toBe(bId);
    expect(result.current.filePath).toBe("C:/b.md");
    expect(result.current.tabs[0].filePath).toBe("C:/saved-draft.md");
    expect(result.current.tabs[0].content).toBe("same-tick draft");

    // 3. checkTabDiskChanged catches external edits before close-all overwrite.
    act(() => result.current.setContent("dirty b"));
    (invoke as Mock).mockImplementation(async (command: string) => {
      if (command === "get_file_info") return { modified: 999 };
      return 30;
    });
    const conflictMtime = await act(() => result.current.checkTabDiskChanged(bId));
    expect(conflictMtime).toBe(999);
    expect(result.current.conflictPrompt?.diskMtime).toBe(999);
  });

  it("does not publish an obsolete Downloads snapshot after a delayed filename prompt", async () => {
    const bridge = { saveToDownloads: vi.fn() };
    const win = window as unknown as { PaperlingAndroid?: typeof bridge };
    win.PaperlingAndroid = bridge;
    try {
      let resolve!: (value: string) => void;
      const promptSavePath = () => new Promise<string>((answer) => { resolve = answer; });
      const { result } = renderHook(() => useFileSession(options({ promptSavePath })));
      act(() => result.current.handleNewFile());
      act(() => result.current.setContent("old"));
      let save!: Promise<void>;
      act(() => { save = result.current.handleSaveAs(); });
      act(() => result.current.setContent("current"));
      await act(async () => { resolve(makeDownloadsSentinel("note.md")); await save; });
      expect(bridge.saveToDownloads).not.toHaveBeenCalled();
      expect(result.current.content).toBe("current");
      expect(result.current.isDirty).toBe(true);
    } finally {
      delete win.PaperlingAndroid;
    }
  });

  it("passes text/html MIME for HTML files and text/markdown for Markdown files in saveViaDownloads (#319)", async () => {
    const bridgeCalls: Array<{ name: string; content: string; mime: string }> = [];
    const androidWin = window as unknown as {
      PaperlingAndroid?: {
        saveToDownloads?: (name: string, content: string, mime: string, requestId: string, mirror: boolean) => void;
      };
      __paperlingOnSaveResult?: (ok: boolean, a: string | null, b: string | null, requestId: string) => void;
    };
    androidWin.PaperlingAndroid = {
      saveToDownloads: (name, content, mime, requestId) => {
        bridgeCalls.push({ name, content, mime });
        androidWin.__paperlingOnSaveResult?.(true, `/data/user/0/com.paperling/cache/open/dl/${name}`, name, requestId);
      },
    };
    try {
      (invoke as Mock).mockReset().mockImplementation(async (command: string, { path }: { path: string }) => {
        if (command !== "read_file") throw new Error("Downloads should not be written twice");
        return { path, content: bridgeCalls.at(-1)?.content, modified: 40, revision: "downloaded", encoding: "utf-8" };
      });
      let nextSelection = makeDownloadsSentinel("report.html");
      const promptSavePath = vi.fn(async () => nextSelection);
      const { result } = renderHook(() => useFileSession(options({ promptSavePath })));

      act(() => result.current.handleNewFile());
      act(() => result.current.setContent("<h1>Report</h1>"));
      await act(() => result.current.handleSaveAs());

      nextSelection = makeDownloadsSentinel("notes");
      act(() => result.current.handleNewFile());
      act(() => result.current.setContent("# Notes"));
      await act(() => result.current.handleSaveAs());

      expect(result.current.filePath).toMatch(/notes\.md$/);
      expect(result.current.isDirty).toBe(false);
      expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
      expect(bridgeCalls).toEqual([
        { name: "report.html", content: "<h1>Report</h1>", mime: "text/html" },
        { name: "notes.md", content: "# Notes", mime: "text/markdown" },
      ]);
    } finally {
      delete androidWin.PaperlingAndroid;
      delete androidWin.__paperlingOnSaveResult;
    }
  });
});

describe("useFileSession race safety, batching & compact backups", () => {
  beforeEach(() => {
    localStorage.clear();
    __resetBootForTests();
    (invoke as Mock).mockReset().mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_cli_file") return Promise.resolve(null);
      if (command === "read_file" && args?.path) return Promise.resolve(files.get(args.path));
      return Promise.resolve(30);
    });
  });

  it("keeps the newest navigation in charge during a slow open (NAV-16)", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/b.md"));
    let finish!: () => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(files.get("C:/a.md"));
    }));
    let opening!: Promise<boolean>;
    act(() => { opening = result.current.loadFile("C:/a.md"); });
    const check = result.current.beginLink();
    let navigated = true;
    await act(async () => { finish(); navigated = await opening; });
    expect(navigated).toBe(false);
    expect(result.current.filePath).toBe("C:/b.md");
    expect(result.current.getOpenBuffer("C:/a.md")).toBe("alpha");
    expect(check()).toBe(true);
    result.current.beginLink();
    expect(check()).toBe(false);
  });

  it("reports current text to Reader and AI before React's next render", () => {
    const { result } = renderHook(() => useFileSession(options()));
    const read = result.current.getLiveNote;
    act(() => {
      result.current.handleNewFile();
      result.current.setContent("same tick");
      expect(read()).toBe("same tick");
    });
    expect(result.current.getLiveNote).toBe(read);
  });

  it("appends a slow loadFileDirect in the background if the user started a new tab mid-read", async () => {
    let releaseSlow!: () => void;
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path === "C:/a.md") {
        return new Promise((resolve) => {
          releaseSlow = () => resolve(files.get("C:/a.md"));
        });
      }
      return Promise.resolve(30);
    });

    const { result } = renderHook(() => useFileSession(options()));
    let slowLoad: Promise<unknown> = Promise.resolve();
    act(() => { slowLoad = result.current.loadFile("C:/a.md"); });
    expect(result.current.isLoading).toBe(true);

    // User opens a fresh Untitled buffer and types while C:/a.md is still reading.
    act(() => {
      result.current.handleNewFile();
      result.current.setContent("live edits stay active");
    });
    const activeId = result.current.activeTabId;

    await act(async () => {
      releaseSlow();
      await slowLoad;
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.activeTabId).toBe(activeId);
    expect(result.current.content).toBe("live edits stay active");
    expect(result.current.tabs.some((tab) => tab.filePath === "C:/a.md" && tab.content === "alpha")).toBe(true);
  });

  it("shows an older open when a newer tab has already opened and closed", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    let release!: () => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(files.get("C:/a.md"));
    }));
    let older!: Promise<boolean>;
    act(() => { older = result.current.loadFile("C:/a.md"); });
    await act(() => result.current.loadFile("C:/b.md"));
    act(() => result.current.closeTab(result.current.activeTabId!));
    let shown = false;
    await act(async () => { release(); shown = await older; });
    expect(shown).toBe(true);
    expect(result.current.tabs.map((tab) => tab.filePath)).toEqual(["C:/a.md"]);
    expect(result.current.activeTabId).toBe(result.current.tabs[0].id);
    expect(result.current.hasFile).toBe(true);
    expect(result.current.content).toBe("alpha");
  });

  it.each([false, true])("acknowledges the foreground request for a shared path (newer first=%s)", async (newerFirst) => {
    const { result } = renderHook(() => useFileSession(options()));
    const path = "C:/a.md";
    const release: Array<() => void> = [];
    (invoke as Mock).mockImplementation(async (cmd: string) => {
      if (cmd !== "read_file") return null;
      await new Promise<void>((resolve) => { release.push(resolve); });
      return files.get(path);
    });
    const reads: Promise<boolean>[] = [];
    act(() => { reads.push(result.current.loadFile(path), result.current.loadFile(path)); });
    const first = newerFirst ? 1 : 0;
    let shown = false;
    await act(async () => { release[first](); shown = await reads[first]; });
    expect(shown).toBe(true);
    act(() => result.current.setContent("edited before the other read"));
    await act(async () => { release[1 - first](); shown = await reads[1 - first]; });
    expect(shown).toBe(!newerFirst);
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.content).toBe("edited before the other read");
  });

  it("filling an empty window from an older selection leaves the newer read in charge", async () => {
    (open as Mock).mockResolvedValueOnce(["C:/a.md", "C:/b.md"]);
    let releaseA!: () => void;
    let releaseC!: () => void;
    const first = new Promise<void>((resolve) => { releaseA = resolve; });
    const last = new Promise<void>((resolve) => { releaseC = resolve; });
    (invoke as Mock).mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd !== "read_file" || !args?.path) return null;
      if (args.path === "C:/a.md") await first;
      if (args.path === "C:/c.md") {
        await last;
        return { ...files.get("C:/b.md")!, path: args.path, name: "c.md", content: "charlie" };
      }
      return files.get(args.path);
    });
    const { result } = renderHook(() => useFileSession(options()));
    let batch!: Promise<void>;
    await act(async () => { batch = result.current.handleOpenFile(); });
    expect(result.current.isPathInUse("C:/b.md", false)).toBe(true);
    let latest!: Promise<boolean>;
    act(() => { latest = result.current.loadFile("C:/c.md"); });
    await act(async () => { releaseA(); await batch; });
    expect(result.current.filePath).toBe("C:/b.md");
    act(() => result.current.setContent("edited bravo"));
    await act(async () => { releaseC(); await latest; });
    expect(result.current.filePath).toBe("C:/c.md");
    expect(result.current.getOpenBuffer("C:/b.md")).toBe("edited bravo");
  });

  it("does not resurrect an independently opened and closed note after an older read", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    let finish!: () => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(files.get("C:/a.md"));
    }));
    let older!: Promise<boolean>;
    act(() => { older = result.current.loadFile("C:/a.md"); });
    await act(() => result.current.loadFile("C:/a.md"));
    act(() => result.current.closeTab(result.current.activeTabId!));
    await act(async () => { finish(); await older; });
    expect(result.current.tabs).toHaveLength(0);
    expect(result.current.hasFile).toBe(false);
  });

  it("keeps dropped images on the original note across same-tick switches and preserves both drafts", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/b.md"));
    const b = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/a.md"));
    const a = result.current.activeTabId!;
    const batch = result.current.beginDocumentDrop([]);
    try {
      expect(batch.imageOrigin).toMatchObject({ filePath: "C:/a.md", activeTabId: a });
      act(() => {
        result.current.setContent("edited alpha");
        expect(batch.canInsertImage()).toBe(true);
        result.current.activateTab(b);
        expect(batch.canInsertImage()).toBe(false);
        result.current.setContent("edited bravo");
        result.current.activateTab(a);
        expect(batch.canInsertImage()).toBe(false);
      });
      expect(result.current.getOpenBuffer("C:/a.md")).toBe("edited alpha");
      expect(result.current.getOpenBuffer("C:/b.md")).toBe("edited bravo");
    } finally { batch.release(); }
  });

  it.each(["normal", "link", "switch", "close"])("takes drop intent before delayed path inspection (%s)", async (choice) => {
    const a = "C:/a.md";
    const b = "C:/b.md";
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile(b));
    const batch = result.current.beginDocumentDrop([a, b]);
    try {
      // A newer action can happen while get_file_info classifies the drop.
      const link = choice === "link" ? result.current.beginLink() : undefined;
      if (choice === "close" || choice === "switch") {
        await act(() => result.current.loadFile(a));
        if (choice === "close") act(() => result.current.closeTab(result.current.activeTabId!));
        else act(() => result.current.activateTab(result.current.tabs[0].id));
      }
      await act(() => batch.open(a));
      expect(result.current.filePath).toBe(choice === "normal" ? a : b);
      expect(result.current.getOpenBuffer(a)).toBe(choice === "close" ? null : "alpha");
      await act(() => batch.open(b));
      expect(result.current.filePath).toBe(b);
      if (link) expect(link()).toBe(true);
    } finally { batch.release(); }
  });

  it("skips a dismissed seventh file while earlier picker reads are blocked", async () => {
    const paths = Array.from({ length: 6 }, (_, i) => `C:/batch-${i}.md`);
    const b = "C:/b.md";
    (open as Mock).mockResolvedValueOnce([...paths, b]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    (invoke as Mock).mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd !== "read_file" || !args?.path) return null;
      if (args.path === b) { reads++; return files.get(b); }
      if (args.path === paths[0]) await gate;
      return { ...files.get("C:/a.md")!, path: args.path, name: args.path.slice(3) };
    });
    const { result } = renderHook(() => useFileSession(options()));
    let batch!: Promise<void>;
    await act(async () => { batch = result.current.handleOpenFile(); });
    expect(result.current.isPathInUse(b, false)).toBe(true);
    await act(() => result.current.loadFile(b));
    act(() => result.current.closeTab(result.current.activeTabId!));
    await act(async () => { release(); await batch; });
    expect(reads).toBe(1);
    expect(result.current.tabs.map((tab) => tab.filePath)).toEqual(paths);
    expect(result.current.filePath).toBe(paths[5]);
    expect(result.current.isPathInUse(b, false)).toBe(false);
  });

  it("opens multiple selected files in parallel and activates the last selected file", async () => {
    (open as Mock).mockResolvedValueOnce(["C:/a.md", "C:/b.md"]);
    const { result } = renderHook(() => useFileSession(options()));

    await act(() => result.current.handleOpenFile());

    expect(result.current.tabs.map((tab) => tab.filePath)).toEqual(["C:/a.md", "C:/b.md"]);
    expect(result.current.filePath).toBe("C:/b.md");
    expect(result.current.content).toBe("bravo");
  });

  it("recovers compact fingerprint backups cleanly and detects post-crash disk changes", async () => {
    // 1. Disk still matches original baseline -> restores dirty with no conflict.
    saveBufferBackups([
      { filePath: "C:/a.md", fileName: "a.md", content: "unsaved compact work", originalContent: "alpha" },
    ]);
    const first = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(first.result.current.booting).toBe(false));
    expect(first.result.current.content).toBe("unsaved compact work");
    expect(first.result.current.isDirty).toBe(true);
    expect(first.result.current.conflictPrompt).toBeNull();
    first.unmount();

    // 2. Disk changed after crash -> raises conflict and parks autosave.
    __resetBootForTests();
    saveBufferBackups([
      { filePath: "C:/a.md", fileName: "a.md", content: "unsaved compact work", originalContent: "older baseline" },
    ]);
    const second = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(second.result.current.booting).toBe(false));
    expect(second.result.current.isDirty).toBe(true);
    expect(second.result.current.conflictPrompt?.fileName).toBe("a.md");
    expect(second.result.current.isAutosaveParked("C:/a.md")).toBe(true);
  });

  it("skips localStorage backup writes on clean tab switches when no backups exist", async () => {
    vi.useFakeTimers();
    const settings = options();
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/a.md"));
    const aId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/b.md"));

    const removeItem = vi.spyOn(Storage.prototype, "removeItem");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    try {
      act(() => result.current.activateTab(aId));
      await pass(900);
      expect(removeItem.mock.calls.filter(([k]) => k === "paperling.buffer-backup.v1")).toHaveLength(0);
      expect(setItem.mock.calls.filter(([k]) => k === "paperling.buffer-backup.v1")).toHaveLength(0);
    } finally {
      removeItem.mockRestore();
      setItem.mockRestore();
    }
  });
});

// A small disk with mtimes, so each guard sees what the real one would.
describe("useFileSession and Paperling's own writes (EXT-17/18/19)", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  let disk: Map<string, { content: string; modified: number }>;
  let clock: number;
  // EXT-30. Stand in for Rust's nonempty byte revision, even for a blank file.
  const revisionOf = (content: string) => `rev:${content}`;
  /** Set to hold the reply to save_file after the bytes are on disk. */
  let holdSave: Promise<void> | null;
  let readError: string | null;

  beforeEach(() => {
    localStorage.clear();
    clock = 1000;
    holdSave = null;
    readError = null;
    disk = new Map([
      ["C:/own-a.md", { content: "alpha", modified: 100 }],
      ["C:/own-b.md", { content: "bravo", modified: 200 }],
    ]);
    (invoke as Mock).mockReset().mockImplementation(async (command: string, args?: {
      path: string; content?: string; createOnly?: boolean; withRevision?: boolean; expectedRevision?: string;
    }) => {
      const entry = args && disk.get(args.path);
      if (command === "save_file") {
        // Match save_file and save_checked. Only an exclusive create may
        // omit the revision. A missing target cannot satisfy a replacement.
        const { path, createOnly, expectedRevision } = args!;
        if (createOnly && entry) throw `File already exists: ${path}`;
        if (createOnly ? expectedRevision != null : !entry || expectedRevision !== revisionOf(entry.content)) {
          throw `File changed: ${path}`;
        }
        const content = args!.content!;
        const modified = ++clock;
        disk.set(path, { content, modified });
        if (holdSave) await holdSave;
        return { modified, revision: revisionOf(content), encoding: "utf-8" };
      }
      if (command === "get_file_info") {
        if (!entry) throw "File not found";
        return { modified: entry.modified, revision: args?.withRevision ? revisionOf(entry.content) : undefined };
      }
      if (command === "read_file") {
        if (readError) throw readError;
        if (!entry) throw "File not found";
        return { path: args!.path, name: args!.path.split("/").pop(), content: entry.content, revision: revisionOf(entry.content), size: entry.content.length, line_count: 1, modified: entry.modified };
      }
      return null;
    });
  });

  const hold = () => {
    let release!: () => void;
    holdSave = new Promise<void>((r) => { release = r; });
    return async () => {
      holdSave = null;
      await act(async () => { release(); if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0); });
    };
  };
  const saves = () => (invoke as Mock).mock.calls.filter(([command]) => command === "save_file").map(([, args]) => args.content);

  it.each(["cancel", "unmount"])("revokes a tab save during its final stat (%s, CLOSE-07)", async (how) => {
    const { result, unmount } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("unsaved"));
    act(() => result.current.closeTab(result.current.activeTabId!));
    let release!: () => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ modified: 100 });
    }));
    let saving!: Promise<void>;
    await act(async () => { saving = result.current.handleSaveCloseTab(); });
    expect(invoke).toHaveBeenLastCalledWith("get_file_info", { path: "C:/own-a.md" });
    if (how === "unmount") unmount();
    else act(() => result.current.cancelCloseTab());
    await act(async () => { release(); await saving; });
    expect(saves()).toEqual([]);
    expect(disk.get("C:/own-a.md")?.content).toBe("alpha");
  });

  it.each(["stat", "question"])("revokes window Save As during the destination %s (CLOSE-07)", async (stage) => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("unsaved"));
    act(() => { result.current.setWindowClose("saving"); });
    const owner = result.current.windowClose!;
    let release!: () => void;
    (ask as Mock).mockReset();
    if (stage === "stat") {
      (invoke as Mock).mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve({ revision: revisionOf("bravo") });
      }));
    } else {
      (ask as Mock).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(true); }));
    }
    let saving!: Promise<string | null>;
    await act(async () => {
      saving = result.current.saveSelection(result.current.activeTabId!, "C:/own-a.md", "C:/own-b.md",
        "unsaved", "own-a.md", { stillWanted: owner.current });
      await tick();
    });
    expect(release).toBeTypeOf("function");
    act(() => { result.current.setWindowClose(null); result.current.setWindowClose("prompt"); });
    const next = result.current.windowClose;
    await act(async () => { release(); expect(await saving).toBeNull(); });
    expect(ask).toHaveBeenCalledTimes(stage === "stat" ? 0 : 1);
    expect(result.current.windowClose).toBe(next);
    expect(saves()).toEqual([]);
    expect(disk.get("C:/own-b.md")?.content).toBe("bravo");
    expect(result.current.isDirty).toBe(true);
  });

  it("preserves Keep mine after a cancelled stat on a file without timestamps (CLOSE-07)", async () => {
    const path = "C:/own-a.md";
    const { result } = renderHook(() => useFileSession(options()));
    disk.set(path, { content: "base", modified: 0 });
    await act(() => result.current.loadFile(path));
    act(() => result.current.setContent("mine"));
    disk.set(path, { content: "reviewed", modified: 0 });
    await act(() => result.current.handleSaveFile());
    expect(result.current.conflictPrompt).not.toBeNull();
    const record = vi.spyOn(fileHistory, "record").mockResolvedValue(true);
    try {
      await act(() => result.current.handleConflictKeepMine());
      act(() => { result.current.setWindowClose("prompt"); });
      const owner = result.current.windowClose!;
      let release!: () => void;
      (invoke as Mock).mockClear().mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve({ modified: 0 });
      }));
      const check = result.current.checkTabDiskChanged(result.current.activeTabId!, owner.current);
      act(() => { result.current.setWindowClose(null); });
      await act(async () => { release(); expect(await check).toBe(0); });
      expect(invoke).toHaveBeenCalledTimes(1);
      await act(() => result.current.handleSaveFile());
      expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({ expectedRevision: revisionOf("reviewed") }));
      expect(saves()).toEqual(["mine"]);
      expect(result.current.conflictPrompt).toBeNull();
    } finally {
      record.mockRestore();
    }
  });

  it.each([false, true])("pauses only the questioned tab and debounces again after Cancel (background=%s, CLOSE-07)", async (background) => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: true });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/own-b.md"));
    const sibling = result.current.activeTabId!;
    act(() => result.current.setContent("other note"));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const id = result.current.activeTabId!;
    act(() => result.current.setContent("waiting"));
    if (background) act(() => result.current.activateTab(sibling));
    await pass(1499);
    act(() => result.current.closeTab(id));
    await pass(6000);
    expect(saves()).toEqual(["other note"]);
    expect(loadBufferBackups().some((draft) => draft.content === "waiting")).toBe(true);
    expect(disk.get("C:/own-a.md")?.content).toBe("alpha");

    act(() => result.current.cancelCloseTab());
    await pass(1499);
    expect(saves()).toEqual(["other note"]);
    await pass(1);
    expect(saves()).toEqual(["other note", "waiting"]);
    expect(result.current.collectDirtyTabs()).toEqual([]);
  });

  it.each(["save", "discard"])("honors %s after a long tab question and a switch (CLOSE-07)", async (choice) => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: true });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const id = result.current.activeTabId!;
    act(() => result.current.setContent("decide first"));
    act(() => result.current.closeTab(id));
    await act(() => result.current.loadFile("C:/own-b.md"));
    await pass(5000);
    expect(saves()).toEqual([]);
    expect(loadBufferBackups().map((draft) => draft.content)).toEqual(["decide first"]);
    if (choice === "save") await act(() => result.current.handleSaveCloseTab());
    else {
      act(() => result.current.handleDiscardCloseTab());
      expect(loadBufferBackups()).toEqual([]);
    }
    await pass(5000);
    expect(result.current.tabs.map((tab) => tab.filePath)).toEqual(["C:/own-b.md"]);
    expect(saves()).toEqual(choice === "save" ? ["decide first"] : []);
    expect(disk.get("C:/own-a.md")?.content).toBe(choice === "save" ? "decide first" : "alpha");
  });

  it.each(["tab", "background", "window", "reopen", "clean", "cancel"])("revokes an outstanding autosave stat on close (%s, CLOSE-07)", async (scope) => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: true });
    const { result } = renderHook(() => useFileSession(settings));
    const path = "C:/own-a.md";
    await act(() => result.current.loadFile(path));
    const id = result.current.activeTabId!;
    act(() => result.current.setContent("pending"));
    if (scope === "background") await act(() => result.current.loadFile("C:/own-b.md"));

    const answer = vi.mocked(invoke).getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let blocked = true;
    let waiting = false;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (blocked && command === "get_file_info" && (args as { path: string }).path === path) {
        // Return the metadata from the time of the blocked request.
        const snapshot = await answer(command, args);
        waiting = true;
        await gate;
        return snapshot;
      }
      return answer(command, args);
    });
    await pass(1500);
    expect(waiting).toBe(true);
    blocked = false;
    // The stat can belong to the previous edit when a user closes the tab.
    if (scope === "reopen") act(() => result.current.setContent("later edit"));
    if (scope === "clean") act(() => result.current.setContent("alpha"));
    await act(async () => {
      if (scope === "window") result.current.setWindowClose("prompt");
      else result.current.closeTab(id);
      if (scope === "tab" || scope === "window" || scope === "background") release();
      await vi.advanceTimersByTimeAsync(0);
    });
    await pass(4000);
    expect(saves()).toEqual([]);
    if (scope === "reopen" || scope === "clean") {
      if (scope === "reopen") act(() => result.current.handleDiscardCloseTab());
      expect(result.current.closeTabPrompt).toBeNull();
      await act(() => result.current.loadFile(path));
      expect(result.current.activeTabId).not.toBe(id);
      act(() => result.current.setContent("replacement"));
    } else if (scope === "window") act(() => { result.current.setWindowClose(null); });
    else act(() => result.current.cancelCloseTab());

    // Cancel also re-arms this very tab while its previous stat is blocked.
    if (scope === "cancel") expect(result.current.activeTabId).toBe(id);
    await pass(1499);
    expect(saves()).toEqual([]);
    await pass(1);
    const beforeLateReply = saves();
    release();
    await pass(2000);
    expect(beforeLateReply).toEqual([scope === "reopen" || scope === "clean" ? "replacement" : "pending"]);
    expect(saves()).toEqual(beforeLateReply);
    expect(result.current.conflictPrompt).toBeNull();
  });

  it.each([false, true])("keeps updater and window holds independent (update ends first=%s, CLOSE-07)", async (updateFirst) => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: true });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("first draft"));
    await act(() => result.current.loadFile("C:/own-b.md"));
    act(() => result.current.setContent("second draft"));
    act(() => { result.current.setWindowClose("prompt"); });
    const prompt = result.current.windowClose!;
    expect(result.current.hasPendingClose()).toBe(true);
    await pass(3000);
    expect(saves()).toEqual([]);
    act(() => { result.current.setWindowClose("saving"); });
    expect(prompt.current()).toBe(false);
    await pass(3000);
    expect(saves()).toEqual([]);
    act(() => result.current.pauseAutosave(true));
    act(() => { result.current.setWindowClose("handoff"); });
    const handoff = result.current.windowClose!;
    const endUpdate = () => result.current.pauseAutosave(false);
    const cancelWindow = () => { result.current.setWindowClose(null); };
    act(updateFirst ? endUpdate : cancelWindow);
    await pass(3000);
    expect(saves()).toEqual([]);
    expect(handoff.current()).toBe(updateFirst);
    act(updateFirst ? cancelWindow : endUpdate);
    await pass(1500);
    expect(saves().sort()).toEqual(["first draft", "second draft"]);
    expect(result.current.hasPendingClose()).toBe(false);
  });

  it("revokes the native close approval on unmount (CLOSE-07)", () => {
    const { result, unmount } = renderHook(() => useFileSession(options()));
    act(() => { result.current.setWindowClose("handoff"); });
    const handoff = result.current.windowClose!;
    expect(handoff.current()).toBe(true);
    unmount();
    expect(handoff.current()).toBe(false);
  });

  it("never reuses an untitled tab awaiting a close decision (CLOSE-07)", () => {
    const { result } = renderHook(() => useFileSession(options()));
    act(() => result.current.handleNewFile());
    const old = result.current.activeTabId!;
    act(() => result.current.setContent("draft"));
    act(() => result.current.closeTab(old));
    act(() => result.current.setContent(""));
    act(() => result.current.handleNewFile());
    expect(result.current.activeTabId).not.toBe(old);
    expect(result.current.tabs).toHaveLength(2);
    act(() => result.current.handleDiscardCloseTab());
    expect(result.current.tabs).toHaveLength(1);
    expect(result.current.activeTabId).not.toBe(old);
  });

  it("pauses autosave for all dirty tabs and resumes both after update cancellation", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true })));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("first draft"));
    await act(() => result.current.loadFile("C:/own-b.md"));
    act(() => result.current.setContent("second draft"));
    act(() => result.current.pauseAutosave(true));
    await pass(6000);
    expect(saves()).toEqual([]);
    act(() => result.current.pauseAutosave(false));
    await pass(3000);
    expect(saves().sort()).toEqual(["first draft", "second draft"]);
  });

  it.each([false, true])("holds autosave on the Save As source until the new path is known (background=%s)", async (background) => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: true, promptSavePath: async () => "C:/new-copy.md" });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("copy"));
    const release = hold();
    let save!: Promise<void>;
    await act(async () => { save = result.current.handleSaveAs(); await vi.advanceTimersByTimeAsync(0); });
    expect(saves()).toEqual(["copy"]);
    act(() => result.current.setContent("after selecting"));
    if (background) await act(() => result.current.loadFile("C:/own-b.md"));
    await pass(2000);
    expect(saves()).toEqual(["copy"]);
    await release();
    await act(async () => { await save; });
    await pass(2000);
    expect(saves()).toEqual(["copy", "after selecting"]);
    expect(disk.get("C:/own-a.md")?.content).toBe("alpha");
    expect(disk.get("C:/new-copy.md")?.content).toBe("after selecting");
    expect(result.current.collectDirtyTabs()).toEqual([]);
  });

  it.each([false, true])("restarts a skipped autosave after a cancelled Save As (background=%s)", async (background) => {
    vi.useFakeTimers();
    let cancel!: () => void;
    const promptSavePath = () => new Promise<null>((resolve) => { cancel = () => resolve(null); });
    const settings = options({ autoSaveEnabled: true, promptSavePath });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("keep this"));
    let save!: Promise<void>;
    act(() => { save = result.current.handleSaveAs(); });
    // Declining a second overlapping picker must not unlock the first.
    await act(() => result.current.handleSaveAs());
    if (background) await act(() => result.current.loadFile("C:/own-b.md"));
    await pass(2000);
    expect(saves()).toEqual([]);
    await act(async () => { cancel(); await save; });
    await pass(2000);
    expect(saves()).toEqual(["keep this"]);
    expect(disk.get("C:/own-a.md")?.content).toBe("keep this");
  });

  it.each(["new", "tutorial", "open"])("never reuses an untitled tab with a pending save for %s", async (next) => {
    const settings = options({ promptSavePath: async () => "C:/new-draft.md" });
    const { result } = renderHook(() => useFileSession(settings));
    act(() => result.current.handleNewFile());
    const old = result.current.activeTabId;
    act(() => result.current.setContent("my text"));
    const release = hold();
    let save!: Promise<void>;
    await act(async () => { save = result.current.handleSaveAs(); await tick(); });
    expect(saves()).toEqual(["my text"]);
    expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({
      path: "C:/new-draft.md", createOnly: true,
    }));
    act(() => result.current.setContent(""));
    if (next === "new") act(() => result.current.handleNewFile());
    else if (next === "tutorial") act(() => result.current.openTutorial("welcome"));
    else await act(() => result.current.loadFile("C:/own-b.md"));
    const current = result.current.activeTabId;
    expect(current).not.toBe(old);
    await release();
    await act(async () => { await save; });
    expect(result.current.activeTabId).toBe(current);
    expect(result.current.content).toBe(next === "new" ? "" : next === "tutorial" ? "welcome" : "bravo");
    expect(result.current.tabs.find((tab) => tab.id === old)).toMatchObject({
      filePath: "C:/new-draft.md", content: "", originalContent: "my text",
    });
    expect(result.current.collectDirtyTabs().map(({ id }) => id)).toEqual([old]);
  });

  it("binds approval to the revision found after the save picker", async () => {
    const { result } = renderHook(() => useFileSession(options({ promptSavePath: async () => "C:/own-b.md" })));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("chosen text"));
    (ask as Mock).mockReset().mockResolvedValueOnce(false).mockImplementationOnce(async () => {
      disk.set("C:/own-b.md", { content: "replacement", modified: 555 });
      return true;
    });
    await act(() => result.current.handleSaveAs());
    expect(saves()).toEqual([]);
    expect(disk.get("C:/own-b.md")!.content).toBe("bravo");
    await act(() => result.current.handleSaveAs());
    expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({
      path: "C:/own-b.md", content: "chosen text", expectedRevision: revisionOf("bravo"),
    }));
    expect(disk.get("C:/own-b.md")!.content).toBe("replacement");
    expect(result.current.filePath).toBe("C:/own-a.md");
    expect(result.current.isDirty).toBe(true);
  });

  it.each([false, true])("guards an undo while the prior save is in flight (autosave=%s, CLOSE-06)", async (autoSaveEnabled) => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled })));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const id = result.current.activeTabId!;
    const release = hold();
    act(() => result.current.setContent("before undo"));
    let writing: Promise<void> | undefined;
    if (autoSaveEnabled) await pass(1500);
    else await act(async () => { writing = result.current.handleSaveFile(); await vi.advanceTimersByTimeAsync(0); });
    expect(saves()).toEqual(["before undo"]);
    act(() => result.current.setContent("alpha"));
    expect(result.current.isSaving()).toBe(true);
    act(() => result.current.closeTab(id));
    expect(result.current.tabs).toHaveLength(1);
    await release();
    await act(async () => { await writing; });
    expect(result.current.isSaving()).toBe(false);
    expect(result.current.content).toBe("alpha");
    expect(result.current.isDirty).toBe(true);
    act(() => result.current.closeTab(id));
    expect(result.current.closeTabPrompt?.id).toBe(id);
  });

  it("discards a stale Ctrl+S whose stat resolves after a newer save (SAVE-14)", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("first"));
    let resolve!: (value: { modified: number }) => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise((give) => { resolve = give; }));
    let first!: Promise<void>;
    await act(async () => { first = result.current.handleSaveFile(); await tick(); });
    act(() => result.current.setContent("newest"));
    await act(() => result.current.handleSaveFile());
    await act(async () => { resolve({ modified: 200 }); await first; });
    expect(result.current.conflictPrompt).toBeNull();
    expect(saves()).toEqual(["newest"]);
    expect(disk.get("C:/own-a.md")!.content).toBe("newest");
    expect(result.current.isDirty).toBe(false);
  });

  it.each(["clean", "save", "discard", "cancel"])("retires only a closed path from an older multi-open (%s, TABS-27)", async (choice) => {
    const a = "C:/own-a.md";
    const b = "C:/own-b.md";
    (open as Mock).mockResolvedValueOnce([a, b]);
    const read = (invoke as Mock).getMockImplementation()!;
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    (invoke as Mock).mockImplementation(async (cmd: string, args?: { path?: string }) => {
      const value = await read(cmd, args);
      if (cmd === "read_file" && args?.path === b) await blocked;
      return value;
    });
    const { result } = renderHook(() => useFileSession(options()));
    let batch!: Promise<void>;
    await act(async () => { batch = result.current.handleOpenFile(); });
    expect(result.current.isPathInUse(a, false)).toBe(true);
    expect(result.current.isPathInUse(b, false)).toBe(true);
    await act(() => result.current.loadFile(a));
    if (choice !== "clean") act(() => result.current.setContent("mine"));
    if (choice === "save") {
      await act(() => result.current.handleSaveFile());
      expect(disk.get(a)?.content).toBe("mine");
    }
    act(() => result.current.closeTab(result.current.activeTabId!));
    if (choice === "cancel") act(() => result.current.cancelCloseTab());
    if (choice === "discard") act(() => result.current.handleDiscardCloseTab());
    expect(result.current.getOpenBuffer(a)).toBe(choice === "cancel" ? "mine" : null);
    await act(async () => { finish(); await batch; });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isPathInUse(b, false)).toBe(false);
    expect(result.current.getOpenBuffer(b)).toBe("bravo");
    if (choice === "cancel") {
      expect(result.current.filePath).toBe(a);
      expect(result.current.content).toBe("mine");
      expect(result.current.isDirty).toBe(true);
    } else {
      expect(result.current.tabs.map((tab) => tab.filePath)).toEqual([b]);
      expect(result.current.filePath).toBe(b);
      await act(() => result.current.reopenClosedTab());
      expect(result.current.content).toBe(choice === "save" ? "mine" : "alpha");
    }
  });

  it("an earlier open cannot resurrect bytes replaced by Save As", async () => {
    const { result } = renderHook(() => useFileSession(options({ promptSavePath: async () => "C:/own-b.md" })));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("chosen copy"));
    let read!: () => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise((resolve) => {
      read = () => resolve({ path: "C:/own-b.md", name: "own-b.md", modified: 200, size: 5, content: "bravo" });
    }));
    (ask as Mock).mockReset().mockResolvedValueOnce(true);
    let opening!: Promise<boolean>;
    act(() => { opening = result.current.loadFile("C:/own-b.md"); });
    await act(() => result.current.handleSaveAs());
    await act(async () => { read(); await opening; });
    expect(result.current.filePath).toBe("C:/own-b.md");
    expect(result.current.content).toBe("chosen copy");
    expect(result.current.isDirty).toBe(false);
  });

  it("resumes watching a new destination after a deferred conflict", async () => {
    clock = 11000;
    const { result } = renderHook(() => useFileSession(options({ promptSavePath: async () => "C:/copy.md" })));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("mine"));
    disk.set("C:/own-a.md", { content: "theirs", modified: ++clock });
    await act(() => result.current.handleSaveFile());
    expect(result.current.conflictPrompt).not.toBeNull();
    act(() => result.current.deferConflict());
    await act(() => result.current.handleSaveAs());
    disk.set("C:/copy.md", { content: "new destination edit", modified: ++clock });
    await act(async () => { window.dispatchEvent(new Event("focus")); await tick(); });
    expect(result.current.content).toBe("new destination edit");
  });

  it("Ctrl+S while autosave is still writing is not a conflict with ourselves (EXT-17)", async () => {
    vi.useFakeTimers();
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true, showToast })));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("alpha 1"));
    const release = hold();
    await pass(1500);
    expect(saves()).toEqual(["alpha 1"]);

    let saving: Promise<void> = Promise.resolve();
    act(() => result.current.setContent("alpha 12"));
    await act(async () => { saving = result.current.handleSaveFile(); await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.conflictPrompt).toBeNull();
    await release();
    await act(async () => { await saving; });

    expect(result.current.conflictPrompt).toBeNull();
    expect(disk.get("C:/own-a.md")!.content).toBe("alpha 12");
    expect(result.current.isDirty).toBe(false);
  });

  it("still raises the conflict when another program writes after our autosave (EXT-17)", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true })));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("alpha 1"));
    const release = hold();
    await pass(1500);
    act(() => result.current.setContent("alpha 12"));
    let saving: Promise<void> = Promise.resolve();
    await act(async () => { saving = result.current.handleSaveFile(); await vi.advanceTimersByTimeAsync(0); });
    disk.set("C:/own-a.md", { content: "from an agent", modified: ++clock });
    await release();
    await act(async () => { await saving; });

    expect(result.current.conflictPrompt?.fileName).toBe("own-a.md");
    expect(disk.get("C:/own-a.md")!.content).toBe("from an agent");
  });

  it("still raises the conflict when another part of Paperling replaced the file (EXT-17)", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("alpha, unsaved"));
    // An independent writer verified the old bytes but does not adopt this tab's baseline.
    await act(async () => {
      await saveTextFile("C:/own-a.md", "written from elsewhere", { expectedRevision: revisionOf("alpha") });
    });
    await act(() => result.current.handleSaveFile());

    expect(result.current.conflictPrompt?.fileName).toBe("own-a.md");
    expect(disk.get("C:/own-a.md")!.content).toBe("written from elsewhere");
  });

  it("a background autosave that lands after its tab came back on screen marks it saved (EXT-18)", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true })));
    await act(() => result.current.loadFile("C:/own-b.md"));
    const bId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/own-a.md"));
    const aId = result.current.activeTabId!;
    act(() => result.current.setContent("alpha 1"));
    act(() => result.current.activateTab(bId));
    const release = hold();
    await pass(1500);
    expect(saves()).toEqual(["alpha 1"]);
    act(() => result.current.activateTab(aId));
    await release();

    expect(result.current.isDirty).toBe(false);
    act(() => result.current.setContent("alpha 12"));
    await pass(3000);
    expect(result.current.conflictPrompt).toBeNull();
    expect(disk.get("C:/own-a.md")!.content).toBe("alpha 12");
  });

  it("an autosave that lands after more typing and a tab switch is still our own write (EXT-18)", async () => {
    vi.useFakeTimers();
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true, showToast })));
    await act(() => result.current.loadFile("C:/own-b.md"));
    const bId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("alpha 1"));
    const release = hold();
    await pass(1500);
    expect(saves()).toEqual(["alpha 1"]);
    act(() => result.current.setContent("alpha 12"));
    act(() => result.current.activateTab(bId));
    await release();
    await pass(6000);

    expect(showToast).not.toHaveBeenCalled();
    expect(disk.get("C:/own-a.md")!.content).toBe("alpha 12");
  });

  it("a reload that could not read the file does not make a later save overwrite it (EXT-19)", async () => {
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ showToast })));
    await act(() => result.current.loadFile("C:/own-a.md"));

    // Another program rewrote the file and still holds it open.
    disk.set("C:/own-a.md", { content: "from an agent", modified: ++clock });
    readError = "Failed to read file: used by another process";
    for (let i = 0; i < 3; i++) {
      await act(async () => { window.dispatchEvent(new Event("focus")); await tick(); });
    }
    expect(result.current.content).toBe("alpha");
    act(() => result.current.setContent("alpha edited"));
    await act(() => result.current.handleSaveFile());
    expect(disk.get("C:/own-a.md")!.content).toBe("from an agent");
    expect(result.current.conflictPrompt?.fileName).toBe("own-a.md");
    // Said once, not on every check, and never "reloaded".
    expect(showToast.mock.calls).toEqual([["Couldn't open \"own-a.md\": used by another process.", "error"]]);
  });

  it("a reload picks the change up once the file can be read again (EXT-19)", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    disk.set("C:/own-a.md", { content: "from an agent", modified: ++clock });
    readError = "Failed to read file: used by another process";
    await act(async () => { window.dispatchEvent(new Event("focus")); await tick(); });
    readError = null;
    await act(async () => { window.dispatchEvent(new Event("focus")); await tick(); });
    expect(result.current.content).toBe("from an agent");
    expect(result.current.isDirty).toBe(false);
  });

  it("cancelling a close while the picker is up revokes that decision only", async () => {
    let pick!: (path: string) => void;
    const promptSavePath = () => new Promise<string>((answer) => { pick = answer; });
    const { result } = renderHook(() => useFileSession(options({ promptSavePath })));
    act(() => result.current.handleNewFile());
    act(() => result.current.setContent("first"));
    const id = result.current.activeTabId!;
    act(() => result.current.closeTab(id));
    let saving!: Promise<void>;
    await act(async () => { saving = result.current.handleSaveCloseTab(); });
    act(() => result.current.cancelCloseTab());
    act(() => result.current.closeTab(id));
    const newer = result.current.closeTabPrompt;
    await act(async () => { pick("C:/own-copy.md"); await saving; });
    expect(saves()).toEqual([]);
    expect(result.current.closeTabPrompt).toBe(newer);
    expect(result.current.activeTabId).toBe(id);
    expect(result.current.isDirty).toBe(true);
  });

  it("allows a pending save to finish without closing after Cancel or dismissing a later prompt", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("saved"));
    act(() => result.current.closeTab(result.current.activeTabId!));
    const release = hold();
    let saving!: Promise<void>;
    await act(async () => { saving = result.current.handleSaveCloseTab(); await tick(); });
    expect(saves()).toEqual(["saved"]);
    act(() => result.current.cancelCloseTab());
    await act(() => result.current.loadFile("C:/own-b.md"));
    act(() => result.current.setContent("still pending"));
    const other = result.current.activeTabId;
    act(() => result.current.closeTab(other!));
    await act(async () => { await release(); await saving; });
    expect(result.current.tabs).toHaveLength(2);
    expect(result.current.closeTabPrompt?.id).toBe(other);
    expect(result.current.content).toBe("still pending");
  });

  it("checks the new baseline when a preceding Ctrl+S finishes during a later one", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const release = hold();
    let first!: Promise<void>;
    let next!: Promise<void>;
    act(() => result.current.setContent("first"));
    await act(async () => { first = result.current.handleSaveFile(); await tick(); });
    act(() => result.current.setContent("second"));
    await act(async () => { next = result.current.handleSaveFile(); await tick(); });
    expect(saves()).toEqual(["first"]);
    await release();
    await act(async () => { await Promise.all([first, next]); });
    expect(saves()).toEqual(["first", "second"]);
    expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({ content: "second", expectedRevision: revisionOf("first") }));
    expect(result.current.isDirty).toBe(false);
    expect(result.current.conflictPrompt).toBeNull();
  });

  it("declining an overwrite preserves an already accepted Save As and the original file", async () => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: true });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const id = result.current.activeTabId!;
    act(() => result.current.setContent("copy me"));
    const release = hold();
    let first!: Promise<string | null>;
    const copy = (to: string) => result.current.saveSelection(id, "C:/own-a.md", to, "copy me", "a.md");
    await act(async () => { first = copy("C:/copy.md"); await vi.advanceTimersByTimeAsync(0); });
    expect(saves()).toEqual(["copy me"]);
    (ask as Mock).mockReset().mockResolvedValueOnce(false);
    await act(async () => { expect(await copy("C:/own-b.md")).toBeNull(); });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(result.current.isSaving(id)).toBe(true);
    await release();
    expect(await first).toBe("C:/copy.md");
    await pass(2000);
    expect(result.current.filePath).toBe("C:/copy.md");
    expect(disk.get("C:/own-a.md")?.content).toBe("alpha");
    expect(disk.get("C:/own-b.md")?.content).toBe("bravo");
    expect(disk.get("C:/copy.md")?.content).toBe("copy me");
    expect(saves()).toEqual(["copy me"]);
  });

  it.each([false, true])("retains the successful copy if the newer approved write fails (first receipt arrives first=%s)", async (early) => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: true });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const id = result.current.activeTabId!;
    act(() => result.current.setContent("copy me"));
    const release = hold();
    const native = (invoke as Mock).getMockImplementation()!;
    let complete!: () => void;
    const gate = new Promise<void>((resolve) => { complete = resolve; });
    (invoke as Mock).mockImplementation(async (command: string, args?: { path: string }) => {
      if (command === "save_file" && args?.path === "C:/own-b.md") {
        await gate;
        disk.set(args.path, { content: "replacement", modified: 555 });
      }
      return native(command, args);
    });
    const copy = (to: string) => result.current.saveSelection(id, "C:/own-a.md", to, "copy me", "a.md");
    let first!: Promise<string | null>;
    let second!: Promise<string | null>;
    await act(async () => { first = copy("C:/copy.md"); await vi.advanceTimersByTimeAsync(0); });
    (ask as Mock).mockReset().mockResolvedValueOnce(true);
    // The origin is the same file with a different Windows spelling.
    await act(async () => {
      second = result.current.saveSelection(id, "c:\\OWN-A.md", "C:/own-b.md", "copy me", "a.md");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(saves()).toEqual(["copy me", "copy me"]);
    if (early) await release();
    await pass(2000);
    expect(disk.get("C:/own-a.md")?.content).toBe("alpha");
    await act(async () => { complete(); expect(await second).toBeNull(); });
    if (!early) await release();
    expect(await first).toBe("C:/copy.md");
    await pass(2000);
    expect(result.current.filePath).toBe("C:/copy.md");
    expect(disk.get("C:/own-a.md")?.content).toBe("alpha");
    expect(disk.get("C:/own-b.md")?.content).toBe("replacement");
    expect(disk.get("C:/copy.md")?.content).toBe("copy me");
    expect(result.current.isSaving()).toBe(false);
  });

  it("never redirects Ctrl+S to the original while a copy or picker is pending", async () => {
    vi.useFakeTimers();
    let pick!: (path: string) => void;
    const promptSavePath = () => new Promise<string>((resolve) => { pick = resolve; });
    const { result } = renderHook(() => useFileSession(options({ promptSavePath, autoSaveEnabled: true })));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("copy me"));
    let first!: Promise<void>;
    act(() => { first = result.current.handleSaveAs(); });
    await act(() => result.current.handleSaveFile());
    expect(saves()).toEqual([]);
    const release = hold();
    await act(async () => { pick("C:/copy.md"); await vi.advanceTimersByTimeAsync(0); });
    expect(saves()).toEqual(["copy me"]);
    act(() => result.current.setContent("new text during copy"));
    await act(() => result.current.handleSaveFile());
    await pass(2000);
    expect(saves()).toEqual(["copy me"]);
    expect(result.current.isSaving()).toBe(true);
    await release();
    await first;
    expect(result.current.filePath).toBe("C:/copy.md");
    expect(result.current.isDirty).toBe(true);
    await pass(2000);
    expect(disk.get("C:/own-a.md")?.content).toBe("alpha");
    expect(disk.get("C:/copy.md")?.content).toBe("new text during copy");
    expect(result.current.isSaving()).toBe(false);
  });

  it("allows a picker to select the current file while checking its revision", async () => {
    const path = "C:/own-a.md";
    const { result } = renderHook(() => useFileSession(options({ promptSavePath: async () => path })));
    await act(() => result.current.loadFile(path));
    act(() => result.current.setContent("in place"));
    await act(() => result.current.handleSaveAs());
    expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({
      path, content: "in place", expectedRevision: revisionOf("alpha"),
    }));
    expect(result.current.filePath).toBe(path);
    expect(result.current.isDirty).toBe(false);
  });

  it("parks an external replacement that reuses our most recent save timestamp", async () => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: true });
    const { result } = renderHook(() => useFileSession(settings));
    const path = "C:/own-a.md";
    await act(() => result.current.loadFile(path));
    act(() => result.current.setContent("saved baseline"));
    await act(() => result.current.handleSaveFile());
    disk.set(path, { content: "external", modified: disk.get(path)!.modified });
    act(() => result.current.setContent("my changes"));
    await pass(2000);
    expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({
      path, content: "my changes", expectedRevision: revisionOf("saved baseline"),
    }));
    expect(disk.get(path)?.content).toBe("external");
    expect(result.current.isDirty).toBe(true);
    expect(result.current.isAutosaveParked(path)).toBe(true);
    expect(result.current.conflictPrompt?.fileName).toBe("own-a.md");
  });

  it.each([false, true])("does not block the new path while an older copy is pending (background=%s)", async (background) => {
    vi.useFakeTimers();
    const settings = options({ autoSaveEnabled: true });
    const { result } = renderHook(() => useFileSession(settings));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const id = result.current.activeTabId!;
    const release = hold();
    const copy = (to: string) => result.current.saveSelection(id, "C:/own-a.md", to, "alpha", "a.md");
    let first!: Promise<string | null>;
    await act(async () => { first = copy("C:/slow.md"); await vi.advanceTimersByTimeAsync(0); });
    expect(saves()).toEqual(["alpha"]);
    holdSave = null; // leave only the first invocation held
    await act(async () => { expect(await copy("C:/new.md")).toBe("C:/new.md"); });
    act(() => result.current.setContent("edit on new path"));
    if (background) await act(() => result.current.loadFile("C:/own-b.md"));
    await pass(2000);
    expect(disk.get("C:/new.md")?.content).toBe("edit on new path");
    expect(disk.get("C:/own-a.md")?.content).toBe("alpha");
    await release();
    expect(await first).toBeNull();
    expect(result.current.tabs.find((tab) => tab.id === id)?.filePath).toBe("C:/new.md");
    expect(result.current.collectDirtyTabs()).toHaveLength(0);
  });

  it("retargets to the newest Save As when two copies finish together", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const id = result.current.activeTabId!;
    const release = hold();
    let first!: Promise<string | null>;
    let second!: Promise<string | null>;
    await act(async () => { first = result.current.saveSelection(id, "C:/own-a.md", "C:/first.md", "alpha", "a.md"); await tick(); });
    await act(async () => { second = result.current.saveSelection(id, "C:/own-a.md", "C:/second.md", "alpha", "a.md"); await tick(); });
    expect(saves()).toHaveLength(2);
    await release();
    expect(await first).toBeNull();
    expect(await second).toBe("C:/second.md");
    expect(result.current.filePath).toBe("C:/second.md");
    expect(result.current.content).toBe("alpha");
  });

  it("text typed while Save all is writing is still reported as unsaved (CLOSE-03)", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const aId = result.current.activeTabId!;
    act(() => result.current.setContent("alpha 1"));
    const [dirty] = result.current.collectDirtyTabs();
    act(() => result.current.setContent("alpha 1, typed during the save"));
    act(() => result.current.markTabSaved(dirty.id, "C:/own-a.md", dirty.content, 500));
    expect(result.current.collectDirtyTabs()).toEqual([
      { id: aId, filePath: "C:/own-a.md", fileName: "own-a.md", content: "alpha 1, typed during the save" },
    ]);
  });

  it("loadFile says whether the file is the one on screen (SEARCH-02)", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    let shown: boolean | undefined;
    await act(async () => { shown = await result.current.loadFile("C:/own-a.md"); });
    expect(shown).toBe(true);
    disk.delete("C:/own-b.md");
    await act(async () => { shown = await result.current.loadFile("C:/own-b.md"); });
    expect(shown).toBe(false);
    await act(async () => { shown = await result.current.loadFile("c:/OWN-A.md"); });
    expect(shown).toBe(true);
  });

  it("says once that a background tab could not be saved, and keeps trying (SAVE-10)", async () => {
    vi.useFakeTimers();
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true, showToast })));
    await act(() => result.current.loadFile("C:/own-b.md"));
    const bId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("alpha 1"));
    act(() => result.current.activateTab(bId));
    const answer = vi.mocked(invoke).getMockImplementation()!;
    let locked = true;
    vi.mocked(invoke).mockImplementation((command, args) =>
      command === "save_file" && locked ? Promise.reject("Failed to write file: in use") : answer(command, args),
    );
    await pass(20_000);
    expect(showToast.mock.calls).toEqual([[expect.stringMatching(/Couldn't save "own-a\.md".*keeps trying/), "error"]]);
    expect(disk.get("C:/own-a.md")!.content).toBe("alpha");
    locked = false;
    await pass(70_000);
    expect(disk.get("C:/own-a.md")!.content).toBe("alpha 1");
    expect(result.current.collectDirtyTabs()).toEqual([]);
  });

  it("reports a terminal refusal once while another tab retries (SAVE-19)", async () => {
    vi.useFakeTimers();
    const showToast = vi.fn();
    const settings = options({ autoSaveEnabled: true, showToast });
    const { result } = renderHook(() => useFileSession(settings));
    const path = "C:/own-a.md";
    await act(() => result.current.loadFile(path));
    act(() => result.current.setContent("alpha 1"));
    await act(() => result.current.loadFile("C:/own-b.md"));
    act(() => result.current.setContent("bravo 1"));
    act(() => result.current.handleNewFile());

    const answer = vi.mocked(invoke).getMockImplementation()!;
    let refusal = "The file is read-only";
    (invoke as Mock).mockImplementation((command: string, args?: Record<string, unknown>) => {
      if (command === "save_file" && refusal) {
        return Promise.reject(args?.path === path ? refusal : "File in use");
      }
      return answer(command, args);
    });
    await pass(1500);
    await pass(5000);
    await pass(1500);
    expect(saves().filter((content) => content === "alpha 1")).toHaveLength(2);
    expect(showToast).toHaveBeenCalledTimes(2);
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/own-a\.md.*read-only/), "error");
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/own-b\.md.*keeps trying/), "error");
    expect(result.current.isAutosaveParked(path)).toBe(false);

    refusal = "File too large";
    await pass(10_000);
    await pass(1500);
    expect(showToast).toHaveBeenCalledTimes(3);
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/own-a\.md.*50 MB/), "error");

    refusal = "";
    await pass(20_000);
    await pass(1500);
    expect(disk.get(path)?.content).toBe("alpha 1");
    expect(disk.get("C:/own-b.md")?.content).toBe("bravo 1");
    expect(result.current.collectDirtyTabs()).toEqual([]);
  });

  it("does not repeat a failed Ctrl+S through autosave (SAVE-10)", async () => {
    vi.useFakeTimers();
    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true, showToast })));
    await act(() => result.current.loadFile("C:/own-a.md"));
    const answer = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation((command, args) =>
      command === "save_file" ? Promise.reject("Failed to write file: the file is read-only") : answer(command, args),
    );
    act(() => result.current.setContent("alpha 1"));
    await act(() => result.current.handleSaveFile());
    await pass(8000);
    expect(showToast.mock.calls).toEqual([[expect.stringMatching(/own-a\.md.*read-only/), "error"]]);
    expect(result.current.isDirty).toBe(true);
  });

  it.each([false, true])("refuses Save As over another tab (dirty=%s) before any write", async (dirty) => {
    const choose = vi.fn(async () => "c:/OWN-B.md");
    const { result } = renderHook(() => useFileSession(options({ promptSavePath: choose })));
    await act(() => result.current.loadFile("C:/own-b.md"));
    if (dirty) act(() => result.current.setContent("bravo unsaved"));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("alpha unsaved"));
    await act(() => result.current.handleSaveAs());
    expect(saves()).toEqual([]);
    expect(result.current.filePath).toBe("C:/own-a.md");
    expect(result.current.getOpenBuffer("C:/own-b.md")).toBe(dirty ? "bravo unsaved" : "bravo");
    expect(result.current.collectDirtyTabs()).toHaveLength(dirty ? 2 : 1);
  });

  it("keeps the note and edits made during Save and close", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("written"));
    act(() => result.current.closeTab(result.current.activeTabId!));
    const release = hold();
    let saving!: Promise<void>;
    await act(async () => { saving = result.current.handleSaveCloseTab(); await tick(); });
    expect(saves()).toEqual(["written"]);
    act(() => result.current.setContent("typed while saving"));
    await act(async () => { await release(); await saving; });
    expect(result.current.content).toBe("typed while saving");
    expect(result.current.isDirty).toBe(true);
    expect(result.current.tabs).toHaveLength(1);
  });

  it("keeps a failed reload or refused loss of a history copy parked", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("mine"));
    disk.set("C:/own-a.md", { content: "theirs", modified: ++clock });
    await act(() => result.current.handleSaveFile());
    expect(result.current.conflictPrompt?.fileName).toBe("own-a.md");
    expect(saves()).toEqual([]);
    readError = "Failed to read file";
    await act(() => result.current.handleConflictLoadFromDisk());
    expect(result.current.conflictPrompt).not.toBeNull();
    readError = null;
    const record = vi.spyOn(fileHistory, "record").mockResolvedValue(false);
    try {
      (ask as Mock).mockReset().mockResolvedValue(false);
      await act(() => result.current.handleConflictLoadFromDisk());
      expect(record).toHaveBeenCalledWith("C:/own-a.md", "mine", "before-restore");
      expect(ask).toHaveBeenCalledTimes(1);
      expect(saves()).toEqual([]);
      expect(result.current.content).toBe("mine");
      expect(result.current.conflictPrompt).not.toBeNull();
      act(() => result.current.deferConflict());
      expect(result.current.isAutosaveParked("C:/own-a.md")).toBe(true);
      await act(() => result.current.handleSaveFile());
      expect(result.current.conflictPrompt).not.toBeNull();
      expect(saves()).toEqual([]);
      expect(disk.get("C:/own-a.md")?.content).toBe("theirs");
    } finally { record.mockRestore(); }
  });

  it.each(["history", "confirmation", "legacy", "retimed", "deleted"])("rechecks the disk before a conflict reload (%s, EXT-31)", async (when) => {
    const path = "C:/own-a.md";
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile(path));
    act(() => result.current.setContent("mine"));
    const modified = ++clock;
    disk.set(path, { content: "theirs", modified });
    await act(() => result.current.handleSaveFile());
    const prompt = result.current.conflictPrompt;
    expect(prompt?.fileName).toBe("own-a.md");
    if (when === "legacy") {
      const native = (invoke as Mock).getMockImplementation()!;
      (invoke as Mock).mockImplementation(async (command, args) => {
        const reply = await native(command, args);
        return command === "read_file" ? { ...reply, revision: undefined } : reply;
      });
    }
    let finish!: (ok: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { finish = resolve; });
    const record = vi.spyOn(fileHistory, "record").mockResolvedValue(true);
    try {
      (ask as Mock).mockReset();
      if (when === "confirmation") {
        record.mockResolvedValueOnce(false);
        (ask as Mock).mockReturnValueOnce(pending);
      } else record.mockReturnValueOnce(pending);
      let loading!: Promise<void>;
      await act(async () => { loading = result.current.handleConflictLoadFromDisk(); });
      expect(record).toHaveBeenCalledWith(path, "mine", "before-restore");
      expect(ask).toHaveBeenCalledTimes(when === "confirmation" ? 1 : 0);
      // Except for the timestamp-only case, the replacement has the same
      // size and timestamp. Only the raw revision or a second read can tell.
      const next = when === "retimed" ? { content: "theirs", modified: ++clock } : { content: "latest", modified };
      if (when === "deleted") disk.delete(path);
      else disk.set(path, next);
      await act(async () => { finish(true); await loading; });
      if (when === "retimed") expect(result.current.conflictPrompt?.diskMtime).toBe(next.modified);
      else expect(result.current.conflictPrompt).toBe(prompt);
      expect(result.current.content).toBe("mine");
      expect(result.current.isDirty).toBe(true);
      expect(saves()).toEqual([]);

      // Only a fresh, explicit choice against a stable version can replace mine.
      if (when === "deleted") disk.set(path, next);
      await act(() => result.current.handleConflictLoadFromDisk());
      expect(result.current.content).toBe(next.content);
      expect(result.current.conflictPrompt).toBeNull();
    } finally { record.mockRestore(); }
  });

  it.each(["edit", "switch"])("abandons a conflict reload superseded during revision verification (%s, EXT-31)", async (action) => {
    const path = "C:/own-a.md";
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile(path));
    const id = result.current.activeTabId!;
    act(() => result.current.setContent("mine"));
    disk.set(path, { content: "theirs", modified: ++clock });
    await act(() => result.current.handleSaveFile());
    const record = vi.spyOn(fileHistory, "record").mockResolvedValue(true);
    try {
      const native = vi.mocked(invoke).getMockImplementation()!;
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => { finish = resolve; });
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === "get_file_info" && (args as { withRevision?: boolean }).withRevision) await pending;
        return native(command, args);
      });
      let loading!: Promise<void>;
      await act(async () => { loading = result.current.handleConflictLoadFromDisk(); });
      expect(invoke).toHaveBeenCalledWith("get_file_info", { path, withRevision: true });
      if (action === "edit") act(() => result.current.setContent("later edit"));
      else await act(() => result.current.loadFile("C:/own-b.md"));
      await act(async () => { finish(); await loading; });
      if (action === "switch") {
        expect(result.current.content).toBe("bravo");
        act(() => result.current.activateTab(id));
      }
      expect(result.current.content).toBe(action === "edit" ? "later edit" : "mine");
      expect(result.current.conflictPrompt?.fileName).toBe("own-a.md");
      expect(saves()).toEqual([]);
    } finally { record.mockRestore(); }
  });

  it.each([true, false])("distinguishes an empty file from a missing revision (versioned=%s, EXT-30)", async (versioned) => {
    const path = "C:/own-a.md";
    disk.set(path, { content: "", modified: 100 });
    const { result } = renderHook(() => useFileSession(options()));
    if (!versioned) {
      // Simulate a read without a baseline, with the same bytes and mtime.
      (invoke as Mock).mockResolvedValueOnce({ path, name: "own-a.md", content: "", size: 0, line_count: 1, modified: 100 });
    }
    await act(() => result.current.loadFile(path));
    act(() => result.current.setContent("typed"));
    await act(() => result.current.handleSaveFile());
    expect(result.current.content).toBe("typed");
    if (versioned) {
      expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({ path, expectedRevision: revisionOf("") }));
      expect(disk.get(path)?.content).toBe("typed");
      expect(result.current.isDirty).toBe(false);
    } else {
      expect(disk.get(path)).toEqual({ content: "", modified: 100 });
      expect(result.current.isDirty).toBe(true);
      expect(result.current.isAutosaveParked(path)).toBe(true);
      expect(result.current.conflictPrompt?.fileName).toBe("own-a.md");
    }
  });

  it("does not write through a failed stat and surfaces a native revision conflict", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/own-a.md"));
    act(() => result.current.setContent("unsaved"));
    (invoke as Mock).mockRejectedValueOnce("Failed to read file: permission denied");
    await act(() => result.current.handleSaveFile());
    expect(saves()).toEqual([]);
    (invoke as Mock).mockResolvedValueOnce({ modified: 100 }).mockRejectedValueOnce("File changed: C:/own-a.md");
    await act(() => result.current.handleSaveFile());
    expect(result.current.isDirty).toBe(true);
    expect(result.current.conflictPrompt?.fileName).toBe("own-a.md");
  });

  it("keeps the losing version of a conflict in File history (EXT-20)", async () => {
    clock = 5000; // not an mtime an earlier test's own save left behind
    const record = vi.spyOn(fileHistory, "record").mockResolvedValue(true);
    const conflict = async () => {
      const { result } = renderHook(() => useFileSession(options()));
      await act(() => result.current.loadFile("C:/own-a.md"));
      act(() => result.current.setContent("mine"));
      disk.set("C:/own-a.md", { content: "theirs", modified: ++clock });
      await act(() => result.current.handleSaveFile());
      expect(result.current.conflictPrompt).not.toBeNull();
      record.mockClear();
      return result;
    };
    try {
      const keep = await conflict();
      await act(() => keep.current.handleConflictKeepMine());
      expect(record).toHaveBeenCalledWith("C:/own-a.md", "theirs", "before-restore");
      act(() => keep.current.setContent("alpha"));
      expect(keep.current.isDirty).toBe(true);
      expect(keep.current.collectDirtyTabs()).toHaveLength(1);

      disk.set("C:/own-a.md", { content: "alpha", modified: ++clock });
      const load = await conflict();
      await act(() => load.current.handleConflictLoadFromDisk());
      expect(record).toHaveBeenCalledWith("C:/own-a.md", "mine", "before-restore");
      expect(load.current.content).toBe("theirs");
    } finally {
      record.mockRestore();
    }
  });

  it.each([true, false])("parks a same-mtime conflict after a transient error (background %s, SAVE-17)", async (background) => {
    vi.useFakeTimers();
    const path = "C:/own-a.md";
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true })));
    await act(() => result.current.loadFile(path));
    const id = result.current.activeTabId!;
    act(() => result.current.setContent("mine"));
    if (background) await act(() => result.current.loadFile("C:/own-b.md"));
    const answer = vi.mocked(invoke).getMockImplementation()!;
    let locked = true;
    (invoke as Mock).mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "save_file" && locked ? Promise.reject("File in use") : answer(cmd, args));
    await pass(1500);
    expect(saves()).toEqual(["mine"]);
    locked = false;
    disk.set(path, { content: "external", modified: 100 });
    await pass(5000);
    await pass(1500);
    expect(saves()).toEqual(["mine", "mine"]);
    expect(disk.get(path)?.content).toBe("external");
    expect(result.current.isAutosaveParked(path)).toBe(true);
    if (background) act(() => result.current.activateTab(id));
    expect(result.current.conflictPrompt?.fileName).toBe("own-a.md");
    expect(result.current.content).toBe("mine");
  });

  it("keeps a deferred conflict parked when an earlier focus stat completes (EXT-28)", async () => {
    const path = "C:/own-a.md";
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile(path));
    act(() => result.current.setContent("mine"));
    disk.set(path, { content: "external", modified: 80001 });
    let release!: (info: { modified: number }) => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await act(async () => { window.dispatchEvent(new Event("focus")); await tick(); });
    expect(release).toBeDefined();
    await act(() => result.current.handleSaveFile());
    expect(result.current.conflictPrompt).not.toBeNull();
    act(() => result.current.deferConflict());
    await act(async () => { release({ modified: 80001 }); await tick(); });
    expect(result.current.conflictPrompt).toBeNull();
    expect(result.current.isAutosaveParked(path)).toBe(true);
    expect(saves()).toEqual([]);
  });

  it("reopening a closed tab whose file is gone leaves the caret of the open note alone (TABS-25)", async () => {
    const onGoto = vi.fn();
    window.addEventListener("paperling:goto-line", onGoto);
    try {
      const { result, rerender } = renderHook((line) => useFileSession(options({ currentLine: line })), { initialProps: 1 });
      const ready = () => window.dispatchEvent(new CustomEvent("paperling:editor-ready", {
        detail: { docKey: result.current.activeTabId, docSwapId: result.current.docSwapId },
      }));
      await act(() => result.current.loadFile("C:/own-b.md"));
      await act(() => result.current.loadFile("C:/own-a.md"));
      ready();
      rerender(7);
      act(() => result.current.closeTab(result.current.activeTabId!));
      ready();
      onGoto.mockClear();
      disk.delete("C:/own-a.md");
      await act(() => result.current.reopenClosedTab());
      ready();
      expect(result.current.filePath).toBe("C:/own-b.md");
      expect(onGoto).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("paperling:goto-line", onGoto);
    }
  });
});
