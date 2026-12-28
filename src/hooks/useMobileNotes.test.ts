import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useMobileNotes } from "./useMobileNotes";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("mobile notes directory", () => {
  it("lets the user retry without retyping the name after a storage failure", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("unavailable").mockResolvedValueOnce({ path: "   " })
      .mockResolvedValueOnce({ path: "/data/notes" });
    const notify = vi.fn();
    const { result } = renderHook(() => useMobileNotes(true, notify));
    await waitFor(() => expect(notify).toHaveBeenCalledOnce());
    let answer!: Promise<string | null>;
    act(() => { answer = result.current.mobilePromptSavePath("first.md"); });
    const choice = { destination: "notes" as const, name: "typed" };
    await act(() => result.current.handleSaveAsConfirm(choice));
    expect(result.current.saveAsRequest).not.toBeNull();
    expect(notify).toHaveBeenCalledTimes(2);
    await act(() => result.current.handleSaveAsConfirm(choice));
    expect(await answer).toBe("/data/notes/typed.md");
    expect(result.current.saveAsRequest).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("retries a failed initial lookup for Files without first attempting a save", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("unavailable").mockResolvedValueOnce({ path: "/data/notes" });
    const notify = vi.fn();
    const { result } = renderHook(() => useMobileNotes(true, notify));
    await waitFor(() => expect(result.current.notesUnavailable).toBe(true));
    expect(result.current.notesDir).toBeNull();
    await act(async () => { await result.current.resolveNotes(); });
    expect(result.current.notesUnavailable).toBe(false);
    expect(result.current.notesDir).toBe("/data/notes");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("shares the in-flight lookup and honors Back before it completes", async () => {
    let finish!: (value: { path: string }) => void;
    vi.mocked(invoke).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const notify = vi.fn();
    const { result } = renderHook(() => useMobileNotes(true, notify));
    let answer!: Promise<string | null>;
    act(() => { answer = result.current.mobilePromptSavePath("first.md"); });
    let confirm!: Promise<void>;
    act(() => { confirm = result.current.handleSaveAsConfirm({ destination: "notes", name: "edit" }); });
    await act(() => result.current.handleSaveAsConfirm(null));
    expect(await answer).toBeNull();
    await act(async () => { finish({ path: "/data/notes" }); await confirm; });
    expect(result.current.notesDir).toBe("/data/notes");
    expect(invoke).toHaveBeenCalledOnce();
  });

  it.each([false, true])("never saves an earlier filename during a slow lookup (resubmitted=%s)", async (resubmit) => {
    let finish!: (value: { path: string }) => void;
    vi.mocked(invoke).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const notify = vi.fn();
    const { result } = renderHook(() => useMobileNotes(true, notify));
    let answer!: Promise<string | null>;
    act(() => { answer = result.current.mobilePromptSavePath("draft.md"); });
    const confirm = (name: string) => result.current.handleSaveAsConfirm({ destination: "notes", name });
    await act(async () => {
      const original = confirm("draft");
      result.current.invalidateName();
      const latest = resubmit ? confirm("corrected") : null;
      finish({ path: "/data/notes" });
      await Promise.all([original, latest]);
    });
    if (!resubmit) {
      expect(result.current.saveAsRequest).not.toBeNull();
      await act(() => confirm("corrected"));
    }
    expect(await answer).toBe("/data/notes/corrected.md");
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("dismisses an Android handoff without resolving the next prompt with the old name", async () => {
    vi.mocked(invoke).mockResolvedValue({ path: "/data/notes" });
    const notify = vi.fn();
    const { result } = renderHook(() => useMobileNotes(true, notify));
    await waitFor(() => expect(result.current.notesDir).toBe("/data/notes"));
    let first!: Promise<string | null>;
    let next!: Promise<string | null>;
    act(() => { first = result.current.mobilePromptSavePath("draft"); });
    const stale = result.current.handleSaveAsConfirm;
    const oldReady = result.current.handleSaveAsReady;
    expect(result.current.saveAsReady).toBe(false);
    act(oldReady);
    expect(result.current.saveAsReady).toBe(true);
    const id = result.current.saveAsRequest!.id;
    act(() => {
      result.current.cancelMobileSave();
      next = result.current.mobilePromptSavePath("draft");
    });
    expect(await first).toBeNull();
    expect(result.current.saveAsRequest!.id).not.toBe(id);
    expect(result.current.saveAsReady).toBe(false);
    act(result.current.handleSaveAsReady);
    act(oldReady);
    expect(result.current.saveAsReady).toBe(true);
    await act(() => stale({ destination: "notes", name: "old" }));
    expect(result.current.saveAsRequest).not.toBeNull();
    await act(() => result.current.handleSaveAsConfirm({ destination: "notes", name: "new" }));
    expect(await next).toBe("/data/notes/new.md");
    expect(result.current.saveAsReady).toBe(false);
  });

  it("does not initialize private storage on desktop", () => {
    renderHook(() => useMobileNotes(false, vi.fn()));
    expect(invoke).not.toHaveBeenCalled();
  });
});
