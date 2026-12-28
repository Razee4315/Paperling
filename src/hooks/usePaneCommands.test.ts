import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { usePaneCommands } from "./usePaneCommands";
import type { ViewMode } from "../components/ModeToggle";

const events = ["paperling:reveal-text", "paperling:open-find", "paperling:reader-edit-start"];
const fired: string[] = [];
const log = (event: Event) => { fired.push(event.type); };
const editorReady = (docKey = "a", docSwapId = 1) => window.dispatchEvent(
  new CustomEvent("paperling:editor-ready", { detail: { docKey, docSwapId } }),
);

function mount() {
  for (const name of events) window.addEventListener(name, log);
  return renderHook(
    ({ key, swap, mode }) => usePaneCommands(key, swap, mode),
    { initialProps: { key: "a", swap: 1, mode: "preview" as ViewMode } },
  );
}

afterEach(() => {
  cleanup();
  for (const name of events) window.removeEventListener(name, log);
  fired.length = 0;
});

describe("pane commands", () => {
  it("waits for the lazy editor and delivers the selection before the requested action once", () => {
    const { result, rerender } = mount();
    result.current.askEditor(events[1]);
    rerender({ key: "a", swap: 1, mode: "code" });
    result.current.askEditor(events[0], { text: "here" });
    editorReady("b", 0);
    expect(fired).toEqual([]);
    editorReady();
    editorReady();
    expect(fired).toEqual(events.slice(0, 2));
    result.current.askEditor(events[1]);
    expect(fired).toHaveLength(3);
  });

  it("delivers a burst of user commands in order even during a cold mount", () => {
    const { result, rerender } = mount();
    result.current.askEditor(events[1]);
    result.current.askEditor(events[1]);
    result.current.askEditor(events[0], { text: "first" });
    result.current.askEditor(events[0], { text: "last" });
    rerender({ key: "a", swap: 1, mode: "code" });
    editorReady();
    editorReady();
    expect(fired).toEqual([events[0], events[1], events[1]]);
  });

  it("cancels a pending operation across a swap or tab change", () => {
    const { result, rerender } = mount();
    result.current.askEditor(events[1]);
    rerender({ key: "a", swap: 2, mode: "code" });
    editorReady("a", 2);
    result.current.startReaderEditing();
    rerender({ key: "b", swap: 3, mode: "preview" });
    window.dispatchEvent(new Event("paperling:reader-ready"));
    expect(fired).toEqual([]);
    result.current.startReaderEditing();
    expect(fired).toEqual([events[2]]);
  });

  it("waits for the Reader to be visible even after a previous mount", () => {
    const { result, rerender } = mount();
    window.dispatchEvent(new Event("paperling:reader-ready"));
    rerender({ key: "a", swap: 1, mode: "code" });
    result.current.startReaderEditing();
    rerender({ key: "a", swap: 1, mode: "preview" });
    expect(fired).toEqual([]);
    window.dispatchEvent(new Event("paperling:reader-ready"));
    expect(fired).toEqual([events[2]]);
  });
});
