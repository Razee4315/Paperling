import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requiresManualUpdate, useUpdateGuard } from "./useUpdateGuard";

describe("bundle identification", () => {
  it.each([[null, true], [undefined, true], ["", true], ["nsis", false], ["msi", false]] as const)(
    "uses a manual download for an unidentified bundle (%s)", async (value, expected) => {
      expect(await requiresManualUpdate(async () => value)).toBe(expected);
    },
  );
  it("does not offer the installer when native bundle lookup fails", async () => {
    expect(await requiresManualUpdate(async () => { throw new Error("lookup failed"); })).toBe(true);
  });
});

afterEach(cleanup);

function setup() {
  let generation = 1;
  let path = "/a.md";
  const pause = vi.fn();
  const save = vi.fn(async () => false);
  const pending = vi.fn(() => false);
  const { result, rerender } = renderHook((blocked: boolean) => useUpdateGuard({
    collectDirtyTabs: () => [{ id: "1", content: "draft", filePath: path, fileName: path.slice(1) }],
    getEditGeneration: () => generation,
    saveAllDirtyTabs: save,
    saveStillPending: pending,
    pauseAutosave: pause,
    blocked,
  }), { initialProps: false });
  function start() {
    let done!: Promise<boolean>;
    act(() => { done = result.current.ready(); });
    return done;
  }
  const answer = async (choice: "save" | "discard" | "cancel") => {
    expect(result.current.prompt).not.toBeNull();
    await act(async () => { result.current.prompt!.answer(choice); });
  };
  return {
    result, start, answer, pause, save, pending, rerender,
    edit: () => { generation++; },
    rename: () => { path = "/b.md"; },
  };
}

describe("update discard approval", () => {
  it("only reuses a decision during the same attempt", async () => {
    const { result, start, answer, pause } = setup();
    const first = start();
    expect(pause).toHaveBeenCalledWith(true);
    await answer("discard");
    expect(await first).toBe(true);
    expect(await start()).toBe(true);
    act(() => result.current.abort());
    expect(pause).toHaveBeenLastCalledWith(false);
    expect(result.current.active.current).toBeNull();
    const retry = start();
    await answer("cancel");
    expect(await retry).toBe(false);
  });

  it("revokes an already approved discard if cancelled during the final handoff", async () => {
    const { result, start, answer } = setup();
    const first = start();
    await answer("discard");
    expect(await first).toBe(true);
    const second = start();
    act(() => result.current.abort());
    expect(await second).toBe(false);
  });

  it("requires a fresh decision when identical text belongs to a different file or edit", async () => {
    const { start, answer, edit, rename } = setup();
    const first = start();
    rename();
    await answer("discard");
    await answer("discard");
    expect(await first).toBe(true);
    edit();
    const second = start();
    await answer("cancel");
    expect(await second).toBe(false);
  });

  it("checks again when a close or conflict appeared behind the discard decision", async () => {
    const { start, answer, rerender } = setup();
    const done = start();
    rerender(true);
    await answer("discard");
    expect(await done).toBe(false);
  });

  it("rechecks after a successful asynchronous save", async () => {
    const { start, answer, save, rerender } = setup();
    let finish!: (saved: boolean) => void;
    save.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const done = start();
    await answer("save");
    rerender(true);
    await act(async () => { finish(true); });
    expect(await done).toBe(false);
  });

  it("rejects a parallel approval while Save All is waiting for a path", async () => {
    const { start, answer, result, save } = setup();
    let finish!: (saved: boolean) => void;
    save.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const first = start();
    await answer("save");
    const second = start();
    expect(result.current.prompt).toBeNull();
    expect(await second).toBe(false);
    await act(async () => { finish(false); });
    expect(await first).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("settles a cancelled prompt without accepting a late response", async () => {
    const { result, start, save } = setup();
    const done = start();
    const stale = result.current.prompt!;
    await act(async () => { result.current.abort(); });
    stale.answer("save");
    expect(await done).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(result.current.prompt).toBeNull();
  });

  it("does not hand off during a write or after an unsuccessful save", async () => {
    const { start, answer, pending, save } = setup();
    pending.mockReturnValueOnce(true);
    expect(await start()).toBe(false);
    const next = start();
    await answer("save");
    expect(await next).toBe(false);
    expect(save).toHaveBeenCalledOnce();
  });
});
