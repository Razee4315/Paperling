// Regression test for the invisible editor selection (CodenameFlux review).
// CodeMirror's base theme paints the FOCUSED selection through
// `&light.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground`,
// which out-specifies the app theme's generic `.cm-selectionBackground` rule —
// so every theme rendered CM's default lavender (#d7d4f0), unreadable against
// light/paper text. The theme must mirror that selector shape for
// --selection-bg to win.
import { StrictMode, useState } from "react";
import * as bubble from "./AIBubble";
import * as persistence from "../utils/persistence";
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { act, render, waitFor, cleanup, fireEvent, screen } from "@testing-library/react";
import { EditorSelection } from "@codemirror/state";
import { TableToolbar } from "./TableToolbar";
import * as smartPaste from "../utils/smartPaste";
import { EditorView } from "@codemirror/view";
import { CodeEditor } from "./CodeEditor";
import { installCodeMirrorDomPolyfills } from "../test/codemirrorDom";

beforeAll(installCodeMirrorDomPolyfills);
afterEach(cleanup);

describe("editor selection theming", () => {
    it("overrides CodeMirror's focused-selection base rule with --selection-bg", async () => {
        const { container } = render(<CodeEditor content="hello" onChange={() => {}} />);
        await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());

        const css = Array.from(document.querySelectorAll("style"))
            .map((s) => s.textContent ?? "")
            .join("\n");
        expect(css).toMatch(
            /\.cm-focused > \.cm-scroller > \.cm-selectionLayer \.cm-selectionBackground[^}]*var\(--selection-bg\)/,
        );
    });
});

// TABS-20: every tab keeps its own editor state. Switching away and back used
// to replace the text wholesale and wipe the undo history, so the caret
// jumped and Ctrl+Z stopped working after a glance at another tab.
describe("per-tab editor state (TABS-20)", () => {
    const viewOf = (container: HTMLElement) =>
        (container.querySelector(".cm-content") as unknown as { cmTile?: { view: import("@codemirror/view").EditorView } }).cmTile!.view;

    it("restores the caret and the undo history when switching back to a tab", async () => {
        const noop = () => {};
        const { container, rerender } = render(<CodeEditor content="alpha" docKey="a" docSwapId={1} onChange={noop} />);
        await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
        const view = viewOf(container);
        view.dispatch({ changes: { from: 5, insert: " beta" }, selection: { anchor: 7 }, userEvent: "input.type" });
        const edited = view.state.doc.toString();

        rerender(<CodeEditor content="other doc" docKey="b" docSwapId={2} onChange={noop} />);
        expect(view.state.doc.toString()).toBe("other doc");

        rerender(<CodeEditor content={edited} docKey="a" docSwapId={3} onChange={noop} />);
        expect(view.state.doc.toString()).toBe("alpha beta");
        expect(view.state.selection.main.head).toBe(7);

        const { undo } = await import("@codemirror/commands");
        expect(undo(view)).toBe(true);
        expect(view.state.doc.toString()).toBe("alpha");
    });

    it("starts clean (no undo into another file) when the cached text is stale", async () => {
        const noop = () => {};
        const { container, rerender } = render(<CodeEditor content="one" docKey="a" docSwapId={1} onChange={noop} />);
        await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
        const view = viewOf(container);
        view.dispatch({ changes: { from: 3, insert: "!" }, userEvent: "input.type" });

        rerender(<CodeEditor content="two" docKey="b" docSwapId={2} onChange={noop} />);
        // Tab "a" changed while hidden (e.g. replace-in-files): its cached
        // state no longer matches, so it opens fresh with no history.
        rerender(<CodeEditor content="one changed elsewhere" docKey="a" docSwapId={3} onChange={noop} />);
        expect(view.state.doc.toString()).toBe("one changed elsewhere");
        const { undo } = await import("@codemirror/commands");
        expect(undo(view)).toBe(false);
    });

    it("keeps history across a same-document reload so the reload itself is undoable", async () => {
        const noop = () => {};
        const { container, rerender } = render(<CodeEditor content="disk v1" docKey="a" docSwapId={1} onChange={noop} />);
        await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
        const view = viewOf(container);
        rerender(<CodeEditor content="disk v2" docKey="a" docSwapId={2} onChange={noop} />);
        expect(view.state.doc.toString()).toBe("disk v2");
        const { undo } = await import("@codemirror/commands");
        expect(undo(view)).toBe(true);
        expect(view.state.doc.toString()).toBe("disk v1");
    });
});

