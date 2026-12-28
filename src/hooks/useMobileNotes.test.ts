import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useMobileNotes } from "./useMobileNotes";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("mobile notes directory", () => {
  it("lets the user retry without retyping the name after a storage failure", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("unavailable").mockRejectedValueOnce("still unavailable")
      .mockResolvedValueOnce({ path: "/data/notes" });
    const notify = vi.fn();
    const { result } = renderHook(() => useMobileNotes(true, notify));
    await waitFor(() => expect(notify).toHaveBeenCalledOnce());
    let answer!: Promise<string | null>;
    act(() => { answer = result.current.mobilePromptSavePath("first.md"); });
    const choice = { destination: "notes" as const, name: "typed" };
    await act(() => result.current.handleSaveAsConfirm(choice));
    expect(result.current.saveAsRequest).not.toBeNull();
    await act(() => result.current.handleSaveAsConfirm(choice));
    expect(await answer).toBe("/data/notes/typed.md");
    expect(result.current.saveAsRequest).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(3);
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

  it("does not initialize private storage on desktop", () => {
    renderHook(() => useMobileNotes(false, vi.fn()));
    expect(invoke).not.toHaveBeenCalled();
  });
});
