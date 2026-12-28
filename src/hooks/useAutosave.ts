import { useEffect, useRef, useState } from "react";
import { ProviderCacheError, saveTextFile } from "../utils/fileIO";
import { pathKey } from "../utils/tabsModel";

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
  /** Repeated transient failures are throttled. Terminal failures always reach the owner. */
  onError: (error: unknown, path: string) => void;
  /** False when a repeat can't succeed without the user, so none is tried. */
  canRetry?: (error: unknown) => boolean;
  /** Immediately pause even before effect cleanup runs (close and update decisions). */
  paused?: { readonly current: boolean };
  /**
   * Optional pre-write guard (must be stable). Resolve false to skip this
   * write — used to stat the file first so a change made by another program
   * raises the conflict dialog instead of being overwritten. EXT-06.
   */
  beforeWrite?: (path: string, isCurrent: () => boolean) => Promise<boolean>;
}

/** Debounce before persisting after the last edit. */
const AUTOSAVE_DELAY_MS = 1500;
/** Don't surface autosave failures more than once per this window. */
const ERROR_THROTTLE_MS = 30_000;

/** Wait before repeating a failed write: 5 s, doubling up to a minute. SAVE-10. */
export const autosaveRetryDelay = (failures: number): number => Math.min(5000 * 2 ** (failures - 1), 60_000);

/**
 * Autosave: once enabled, persist the buffer a moment after the user stops
 * typing. Silent on success (the status dot already flips to "Saved"); failures
 * surface through `onError`, throttled so a broken disk keeps reminding the user
 * without spamming on every debounce tick. A successful save clears the throttle.
 *
 * A failed write is repeated by itself (SAVE-10). It used to wait for the next
 * keystroke, so a sync tool holding the file for one second left the last edit
 * unsaved for as long as the user only read on.
 *
 * `onSaved`/`onError`/`canRetry` must be stable (wrap in useCallback) — they're effect deps,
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
  canRetry,
  paused,
}: UseAutosaveOptions): void {
  const lastErrorRef = useRef({ at: 0, path: "", content: "" });
  const failuresRef = useRef(0);
  const [retry, setRetry] = useState(0);
  // CLOSE-07. Only dispatched writes must be serialized. A cancelled stat
  // may never finish, even after an undo, clean close and same-path reopen.
  const inFlightRef = useRef(new Map<string, Promise<number>>());

  useEffect(() => {
    if (!enabled || !filePath || content === originalContent || isReviewActive || conflictPending) return;
    let cancelled = false;
    let retryId = 0;
    const id = window.setTimeout(async () => {
      const key = pathKey(filePath);
      const pending = inFlightRef.current;
      // A queued save can be declined after its promise exists but before
      // the backend writes, even before React cleans up the effect. Remember
      // that decision through a quick pause/resume. Real write errors still
      // count if the pause started only after dispatch. CLOSE-07.
      let declined = false;
      const isCurrent = () => {
        if (cancelled || paused?.current) declined = true;
        return !declined;
      };
      let write: Promise<number> | undefined;
      try {
        await pending.get(key)?.catch(() => {});
        if (!isCurrent()) return;
        if (beforeWrite && !(await beforeWrite(filePath, isCurrent))) return;
        if (!isCurrent()) return;
        write = saveTextFile(filePath, content, { background: true, openDocument: true, isCurrent });
        pending.set(key, write);
        const mtime = await write;
        onSaved(mtime, content, filePath);
        if (lastErrorRef.current.path === filePath) {
          lastErrorRef.current.at = 0;
          failuresRef.current = 0;
        }
      } catch (err) {
        // ANDR-22. An edit or tab switch can cancel the debounce after
        // the provider has saved. The owning tab still needs this result.
        if (err instanceof ProviderCacheError) {
          onError(err, filePath);
          return;
        }
        if (declined || cancelled || (!write && paused?.current)) return;
        const now = Date.now();
        const last = lastErrorRef.current;
        // SAVE-17. A retry can fail differently, including a revision
        // conflict. The session has to park that file even inside the
        // notification cooldown.
        const terminal = canRetry && !canRetry(err);
        if (last.path !== filePath) failuresRef.current = 0;
        if (terminal || last.at === 0 || last.path !== filePath || (last.content !== content && now - last.at > ERROR_THROTTLE_MS)) {
          lastErrorRef.current = { at: now, path: filePath, content };
          onError(err, filePath);
        }
        if (terminal) return;
        failuresRef.current += 1;
        retryId = window.setTimeout(() => setRetry((n) => n + 1), autosaveRetryDelay(failuresRef.current));
      } finally {
        if (write && pending.get(key) === write) pending.delete(key);
      }
    }, AUTOSAVE_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
      window.clearTimeout(retryId);
    };
  }, [enabled, filePath, content, originalContent, isReviewActive, conflictPending, onSaved, onError, beforeWrite, canRetry, paused, retry]);
}