// EDIT-04 (#313): auto-closing brackets and quotes can be disabled cleanly,
// including live toggling and switching back to a cached tab.
describe("auto-close brackets (#313, EDIT-04)", () => {
    const viewOf = (container: HTMLElement) =>
        (container.querySelector(".cm-content") as unknown as { cmTile?: { view: EditorView } }).cmTile!.view;

    function typeChar(view: EditorView, ch: string) {
        const pos = view.state.selection.main.head;
        for (const handler of view.state.facet(EditorView.inputHandler)) {
            if (handler(view, pos, pos, ch, () => view.state.update(view.state.replaceSelection(ch)))) return;
        }
        view.dispatch({ changes: { from: pos, to: pos, insert: ch }, selection: { anchor: pos + ch.length }, userEvent: "input.type" });
    }

    it("auto-inserts closing pairs when enabled and inserts only the typed char when disabled", async () => {
        const noop = () => {};
        const { container, rerender } = render(<CodeEditor content="" autoCloseBrackets={true} onChange={noop} />);
        await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
        const view = viewOf(container);

        for (const [open, expected] of [["\"", "\"\""], ["(", "()"], ["[", "[]"], ["{", "{}"]] as const) {
            view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" }, selection: { anchor: 0 } });
            typeChar(view, open);
            expect(view.state.doc.toString()).toBe(expected);
        }

        // Turning the setting off reconfigures the open editor immediately.
        rerender(<CodeEditor content="" autoCloseBrackets={false} onChange={noop} />);
        for (const open of ["\"", "(", "[", "{"] as const) {
            view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" }, selection: { anchor: 0 } });
            typeChar(view, open);
            expect(view.state.doc.toString()).toBe(open);
        }

        // Delete-pair keymap is also removed when disabled, and restored when re-enabled.
        const { deleteBracketPair } = await import("@codemirror/autocomplete");
        rerender(<CodeEditor content="" autoCloseBrackets={true} onChange={noop} />);
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "()" }, selection: { anchor: 1 } });
        expect(deleteBracketPair(view)).toBe(true);
        expect(view.state.doc.toString()).toBe("");
    });

    it("applies the live autoCloseBrackets setting when restoring a cached tab", async () => {
        const noop = () => {};
        const { container, rerender } = render(
            <CodeEditor content="tab a" docKey="a" docSwapId={1} autoCloseBrackets={true} onChange={noop} />,
        );
        await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
        const view = viewOf(container);

        rerender(<CodeEditor content="tab b" docKey="b" docSwapId={2} autoCloseBrackets={false} onChange={noop} />);
        rerender(<CodeEditor content="tab a" docKey="a" docSwapId={3} autoCloseBrackets={false} onChange={noop} />);

        view.dispatch({ selection: { anchor: 5 } });
        typeChar(view, "\"");
        expect(view.state.doc.toString()).toBe("tab a\"");
    });
});

describe("direction chord toggle (#293, BIDI-04)", () => {
    function fireChord(target: Element, shiftLocation: 1 | 2) {
        target.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", location: 1, ctrlKey: true, shiftKey: false, bubbles: true }));
        target.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", location: shiftLocation, ctrlKey: true, shiftKey: true, bubbles: true }));
        target.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", location: shiftLocation, ctrlKey: true, shiftKey: false, bubbles: true }));
    }

    it("switches direction on Ctrl+Right/Left Shift only when directionChordEnabled is true", async () => {
        const events: string[] = [];
        const onDir = (e: Event) => events.push((e as CustomEvent).detail?.direction);
        window.addEventListener("paperling:text-direction-change", onDir);
        try {
            const { container, rerender } = render(
                <CodeEditor content="hello" textDirection="auto" directionChordEnabled={false} onChange={() => {}} />,
            );
            await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
            const contentEl = container.querySelector(".cm-content")!;

            fireChord(contentEl, 2);
            expect(events).toEqual([]);

            rerender(<CodeEditor content="hello" textDirection="auto" directionChordEnabled={true} onChange={() => {}} />);
            fireChord(contentEl, 2);
            expect(events).toEqual(["rtl"]);

            rerender(<CodeEditor content="hello" textDirection="rtl" directionChordEnabled={true} onChange={() => {}} />);
            fireChord(contentEl, 1);
            expect(events).toEqual(["rtl", "auto"]);
        } finally {
            window.removeEventListener("paperling:text-direction-change", onDir);
            localStorage.clear();
        }
    });
});

