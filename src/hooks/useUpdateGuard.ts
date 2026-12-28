import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { DirtyTab } from "../utils/tabsModel";

/** A portable copy has no installer identity. Failed lookups are just as
 * inconclusive and must never silently opt it into the installer flow. */
export async function requiresManualUpdate(lookup: () => Promise<unknown>): Promise<boolean> {
  try {
    const bundle = await lookup();
    return typeof bundle !== "string" || !bundle.trim();
  } catch {
    return true;
  }
}

type Choice = "cancel" | "discard" | "save";
type Question = { answer: (choice: Choice) => void };
type Snapshot = { generation: number; tabs: DirtyTab[] };

interface UpdateChecks {
  collectDirtyTabs: () => DirtyTab[];
  getEditGeneration: () => number;
  saveAllDirtyTabs: () => Promise<boolean>;
  saveStillPending: () => boolean;
  pauseAutosave: (paused: boolean) => void;
  blocked: boolean;
}

function unchanged(prev: Snapshot | null, next: Snapshot): boolean {
  return prev != null && prev.generation === next.generation && prev.tabs.length === next.tabs.length &&
    prev.tabs.every((tab, i) => tab.id === next.tabs[i].id && tab.filePath === next.tabs[i].filePath &&
      tab.content === next.tabs[i].content);
}

/**
 * Installing an update can terminate the app without a window-close request.
 * Check before download and again before installation. Discard authorizes
 * exactly the displayed set of drafts for this attempt, never a later one.
 * Keep recovery backups and pause both autosave paths during the decision.
 * UPD-05 / UPD-07.
 */
export function useUpdateGuard({
  collectDirtyTabs, getEditGeneration, saveAllDirtyTabs, saveStillPending, pauseAutosave, blocked,
}: UpdateChecks) {
  const [prompt, setPrompt] = useState<Question | null>(null);
  const pending = useRef<Question | null>(null);
  const active = useRef<symbol | null>(null);
  const approved = useRef<Snapshot | null>(null);
  // An outstanding native picker or discard prompt can outlive its render.
  // Read committed checks again on every continuation. The update dialog
  // owns abort(), including when permission is refused.
  const checks = useRef({ blocked, collectDirtyTabs, getEditGeneration, saveStillPending, saveAllDirtyTabs });
  useLayoutEffect(() => {
    checks.current = { blocked, collectDirtyTabs, getEditGeneration, saveStillPending, saveAllDirtyTabs };
  });

  const abort = useCallback(() => {
    active.current = null;
    approved.current = null;
    pending.current?.answer("cancel");
    pending.current = null;
    setPrompt(null);
    pauseAutosave(false);
  }, [pauseAutosave]);

  const checking = useRef(false);
  const check = useCallback(async (): Promise<boolean> => {
    const blockedNow = () => checks.current.blocked || checks.current.saveStillPending();
    if (pending.current || blockedNow()) return false;
    const attempt = active.current ??= Symbol();
    pauseAutosave(true);
    const snapshot = () => ({ generation: checks.current.getEditGeneration(), tabs: checks.current.collectDirtyTabs() });
    while (active.current === attempt) {
      const before = snapshot();
      if (!before.tabs.length || unchanged(approved.current, before)) return !blockedNow();
      const choice = await new Promise<Choice>((answer) => {
        pending.current = { answer };
        setPrompt(pending.current);
      });
      if (active.current !== attempt) return false;
      pending.current = null;
      setPrompt(null);
      if (choice === "cancel" || blockedNow()) return false;
      // An edit, path change or new tab that arrived while the question
      // was displayed deserves its own decision.
      if (!unchanged(before, snapshot())) continue;
      if (choice === "discard") approved.current = before;
      else if (!await checks.current.saveAllDirtyTabs() || active.current !== attempt || blockedNow()) return false;
    }
    return false;
  }, [pauseAutosave]);

  const ready = useCallback(async (): Promise<boolean> => {
    // Save All can be waiting on a native picker long after the decision
    // dialog closed. No other approval may race that continuation. UPD-08.
    if (checking.current) return false;
    checking.current = true;
    try {
      const decision = check();
      const attempt = active.current;
      if (!await decision || !attempt || active.current !== attempt) return false;
      const latest = checks.current;
      if (latest.blocked || latest.saveStillPending()) return false;
      const tabs = latest.collectDirtyTabs();
      return !tabs.length || unchanged(approved.current, { generation: latest.getEditGeneration(), tabs });
    } finally {
      checking.current = false;
    }
  }, [check]);

  return { prompt, active, ready, abort };
}
