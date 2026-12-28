import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { subscribeExternalChecks, type ExternalCheckTrigger } from "../utils/externalCheck";
import { decideDiskChange } from "../utils/diskGuard";
import { adoptOpenedVersion, idleWriteToken, readTextFile, type FileEncoding } from "../utils/fileIO";
import { pathKey, samePath } from "../utils/tabsModel";

export interface ExternalFileData {
  path: string;
  name: string;
  content: string;
  size: number;
  line_count: number;
  modified: number;
  encoding?: FileEncoding;
  revision?: string;
  hadBom?: boolean;
}

export interface UseExternalChangeWatcherOptions {
  /** Path of the open file, or null. Read live via ref (listener mounts once). */
  filePathRef: RefObject<string | null>;
  /** Live editor content. */
  contentRef: RefObject<string>;
  /** Last-persisted content. */
  originalContentRef: RefObject<string>;
  /** Known on-disk mtime (ms). Updated in place when a newer mtime is seen. */
  knownMtimeRef: RefObject<number>;
  /** True while an AI review is pending — don't reload over a proposed diff. */
  isReviewActiveRef: RefObject<boolean>;
  /** True while a disk-conflict prompt is already shown for this buffer. */
  conflictPendingRef?: RefObject<boolean>;
  /**
   * Reload the file from disk (used when the buffer is clean). Resolves false
   * when it declined because the buffer was edited during the read; the
   * change is then treated as a conflict. EXT-09. Rejects when the file could
   * not be read: the known mtime then stays put, so the change is neither
   * forgotten nor overwritten by the next save. EXT-19.
   * When an mtime-rollback probe already read the changed file, `prefetched`
   * hands that FileData over so the caller doesn't read the file a second time.
   */
  reload: (path: string, prefetched?: ExternalFileData) => Promise<boolean | void>;
  /** Called after a silent reload of a clean buffer, with what triggered it. */
  onReloaded: (trigger: ExternalCheckTrigger) => void;
  /** Called when the file changed on disk but the buffer is dirty. */
  onConflict: (diskMtime?: number) => void;
}

/**
 * Detect the open file changing underneath us (sync tools, another editor). On
 * window focus, and on an interval while the window is visible (EXT-07), stat
 * the file: if it's newer than what we last wrote and the
 * buffer is clean, reload silently; if the buffer is dirty, warn that saving will
 * overwrite. EXT-01.
 *
 * Keep a stat or reload alive across renders. Typing during the read must
 * raise the conflict even if that render replaces the callbacks.
 */
export function useExternalChangeWatcher({
  filePathRef,
  contentRef,
  originalContentRef,
  knownMtimeRef,
  isReviewActiveRef,
  conflictPendingRef,
  reload,
  onReloaded,
  onConflict,
}: UseExternalChangeWatcherOptions): void {
  const callbacks = useRef({ reload, onReloaded, onConflict });
  useLayoutEffect(() => {
    callbacks.current = { reload, onReloaded, onConflict };
  }, [reload, onReloaded, onConflict]);

  useEffect(() => {
    let watching = true;
    const checking = new Set<string>();
    const checkExternalChange = async (trigger: ExternalCheckTrigger) => {
      const path = filePathRef.current;
      // Bail before claiming the `checking` slot so an early return can never
      // strand it set (that would silently kill detection for the session).
      if (!path || checking.has(pathKey(path)) || isReviewActiveRef.current || conflictPendingRef?.current) return;
      // One of our own saves overlapping the stat would read as an external
      // change; skip this tick, the next one sees the recorded mtime. EXT-08.
      const writeToken = idleWriteToken();
      if (writeToken === null) return;
      const key = pathKey(path);
      checking.add(key);
      try {
        const known = knownMtimeRef.current ?? 0;
        // EXT-28. A conflict can appear and be deferred while this request
        // is waiting. Do not reopen the prompt or disturb an active review.
        const stillChecking = () => watching && samePath(filePathRef.current, path)
          && knownMtimeRef.current === known && idleWriteToken() === writeToken
          && !conflictPendingRef?.current && !isReviewActiveRef.current;
        const info = await invoke<{ modified: number }>("get_file_info", { path });
        // The user switched documents during the stat, so this result belongs
        // to a tab that is no longer live. Comparing it against the new tab's
        // mtime made a newer file look changed: reload(path) dragged the user
        // back and replaced that tab's unsaved text with the disk version, and
        // a dirty new tab got a false conflict. The 1.5 s interval (EXT-07)
        // made this a routine race. The next tick checks the live file. EXT-11.
        if (!stillChecking()) return;
        const decision = decideDiskChange(known, info?.modified ?? 0);
        if (decision.kind === "unchanged") return;
        // A file reporting NO mtime at all can't be re-anchored here — every
        // tick would re-read it. The pre-write guard (EXT-10) covers it at
        // save time, so the watcher only handles a usable on-disk mtime.
        if (decision.kind === "compare" && !(info.modified > 0)) return;

        if (contentRef.current === originalContentRef.current) {
          // EXT-13: on an mtime rollback when known > 0, check content first so
          // metadata-only mtime drops (touch/git) re-anchor without a false reload.
          let prefetched: ExternalFileData | undefined;
          if (decision.kind === "compare" && known > 0) {
            const disk = await readTextFile<ExternalFileData>(path, { recordHistory: false }).catch(() => null);
            if (!stillChecking()) return;
            if (disk !== null && typeof disk.content === "string") {
              if (disk.content === originalContentRef.current) {
                if (contentRef.current === originalContentRef.current && disk.revision) adoptOpenedVersion(path, disk);
                knownMtimeRef.current = info.modified;
                return;
              }
              if (typeof disk.path === "string" && typeof disk.name === "string") {
                prefetched = disk;
              }
            }
          }
          const { reload } = callbacks.current;
          const reloaded = prefetched ? await reload(path, prefetched) : await reload(path);
          if (reloaded === false) {
            if (stillChecking()) callbacks.current.onConflict(info.modified);
          } else {
            if (!watching || !samePath(filePathRef.current, path) || conflictPendingRef?.current ||
              isReviewActiveRef.current || idleWriteToken() !== writeToken) return;
            if (knownMtimeRef.current === known) knownMtimeRef.current = info.modified;
            callbacks.current.onReloaded(trigger);
          }
        } else if (decision.kind === "changed") {
          // EXT-12: do NOT overwrite knownMtimeRef before the user picks Keep mine.
          callbacks.current.onConflict(info.modified);
        } else {
          // mtime couldn't decide (lost baseline or rollback): confirm by
          // content before raising the dialog; re-anchor mtime only when clean.
          const disk = await readTextFile<{ content: string }>(path, { recordHistory: false }).catch(() => null);
          if (!stillChecking()) return;
          if (disk !== null && typeof disk.content === "string") {
            if (disk.content !== originalContentRef.current) callbacks.current.onConflict(info.modified);
            else knownMtimeRef.current = info.modified;
          }
        }
      } catch {
        /* file gone or stat failed — the save path will surface it */
      } finally {
        checking.delete(key);
      }
    };
    const unsubscribe = subscribeExternalChecks((trigger) => void checkExternalChange(trigger));
    return () => { watching = false; unsubscribe(); };
  }, [filePathRef, contentRef, originalContentRef, knownMtimeRef, isReviewActiveRef, conflictPendingRef]);
}
