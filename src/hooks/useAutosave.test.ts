import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { useAutosave, type UseAutosaveOptions } from "./useAutosave";
import { saveTextFile } from "../utils/fileIO";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));

const base = (over: Partial<UseAutosaveOptions> = {}): UseAutosaveOptions => ({
  enabled: true,
  filePath: "C:/doc.md",
  content: "new",
  originalContent: "old",
  isReviewActive: false,
  conflictPending: false,
  onSaved: vi.fn(),
  onError: vi.fn(),
  ...over,
});

describe("useAutosave", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (invoke as Mock).mockReset().mockResolvedValue(1700000000000);
  });
  afterEach(() => vi.useRealTimers());

  it("reports text the file's encoding can't hold without opening a dialog (ENC-04)", async () => {
    (invoke as Mock).mockRejectedValue("Unrepresentable text: windows-1252 cannot store U+4E2D");
    const onSaved = vi.fn();
    const onError = vi.fn();
    renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: base({ onSaved, onError }) });

    await vi.advanceTimersByTimeAsync(1600);

    expect(ask).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/^Not saved: "doc\.md".*Save it yourself/) }), "C:/doc.md");
  });

  it("does not save when disabled", async () => {
    renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: base({ enabled: false }) });
    await vi.advanceTimersByTimeAsync(2000);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not save an Untitled buffer (no path)", async () => {
    renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: base({ filePath: null }) });
    await vi.advanceTimersByTimeAsync(2000);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not save when the buffer is clean", async () => {
    renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: base({ content: "x", originalContent: "x" }) });
    await vi.advanceTimersByTimeAsync(2000);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does NOT save while an AI review is pending, even when dirty (AI-01)", async () => {
    const onSaved = vi.fn();
    renderHook((p: UseAutosaveOptions) => useAutosave(p), {
      initialProps: base({ isReviewActive: true, onSaved }),
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(invoke).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("does NOT save while a disk conflict is pending, and resumes after it resolves (EXT-02)", async () => {
    const onSaved = vi.fn();
    const { rerender } = renderHook((p: UseAutosaveOptions) => useAutosave(p), {
      initialProps: base({ conflictPending: true, onSaved }),
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(invoke).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();

    // Resolving the conflict (dialog answered) re-arms the debounce normally.
    rerender(base({ conflictPending: false, onSaved }));
    await vi.advanceTimersByTimeAsync(1600);
    expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/doc.md", content: "new" });
    expect(onSaved).toHaveBeenCalledWith(1700000000000, "new", "C:/doc.md");
  });

  it("saves after the debounce and reports the new mtime + saved content", async () => {
    const onSaved = vi.fn();
    renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: base({ onSaved }) });

    // Nothing before the debounce elapses.
    await vi.advanceTimersByTimeAsync(1000);
    expect(invoke).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600);
    expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/doc.md", content: "new" });
    // The path is passed through so the caller can ignore a resolution that
    // lands after the user switched documents mid-write (TABS-08).
    expect(onSaved).toHaveBeenCalledWith(1700000000000, "new", "C:/doc.md");
  });

  it("coalesces rapid edits — only the latest content is written", async () => {
    const onSaved = vi.fn();
    const { rerender } = renderHook((p: UseAutosaveOptions) => useAutosave(p), {
      initialProps: base({ content: "a", onSaved }),
    });
    await vi.advanceTimersByTimeAsync(1000); // not yet
    rerender(base({ content: "ab", onSaved }));
    await vi.advanceTimersByTimeAsync(1000); // resets, still not yet
    rerender(base({ content: "abc", onSaved }));
    await vi.advanceTimersByTimeAsync(1600);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("save_file", { path: "C:/doc.md", content: "abc" });
  });

  it("throttles repeated failures to onError", async () => {
    (invoke as Mock).mockRejectedValue("Disk full");
    const onError = vi.fn();
    const { rerender } = renderHook((p: UseAutosaveOptions) => useAutosave(p), {
      initialProps: base({ content: "a", onError }),
    });
    await vi.advanceTimersByTimeAsync(1600);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("Disk full", "C:/doc.md");

    // A second failure shortly after stays silent (30s throttle window).
    rerender(base({ content: "b", onError }));
    await vi.advanceTimersByTimeAsync(1600);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("useAutosave after a failed write (SAVE-10)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (invoke as Mock).mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("tries again by itself until the file can be written, and says so once", async () => {
    (invoke as Mock).mockRejectedValueOnce("busy").mockRejectedValueOnce("busy").mockResolvedValue(42);
    const onSaved = vi.fn();
    const onError = vi.fn();
    renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: base({ onSaved, onError }) });
    await vi.advanceTimersByTimeAsync(1600);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    for (let i = 0; i < 30; i++) await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(onSaved).toHaveBeenCalledWith(42, "new", "C:/doc.md");
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("reports another file's failure right away", async () => {
    (invoke as Mock).mockRejectedValue("busy");
    const onError = vi.fn();
    const { rerender } = renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: base({ onError }) });
    await vi.advanceTimersByTimeAsync(1600);
    rerender(base({ onError, filePath: "C:/other.md" }));
    await vi.advanceTimersByTimeAsync(1600);
    expect(onError.mock.calls.map((call) => call[1])).toEqual(["C:/doc.md", "C:/other.md"]);
  });

  it("does not repeat what only the user can settle", async () => {
    (invoke as Mock).mockRejectedValue("needs an answer");
    renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: base({ canRetry: () => false }) });
    for (let i = 0; i < 30; i++) await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("useAutosave pre-write guard (EXT-06)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (invoke as Mock).mockReset().mockResolvedValue(1700000000000);
  });
  afterEach(() => vi.useRealTimers());

  it("skips the write when beforeWrite vetoes it (file changed on disk)", async () => {
    const onSaved = vi.fn();
    const beforeWrite = vi.fn().mockResolvedValue(false);
    renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: base({ onSaved, beforeWrite }) });
    await vi.advanceTimersByTimeAsync(2000);
    expect(beforeWrite).toHaveBeenCalledWith("C:/doc.md", expect.any(Function));
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("aborts the write if effects clean up while beforeWrite is pending", async () => {
    let resolveBefore!: (ok: boolean) => void;
    const beforeWrite = vi.fn(() => new Promise<boolean>((r) => { resolveBefore = r; }));
    const onSaved = vi.fn();
    const { rerender } = renderHook((p: UseAutosaveOptions) => useAutosave(p), {
      initialProps: base({ onSaved, beforeWrite }),
    });
    await vi.advanceTimersByTimeAsync(1600);
    expect(beforeWrite).toHaveBeenCalledTimes(1);
    // Cancel pending autosave (e.g. file saved manually or tab closed) before beforeWrite settles.
    rerender(base({ enabled: false, onSaved, beforeWrite }));
    resolveBefore(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("does not announce or retry a save declined by its final guard before effect cleanup", async () => {
    let finish!: (stamp: number) => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise<number>((resolve) => { finish = resolve; }));
    const path = "C:/queued.md";
    const earlier = saveTextFile(path, "earlier");
    const paused = { current: false };
    const props = base({ filePath: path, paused });
    renderHook(() => useAutosave(props));
    await vi.advanceTimersByTimeAsync(1500);
    expect(invoke).toHaveBeenCalledTimes(1);

    // No rerender. fileIO will consult isCurrent after the older write.
    paused.current = true;
    finish(42);
    await earlier;
    await vi.advanceTimersByTimeAsync(0);
    paused.current = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await vi.advanceTimersByTimeAsync(1500);
    expect(props.onError).not.toHaveBeenCalled();
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("still reports a real write failure if a hold starts after dispatch", async () => {
    let fail!: () => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject("full");
    }));
    const paused = { current: false };
    const props = base({ paused, canRetry: () => false });
    renderHook(() => useAutosave(props));
    await vi.advanceTimersByTimeAsync(1500);
    paused.current = true;
    fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(props.onError).toHaveBeenCalledExactlyOnceWith("full", "C:/doc.md");
    expect(props.onSaved).not.toHaveBeenCalled();
  });

  it("keeps a dispatched write serialized when a later waiter is cancelled (CLOSE-07)", async () => {
    let release!: (mtime: number) => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise<number>((resolve) => { release = resolve; }));
    const beforeWrite = vi.fn().mockResolvedValue(true);
    const paused = { current: false };
    const props = base({ beforeWrite, paused });
    const { rerender } = renderHook((p: UseAutosaveOptions) => useAutosave(p), { initialProps: props });

    await vi.advanceTimersByTimeAsync(1500);
    rerender({ ...props, content: "queued" });
    await vi.advanceTimersByTimeAsync(1500);
    paused.current = true;
    rerender({ ...props, enabled: false });
    paused.current = false;
    rerender({ ...props, content: "latest" });
    await vi.advanceTimersByTimeAsync(1500);
    const checksWhileWriting = beforeWrite.mock.calls.length;

    release(123);
    await vi.advanceTimersByTimeAsync(0);
    expect(checksWhileWriting).toBe(1);
    expect(beforeWrite).toHaveBeenCalledTimes(2);
    expect(props.onSaved).toHaveBeenNthCalledWith(1, 123, "new", "C:/doc.md");
    expect(props.onSaved).toHaveBeenNthCalledWith(2, 1700000000000, "latest", "C:/doc.md");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("checks a local note while a previous network preflight is still waiting", async () => {
    let release!: (allowed: boolean) => void;
    const slow = new Promise<boolean>((resolve) => { release = resolve; });
    const beforeWrite = vi.fn((path: string) => path === "N:/slow.md" ? slow : Promise.resolve(true));
    const { rerender } = renderHook((p: UseAutosaveOptions) => useAutosave(p), {
      initialProps: base({ filePath: "N:/slow.md", beforeWrite }),
    });
    await vi.advanceTimersByTimeAsync(1500);
    rerender(base({ filePath: "C:/fast.md", beforeWrite }));
    await vi.advanceTimersByTimeAsync(1500);
    const whilePending = beforeWrite.mock.calls.map(([path]) => path);
    release(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(whilePending).toEqual(["N:/slow.md", "C:/fast.md"]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("save_file", expect.objectContaining({ path: "C:/fast.md" }));
  });
});
