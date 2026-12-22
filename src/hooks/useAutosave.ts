import { useEffect, useRef } from "react";
import { saveTextFile } from "../utils/fileIO";

export interface UseAutosaveOptions {
  /** Master toggle (Settings → Editor). */
  enabled: boolean;
  /** Path of the open file, or null for an unsaved Untitled buffer. */
  filePath: string | null;
  /** Live editor content. */
  content: string;
  /** Last-persisted content; autosave is a no-op while it equals `content`. */
  originalContent: string;
  /**
   * True while an AI review is pending. `content` then reflects only the chunks
   * accepted so far, and a later "Reject all" would otherwise leave disk holding
   * edits the user explicitly rejected, so autosave must stay parked. AI-01.
   */
  isReviewActive: boolean;
  /**
   * True while a disk-conflict dialog is pending (the file changed on disk under
   * a dirty buffer). Autosaving would answer the dialog's question by silently
   * overwriting the external changes, so autosave stays parked until the user
   * picks a side. EXT-02.
   */
  conflictPending: boolean;
  /**
   * Called after a successful write with the new mtime, the saved content, and
   * the path that was written. The path lets the caller ignore a resolution
   * that lands after the user switched documents mid-write — stamping the new
   * document's state with the old file's mtime/originalContent corrupted its
   * dirty flag and external-change detection. TABS-08.
   */
  onSaved: (mtime: number, content: string, savedPath: string) => void;
  /** Called when a write fails (already throttled to at most once per 30s). */
  onError: (message: string) => void;
  /**
   * Optional pre-write guard (must be stable). Resolve false to skip this
   * write — used to stat the file first so a change made by another program
   * raises the conflict dialog instead of being overwritten. EXT-06.
   */
  beforeWrite?: (path: string) => Promise<boolean>;
}

/** Debounce before persisting after the last edit. */
const AUTOSAVE_DELAY_MS = 1500;
/** Don't surface autosave failures more than once per this window. */
const ERROR_THROTTLE_MS = 30_000;

/**
 * Autosave: once enabled, persist the buffer a moment after the user stops
 * typing. Silent on success (the status dot already flips to "Saved"); failures
 * surface through `onError`, throttled so a broken disk keeps reminding the user
 * without spamming on every debounce tick. A successful save clears the throttle.
 *
 * `onSaved`/`onError` must be stable (wrap in useCallback) — they're effect deps,
 * so a fresh identity each render would reset the debounce timer continuously and
 * autosave would never fire.
 */
export function useAutosave({
  enabled,
  filePath,
  content,
  originalContent,
  isReviewActive,
  conflictPending,
  onSaved,
  onError,
  beforeWrite,
}: UseAutosaveOptions): void {
  const lastErrorRef = useRef(0);
  const inFlightRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    if (!enabled || !filePath || content === originalContent || isReviewActive || conflictPending) return;
    let cancelled = false;
    const id = window.setTimeout(() => {
      const run = (async () => {
        try {
          await inFlightRef.current.catch(() => {});
          if (cancelled) return;
          if (beforeWrite && !(await beforeWrite(filePath))) return;
          if (cancelled) return;
          const mtime = await saveTextFile(filePath, content, { background: true, openDocument: true });
          onSaved(mtime, content, filePath);
          lastErrorRef.current = 0;
        } catch (err) {
          if (cancelled) return;
          const now = Date.now();
          if (now - lastErrorRef.current > ERROR_THROTTLE_MS) {
            lastErrorRef.current = now;
            const msg = typeof err === "string" ? err : (err as { message?: string })?.message;
            onError(msg || "Autosave failed");
          }
        }
      })();
      inFlightRef.current = run;
    }, AUTOSAVE_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [enabled, filePath, content, originalContent, isReviewActive, conflictPending, onSaved, onError, beforeWrite]);
}