// AI-16: a proposal that was dropped (new message, other chat) kept its text in
// the editor, and the next keystroke saved it.
it("puts the document back when an AI proposal is dropped without an answer", async () => {
    const onChange = vi.fn();
    const props = { content: "mine", onChange, onReviewResolve: vi.fn() };
    const { container, rerender } = render(<CodeEditor {...props} reviewDoc={null} />);
    await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
    const view = (container.querySelector(".cm-content") as unknown as { cmTile: { view: EditorView } }).cmTile.view;
    rerender(<CodeEditor {...props} reviewDoc="proposed" />);
    await waitFor(() => expect(view.state.doc.toString()).toBe("proposed"));
    rerender(<CodeEditor {...props} reviewDoc={null} />);
    expect(view.state.doc.toString()).toBe("mine");
});

function mountedEditor(container: HTMLElement): EditorView {
    return (container.querySelector(".cm-content") as unknown as { cmTile: { view: EditorView } }).cmTile.view;
}

function command(name: string, detail: Record<string, unknown>) {
    const event = new CustomEvent("paperling:" + name, { detail, cancelable: true });
    fireEvent(window, event);
    return event.defaultPrevented;
}

describe("AI review editing boundaries", () => {
    it("blocks manual input, external insertions and text commands, without putting rejected text in history", async () => {
        const { undo } = await import("@codemirror/commands");
        const onChange = vi.fn();
        const onReviewResolve = vi.fn();
        const { container } = render(
            <CodeEditor showToolbar content="mine" reviewDoc="proposed" onChange={onChange} onReviewResolve={onReviewResolve} />,
        );
        const view = mountedEditor(container);
        expect(view.state.readOnly).toBe(true); // including while the merge module loads
        await waitFor(() => expect(view.state.doc.toString()).toBe("proposed"));
        expect(view.contentDOM.getAttribute("aria-readonly")).toBe("true");
        expect(screen.queryByRole("button", { name: /^Bold/ })).toBeNull();
        act(() => { view.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" }); });
        command("editor-command", { id: "date" });
        command("insert-text", { text: "late paste" });
        expect(view.state.doc.toString()).toBe("proposed");
        expect(onChange).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: /^Reject (all|remaining)/i }));
        expect(onReviewResolve).toHaveBeenCalledWith("mine");
        expect(view.state.doc.toString()).toBe("mine");
        expect(view.state.readOnly).toBe(false);
        expect(undo(view)).toBe(false);
    });

    it("applies the resolved text as one undoable change", async () => {
        const { undo } = await import("@codemirror/commands");
        const onReviewResolve = vi.fn();
        const { container } = render(
            <CodeEditor content="mine" reviewDoc="accepted" onChange={vi.fn()} onReviewResolve={onReviewResolve} />,
        );
        const view = mountedEditor(container);
        fireEvent.click(await screen.findByRole("button", { name: /^Accept (all|remaining)/i }));
        expect(onReviewResolve).toHaveBeenCalledWith("accepted");
        expect(view.state.doc.toString()).toBe("accepted");
        act(() => { expect(undo(view)).toBe(true); });
        expect(view.state.doc.toString()).toBe("mine");
        expect(undo(view)).toBe(false);
    });

    it("keeps the first accepted chunk when rejecting the remaining changes", async () => {
        const { acceptChunk, getChunks } = await import("@codemirror/merge");
        const { undo } = await import("@codemirror/commands");
        const middle = "unchanged\n".repeat(24);
        const original = "old one\n" + middle + "old two\n";
        const proposal = "new one\n" + middle + "new two\n";
        const first = "new one\n" + middle + "old two\n";
        const onReviewResolve = vi.fn();
        const onChange = vi.fn();
        const { container, rerender } = render(
            <CodeEditor content={original} reviewDoc={proposal} onChange={onChange} onReviewResolve={onReviewResolve} />,
        );
        const view = mountedEditor(container);
        await waitFor(() => expect(view.state.doc.toString()).toBe(proposal));
        const chunks = getChunks(view.state)!.chunks;
        expect(chunks).toHaveLength(2);
        act(() => { acceptChunk(view, chunks[0].fromB); });
        expect(onChange).toHaveBeenCalledWith(first);
        rerender(<CodeEditor content={first} reviewDoc={proposal} onChange={onChange} onReviewResolve={onReviewResolve} />);
        expect(view.state.readOnly).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: /^Reject (all|remaining)/i }));
        expect(view.state.doc.toString()).toBe(first);
        expect(onReviewResolve).toHaveBeenCalledWith(first);
        act(() => { expect(undo(view)).toBe(true); });
        expect(view.state.doc.toString()).toBe(original);
    });

    it.each(["none", "partial", "echoed", "stale", "final"])("restores only accepted history after leaving a review (%s)", async (variant) => {
        const { acceptChunk, getChunks } = await import("@codemirror/merge");
        const { undo, redo } = await import("@codemirror/commands");
        const old = "old one\n" + "unchanged\n".repeat(24) + "old two\n";
        const typed = old + "mine";
        const first = typed.replace("old one", "new one");
        const proposal = first.replace("old two", "new two");
        const props = { onChange: vi.fn(), onReviewResolve: vi.fn() };
        const { container, rerender } = render(
            <CodeEditor {...props} content={old} docKey="a" docSwapId={1} />,
        );
        const view = mountedEditor(container);
        act(() => { view.dispatch({ changes: { from: old.length, insert: "mine" }, userEvent: "input.type" }); });
        rerender(<CodeEditor {...props} content={typed} docKey="a" docSwapId={1} reviewDoc={proposal} />);
        await waitFor(() => expect(view.state.doc.toString()).toBe(proposal));
        const chunks = getChunks(view.state)!.chunks;
        expect(chunks).toHaveLength(2);
        props.onChange.mockClear();
        if (variant !== "none") {
            act(() => { acceptChunk(view, chunks[0].fromB); });
            expect(props.onChange.mock.calls).toEqual([[first]]);
        }
        if (variant === "final") {
            const last = getChunks(view.state)!.chunks[0];
            act(() => { acceptChunk(view, last.fromB); });
            expect(props.onChange).toHaveBeenLastCalledWith(proposal);
            props.onChange.mockClear();
            // Leave and restore before the pending auto-completion frame.
            rerender(<CodeEditor {...props} content="other" docKey="b" docSwapId={2} />);
            rerender(<CodeEditor {...props} content={proposal} docKey="a" docSwapId={3} />);
            expect(view.state.doc.toString()).toBe(proposal);
            expect(view.state.readOnly).toBe(false);
            act(() => { expect(undo(view)).toBe(true); });
            await act(async () => {
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            });
            expect(view.state.doc.toString()).toBe(typed);
            expect(props.onChange.mock.calls).toEqual([[typed]]);
            expect(props.onReviewResolve).not.toHaveBeenCalled();
            return;
        }
        if (variant === "echoed") {
            rerender(<CodeEditor {...props} content={first} docKey="a" docSwapId={1} reviewDoc={proposal} />);
        }
        props.onChange.mockClear();
        rerender(<CodeEditor {...props} content="other" docKey="b" docSwapId={2} />);
        expect(view.state.doc.toString()).toBe("other");
        expect(view.state.readOnly).toBe(false);
        expect(undo(view)).toBe(false);
        const returning = variant === "none" ? typed : variant === "stale" ? first.replace("mine", "your") : first;
        rerender(<CodeEditor {...props} content={returning} docKey="a" docSwapId={3} />);
        expect(props.onChange).not.toHaveBeenCalled();
        expect(props.onReviewResolve).not.toHaveBeenCalled();
        expect(view.state.readOnly).toBe(false);
        expect(view.state.doc.toString()).toBe(returning);
        if (variant === "stale") {
            expect(undo(view)).toBe(false);
            return;
        }
        for (const expected of (variant === "none" ? [old] : [typed, old])) {
            act(() => { expect(undo(view)).toBe(true); });
            expect(view.state.doc.toString()).toBe(expected);
        }
        expect(undo(view)).toBe(false);
        for (const expected of (variant === "none" ? [typed] : [typed, first])) {
            act(() => { expect(redo(view)).toBe(true); });
            expect(view.state.doc.toString()).toBe(expected);
        }
        expect(redo(view)).toBe(false);
    });

    it("ignores late review imports after a tab switch", async () => {
        const props = { onChange: vi.fn(), onReviewResolve: vi.fn() };
        const { container, rerender } = render(
            <CodeEditor {...props} content="first" docKey="a" docSwapId={1} reviewDoc="proposed" />,
        );
        rerender(<CodeEditor {...props} content="second" docKey="b" docSwapId={2} reviewDoc={null} />);
        await act(async () => { await import("@codemirror/merge"); });
        const view = mountedEditor(container);
        expect(view.state.doc.toString()).toBe("second");
        expect(view.state.readOnly).toBe(false);
        expect(props.onReviewResolve).not.toHaveBeenCalled();
    });
});

