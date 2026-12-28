import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ViewMode } from "../components/ModeToggle";

type Pane = "editor" | "preview";
type Target = { docKey: string | null; docSwapId: number };
type Jump = { docSwapId: number; line: number; restore: boolean; focus: boolean; delivered: Set<Pane> };

/**
 * NAV-16. A file read can finish long before either lazy pane mounts, and a
 * new tab can take its place while the old one is still on screen. Tag the
 * request synchronously at the swap, and send to each visible pane only when
 * that pane has installed its listeners for this exact document.
 */
export function useDocumentNavigation(
  docKey: string | null, mode: ViewMode, hasPreview: boolean, currentLine: number,
) {
  const [docSwapId, setDocSwapId] = useState(0);
  const generation = useRef(0);
  const currentLineRef = useRef(currentLine);
  const pending = useRef<Jump | null>(null);
  const ready = useRef(new Set<Pane>());
  const focus = useRef<{ swap: number; from: Element | null; mode?: ViewMode } | null>(null);
  const view = useRef({ docKey, docSwapId, mode, hasPreview });

  const bumpDocSwap = useCallback(() => {
    pending.current = null;
    focus.current = null;
    ready.current.clear();
    setDocSwapId(++generation.current);
  }, []);

  // A tab can restore a different view mode. Focus its committed pane
  // only after it can receive input, unless the user has already moved on.
  const deliverFocus = useCallback(() => {
    const target = focus.current;
    const shown = view.current;
    if (!target || target.swap !== shown.docSwapId || target.swap !== generation.current) return;
    target.mode ??= shown.mode;
    const pane = shown.mode === "preview" ? "preview" : "editor";
    if (!ready.current.has(pane)) return;
    focus.current = null;
    if (shown.mode !== target.mode || !shown.docKey ||
        (document.activeElement !== target.from && document.activeElement !== document.body) ||
        document.querySelector('[aria-modal="true"], .mobile-menu, [role="menu"]')) return;
    if (pane === "editor") {
      window.dispatchEvent(new CustomEvent("paperling:focus-document", {
        detail: { docKey: shown.docKey, docSwapId: shown.docSwapId },
      }));
    } else {
      const selector = shown.hasPreview ? "[data-preview-pane]" : "[data-html-preview]";
      document.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
    }
  }, []);

  const requestDocumentFocus = useCallback(() => {
    focus.current = { swap: generation.current, from: document.activeElement };
    deliverFocus();
  }, [deliverFocus]);

  const deliver = useCallback(() => {
    const jump = pending.current;
    const shown = view.current;
    if (!jump || jump.docSwapId !== shown.docSwapId || jump.docSwapId !== generation.current) return;
    const panes: Pane[] = [];
    if (shown.mode !== "preview") panes.push("editor");
    if (shown.mode !== "code" && shown.hasPreview) panes.push("preview");
    for (const pane of panes) {
      if (jump !== pending.current || !ready.current.has(pane) || jump.delivered.has(pane)) continue;
      jump.delivered.add(pane);
      const detail = {
        line: jump.line, pane, focus: jump.focus, docKey: shown.docKey, docSwapId: jump.docSwapId,
        ...(jump.restore && { source: "tab-restore" }),
      };
      const top = jump.restore && jump.line === 1;
      window.dispatchEvent(new CustomEvent(top ? "paperling:scroll-top" : "paperling:goto-line", { detail }));
    }
    if (panes.length && jump === pending.current && panes.every((pane) => jump.delivered.has(pane))) pending.current = null;
  }, []);

  const requestLine = useCallback((line: number, restore = false, focus = false) => {
    if (!Number.isFinite(line) || line < 1) return;
    currentLineRef.current = line;
    pending.current = { docSwapId: generation.current, line, restore, focus, delivered: new Set() };
    deliver();
  }, [deliver]);

  useLayoutEffect(() => {
    const previous = view.current;
    if (docSwapId !== previous.docSwapId || docKey !== previous.docKey) ready.current.clear();
    if (mode === "preview") ready.current.delete("editor");
    // HTML can receive focus even though it has no source-line mapping.
    // A visible Split pane stays mounted when switching to Reader.
    if (mode === "code" || hasPreview !== previous.hasPreview) ready.current.delete("preview");
    view.current = { docKey, docSwapId, mode, hasPreview };
    deliver();
    deliverFocus();
  }, [docKey, docSwapId, mode, hasPreview, deliver, deliverFocus]);

  // A render with the previous tab's unchanged cursor must not overwrite
  // the saved line while the new document is still waiting for its pane.
  useLayoutEffect(() => {
    const primary: Pane = view.current.mode === "preview" ? "preview" : "editor";
    if (!pending.current || pending.current.delivered.has(primary)) currentLineRef.current = currentLine;
  }, [currentLine]);

  useLayoutEffect(() => {
    const announce = (pane: Pane) => (event: Event) => {
      const target = (event as CustomEvent<Target>).detail;
      const shown = view.current;
      if (!target || target.docKey !== shown.docKey || target.docSwapId !== shown.docSwapId ||
        target.docSwapId !== generation.current) return;
      if (pane === "editor" ? shown.mode === "preview" : shown.mode === "code") return;
      ready.current.add(pane);
      deliver();
      deliverFocus();
    };
    const editor = announce("editor");
    const preview = announce("preview");
    window.addEventListener("paperling:editor-ready", editor);
    window.addEventListener("paperling:preview-ready", preview);
    return () => {
      window.removeEventListener("paperling:editor-ready", editor);
      window.removeEventListener("paperling:preview-ready", preview);
    };
  }, [deliver, deliverFocus]);

  const getDocSwapId = useCallback(() => generation.current, []);
  return { docSwapId, getDocSwapId, bumpDocSwap, currentLineRef, requestLine, requestDocumentFocus };
}
