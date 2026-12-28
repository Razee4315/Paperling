import { useRef, useEffect, useLayoutEffect, useCallback } from "react";
import { createScrollSync, type Scroller, type ScrollSync } from "../utils/scrollSync";
import type { ViewMode } from "../components/ModeToggle";

export interface ScrollSyncControls {
  registerCodeScroller: (s: Scroller | null) => void;
  registerPreviewScroller: (s: Scroller | null) => void;
  onCodeScrollFraction: (f: number) => void;
  onPreviewScrollFraction: (f: number) => void;
}

const showsCode = (m: ViewMode) => m === "code" || m === "split";
const showsPreview = (m: ViewMode) => m === "preview" || m === "split";

/**
 * Bidirectional scroll sync between the editor and preview, active only in split
 * mode. One sync controller is created per app lifetime (singleton ref); the
 * register/notify callbacks are stable so wiring them into child effects doesn't
 * cause re-registration churn.
 */
export function useScrollSync(mode: ViewMode, docSwapId = 0): ScrollSyncControls {
  const scrollSyncRef = useRef<ScrollSync | null>(null);
  if (scrollSyncRef.current === null) {
    scrollSyncRef.current = createScrollSync();
  }
  const sync = scrollSyncRef.current;
  // Dev-only handle for browser-driven verification (see src/dev/fakeTauri.ts).
  if (import.meta.env.DEV) (window as unknown as { __paperlingScrollSync?: unknown }).__paperlingScrollSync = sync;

  // SYNC-03. Both panes throttle native scroll events to an animation frame,
  // too late to tell a fresh gesture from the echo of our last write. Record
  // the gesture at its source, including keyboard and scrollbar scrolling.
  useLayoutEffect(() => {
    sync.setEnabled(mode === "split");
    const intent = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      if (event.type === "keydown" && !/^(?:ArrowUp|ArrowDown|PageUp|PageDown|Home|End| |Tab|Enter)$/.test((event as KeyboardEvent).key)) return;
      if (event.type === "wheel" && (event as WheelEvent).ctrlKey) return;
      const pane = event.target.closest(".cm-editor, [data-preview-pane]");
      if (pane) sync.userInput(pane.hasAttribute("data-preview-pane") ? "preview" : "code");
    };
    const events = ["wheel", "touchstart", "pointerdown", "keydown"];
    for (const event of events) document.addEventListener(event, intent, { capture: true, passive: true });
    return () => {
      for (const event of events) document.removeEventListener(event, intent, true);
    };
  }, [mode, sync]);

  // Keep the reader's place across view-mode switches (MODE-01). The pane
  // that was on screen hands its top line to the pane being shown: reading
  // section 12 and pressing Ctrl+E opens the editor at section 12. A pane
  // that stays visible but changes width (entering/leaving split) re-anchors
  // to its own line, since the reflow would otherwise drift it.
  //
  // MODE-02: the lines are captured DURING RENDER, while the DOM still has
  // the old layout (after commit the outgoing pane is display:none and can't
  // be measured, and the last scroll-event reading can be stale after a
  // programmatic scroll). The handoff then runs in a layout effect, before
  // the browser paints: it used to run in a passive effect plus an animation
  // frame, so the first painted frame showed the editor at line 1 and the
  // next one jumped to the reading position.
  const documentRef = useRef(docSwapId);
  useEffect(() => () => sync.beginLayout(true), [sync]);
  const prevModeRef = useRef(mode);
  const capturedForRef = useRef(mode);
  if (capturedForRef.current !== mode) {
    capturedForRef.current = mode;
    sync.capture("code");
    sync.capture("preview");
  }
  useLayoutEffect(() => {
    const prev = prevModeRef.current;
    prevModeRef.current = mode;
    const changed = docSwapId !== documentRef.current;
    if (!changed && prev === mode) return;
    documentRef.current = docSwapId;
    const controller = scrollSyncRef.current!;
    controller.beginLayout(changed);
    // Tab restoration owns the caret and position of a different note.
    if (changed) return;
    if (showsCode(mode)) {
      // Entering the editor from the reader lands on the paragraph being
      // read and takes focus, so typing starts right there.
      if (!showsCode(prev)) controller.handoff("preview", "code", { focus: mode === "code" });
      else controller.handoff("code", "code");
    }
    if (showsPreview(mode)) {
      if (!showsPreview(prev)) controller.handoff("code", "preview");
      else controller.handoff("preview", "preview");
    }
  }, [mode, docSwapId]);

  const registerCodeScroller = useCallback(
    (s: Scroller | null) => scrollSyncRef.current!.register("code", s),
    []
  );
  const registerPreviewScroller = useCallback(
    (s: Scroller | null) => scrollSyncRef.current!.register("preview", s),
    []
  );
  const onCodeScrollFraction = useCallback(
    (f: number) => scrollSyncRef.current!.notify("code", f),
    []
  );
  const onPreviewScrollFraction = useCallback(
    (f: number) => scrollSyncRef.current!.notify("preview", f),
    []
  );

  return { registerCodeScroller, registerPreviewScroller, onCodeScrollFraction, onPreviewScrollFraction };
}
