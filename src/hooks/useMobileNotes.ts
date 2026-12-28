import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { SaveAsChoice } from "../components/SaveAsNameModal";
import { joinNotesPath } from "../utils/mobileFiles";
import { makeDownloadsSentinel } from "../utils/nativePicker";
import { t } from "../i18n";
import type { ToastType } from "./useToast";

interface Request {
  defaultName: string | null;
  resolve: (path: string | null) => void;
}

/** Mobile storage can be unavailable on the first access. Retry on each
 * explicit Files or Save action and share a pending lookup across actions.
 * An answer arriving after Back must never save a note. MOB-07. */
export function useMobileNotes(enabled: boolean, notify: (message: string, type: ToastType) => void) {
  const [notesDir, setNotesDir] = useState<string | null>(null);
  const [saveAsRequest, setRequest] = useState<Request | null>(null);
  const current = useRef<Request | null>(null);
  const lookup = useRef<Promise<string | null> | null>(null);
  const resolveNotes = useCallback(() => {
    if (!enabled || notesDir) return Promise.resolve(notesDir);
    if (!lookup.current) {
      lookup.current = invoke<{ path: string }>("get_notes_dir")
        .then(({ path }) => {
          if (!path) throw new Error("Missing Notes directory");
          setNotesDir(path);
          return path;
        })
        .catch(() => {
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
      current.current = { defaultName, resolve };
      setRequest(current.current);
    }), []);

  const handleSaveAsConfirm = useCallback(async (choice: SaveAsChoice | null) => {
    const req = saveAsRequest;
    if (!req || current.current !== req) return;
    let result: string | null = null;
    if (choice?.destination === "downloads") {
      result = makeDownloadsSentinel(choice.name);
    } else if (choice) {
      const root = await resolveNotes();
      if (current.current !== req) return;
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

  return { notesDir, resolveNotes, saveAsRequest, mobilePromptSavePath, handleSaveAsConfirm };
}