describe("delayed editor commands", () => {
    it("only the surviving editor consumes a selection when React replays mount effects", async () => {
        const ready = vi.fn(() => {
            window.dispatchEvent(new CustomEvent("paperling:reveal-text", {
                detail: { docKey: "a", docSwapId: 1, line: 2, text: "fake disk" },
            }));
        });
        window.addEventListener("paperling:editor-ready", ready);
        try {
            const { container } = render(<StrictMode>
                <CodeEditor content={"first\nA **fake disk**."} docKey="a" docSwapId={1} onChange={vi.fn()} />
            </StrictMode>);
            await waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
            const view = mountedEditor(container);
            const { from, to } = view.state.selection.main;
            expect(view.state.sliceDoc(from, to)).toBe("fake disk");
            act(() => { view.dispatch(view.state.replaceSelection("real disk")); });
            expect(view.state.doc.toString()).toBe("first\nA **real disk**.");
        } finally {
            window.removeEventListener("paperling:editor-ready", ready);
        }
    });

    it("accepts navigation immediately on ready without consuming a later preview restore", async () => {
        const onChange = vi.fn();
        const { container, rerender } = render(
            <CodeEditor visible={false} content="old" docKey="a" docSwapId={1} onChange={onChange} />,
        );
        const view = mountedEditor(container);
        const ready = vi.fn((event: Event) => {
            const target = { ...(event as CustomEvent).detail, pane: "editor" };
            command("scroll-top", target);
            command("goto-line", { ...target, line: 2 });
        });
        window.addEventListener("paperling:editor-ready", ready);
        try {
            rerender(<CodeEditor content={"first\nsecond\nthird"} docKey="b" docSwapId={2} onChange={onChange} />);
            await waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
            expect(mountedEditor(container)).toBe(view);
            expect(view.state.doc.lines).toBe(3);
            expect(view.state.selection.main.head).toBe(6);
            const target = { docKey: "b", docSwapId: 2, pane: "preview" };
            expect(command("scroll-top", target)).toBe(false);
            expect(command("goto-line", { ...target, line: 3 })).toBe(false);
            expect(view.state.selection.main.head).toBe(6);
            expect(command("scroll-top", { ...target, pane: "editor" })).toBe(true);
            expect(view.state.selection.main.head).toBe(0);
            expect(command("goto-line", { line: 3 })).toBe(true);
            expect(view.state.selection.main.head).toBe(13);
        } finally {
            window.removeEventListener("paperling:editor-ready", ready);
        }
    });

    it("announces only visible documents, leaves hidden requests pending and consumes stale commands", async () => {
        const ready = vi.fn();
        const onChange = vi.fn();
        window.addEventListener("paperling:editor-ready", ready);
        try {
            const { container, rerender } = render(
                <CodeEditor visible={false} content="original" docKey="a" docSwapId={1} onChange={onChange} />,
            );
            const view = mountedEditor(container);
            expect(ready).not.toHaveBeenCalled();
            expect(command("editor-command", { id: "date", docKey: "a", docSwapId: 1 })).toBe(false);
            rerender(<CodeEditor content="note" docKey="b" docSwapId={2} onChange={onChange} />);
            await waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
            expect(ready.mock.calls[0][0].detail).toEqual({ docKey: "b", docSwapId: 2 });
            expect(command("editor-command", { id: "date", docKey: "a", docSwapId: 1 })).toBe(true);
            const stale = { text: "a late result", docKey: "b", docSwapId: 1, handled: false };
            command("insert-text", stale);
            expect(stale.handled).toBe(true);
            expect(view.state.doc.toString()).toBe("note");
            act(() => { view.dispatch({ selection: { anchor: 0, head: 4 } }); });
            expect(command("editor-command", { id: "upper", docKey: "b", docSwapId: 2 })).toBe(true);
            expect(view.state.doc.toString()).toBe("NOTE");
        } finally {
            window.removeEventListener("paperling:editor-ready", ready);
        }
    });

    it("places the caret after normalized external text at the end of a document", () => {
        const { container } = render(<CodeEditor content="title" onChange={vi.fn()} />);
        const view = mountedEditor(container);
        act(() => { view.dispatch({ selection: { anchor: 5 } }); });
        command("insert-text", { text: "\r\nfirst\rsecond\r\n" });
        expect(view.state.doc.toString()).toBe("title\nfirst\nsecond\n");
        expect(view.state.selection.main.head).toBe(view.state.doc.length);
    });

    it.each(["replace", "insert"])("uses normalized offsets for AI %s", (action) => {
        const enabled = vi.spyOn(persistence, "getAIEnabled").mockReturnValue(true);
        const suggest = vi.spyOn(bubble, "AIBubble").mockImplementation(({ onInsert, onReplace }) =>
            <button onClick={() => (action === "insert" ? onInsert : onReplace)("one\r\ntwo")}>Apply result</button>);
        try {
            const { container } = render(<CodeEditor content="text" onChange={vi.fn()}
                aiConfig={{ endpoint: "https://example.invalid", model: "test", apiKey: "" }} />);
            const view = mountedEditor(container);
            act(() => { view.dispatch({ selection: { anchor: 0, head: 4 } }); });
            command("ai-assist", {});
            fireEvent.click(screen.getByRole("button", { name: "Apply result" }));
            expect(view.state.doc.toString()).toBe(action === "insert" ? "text\n\none\ntwo" : "one\ntwo");
            expect(view.state.selection.main.head).toBe(view.state.doc.length);
        } finally {
            suggest.mockRestore();
            enabled.mockRestore();
        }
    });

    it.each(["edited", "disabled"])("leaves the AI answer available after the selection is %s", (reason) => {
        const enabled = vi.spyOn(persistence, "getAIEnabled").mockReturnValue(true);
        const onNotice = vi.fn();
        const context = vi.fn();
        const suggest = vi.spyOn(bubble, "AIBubble").mockImplementation(({ getSelectionContext, onInsert, onReplace }) =>
            <>
                <button onClick={() => { context(getSelectionContext?.()); onReplace("answer"); }}>Replace result</button>
                <button onClick={() => onInsert("answer")}>Insert result</button>
            </>);
        try {
            const { container } = render(<CodeEditor content="text" onChange={vi.fn()} onNotice={onNotice}
                aiConfig={{ endpoint: "https://example.invalid", model: "test", apiKey: "" }} />);
            const view = mountedEditor(container);
            act(() => { view.dispatch({ selection: { anchor: 0, head: 4 } }); });
            command("ai-assist", {});
            if (reason === "edited") act(() => { view.dispatch({ changes: { from: 1, to: 2, insert: "!" } }); });
            else enabled.mockReturnValue(false);
            fireEvent.click(screen.getByRole("button", { name: "Replace result" }));
            expect(context).toHaveBeenCalledWith(null);
            fireEvent.click(screen.getByRole("button", { name: "Insert result" }));
            expect(screen.getByRole("button", { name: "Replace result" })).toBeInTheDocument();
            expect(view.state.doc.toString()).toBe(reason === "edited" ? "t!xt" : "text");
            expect(onNotice).toHaveBeenCalledTimes(2);
        } finally {
            suggest.mockRestore();
            enabled.mockRestore();
        }
    });

    it("handles multi-range case changes and refuses destructive single-range actions", () => {
        const onNotice = vi.fn();
        const { container } = render(<CodeEditor content="one two" onChange={vi.fn()} onNotice={onNotice} />);
        const view = mountedEditor(container);
        act(() => { view.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(4, 7)]) }); });
        command("editor-command", { id: "upper" });
        expect(view.state.doc.toString()).toBe("ONE TWO");
        command("insert-text", { text: "oops" });
        expect(onNotice).toHaveBeenCalledOnce();
        expect(view.state.doc.toString()).toBe("ONE TWO");
        expect(view.state.selection.ranges).toHaveLength(2);
    });

    it("leaves all selections intact when sorting would affect only the main one", () => {
        const onNotice = vi.fn();
        const content = "z\na\nd\nb";
        const { container } = render(<CodeEditor content={content} onChange={vi.fn()} onNotice={onNotice} />);
        const view = mountedEditor(container);
        const selection = EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(4, 7)]);
        act(() => { view.dispatch({ selection }); });
        command("editor-command", { id: "sortAsc" });
        expect(onNotice).toHaveBeenCalledOnce();
        expect(view.state.doc.toString()).toBe(content);
        expect(view.state.selection.eq(selection)).toBe(true);
    });

    it("removes Markdown-only formatting from an HTML tab even when the editor is reused", () => {
        const props = { content: "# title", onChange: vi.fn(), showToolbar: true };
        const { container, rerender } = render(<CodeEditor {...props} docKey="a" />);
        expect(screen.getByRole("button", { name: /^Bold/ })).toBeTruthy();
        rerender(<CodeEditor {...props} isHtmlDoc docKey="b" />);
        const view = mountedEditor(container);
        expect(view.contentDOM.getAttribute("aria-label")).toBe("HTML");
        expect(screen.queryByRole("button", { name: /^Bold/ })).toBeNull();
        command("editor-command", { id: "toc" });
        expect(view.state.doc.toString()).toBe("# title");
        rerender(<CodeEditor {...props} docKey="a" />);
        expect(screen.getByRole("button", { name: /^Bold/ })).toBeTruthy();
    });
});

