import { describe, it, expect, afterEach } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
    findHighlightField,
    hasFindHighlights,
    setActiveFindMatch,
    setFindMatches,
} from "./editorFindHighlight";

let view: EditorView | null = null;
afterEach(() => {
    view?.destroy();
    view = null;
});

function mount(doc: string): EditorView {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    view = new EditorView({
        parent,
        state: EditorState.create({ doc, extensions: [findHighlightField] }),
    });
    return view;
}

describe("editorFindHighlight", () => {
    it("sets all matches once and swaps the single active match via setActiveFindMatch", () => {
        const v = mount("alpha beta alpha gamma alpha");
        expect(hasFindHighlights(v.state)).toBe(false);

        const ranges = [
            { from: 0, to: 5 },
            { from: 11, to: 16 },
            { from: 23, to: 28 },
        ];
        v.dispatch({ effects: setFindMatches.of({ ranges, activeIndex: 0 }) });
        expect(hasFindHighlights(v.state)).toBe(true);
        expect(v.contentDOM.querySelectorAll(".cm-find-match")).toHaveLength(3);
        const initialActive = v.contentDOM.querySelectorAll(".cm-find-match-active");
        expect(initialActive).toHaveLength(1);
        expect(initialActive[0].textContent).toBe("alpha");

        // Advance active match without resending the full ranges list.
        v.dispatch({ effects: setActiveFindMatch.of(ranges[2]) });
        expect(v.contentDOM.querySelectorAll(".cm-find-match")).toHaveLength(3);
        const nextActive = v.contentDOM.querySelectorAll(".cm-find-match-active");
        expect(nextActive).toHaveLength(1);
        expect(v.posAtDOM(nextActive[0])).toBe(23);

        // Clearing only active keeps all dim matches intact.
        v.dispatch({ effects: setActiveFindMatch.of(null) });
        expect(v.contentDOM.querySelectorAll(".cm-find-match")).toHaveLength(3);
        expect(v.contentDOM.querySelectorAll(".cm-find-match-active")).toHaveLength(0);
        expect(hasFindHighlights(v.state)).toBe(true);

        // Clearing all matches drops every decoration.
        v.dispatch({ effects: setFindMatches.of({ ranges: [], activeIndex: -1 }) });
        expect(v.contentDOM.querySelectorAll(".cm-find-match")).toHaveLength(0);
        expect(v.contentDOM.querySelectorAll(".cm-find-match-active")).toHaveLength(0);
        expect(hasFindHighlights(v.state)).toBe(false);
    });
});
