import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { SaveAsChoice } from "../components/SaveAsNameModal";
import { joinNotesPath } from "../utils/mobileFiles";
import { makeDownloadsSentinel } from "../utils/nativePicker";
import { t } from "../i18n";
import type { ToastType } from "./useToast";

interface Request {
  id: number;
  defaultName: string | null;
  resolve: (path: string | null) => void;
}

/** Mobile storage can be unavailable on the first access. Retry on each
 * explicit Files or Save action and share a pending lookup across actions.
 * An answer arriving after Back must never save a note. MOB-07. */
export function useMobileNotes(enabled: boolean, notify: (message: string, type: ToastType) => void) {
  const [notesDir, setNotesDir] = useState<string | null>(null);
  const [notesUnavailable, setNotesUnavailable] = useState(false);
  const [saveAsRequest, setRequest] = useState<Request | null>(null);
  const [readyId, setReadyId] = useState(0);
  const current = useRef<Request | null>(null);
  const nextRequest = useRef(0);
  const attempt = useRef(0);
  const lookup = useRef<Promise<string | null> | null>(null);
  // DLG-09. Let the name dialog capture its opener before hiding the
  // workspace. Back must release it in the same render that unmounts
  // the dialog, even if a pending lookup outlives the request.
  const saveAsReady = saveAsRequest?.id === readyId;
  const handleSaveAsReady = useCallback(() => {
    if (saveAsRequest && current.current === saveAsRequest) setReadyId(saveAsRequest.id);
  }, [saveAsRequest]);

  const resolveNotes = useCallback(() => {
    if (!enabled || notesDir) return Promise.resolve(notesDir);
    if (!lookup.current) {
      setNotesUnavailable(false);
      lookup.current = invoke<{ path: string }>("get_notes_dir")
        .then(({ path }) => {
          if (!path?.trim()) throw new Error("Missing Notes directory");
          setNotesDir(path);
          return path;
        })
        .catch(() => {
          setNotesUnavailable(true);
          notify(t("toast.couldNotOpenNotesFolder"), "error");
          return null;
        })
        .finally(() => { lookup.current = null; });
    }
    return lookup.current;
  }, [enabled, notesDir, notify]);

  useEffect(() => { void resolveNotes(); }, [resolveNotes]);
  useEffect(() => () => {
    current.current?.resolve(null);
    current.current = null;
  }, []);

  const mobilePromptSavePath = useCallback((defaultName: string | null) =>
    new Promise<string | null>(resolve => {
      current.current?.resolve(null);
      current.current = { id: ++nextRequest.current, defaultName, resolve };
      setRequest(current.current);
    }), []);

  // A second submission or even a correction that has not been submitted
  // yet invalidates the name captured by a pending directory lookup.
  const invalidateName = useCallback(() => { ++attempt.current; }, []);
  const cancelMobileSave = useCallback(() => {
    current.current?.resolve(null);
    current.current = null;
    setRequest(null);
  }, []);
  const handleSaveAsConfirm = useCallback(async (choice: SaveAsChoice | null) => {
    const req = saveAsRequest;
    if (!req || current.current !== req) return;
    const version = ++attempt.current;
    let result: string | null = null;
    if (choice?.destination === "downloads") {
      result = makeDownloadsSentinel(choice.name);
    } else if (choice) {
      const root = await resolveNotes();
      if (current.current !== req || version !== attempt.current) return;
      if (!root) {
        if (!enabled) notify(t("toast.couldNotOpenNotesFolder"), "error");
        return; // leave the name available for Retry, Downloads, or Cancel
      }
      result = joinNotesPath(root, choice.name);
      if (!result) return;
    }
    // prepareSaveTarget confirms a specific disk revision before writing.
    current.current = null;
    setRequest(null);
    req.resolve(result);
  }, [saveAsRequest, enabled, notify, resolveNotes]);

  return {
    notesDir, notesUnavailable: !enabled || notesUnavailable, resolveNotes,
    saveAsRequest, saveAsReady, handleSaveAsReady, mobilePromptSavePath,
    handleSaveAsConfirm, invalidateName, cancelMobileSave,
  };
}
