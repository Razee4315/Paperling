import { useState } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ViewMode } from "../components/ModeToggle";
import { useDocumentNavigation } from "./useDocumentNavigation";

const seen: object[] = [];
const record = (e: Event) => { seen.push({ type: e.type, ...(e as CustomEvent).detail }); };
const events = ["paperling:goto-line", "paperling:scroll-top"];
beforeEach(() => { for (const event of events) window.addEventListener(event, record); });
afterEach(() => {
  cleanup();
  for (const event of events) window.removeEventListener(event, record);
  seen.length = 0;
});

const ready = (pane: string, docSwapId: number, docKey = "a") => window.dispatchEvent(
  new CustomEvent(`paperling:${pane}-ready`, { detail: { docSwapId, docKey } }),
);
const mount = (mode: ViewMode = "split") => renderHook(
  ({ key, mode, line }) => useDocumentNavigation(key, mode, true, line),
  { initialProps: { key: "a", mode, line: 3 } },
);

describe("file navigation (NAV-16)", () => {
  it("waits for each pane, rejects stale replies and delivers only the newest target once", () => {
    const { result } = mount();
    act(() => {
      result.current.bumpDocSwap();
      result.current.requestLine(1, true);
      result.current.requestLine(42);
    });
    ready("editor", 0);
    ready("editor", 1, "old");
    expect(seen).toHaveLength(0);
    ready("preview", 1);
    ready("preview", 1);
    expect(seen).toEqual([expect.objectContaining({ type: events[0], pane: "preview", line: 42 })]);
    ready("editor", 1);
    expect(seen[1]).toMatchObject({ type: events[0], pane: "editor", line: 42 });
    result.current.requestLine(9, false, true);
    expect(seen).toHaveLength(4);
    expect(seen[2]).toMatchObject({ pane: "editor", focus: true, line: 9 });
    expect(seen[3]).toMatchObject({ pane: "preview", line: 9 });
  });

  it("focuses the requested pane after the new tab and its mode commit, never the previous editor", () => {
    const { result } = renderHook(() => {
      const [tab, setTab] = useState("a");
      const navigation = useDocumentNavigation(tab, tab === "a" ? "code" : "preview", true, 1);
      return { ...navigation, setTab };
    });
    const pane = document.createElement("section");
    pane.tabIndex = -1;
    pane.dataset.previewPane = "";
    document.body.append(pane);
    try {
      act(() => {
        result.current.setTab("b");
        result.current.bumpDocSwap();
        result.current.requestDocumentFocus();
      });
      ready("editor", 0);
      ready("preview", 1, "a");
      expect(pane).not.toHaveFocus();
      ready("preview", 1, "b");
      expect(pane).toHaveFocus();
    } finally { pane.remove(); }
  });

  it("does not steal focus from a control used before the editor mounts", () => {
    const { result } = mount("code");
    const field = document.createElement("input");
    document.body.append(field);
    window.addEventListener("paperling:focus-document", record);
    try {
      result.current.requestDocumentFocus();
      field.focus();
      ready("editor", 0);
      expect(seen).toEqual([]);
      result.current.requestDocumentFocus();
      expect(seen).toEqual([{ type: "paperling:focus-document", docKey: "a", docSwapId: 0 }]);
    } finally {
      window.removeEventListener("paperling:focus-document", record);
      field.remove();
    }
  });

  it("preserves a pending restore through stale cursor renders and a mode change", () => {
    const { result, rerender } = mount("preview");
    act(() => {
      result.current.bumpDocSwap();
      result.current.requestLine(19, true);
    });
    rerender({ key: "a", mode: "code", line: 5 });
    expect(result.current.currentLineRef.current).toBe(19);
    ready("preview", 1);
    ready("editor", 1);
    expect(seen).toEqual([expect.objectContaining({ pane: "editor", line: 19, source: "tab-restore" })]);
    rerender({ key: "a", mode: "code", line: 7 });
    expect(result.current.currentLineRef.current).toBe(7);
    rerender({ key: "a", mode: "split", line: 7 });
    ready("preview", 1);
    expect(seen).toHaveLength(1);
  });

  it("does not save the old cursor if Reader becomes ready first in Split", () => {
    const { result, rerender } = mount();
    result.current.requestLine(71, true);
    ready("preview", 0);
    rerender({ key: "a", mode: "split", line: 3 });
    rerender({ key: "a", mode: "split", line: 7 });
    expect(result.current.currentLineRef.current).toBe(71);
    ready("editor", 0);
    expect(seen[1]).toMatchObject({ pane: "editor", line: 71 });
  });

  it("keeps the restored line when switching to the ready Reader", () => {
    const { result, rerender } = mount();
    result.current.requestLine(71, true);
    ready("preview", 0);
    rerender({ key: "a", mode: "preview", line: 3 });
    expect(result.current.currentLineRef.current).toBe(71);
    expect(seen).toHaveLength(1);
  });

  it("keeps the HTML pane ready for focus when switching from Split to Reader", () => {
    const { result, rerender } = renderHook(
      ({ mode }: { mode: ViewMode }) => useDocumentNavigation("a", mode, false, 1),
      { initialProps: { mode: "split" as ViewMode } },
    );
    const pane = document.createElement("section");
    pane.dataset.htmlPreview = "";
    pane.tabIndex = -1;
    document.body.append(pane);
    try {
      ready("preview", 0);
      rerender({ mode: "preview" });
      result.current.requestDocumentFocus();
      expect(pane).toHaveFocus();
    } finally { pane.remove(); }
  });

  it("does not move focus out of a menu when a lazy tab finishes loading", () => {
    const { result } = mount("code");
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    window.addEventListener("paperling:focus-document", record);
    try {
      result.current.requestDocumentFocus();
      document.body.append(menu);
      ready("editor", 0);
      menu.remove();
      ready("editor", 0);
      expect(seen).toEqual([]);
    } finally {
      window.removeEventListener("paperling:focus-document", record);
      menu.remove();
    }
  });

  it("retains source jumps while HTML preview has no line listener", () => {
    const { result, rerender } = renderHook(
      ({ mode }: { mode: ViewMode }) => useDocumentNavigation("a", mode, false, 1),
      { initialProps: { mode: "preview" as ViewMode } },
    );
    result.current.requestLine(39);
    rerender({ mode: "code" });
    ready("editor", 0);
    expect(seen).toEqual([expect.objectContaining({ pane: "editor", line: 39 })]);
  });

  it("does not apply a previous tab's jump after a rapid return to that tab", () => {
    const { result, rerender } = mount("code");
    result.current.requestLine(60);
    act(() => result.current.bumpDocSwap());
    rerender({ key: "b", mode: "code", line: 1 });
    act(() => {
      result.current.bumpDocSwap();
      result.current.requestLine(1, true);
    });
    rerender({ key: "a", mode: "code", line: 1 });
    ready("editor", 0);
    ready("editor", 1, "b");
    ready("editor", 2);
    expect(seen).toEqual([expect.objectContaining({ type: events[1], pane: "editor", line: 1 })]);
  });
});
