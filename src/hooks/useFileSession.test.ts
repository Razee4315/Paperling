import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ask, open } from "@tauri-apps/plugin-dialog";

import { __resetBootForTests, useFileSession, type UseFileSessionOptions } from "./useFileSession";
import { getLastFile, getSession, setReopenSession } from "../utils/persistence";
import { loadBufferBackups, saveBufferBackups } from "../utils/bufferBackup";
import { saveTextFile } from "../utils/fileIO";
import { fileHistory } from "../utils/fileHistory";
import { makeDownloadsSentinel } from "../utils/nativePicker";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn(), save: vi.fn() }));

afterEach(cleanup);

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

  it("getOpenBuffer returns the target file's text right after switching to it (NAV-12)", async () => {
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    const aId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/b.md"));
    act(() => result.current.activateTab(aId));
    let seen: string | null = null;
    // Same tick as the switch: the live buffer still holds a.md here.
    act(() => {
      result.current.loadFile("C:/b.md");
      seen = result.current.getOpenBuffer("C:/b.md");
    });
    expect(seen).toBe("bravo");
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
    act(() => result.current.activateTab(aId));
    act(() => result.current.setContent("alpha edited"));

    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    (invoke as Mock).mockImplementation(async (command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) return files.get(args.path);
      if (command === "save_file") { await gate; return 40; }
      return 30;
    });
    let saving: Promise<void> = Promise.resolve();
    act(() => { saving = result.current.handleSaveFile(); });
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.activateTab(bId));
    await act(async () => { release(); await saving; });

    expect(result.current.filePath).toBe("C:/b.md");
    expect(result.current.isDirty).toBe(false);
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
    (ask as Mock).mockReset();
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) return Promise.resolve({ ...files.get(args.path), encoding: "windows-1252" });
      if (command === "get_file_info") return Promise.resolve({ modified: 10 });
      if (command === "save_file") return Promise.reject("Unrepresentable text: windows-1252 cannot store U+4E2D");
      return Promise.resolve(30);
    });
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true })));
    await act(() => result.current.loadFile("C:/a.md"));
    act(() => result.current.setContent("中"));
    await act(() => result.current.loadFile("C:/b.md"));

    await waitFor(
      () => expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/a.md", content: "中", encoding: "windows-1252" }),
      { timeout: 3000 },
    );

    expect(ask).not.toHaveBeenCalled();
    expect(result.current.tabs.find((tab) => tab.filePath === "C:/a.md")?.content).toBe("中");
  });

  it("a save that finds the file changed on disk raises the conflict, and leaving the tab parks it (EXT-04/06)", async () => {
    let diskMtime = 20;
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path) return Promise.resolve(files.get(args.path));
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
    act(() => result.current.handleConflictKeepMine());
    await act(() => result.current.handleSaveFile());
    expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/b.md", content: "my bravo edits" });
  });

  it("a save on a file that never reports mtime compares content instead of writing blind (EXT-10)", async () => {
    // FAT/network-style filesystem: the file's mtime comes back 0 from open,
    // stat AND save. The mtime guard can't decide, so the pre-write check
    // reads the file: identical content writes, an external edit raises the
    // conflict, and Keep-mine grants exactly one write.
    let externalChanged = false;
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "read_file" && args?.path === "C:/m.md") {
        return Promise.resolve({
          path: "C:/m.md",
          name: "m.md",
          content: externalChanged ? "external" : "base",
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
    externalChanged = true;
    act(() => result.current.setContent("my edits v2"));
    await act(() => result.current.handleSaveFile());
    expect(result.current.conflictPrompt?.fileName).toBe("m.md");
    expect(invoke).not.toHaveBeenCalledWith("save_file", { path: "C:/m.md", content: "my edits v2" });

    // Keep mine on an mtime-less file grants one write; a later external
    // change would ask again (the grant is consumed, not permanent).
    act(() => result.current.handleConflictKeepMine());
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
        if (diskMtime === 10) return Promise.resolve(data);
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
    expect(result.current.conflictPrompt?.fileName).toBe("a.md");
  });

  const tick = () => new Promise((r) => setTimeout(r, 0));
  const fireFocus = () => act(async () => { window.dispatchEvent(new Event("focus")); await tick(); });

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

  const seedBackup = (originalContent: string) =>
    localStorage.setItem(
      "paperling.buffer-backup.v1",
      JSON.stringify([{ filePath: "C:/a.md", fileName: "a.md", content: "alpha plus unsaved work", originalContent }]),
    );

  it("restores a recovered buffer as DIRTY and keeps its backup", async () => {
    seedBackup("alpha");
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.booting).toBe(false));
    expect(result.current.content).toBe("alpha plus unsaved work");
    expect(result.current.isDirty).toBe(true);
    expect(result.current.conflictPrompt).toBeNull();
    // The debounced backup mirror must still hold the recovered text.
    await new Promise((r) => setTimeout(r, 1000));
    expect(localStorage.getItem("paperling.buffer-backup.v1")).toContain("alpha plus unsaved work");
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
    seedBackup("an older alpha");
    const first = renderHook(() => useFileSession(options({ restoreOnMount: true, autoSaveEnabled })));
    await waitFor(() => expect(first.result.current.booting).toBe(false));
    await waitFor(() => expect(loadBufferBackups()[0]?.conflict).toBe(true), { timeout: 3000 });
    first.unmount();
    __resetBootForTests();
    const second = renderHook(() => useFileSession(options({ restoreOnMount: true, autoSaveEnabled })));
    await waitFor(() => expect(second.result.current.booting).toBe(false));
    expect(second.result.current.conflictPrompt?.fileName).toBe("a.md");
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

  it("keeps recovered text nobody has seen when the app ends during a slow launch (HOT-09)", async () => {
    localStorage.setItem("paperling:session", JSON.stringify({ tabs: [{ path: "C:/a.md" }, { path: "N:/slow.md" }], activeIndex: 0 }));
    saveBufferBackups([{ filePath: null, fileName: "Untitled-1.md", content: "draft from the crash", originalContent: "" }]);
    (invoke as Mock).mockImplementation((command: string, args?: { path?: string }) => {
      if (command === "get_cli_file") return Promise.resolve(null);
      if (args?.path?.startsWith("N:")) return new Promise(() => {});
      if (command === "read_file") return Promise.resolve(files.get(args!.path!));
      return Promise.resolve({ modified: 30 });
    });
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(result.current.tabs).toHaveLength(1));
    expect(result.current.booting).toBe(true);
    expect(result.current.collectDirtyTabs()).toEqual([]);
    act(() => result.current.forgetBackups());
    expect(loadBufferBackups().map((backup) => backup.content)).toEqual(["draft from the crash"]);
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
    const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
    await waitFor(() => expect(readingBackground).toBe(true));
    expect(result.current.content).toBe("alpha plus unsaved work");
    act(() => result.current.closeTab(result.current.activeTabId!));
    act(() => result.current.handleDiscardCloseTab());
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(localStorage.getItem("paperling.buffer-backup.v1")).toBeNull();
    await act(async () => { release(); });
    await waitFor(() => expect(result.current.booting).toBe(false));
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
      const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
      await waitFor(() => expect(backgroundReads).toBe(1));
      if (editPath === "C:/b.md") await act(() => result.current.loadFile(editPath));
      act(() => result.current.setContent("new work before restore finishes"));
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(result.current.booting).toBe(true);
      const backups = JSON.parse(localStorage.getItem("paperling.buffer-backup.v1") ?? "[]") as { filePath: string | null; content: string }[];
      expect(backups).toEqual(expect.arrayContaining([
        expect.objectContaining({ filePath: editPath, content: "new work before restore finishes" }),
        expect.objectContaining({ filePath: editPath === "C:/b.md" ? null : "C:/b.md", content: "older recovered bravo" }),
      ]));
      // A crash here would reload these records; the same-path versions must
      // remain distinct instead of collapsing in the path-indexed restore.
      await act(async () => { release(); });
      await waitFor(() => expect(result.current.booting).toBe(false));
      expect(result.current.content).toBe("new work before restore finishes");
    },
  );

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
      const { result } = renderHook(() => useFileSession(options({ restoreOnMount: true })));
      await waitFor(() => expect(backgroundReads).toBe(1));
      expect(result.current.content).toBe("alpha");
      expect(result.current.booting).toBe(true);
      await act(() => result.current.loadFile("C:/b.md"));
      act(() => result.current.setContent(liveContent));
      const userTab = result.current.activeTabId;
      await act(async () => { release(); });
      await waitFor(() => expect(result.current.booting).toBe(false));
      expect(result.current.activeTabId).toBe(userTab);
      expect(result.current.content).toBe(liveContent);
      expect(result.current.tabs.filter((tab) => tab.filePath === "C:/b.md")).toHaveLength(1);
      const recovered = result.current.tabs.filter((tab) => tab.filePath === null);
      if (liveContent === "recovered bravo") {
        expect(recovered).toHaveLength(0);
      } else {
        expect(recovered).toEqual([expect.objectContaining({
          fileName: "Recovered b.md", content: "recovered bravo", originalContent: "bravo",
        })]);
      }
      // The next recovery-store mirror must retain the old draft as well as
      // any new live edits; it previously removed the only crashed copy.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const backups = JSON.parse(localStorage.getItem("paperling.buffer-backup.v1") ?? "[]") as { content: string }[];
      expect(backups.some((backup) => backup.content === "recovered bravo")).toBe(true);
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
    PaperlingAndroid?: { syncToSource?: (path: string, text: string, id: string) => void };
    __paperlingOnSyncResult?: (ok: boolean, error: string | null, id: string) => void;
  };

  afterEach(() => {
    delete win.PaperlingAndroid;
    delete win.__paperlingOnSyncResult;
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
    win.PaperlingAndroid = {
      syncToSource: (_path, text, id) => {
        if (failSync) {
          win.__paperlingOnSyncResult!(false, "Could not write back to device file", id);
        } else {
          synced.push(text);
          win.__paperlingOnSyncResult!(true, null, id);
        }
      },
    };

    const showToast = vi.fn();
    const { result } = renderHook(() => useFileSession(options({ autoSaveEnabled: true, showToast })));
    await act(() => result.current.loadFile(CACHE_PATH));
    act(() => result.current.setContent("test\nadd line"));

    // Failed autosave must NOT update cache or clear isDirty; closing the tab warns.
    await waitFor(
      () => expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Could not write back to device file"), "error"),
      { timeout: 3000 },
    );
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
    expect(result.current.isDirty).toBe(true);

    act(() => result.current.closeTab(result.current.activeTabId!));
    expect(result.current.closeTabPrompt?.fileName).toBe("tmp.md");
    act(() => result.current.cancelCloseTab());

    // Once write-back succeeds, manual save / autosave syncs back and clears isDirty.
    failSync = false;
    await act(() => result.current.handleSaveFile());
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

  it("passes text/html MIME for HTML files and text/markdown for Markdown files in saveViaDownloads (#319)", async () => {
    const bridgeCalls: Array<{ name: string; content: string; mime: string }> = [];
    const androidWin = window as unknown as {
      PaperlingAndroid?: {
        saveToDownloads?: (name: string, content: string, mime: string, requestId: string) => void;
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
      (invoke as Mock).mockReset().mockResolvedValue(40);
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
    const { result } = renderHook(() => useFileSession(options()));
    await act(() => result.current.loadFile("C:/a.md"));
    const aId = result.current.activeTabId!;
    await act(() => result.current.loadFile("C:/b.md"));

    const removeItem = vi.spyOn(Storage.prototype, "removeItem");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    try {
      act(() => result.current.activateTab(aId));
      await new Promise((r) => setTimeout(r, 900));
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
    (invoke as Mock).mockReset().mockImplementation(async (command: string, args?: { path: string; content?: string }) => {
      const entry = args && disk.get(args.path);
      if (command === "save_file") {
        const modified = ++clock;
        disk.set(args!.path, { content: args!.content!, modified });
        if (holdSave) await holdSave;
        return modified;
      }
      if (command === "get_file_info") {
        if (!entry) throw "File not found";
        return { modified: entry.modified };
      }
      if (command === "read_file") {
        if (readError) throw readError;
        if (!entry) throw "File not found";
        return { path: args!.path, name: args!.path.split("/").pop(), content: entry.content, size: entry.content.length, line_count: 1, modified: entry.modified };
      }
      return null;
    });
  });
  afterEach(() => { vi.useRealTimers(); });

  const hold = () => {
    let release!: () => void;
    holdSave = new Promise<void>((r) => { release = r; });
    return async () => {
      holdSave = null;
      await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    };
  };
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const saves = () => (invoke as Mock).mock.calls.filter(([command]) => command === "save_file").map(([, args]) => args.content);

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
    // Save As from another tab over this file, or undoing a folder-wide replace.
    await act(async () => { await saveTextFile("C:/own-a.md", "written from elsewhere"); });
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

  it("keeps the losing version of a conflict in File history (EXT-20)", async () => {
    clock = 5000; // not an mtime an earlier test's own save left behind
    const record = vi.spyOn(fileHistory, "record").mockResolvedValue();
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
      await act(async () => { keep.current.handleConflictKeepMine(); await tick(); });
      expect(record).toHaveBeenCalledWith("C:/own-a.md", "theirs", "before-restore");

      disk.set("C:/own-a.md", { content: "alpha", modified: ++clock });
      const load = await conflict();
      await act(async () => { load.current.handleConflictLoadFromDisk(); await tick(); });
      expect(record).toHaveBeenCalledWith("C:/own-a.md", "mine", "before-restore");
      expect(load.current.content).toBe("theirs");
    } finally {
      record.mockRestore();
    }
  });

  it("reopening a closed tab whose file is gone leaves the caret of the open note alone (TABS-25)", async () => {
    const onGoto = vi.fn();
    window.addEventListener("paperling:goto-line", onGoto);
    try {
      const { result } = renderHook(() => useFileSession(options({ currentLine: 7 })));
      await act(() => result.current.loadFile("C:/own-b.md"));
      await act(() => result.current.loadFile("C:/own-a.md"));
      act(() => result.current.closeTab(result.current.activeTabId!));
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      onGoto.mockClear();
      disk.delete("C:/own-a.md");
      await act(() => result.current.reopenClosedTab());
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      expect(result.current.filePath).toBe("C:/own-b.md");
      expect(onGoto).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("paperling:goto-line", onGoto);
    }
  });
});
