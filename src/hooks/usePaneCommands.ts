import { useCallback, useLayoutEffect, useRef } from "react";
import type { ViewMode } from "../components/ModeToggle";

type Command = { name: string; detail?: object };
type Target = { docKey: string | null; docSwapId: number };
type Pane = "editor" | "reader";
const send = ({ name, detail }: Command) => {
  window.dispatchEvent(new CustomEvent(name, { detail, cancelable: true }));
};

/**
 * MODE-05 / FIND-13. The active document owns its requests. A hidden pane
 * keeps its scroll position but cannot service an action until its listeners
 * and layout are ready again. A timeout could hit the next tab, and replaying
 * an old edit there would change the wrong note.
 */
export function usePaneCommands(docKey: string | null, docSwapId: number, mode: ViewMode) {
  const ready = useRef({ editor: false, reader: false });
  const pending = useRef<{ reveal?: Command; editor: Command[]; reader?: Command }>({ editor: [] });

  useLayoutEffect(() => {
    // A same-tab reload swaps the CodeMirror document. Reader's listener
    // survives that reload, but no pending operation may cross it.
    pending.current = { editor: [] };
    ready.current.editor = false;
  }, [docKey, docSwapId]);
  useLayoutEffect(() => { ready.current.reader = false; }, [docKey]);

  useLayoutEffect(() => {
    if (mode === "preview") {
      ready.current.editor = false;
      pending.current.editor = [];
      delete pending.current.reveal;
    } else {
      ready.current.reader = false;
      delete pending.current.reader;
    }

    const flush = (pane: Pane) => {
      ready.current[pane] = true;
      const queue = pending.current;
      if (pane === "reader") {
        const command = queue.reader;
        delete queue.reader;
        if (command) send(command);
        return;
      }
      const selection = queue.reveal;
      const commands = queue.editor;
      delete queue.reveal;
      queue.editor = [];
      // A selection transfer describes the destination for subsequent edits.
      // Keep every explicit command, even repeated typing/format requests.
      if (selection) send(selection);
      for (const command of commands) {
        if (pending.current !== queue || !ready.current.editor) break;
        send(command);
      }
    };
    const editorReady = (event: Event) => {
      const target = (event as CustomEvent<Target>).detail;
      if (mode !== "preview" && target?.docKey === docKey && target.docSwapId === docSwapId) flush("editor");
    };
    const readerReady = () => { if (mode === "preview") flush("reader"); };

    window.addEventListener("paperling:editor-ready", editorReady);
    window.addEventListener("paperling:reader-ready", readerReady);
    return () => {
      window.removeEventListener("paperling:editor-ready", editorReady);
      window.removeEventListener("paperling:reader-ready", readerReady);
    };
  }, [docKey, docSwapId, mode]);

  const askEditor = useCallback((name: string, detail?: object) => {
    const command = { name, detail };
    if (ready.current.editor) send(command);
    else if (name === "paperling:reveal-text") pending.current.reveal = command;
    else pending.current.editor.push(command);
  }, []);
  const startReaderEditing = useCallback(() => {
    const command = { name: "paperling:reader-edit-start" };
    if (ready.current.reader) send(command);
    else pending.current.reader = command;
  }, []);
  return { askEditor, startReaderEditing };
}
