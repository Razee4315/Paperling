// Editor-side highlight plumbing for the shared FindBar (FIND-01). Two
// StateFields split all-match decorations from the single active-match
// decoration: `setFindMatches` populates every dim match (.cm-find-match) once
// per query, while `setActiveFindMatch` updates only the single active range
// (.cm-find-match-active) in O(1) on Next/Prev instead of rebuilding up to
// 10,000 ranges.

import { StateField, StateEffect, RangeSetBuilder, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, Decoration, type DecorationSet } from "@codemirror/view";

export interface FindRange {
    from: number;
    to: number;
}

export const setFindMatches = StateEffect.define<{ ranges: FindRange[]; activeIndex?: number }>();
export const setActiveFindMatch = StateEffect.define<FindRange | null>();

const matchMark = Decoration.mark({ class: "cm-find-match" });
const activeMark = Decoration.mark({ class: "cm-find-match-active" });

const allMatchesField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(deco, tr) {
        for (const e of tr.effects) {
            if (e.is(setFindMatches)) {
                if (e.value.ranges.length === 0) return Decoration.none;
                const builder = new RangeSetBuilder<Decoration>();
                for (const r of e.value.ranges) {
                    if (r.to > r.from) builder.add(r.from, r.to, matchMark);
                }
                return builder.finish();
            }
        }
        return tr.changes.empty ? deco : deco.map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
});

const activeMatchField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(deco, tr) {
        let next = deco;
        let touched = false;
        for (const e of tr.effects) {
            if (e.is(setFindMatches)) {
                touched = true;
                const idx = e.value.activeIndex ?? -1;
                const r = idx >= 0 ? e.value.ranges[idx] : undefined;
                next = r && r.to > r.from ? Decoration.set([activeMark.range(r.from, r.to)]) : Decoration.none;
            } else if (e.is(setActiveFindMatch)) {
                touched = true;
                const r = e.value;
                next = r && r.to > r.from ? Decoration.set([activeMark.range(r.from, r.to)]) : Decoration.none;
            }
        }
        if (touched) return next;
        return tr.changes.empty ? deco : deco.map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
});

export const findHighlightField: Extension = [allMatchesField, activeMatchField];

/** Whether any find decorations are currently attached to `state`. */
export function hasFindHighlights(state: EditorState): boolean {
    return (state.field(allMatchesField, false)?.size ?? 0) > 0 || (state.field(activeMatchField, false)?.size ?? 0) > 0;
}