it("lets consecutive Enter presses replace through a controlled content echo", async () => {
    localStorage.removeItem("paperling.find.state");
    function Controlled() {
        const [content, setContent] = useState("cat cat cat");
        return <CodeEditor content={content} onChange={setContent} docKey="a" docSwapId={1} />;
    }
    const { container } = render(<Controlled />);
    const view = mountedEditor(container);
    command("open-replace", {});
    fireEvent.change(screen.getByLabelText("Find text"), { target: { value: "cat" } });
    const field = screen.getByLabelText("Replace with");
    fireEvent.change(field, { target: { value: "kitten" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Replace" })).toBeEnabled());
    fireEvent.keyDown(field, { key: "Enter" });
    expect(view.state.doc.toString()).toBe("kitten cat cat");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(view.state.doc.toString()).toBe("kitten kitten cat");
    // Ordinary edits invalidate the offsets immediately.
    act(() => { view.dispatch({ changes: { from: 0, insert: "other " } }); });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(view.state.doc.toString()).toBe("other kitten kitten cat");
});

describe("table insertion (TABLE-09)", () => {
    it.each(["paste", "toolbar"])("keeps a following pipe paragraph out of a table from %s", (action) => {
        const prose = "備考 | 保留";
        const { container } = render(<CodeEditor content={prose} onChange={vi.fn()} showToolbar />);
        const view = mountedEditor(container);
        act(() => { view.dispatch({ selection: { anchor: 0 } }); });
        if (action === "paste") {
            const clipboardData = { items: [], getData: (type: string) => type === "text/plain" ? "名前\t数\r\n猫\t1\r\n" : "" };
            fireEvent.paste(view.contentDOM, { clipboardData });
        } else {
            fireEvent.click(screen.getByRole("button", { name: "Insert table" }));
        }
        const table = action === "paste"
            ? "| 名前 | 数 |\n| --- | --- |\n| 猫 | 1 |"
            : "| Header 1 | Header 2 |\n| --- | --- |\n| Cell | Cell |";
        expect(view.state.doc.toString()).toBe(table + "\n\n" + prose);
        expect(view.state.selection.main.head).toBe(table.length + 1);
    });

    it.each([true, false])("distinguishes pasted code from the same grid (pre=%s)", async (pre) => {
        const { undo } = await import("@codemirror/commands");
        const onChange = vi.fn();
        const { container } = render(<CodeEditor content="" onChange={onChange} />);
        const view = mountedEditor(container);
        const source = "const a\t= 1;\nconst b\t= 2;";
        const clipboardData = {
            items: [],
            getData: (type: string) => type === "text/html" && pre ? "<pre>" + source + "</pre>" :
                type === "text/plain" || type === "text" ? source : "",
        };
        act(() => view.focus());
        fireEvent.paste(view.contentDOM, { clipboardData });
        const expected = pre ? source : "| const a | = 1; |\n| --- | --- |\n| const b | = 2; |\n";
        expect(view.state.doc.toString()).toBe(expected);
        expect(onChange.mock.calls).toEqual([[expected]]);
        act(() => { expect(undo(view)).toBe(true); });
        expect(view.state.doc.toString()).toBe("");
    });

    it("checks the end of the selection when reusing existing whitespace", () => {
        const { container } = render(<CodeEditor content={"前\n\nreplace\n\n後"} onChange={vi.fn()} />);
        const view = mountedEditor(container);
        act(() => { view.dispatch({ selection: { anchor: 3, head: 10 } }); });
        const clipboardData = { items: [], getData: (type: string) => type === "text/plain" ? "a\tb\nc\td" : "" };
        fireEvent.paste(view.contentDOM, { clipboardData });
        expect(view.state.doc.toString()).toBe("前\n\n| a | b |\n| --- | --- |\n| c | d |\n\n後");
        expect(view.state.doc.sliceString(view.state.selection.main.head)).toBe("\n後");
    });
});

describe("delayed paste", () => {
    function pasteHtml(view: EditorView, plain = "paste") {
        const clipboardData = { items: [], getData: (type: string) => type === "text/html" ? "<b>paste</b>" : plain };
        fireEvent.paste(view.contentDOM, { clipboardData });
    }

    it.each([true, false])("places the caret after CRLF with conversion success = %s", async (converted) => {
        const convert = vi.spyOn(smartPaste, "htmlToMarkdown");
        if (converted) convert.mockResolvedValue("bold\r\nline");
        else convert.mockRejectedValue(new Error("no converter"));
        try {
            const { container } = render(<CodeEditor content="end" onChange={vi.fn()} />);
            const view = mountedEditor(container);
            act(() => { view.dispatch({ selection: { anchor: 3 } }); });
            pasteHtml(view, "plain\r\nline");
            await act(async () => { await Promise.resolve(); });
            expect(view.state.doc.toString()).toBe(converted ? "endbold\nline" : "endplain\nline");
            expect(view.state.selection.main.head).toBe(view.state.doc.length);
        } finally {
            convert.mockRestore();
        }
    });

    it("keeps edits inside the old selection if the HTML conversion finishes second", async () => {
        const convert = vi.spyOn(smartPaste, "htmlToMarkdown").mockResolvedValue("**paste**");
        try {
            const { container } = render(<CodeEditor content="abc" onChange={vi.fn()} />);
            const view = mountedEditor(container);
            act(() => { view.dispatch({ selection: { anchor: 0, head: 3 } }); });
            pasteHtml(view);
            expect(convert).toHaveBeenCalled();
            act(() => { view.dispatch({ changes: { from: 1, to: 2, insert: "X" }, userEvent: "input.type" }); });
            await act(async () => { await Promise.resolve(); });
            expect(view.state.doc.toString()).toBe("aXc**paste**");
        } finally {
            convert.mockRestore();
        }
    });

    it("cancels a pending paste even if the same tab reopens before completion", async () => {
        const convert = vi.spyOn(smartPaste, "htmlToMarkdown").mockResolvedValue("**paste**");
        try {
            const props = { content: "mine", docKey: "a", onChange: vi.fn() };
            const { container, rerender } = render(<CodeEditor {...props} docSwapId={1} />);
            const view = mountedEditor(container);
            pasteHtml(view);
            expect(convert).toHaveBeenCalled();
            rerender(<CodeEditor {...props} content="other" docKey="b" docSwapId={2} />);
            rerender(<CodeEditor {...props} docSwapId={3} />);
            await act(async () => { await Promise.resolve(); });
            expect(view.state.doc.toString()).toBe("mine");
        } finally {
            convert.mockRestore();
        }
    });
});

it("exposes disabled destructive table actions and allows clearing alignment", () => {
    const onOp = vi.fn();
    render(<TableToolbar anchor={{ x: 12, y: 120 }} canDeleteRow={false} canDeleteColumn={false} activeAlign="left" onOp={onOp} />);
    for (const name of ["Delete row", "Delete column"]) {
        const button = screen.getByRole("button", { name }) as HTMLButtonElement;
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
    }
    expect(onOp).not.toHaveBeenCalled();
    const align = screen.getByRole("button", { name: "Align column left" });
    expect(align.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(align);
    expect(onOp).toHaveBeenCalledWith({ kind: "align", align: "none" });
});

it("recognizes a table beyond row 500 and rechecks edited delimiters and interruptions (TABLE-10)", () => {
    const content = "| one | two |\n| --- | --- |\n" + "| row | x |\n".repeat(510) + "| last | y |";
    const { container } = render(<CodeEditor content={content} onChange={vi.fn()} />);
    const view = mountedEditor(container);
    // jsdom has no layout. Report a visible position for the toolbar.
    const coords = vi.spyOn(view, "coordsAtPos").mockReturnValue(view.scrollDOM.getBoundingClientRect());
    const remove = () => screen.queryByRole("button", { name: "Delete column" });
    const replaceLine = (number: number, insert: string) => {
        const { from, to } = view.state.doc.line(number);
        act(() => { view.dispatch({ changes: { from, to, insert } }); });
    };
    try {
        act(() => { view.dispatch({ selection: { anchor: content.lastIndexOf("last") } }); });
        expect(remove()).toBeEnabled();
        act(() => { view.dispatch({ changes: { from: view.state.selection.main.head, insert: "a " } }); });
        expect(remove()).toBeEnabled();
        replaceLine(2, "| --- |");
        expect(remove()).toBeNull();
        replaceLine(2, "| --- | --- |");
        expect(remove()).toBeEnabled();
        replaceLine(245, "# heading | separate");
        expect(remove()).toBeNull();
    } finally {
        coords.mockRestore();
    }
});

it("uses a longer toolbar fence around backticks and still selects the code itself", () => {
    const content = "sample\n```\ninner\n```\nend";
    const { container } = render(<CodeEditor content={content} onChange={vi.fn()} showToolbar />);
    const view = mountedEditor(container);
    act(() => { view.dispatch({ selection: { anchor: 0, head: content.length } }); });
    fireEvent.click(screen.getByRole("button", { name: "Code block" }));
    expect(view.state.doc.toString()).toBe("\n````\n" + content + "\n````\n");
    const { from, to } = view.state.selection.main;
    expect(view.state.doc.sliceString(from, to)).toBe(content);
});
