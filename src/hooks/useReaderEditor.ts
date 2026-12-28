import { useEffect, useLayoutEffect, useRef, useState, type RefObject, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { parseFrontmatter } from "../utils/frontmatter";
import { matchesBinding, isMac } from "../config/keybindings";
import { applyReaderChange, applyReaderEdit, computeLineStarts, preloadReaderConverter, readerChange, readerEditRange, readerHtmlToMarkdown, readerIslands, rememberReaderHistory, trimReaderUndo, READER_HISTORY_UNITS, READER_ISLAND_ATTR, type ReaderChange, type ReaderEditRange, type ReaderIsland, type ReaderIslandKind } from "../utils/readerEdits";
import { t } from "../i18n";

// READ-13. A <br> contributes zero characters to Range.toString().
// Weak keys give collapsed carets a DOM identity without keeping a
// detached Reader subtree alive in a tab's undo history.
const caretNodes = new WeakMap<Node, symbol>();
interface HardBreakOffset { index: number; chars: number }
interface Cursor {
    start: number; anchor: number; focus: number;
    point?: { node: symbol; offset: number; afterBreak?: HardBreakOffset };
    // Two sides of a selected line break can have equal text offsets.
    rangeBreaks?: { anchor?: HardBreakOffset; focus?: HardBreakOffset };
}
type ReaderPosition = Pick<Cursor, "anchor" | "focus" | "point" | "rangeBreaks">;
interface HistoryEntry { change: ReaderChange; before: Cursor; after: Cursor; group: string; time: number }
interface History { expected: string; units: number; undo: HistoryEntry[]; redo: HistoryEntry[] }
interface Active { element: HTMLElement; original: string; range: ReaderEditRange; html: string; selection: Cursor }
interface Options {
    enabled: boolean;
    docKey: string | null;
    content: string;
    contentRef: RefObject<string>;
    renderedContentRef: RefObject<string>;
    mainRef: RefObject<HTMLElement | null>;
    getLiveContent?: () => string;
    onChange?: (content: string) => boolean | void;
    onRendered?: (content: string) => void;
}

function cleanHtml(element: HTMLElement): string {
    const clone = element.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("button").forEach((button) => button.remove());
    return clone.outerHTML;
}

const ISLAND_SELECTOR = "input[type='checkbox'], .katex, a[data-wikilink], mark, .md-tag";

function islandKind(node: Element): ReaderIslandKind {
    if (node.matches("input")) return "task";
    if (node.matches(".katex")) return "math";
    if (node.matches("a")) return "wikilink";
    return node.matches("mark") ? "highlight" : "tag";
}

function countNewlines(text: string): number {
    let n = 0;
    let i = text.indexOf("\n");
    while (i !== -1) {
        n++;
        i = text.indexOf("\n", i + 1);
    }
    return n;
}

/** READ-05: pair each rendered island with the source it came from, in order.
 * The block is editable only when both sides agree on every island's kind;
 * any disagreement (math not rendered yet, syntax the preview read differently)
 * leaves it read-only instead of guessing which bytes belong to which element. */
function stampIslands(element: HTMLElement, source: string, precomputed?: readonly ReaderIsland[]): boolean {
    const rendered = Array.from(element.querySelectorAll<HTMLElement>(ISLAND_SELECTOR)).filter((node) => !node.parentElement?.closest(ISLAND_SELECTOR));
    const expected = precomputed ?? readerIslands(source);
    if (rendered.length !== expected.length || rendered.some((node, index) => islandKind(node) !== expected[index].kind)) return false;
    rendered.forEach((node, index) => {
        node.setAttribute(READER_ISLAND_ATTR, expected[index].text);
        node.setAttribute("contenteditable", "false");
    });
    return true;
}

/** READ-05: pressing Enter in a task item makes the browser clone the item
 * without its checkbox, which would save a plain bullet in the middle of a
 * task list. Items that appear during the edit get an unchecked box; an
 * existing item whose box the user deleted on purpose is left alone. */
const knownItems = new WeakSet<Element>();
const newTaskBoxes = new WeakMap<Element, HTMLInputElement>();
function completeTaskItems(element: HTMLElement) {
    const name = (item: Element) => item.textContent?.trim().split("\n", 1)[0] || t("formatToolbar.taskList");
    element.querySelectorAll("li").forEach((item) => {
        if (knownItems.has(item)) {
            // Only boxes created by this session need a live name. Avoid
            // walking every existing task's subtree on each keystroke.
            const box = newTaskBoxes.get(item);
            if (box && item.contains(box)) {
                const label = name(item);
                if (box.getAttribute("aria-label") !== label) box.setAttribute("aria-label", label);
            }
            return;
        }
        knownItems.add(item);
        if (!item.classList.contains("task-list-item") ||
            item.querySelector(":scope > input[type='checkbox'], :scope > p > input[type='checkbox']")) return;
        // A browser-created item has no source line until the block is
        // committed. Expose its state but don't advertise an inert action.
        const box = document.createElement("input");
        box.type = "checkbox";
        box.disabled = true;
        box.className = "me-2 accent-[var(--accent)]";
        box.setAttribute("aria-label", name(item));
        newTaskBoxes.set(item, box);
        box.setAttribute(READER_ISLAND_ATTR, "[ ]");
        box.setAttribute("contenteditable", "false");
        // An empty new item holds only the browser's placeholder <br> with the
        // caret in front of it. Left alone, typing would land before the box
        // and the <br> would be saved as a hard line break.
        const selection = window.getSelection();
        const empty = item.childNodes.length === 1 && item.firstChild?.nodeName === "BR";
        const caretHere = empty && !!selection?.focusNode && item.contains(selection.focusNode);
        if (empty) item.firstChild!.remove();
        const gap = document.createTextNode(" ");
        item.prepend(box, gap);
        if (caretHere) selection!.collapse(gap, 1);
    });
}

function clearIslands(scope: ParentNode | null | undefined) {
    scope?.querySelectorAll(`[${READER_ISLAND_ATTR}]`).forEach((node) => {
        node.removeAttribute(READER_ISLAND_ATTR);
        node.removeAttribute("contenteditable");
    });
}

function textOffset(element: HTMLElement, node: Node, offset: number): number {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.setEnd(node, offset);
    return range.toString().length;
}

// READ-14. The editable DOM can have "a<br>b" while the Markdown
// renderer puts a formatting LF between the break and b. Restore from
// the previous break, ignoring that LF in either representation.
function hardBreakOffset(element: HTMLElement, node: Node, offset: number): HardBreakOffset | undefined {
    const breaks = element.querySelectorAll("br");
    if (!breaks.length) return;
    const prefix = document.createRange();
    prefix.selectNodeContents(element);
    prefix.setEnd(node, offset);
    // The prefix contains a contiguous run of breaks. Avoid walking
    // every later line on each keystroke near the top of a long block.
    let lo = 0, hi = breaks.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (prefix.intersectsNode(breaks[mid])) lo = mid + 1;
        else hi = mid;
    }
    if (!lo) return;
    const br = breaks[lo - 1];
    if (br.closest('[contenteditable="false"]')) return;
    prefix.setStartAfter(br);
    const line = prefix.toString();
    // Only the renderer's immediate text sibling can supply a separator.
    // A newline inside emphasis or code is part of that formatted run.
    const separator = br.nextSibling?.nodeType === Node.TEXT_NODE && line.startsWith("\n") && br.nextSibling.textContent?.startsWith("\n");
    return { index: lo - 1, chars: line.length - (separator ? 1 : 0) };
}

function textPoint(element: HTMLElement, offset: number, afterBreak?: HardBreakOffset): [Node, number] {
    let remaining = Math.max(0, offset);
    const br = afterBreak && element.querySelectorAll("br")[afterBreak.index];
    if (afterBreak && br?.parentNode && !br.closest('[contenteditable="false"]')) {
        const next = br.nextSibling;
        const lf = next?.nodeType === Node.TEXT_NODE && next.textContent?.startsWith("\n");
        if (!afterBreak.chars && !lf) {
            if (next?.nodeType === Node.TEXT_NODE) return [next, 0];
            return [br.parentNode, Array.prototype.indexOf.call(br.parentNode.childNodes, br) + 1];
        }
        remaining = textOffset(element, br, 0) + afterBreak.chars + (lf ? 1 : 0);
    }
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    // Cursor offsets count island text too (including KaTeX's nested
    // nodes). Keep that coordinate system but land on an editable edge.
    // A caret inside a leading highlight cannot accept keyboard input.
    const point = (node: Node, index: number): [Node, number] => {
        const island = node.parentElement?.closest<HTMLElement>('[contenteditable="false"]');
        if (!island?.parentNode || !element.contains(island)) return [node, index];
        const parent = island.parentNode;
        const before = Array.prototype.indexOf.call(parent.childNodes, island);
        return [parent, before + (textOffset(island, node, index) > 0 ? 1 : 0)];
    };
    let node: Node | null, last: Node | null = null;
    while ((node = walker.nextNode())) {
        const length = node.textContent?.length ?? 0;
        if (remaining <= length) return point(node, remaining);
        remaining -= length;
        last = node;
    }
    return last ? point(last, last.textContent?.length ?? 0) : [element, 0];
}

function selectText(element: HTMLElement, { anchor, focus, point, rangeBreaks }: ReaderPosition) {
    element.focus({ preventScroll: true });
    const selection = window.getSelection();
    const a = textPoint(element, anchor, rangeBreaks?.anchor ?? point?.afterBreak);
    const f = anchor === focus && !rangeBreaks ? a : textPoint(element, focus, rangeBreaks?.focus);
    selection?.setBaseAndExtent(a[0], a[1], f[0], f[1]);
}

/** READ-03: a source-addressed editing session. DOM ranges follow source edits,
 * so switching blocks needs no render/Done cycle. History stores guarded diffs
 * per tab and survives finishing; decorations never enter editable content. */
export function useReaderEditor(options: Options) {
    const latest = useRef(options);
    // A concurrent render can be abandoned. Its callbacks do not own the
    // currently focused DOM block until React actually commits it.
    useLayoutEffect(() => { latest.current = options; });
    const active = useRef<Active | null>(null);
    const ranges = useRef(new Map<HTMLElement, ReaderEditRange>());
    const uneditable = useRef(new WeakSet<HTMLElement>());
    const snapshot = useRef<string | null>(null);
    const lineStartsRef = useRef<number[] | null>(null);
    const fmOffsetRef = useRef(0);
    // Offset shifts recorded by `replace()` so blocks resolved lazily after
    // earlier edits map from snapshot offsets into the live document (PERF-A3).
    const shiftsRef = useRef<Array<{ end: number; delta: number }>>([]);
    const histories = useRef(new Map<string | null, History>());
    const pending = useRef<Cursor | null>(null);
    const beforeInput = useRef<{ cursor: Cursor; type: string } | null>(null);
    const [revision, setRevision] = useState(0);
    const [, refresh] = useState(0);
    const [notice, setNotice] = useState("");
    const touch = () => refresh((value) => value + 1);
    const source = () => latest.current.contentRef.current;
    const sourceCurrent = () => !latest.current.getLiveContent || source() === latest.current.getLiveContent();
    const root = () => latest.current.mainRef.current?.querySelector<HTMLElement>(".markdown-body");

    useEffect(() => {
        if (options.enabled) void preloadReaderConverter().catch(() => {});
    }, [options.enabled]);

    useEffect(() => {
        const forget = (e: Event) => { histories.current.delete((e as CustomEvent<{ id: string }>).detail.id); };
        window.addEventListener("paperling:tab-closed", forget);
        return () => window.removeEventListener("paperling:tab-closed", forget);
    }, []);

    function history(): History {
        const key = latest.current.docKey;
        let h = histories.current.get(key);
        if (!h) {
            h = { expected: source(), units: 0, undo: [], redo: [] };
            rememberReaderHistory(histories.current, key, h);
        }
        return h;
    }

    function cursor(): Cursor {
        const edit = active.current;
        if (!edit) return { start: 0, anchor: 0, focus: 0 };
        const selection = window.getSelection();
        if (selection?.anchorNode && selection.focusNode && edit.element.contains(selection.anchorNode) && edit.element.contains(selection.focusNode)) {
            const anchor = textOffset(edit.element, selection.anchorNode, selection.anchorOffset);
            const focus = selection.isCollapsed ? anchor : textOffset(edit.element, selection.focusNode, selection.focusOffset);
            edit.selection = { start: edit.range.start, anchor, focus };
            if (selection.isCollapsed) {
                const node = selection.focusNode;
                let id = caretNodes.get(node);
                if (!id) { id = Symbol(); caretNodes.set(node, id); }
                edit.selection.point = {
                    node: id, offset: selection.focusOffset,
                    afterBreak: hardBreakOffset(edit.element, node, selection.focusOffset),
                };
            } else {
                edit.selection.rangeBreaks = {
                    anchor: hardBreakOffset(edit.element, selection.anchorNode, selection.anchorOffset),
                    focus: hardBreakOffset(edit.element, selection.focusNode, selection.focusOffset),
                };
            }
        }
        return { ...edit.selection, start: edit.range.start };
    }

    function deactivate() {
        const edit = active.current;
        if (edit) {
            edit.element.removeAttribute("contenteditable");
            edit.element.removeAttribute("role");
            edit.element.removeAttribute("aria-label");
            edit.element.removeAttribute("aria-multiline");
            edit.element.classList.remove("reader-editing-block");
        }
        active.current = null;
        beforeInput.current = null;
    }

    function finish() {
        const container = root();
        const activeInside = !!(container && document.activeElement && container.contains(document.activeElement));
        const wasActive = snapshot.current !== null || active.current !== null || ranges.current.size > 0;
        deactivate();
        // These paragraphs/style replacements are owned by the editing session,
        // not React. Remove them before rebuilding from the saved source, or a
        // newly appended paragraph would appear twice after Done (READ-03).
        const blocks = container?.querySelectorAll("[data-reader-block]");
        if (!wasActive && !blocks?.length && !container?.querySelector(`[${READER_ISLAND_ATTR}]`)) {
            return;
        }
        blocks?.forEach((element) => element.remove());
        clearIslands(container);
        snapshot.current = null;
        lineStartsRef.current = null;
        fmOffsetRef.current = 0;
        shiftsRef.current = [];
        uneditable.current = new WeakSet();
        ranges.current.clear();
        const stack = histories.current.get(latest.current.docKey)?.undo;
        const last = stack?.[stack.length - 1];
        if (last) last.time = 0; // Done is a history boundary, not history deletion.
        setRevision((value) => value + 1);
        if (activeInside && container) container.focus({ preventScroll: true });
    }

    function clearSnapshotState() {
        snapshot.current = null;
        lineStartsRef.current = null;
        fmOffsetRef.current = 0;
        shiftsRef.current = [];
        uneditable.current = new WeakSet();
        ranges.current.clear();
        clearIslands(root());
    }

    /** PERF-A3: precompute lineStarts once (O(L)) and defer per-block parsing +
     *  island stamping until an element is actually clicked, navigated to, or
     *  restored by undo/redo. */
    function initialize(): boolean {
        if (!sourceCurrent()) return false;
        if (snapshot.current != null) return true;
        if (source() !== latest.current.renderedContentRef.current) return false;
        void preloadReaderConverter().catch(() => {});
        const doc = source();
        const parsed = parseFrontmatter(doc);
        fmOffsetRef.current = parsed.hasFrontmatter ? countNewlines(doc) - countNewlines(parsed.body) : 0;
        lineStartsRef.current = computeLineStarts(doc);
        shiftsRef.current = [];
        uneditable.current = new WeakSet();
        snapshot.current = doc;
        return true;
    }

    function snapshotStartOf(element: HTMLElement): number | null {
        const lineStarts = lineStartsRef.current;
        if (!lineStarts || !element.dataset.sourceLine) return null;
        const offset = Number(element.closest("[data-line-offset]")?.getAttribute("data-line-offset") ?? 0) + fmOffsetRef.current;
        const startLine = Number(element.dataset.sourceLine) + offset;
        if (!Number.isInteger(startLine) || startLine < 1 || startLine > lineStarts.length) return null;
        return lineStarts[startLine - 1];
    }

    function resolveElement(element: HTMLElement): ReaderEditRange | null {
        const cached = ranges.current.get(element);
        if (cached) return cached;
        if (uneditable.current.has(element)) return null;
        const snap = snapshot.current;
        const lineStarts = lineStartsRef.current;
        if (snap == null || !lineStarts || !element.dataset.sourceLine) return null;
        const offset = Number(element.closest("[data-line-offset]")?.getAttribute("data-line-offset") ?? 0) + fmOffsetRef.current;
        const baseRange = readerEditRange(
            snap,
            Number(element.dataset.sourceLine) + offset,
            Number(element.dataset.sourceEndLine) + offset,
            element.tagName,
            lineStarts,
        );
        if (!baseRange || !stampIslands(element, baseRange.source, baseRange.islands)) {
            uneditable.current.add(element);
            return null;
        }
        let start = baseRange.start;
        let end = baseRange.end;
        for (const shift of shiftsRef.current) {
            if (start >= shift.end) {
                start += shift.delta;
                end += shift.delta;
            }
        }
        const liveRange: ReaderEditRange = { start, end, source: baseRange.source };
        ranges.current.set(element, liveRange);
        return liveRange;
    }

    function activate(element: HTMLElement, position?: ReaderPosition) {
        if (!latest.current.enabled || !latest.current.onChange) return;
        if (active.current?.element === element) return;
        if (!initialize()) { setNotice(t("preview.readerUpdating")); return; }
        const range = resolveElement(element);
        if (!range || source().slice(range.start, range.end) !== range.source) {
            setNotice(t("preview.readerSpecial"));
            // A failed activation must not pin a snapshot without an active editor.
            if (!active.current) clearSnapshotState();
            return;
        }
        deactivate();
        // Removing controls is essential: End/Enter used to type into the
        // heading's copy button and serialization then silently removed the text.
        history();
        element.querySelectorAll("button").forEach((button) => button.remove());
        if (/^H[1-6]$/.test(element.tagName)) {
            const title = element.querySelector(":scope > span");
            if (title) title.replaceWith(...Array.from(title.childNodes));
        }
        element.querySelectorAll("li").forEach((item) => knownItems.add(item));
        element.setAttribute("contenteditable", "true");
        element.setAttribute("role", "textbox");
        element.setAttribute("aria-label", t("preview.readerBlock"));
        element.setAttribute("aria-multiline", "true");
        element.classList.add("reader-editing-block");
        element.dataset.placeholder = t("preview.typeHere");
        const selection: Cursor = {
            start: range.start, anchor: position?.anchor ?? 0, focus: position?.focus ?? 0,
            point: position?.point, rangeBreaks: position?.rangeBreaks,
        };
        active.current = { element, range, original: range.source, html: cleanHtml(element), selection };
        selectText(element, selection);
        // The restored node belongs to a new DOM, with its own identity.
        cursor();
        const caretNode = window.getSelection()?.focusNode;
        const caretElement = caretNode instanceof HTMLElement ? caretNode : caretNode?.parentElement;
        caretElement?.scrollIntoView?.({ block: "nearest" });
        setNotice("");
        touch();
    }

    function begin(target: HTMLElement, point?: { x: number; y: number }) {
        if (!latest.current.enabled || target.closest("button,input,textarea,select,[role=button],.mermaid-rendered")) return;
        const element = target.closest<HTMLElement>("[data-source-line],[data-reader-block]");
        if (!element) {
            if (target === root() && !parseFrontmatter(source()).body.trim()) appendParagraph();
            return;
        }
        if (!root()?.contains(element)) return;
        let offset = 0, caret: Cursor["point"];
        if (point) {
            const range = document.caretRangeFromPoint?.(point.x, point.y);
            if (range && element.contains(range.startContainer) && !range.startContainer.parentElement?.closest("button")) {
                const { startContainer: node, startOffset: index } = range;
                offset = textOffset(element, node, index);
                // A hit on the first character after a hard break has the
                // same text offset as the end of the preceding line.
                const afterBreak = hardBreakOffset(element, node, index);
                if (afterBreak) caret = { node: Symbol(), offset: index, afterBreak };
            }
        }
        activate(element, { anchor: offset, focus: offset, point: caret });
    }

    function record(before: string, after: string, from: Cursor, to: Cursor, group: string) {
        const change = readerChange(before, after);
        if (!change) return;
        const h = history();
        if (h.expected !== before) { h.undo = []; h.redo = []; }
        const previous = h.undo[h.undo.length - 1], now = Date.now();
        // READ-13. Two edits in the same block can be a Home/End jump
        // apart. Continue only from the collapsed caret the last edit left.
        if (previous && group && previous.group === group && now - previous.time < 800 &&
            previous.after.start === from.start && previous.after.focus === from.focus &&
            from.point && previous.after.point && previous.after.point.node === from.point.node &&
            previous.after.point.offset === from.point.offset) {
            const original = applyReaderChange(before, previous.change, true);
            const combined = original == null ? null : readerChange(original, after);
            if (combined && combined.before.length + combined.after.length <= READER_HISTORY_UNITS) {
                previous.change = combined; previous.after = to; previous.time = now;
            } else if (original === after) h.undo.pop();
            else h.undo.push({ change, before: from, after: to, group, time: now });
        } else h.undo.push({ change, before: from, after: to, group, time: now });
        h.redo = [];
        h.units = trimReaderUndo(h.undo);
    }

    function publish(next: string): boolean {
        // READ-09. The shell can reject a write, e.g. when an AI review
        // arrives during an input event. Never report that DOM as saved or
        // leave an undo entry for a change the document did not receive.
        // READ-11: another input can update the session's live text before
        // React re-renders, even outside the edited range. Check the entire
        // basis of this write, including undo, style and structural changes.
        if (!latest.current.enabled || !latest.current.onChange || !sourceCurrent() || latest.current.onChange(next) === false) {
            pending.current = null;
            histories.current.delete(latest.current.docKey);
            finish();
            setNotice(t("preview.changedClickAgain"));
            touch();
            return false;
        }
        latest.current.contentRef.current = next;
        // READ-15. Only an accepted change refreshes an existing tab's
        // recency or borrows history space from less recently edited tabs.
        const h = history();
        h.expected = next;
        rememberReaderHistory(histories.current, latest.current.docKey, h);
        latest.current.onRendered?.(next);
        touch();
        return true;
    }

    function replace(range: ReaderEditRange, replacement: string): { before: string; after: string } | null {
        const before = source(), after = applyReaderEdit(before, range, replacement);
        if (after == null) { finish(); setNotice(t("preview.changedClickAgain")); return null; }
        const end = range.end, delta = replacement.length - (end - range.start);
        if (delta !== 0) shiftsRef.current.push({ end, delta });
        for (const [element, other] of ranges.current) {
            if (other === range) {
                const updated = { start: range.start, end: range.start + replacement.length, source: replacement };
                ranges.current.set(element, updated);
                if (active.current?.element === element) active.current.range = updated;
            } else if (other.start >= end) { other.start += delta; other.end += delta; }
        }
        return { before, after };
    }

    function write(type?: string): boolean {
        const edit = active.current;
        if (!edit) return false;
        completeTaskItems(edit.element);
        const html = cleanHtml(edit.element);
        if (html === edit.html) return true;
        const from = beforeInput.current?.cursor ?? edit.selection;
        const kind = type ?? beforeInput.current?.type ?? "input";
        const changed = replace(edit.range, readerHtmlToMarkdown(html, source().includes("\r\n")));
        if (!changed) return false;
        edit.html = html;
        const to = cursor();
        const group = /^(insertText|deleteContentBackward|deleteContentForward)$/.test(kind) ? `${edit.range.start}:${kind}` : "";
        record(changed.before, changed.after, from, to, group);
        beforeInput.current = null;
        return publish(changed.after);
    }

    function undo(redo = false) {
        const h = history(), stack = redo ? h.redo : h.undo, entry = stack[stack.length - 1];
        if (!entry || h.expected !== source()) return;
        const next = applyReaderChange(source(), entry.change, !redo);
        if (next == null) return;
        (redo ? h.redo : h.undo).pop();
        (redo ? h.undo : h.redo).push(entry);
        pending.current = redo ? entry.after : entry.before;
        finish();
        publish(next);
    }

    function command(name: string, value?: string) {
        const edit = active.current;
        if (!edit) return;
        const position = cursor();
        beforeInput.current = { cursor: position, type: "format" };
        selectText(edit.element, position);
        if (!document.execCommand?.(name, false, value)) {
            beforeInput.current = null;
            setNotice(t("preview.readerSpecial"));
            return;
        }
        write("format");
    }

    function appendParagraph() {
        if (!latest.current.enabled || !initialize()) return;
        const before = source(), newline = before.includes("\r\n") ? "\r\n" : "\n";
        const current = active.current, from = cursor();
        const currentRange = current ? { ...current.range } : null;
        const gap = current ? newline + newline : before.length === 0 || before.endsWith(newline + newline) ? "" : before.endsWith(newline) ? newline : newline + newline;
        const insertAt = current?.range.end ?? before.length;
        const changed = replace({ start: insertAt, end: insertAt, source: "" }, gap);
        if (!changed) return;
        if (current && currentRange) {
            // An empty preceding paragraph shares the insertion offset, but
            // belongs BEFORE the new separator rather than after it.
            current.range = currentRange;
            ranges.current.set(current.element, currentRange);
        }
        const after = changed.after, start = insertAt + gap.length;
        const paragraph = document.createElement("p");
        paragraph.setAttribute("data-reader-block", "true"); paragraph.tabIndex = 0;
        if (current) current.element.after(paragraph); else root()?.append(paragraph);
        ranges.current.set(paragraph, { start, end: start, source: "" });
        record(before, after, from, { start, anchor: 0, focus: 0 }, "");
        if (!publish(after)) return;
        activate(paragraph);
        paragraph.scrollIntoView?.({ block: "nearest" });
    }

    function style(tag: string) {
        const edit = active.current;
        if (!edit || !styleOptions().includes(tag) || tag === edit.element.tagName) return;
        const from = cursor(), element = document.createElement(tag);
        let inline = edit.element.innerHTML;
        const list = /^(UL|OL)$/.test(edit.element.tagName);
        if (list && /^(UL|OL)$/.test(tag)) element.innerHTML = inline;
        else {
            if (list || edit.element.tagName === "BLOCKQUOTE") inline = edit.element.firstElementChild?.innerHTML ?? "";
            if (/^(UL|OL)$/.test(tag)) { const item = document.createElement("li"); item.innerHTML = inline; element.append(item); }
            else if (tag === "BLOCKQUOTE") { const paragraph = document.createElement("p"); paragraph.innerHTML = inline; element.append(paragraph); }
            else element.innerHTML = inline;
        }
        const replacement = readerHtmlToMarkdown(element.outerHTML, source().includes("\r\n"));
        const start = edit.range.start, changed = replace(edit.range, replacement);
        if (!changed) return;
        element.setAttribute("data-reader-block", "true"); element.tabIndex = 0;
        const previous = edit.element;
        deactivate(); ranges.current.delete(previous); previous.replaceWith(element);
        ranges.current.set(element, { start, end: start + replacement.length, source: replacement });
        record(changed.before, changed.after, from, { ...from, start }, "");
        if (publish(changed.after)) activate(element, from);
    }

    function styleOptions(): string[] {
        const element = active.current?.element;
        if (!element) return [];
        const basic = ["P", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "BLOCKQUOTE"];
        if (/^(UL|OL)$/.test(element.tagName)) {
            if (element.children.length !== 1 || element.querySelector("li ul,li ol,li p,li blockquote,li pre")) return ["UL", "OL"];
        }
        if (element.tagName === "BLOCKQUOTE" && (element.children.length !== 1 || !["P", "DIV"].includes(element.firstElementChild?.tagName ?? ""))) return ["BLOCKQUOTE"];
        return basic;
    }

    function inlineCode() {
        const edit = active.current;
        if (!edit) return;
        const position = cursor();
        selectText(edit.element, position);
        const text = window.getSelection()?.toString() ?? "";
        if (!text) { setNotice(t("preview.selectForCode")); return; }
        const code = document.createElement("code"); code.textContent = text;
        command("insertHTML", code.outerHTML); // generated/escaped HTML, never clipboard HTML
    }

    function linkHref(): string {
        cursor();
        const node = window.getSelection()?.focusNode;
        const element = node instanceof Element ? node : node?.parentElement;
        const link = element?.closest("a");
        return link && active.current?.element.contains(link) ? link.getAttribute("href") ?? "" : "";
    }

    function splitParagraph() {
        const edit = active.current, selection = window.getSelection();
        if (!edit || !selection?.rangeCount || !/^(P|H[1-6])$/.test(edit.element.tagName)) return false;
        const selected = selection.getRangeAt(0);
        if (!edit.element.contains(selected.commonAncestorContainer)) return false;
        // A browser may place a selection endpoint inside a non-editable
        // wikilink or formula. Cloning that range would duplicate its source.
        const insideIsland = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest(`[${READER_ISLAND_ATTR}]`);
        if (insideIsland(selected.startContainer) || insideIsland(selected.endContainer)) {
            setNotice(t("preview.readerSpecial"));
            return true;
        }
        const from = cursor();
        const left = document.createRange(), right = document.createRange();
        left.selectNodeContents(edit.element); left.setEnd(selected.startContainer, selected.startOffset);
        right.selectNodeContents(edit.element); right.setStart(selected.endContainer, selected.endOffset);
        const leftNode = document.createElement(edit.element.tagName), nextNode = document.createElement("p");
        leftNode.append(left.cloneContents()); nextNode.append(right.cloneContents());
        const crlf = source().includes("\r\n"), newline = crlf ? "\r\n" : "\n";
        // Keep an empty heading's marker; an empty paragraph has a zero-width
        // source range, never an invisible sentinel written into the user's file.
        const prefix = readerHtmlToMarkdown(leftNode.outerHTML, crlf) || (/^H[1-6]$/.test(leftNode.tagName) ? `${"#".repeat(Number(leftNode.tagName[1]))} ` : "");
        const tail = readerHtmlToMarkdown(nextNode.outerHTML, crlf), start = edit.range.start;
        const changed = replace(edit.range, prefix + newline + newline + tail);
        if (!changed) return true;
        edit.element.replaceChildren(...Array.from(leftNode.childNodes));
        ranges.current.set(edit.element, { start, end: start + prefix.length, source: prefix });
        nextNode.setAttribute("data-reader-block", "true"); nextNode.tabIndex = 0;
        edit.element.after(nextNode);
        const nextStart = start + prefix.length + newline.length * 2;
        ranges.current.set(nextNode, { start: nextStart, end: nextStart + tail.length, source: tail });
        deactivate();
        record(changed.before, changed.after, from, { start: nextStart, anchor: 0, focus: 0 }, "");
        if (publish(changed.after)) activate(nextNode);
        return true;
    }

    function leaveEmptyItem(): boolean {
        const edit = active.current, node = window.getSelection()?.focusNode;
        if (!edit || !node || !/^(UL|OL|BLOCKQUOTE)$/.test(edit.element.tagName)) return false;
        const parent = node instanceof Element ? node : node.parentElement;
        const item = parent?.closest(edit.element.tagName === "BLOCKQUOTE" ? "p,div" : "li");
        if (!item || item.parentElement !== edit.element || item !== edit.element.lastElementChild || item.textContent?.trim() || item.querySelector("ul,ol,pre,img,table")) return false;
        if (edit.element.children.length === 1) style("P");
        else {
            item.remove();
            // A refused list edit ends the session. Do not try to append
            // a paragraph at the end of the untouched note afterwards.
            if (write("structure")) appendParagraph();
        }
        return true;
    }

    function adjacent(direction: number): HTMLElement | null {
        const edit = active.current;
        const container = root();
        if (!edit || !container) return null;
        const candidates = Array.from(container.querySelectorAll<HTMLElement>("[data-source-line],[data-reader-block]"));
        const idx = candidates.indexOf(edit.element);
        if (idx === -1) return null;
        for (let i = idx + direction; i >= 0 && i < candidates.length; i += direction) {
            const candidate = candidates[i];
            if (resolveElement(candidate)) return candidate;
        }
        return null;
    }

    function join(direction: number): boolean {
        const edit = active.current, neighbor = adjacent(direction);
        if (!edit || !neighbor || !/^(P|H[1-6])$/.test(edit.element.tagName) || !/^(P|H[1-6])$/.test(neighbor.tagName)) return false;
        const first = direction < 0 ? neighbor : edit.element, second = direction < 0 ? edit.element : neighbor;
        const a = ranges.current.get(first)!, b = ranges.current.get(second)!;
        const doc = source();
        if (a.end > b.start || doc.slice(a.start, a.end) !== a.source || doc.slice(b.start, b.end) !== b.source) {
            finish();
            setNotice(t("preview.changedClickAgain"));
            return true;
        }
        if (!/^\s*$/.test(doc.slice(a.end, b.start))) return false; // never erase hidden comments/definitions/media
        const firstText = first.cloneNode(true) as HTMLElement;
        firstText.querySelectorAll("button").forEach((button) => button.remove());
        const from = cursor(), caret = firstText.textContent?.length ?? 0;
        const merged = document.createElement(first.tagName);
        merged.innerHTML = first.innerHTML + second.innerHTML;
        merged.querySelectorAll("button").forEach((button) => button.remove());
        const replacement = readerHtmlToMarkdown(merged.outerHTML, source().includes("\r\n"));
        const combined = { start: a.start, end: b.end, source: source().slice(a.start, b.end) };
        const changed = replace(combined, replacement);
        if (!changed) return true;
        deactivate(); ranges.current.delete(second); second.remove();
        first.replaceChildren(...Array.from(merged.childNodes));
        ranges.current.set(first, { start: a.start, end: a.start + replacement.length, source: replacement });
        record(changed.before, changed.after, from, { start: a.start, anchor: caret, focus: caret }, "");
        if (publish(changed.after)) activate(first, { anchor: caret, focus: caret });
        return true;
    }

    function keyDown(event: ReactKeyboardEvent) {
        if (!latest.current.enabled || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if ((event.target as HTMLElement).closest("input,textarea,select,button,[role=button]")) return;
        const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        if (mod && !event.altKey && (event.key.toLowerCase() === "z" || (!isMac && event.key.toLowerCase() === "y"))) {
            event.preventDefault(); undo(event.shiftKey || event.key.toLowerCase() === "y"); return;
        }
        if (matchesBinding(event.nativeEvent, "bold") || matchesBinding(event.nativeEvent, "italic")) {
            if (active.current) { event.preventDefault(); command(matchesBinding(event.nativeEvent, "bold") ? "bold" : "italic"); }
            return;
        }
        if (event.key === "Escape" && active.current) { event.preventDefault(); event.stopPropagation(); finish(); return; }
        if (event.key === "Enter" && !active.current && !(event.target as HTMLElement).closest("button")) { event.preventDefault(); begin(event.target as HTMLElement); return; }
        const edit = active.current;
        if (!edit || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
        if (!edit.element.contains(event.target as Node)) return;
        if (event.key === "Enter" && /^(P|H[1-6])$/.test(edit.element.tagName)) { event.preventDefault(); splitParagraph(); return; }
        if (event.key === "Enter" && leaveEmptyItem()) { event.preventDefault(); return; }
        if (!["Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
        const position = cursor(), length = edit.element.textContent?.length ?? 0;
        if (position.rangeBreaks || position.anchor !== position.focus) return;
        // A leading or trailing hard break has no text length. Keep its
        // adjacent delete and arrow keys native instead of joining blocks.
        const after = position.point?.afterBreak;
        const count = edit.element.querySelectorAll("br").length;
        // Browsers can leave one placeholder break in an empty block.
        const empty = length === 0 && count <= 1;
        const start = position.focus === 0 && (!after || empty);
        const end = position.focus === length && (empty || (after?.index ?? -1) + 1 === count);
        if ((event.key === "Backspace" && start) || (event.key === "Delete" && end)) {
            if (join(event.key === "Backspace" ? -1 : 1)) event.preventDefault();
            return;
        }
        const direction = start && ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : end && ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : 0;
        if (direction) {
            const next = adjacent(direction);
            if (next) {
                event.preventDefault();
                const offset = direction < 0 ? next.textContent?.length ?? 0 : 0;
                const afterBreak = direction < 0 ? hardBreakOffset(next, next, next.childNodes.length) : undefined;
                activate(next, {
                    anchor: offset, focus: offset,
                    point: afterBreak ? { node: Symbol(), offset: next.childNodes.length, afterBreak } : undefined,
                });
            }
        }
    }

    function rollback() {
        const edit = active.current;
        if (!edit) return;
        const from = cursor(), changed = replace(edit.range, edit.original);
        if (!changed) return;
        record(changed.before, changed.after, from, { start: edit.range.start, anchor: 0, focus: 0 }, "");
        finish(); publish(changed.after);
    }

    // Native beforeinput covers mobile Enter and browser/mobile undo, not just
    // hardware keydown. Composition remains native and is saved on each input.
    useEffect(() => {
        const main = options.mainRef.current;
        const input = (event: InputEvent) => {
            if (!latest.current.enabled || !active.current || !active.current.element.contains(event.target as Node)) return;
            // During composition the platform owns the candidate history.
            // An IME's undo must not undo a committed Reader change.
            if (event.isComposing && (event.inputType === "historyUndo" || event.inputType === "historyRedo")) return;
            beforeInput.current = { cursor: cursor(), type: event.inputType };
            if (!event.isComposing && event.inputType === "insertParagraph" && /^(P|H[1-6])$/.test(active.current.element.tagName)) { event.preventDefault(); splitParagraph(); }
            else if (!event.isComposing && event.inputType === "insertParagraph" && leaveEmptyItem()) event.preventDefault();
            if (event.inputType === "historyUndo" || event.inputType === "historyRedo") { event.preventDefault(); undo(event.inputType === "historyRedo"); }
        };
        const remember = () => { if (active.current) cursor(); };
        main?.addEventListener("beforeinput", input);
        document.addEventListener("selectionchange", remember);
        return () => { main?.removeEventListener("beforeinput", input); document.removeEventListener("selectionchange", remember); };
        // Handlers read latest refs; avoid rebinding on every keystroke.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [options.mainRef]);

    useLayoutEffect(() => {
        const h = histories.current.get(options.docKey);
        const external = h && h.expected !== options.content;
        if (external) { h.undo = []; h.redo = []; h.units = 0; h.expected = options.content; touch(); }
        if ((snapshot.current != null && (external || !options.enabled)) || (active.current && !active.current.element.isConnected)) {
            pending.current = null; finish();
            if (external) setNotice(t("preview.changedClick"));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [options.content, options.docKey, options.enabled]);

    const shownKey = useRef(options.docKey);
    useLayoutEffect(() => {
        if (shownKey.current !== options.docKey) {
            shownKey.current = options.docKey;
            setNotice("");
            pending.current = null;
            if (snapshot.current !== null || active.current !== null || ranges.current.size > 0) {
                finish();
                touch();
            }
        }
        if (pending.current && options.renderedContentRef.current === source() && options.enabled) {
            const position = pending.current;
            pending.current = null;
            if (initialize()) {
                // Binary search DOM blocks by snapshot start offset (O(log B))
                // so undo/redo restores without parsing every block in the note.
                const container = root();
                const domBlocks = container ? Array.from(container.querySelectorAll<HTMLElement>("[data-source-line]")) : [];
                let lo = 0, hi = domBlocks.length - 1, idx = -1;
                while (lo <= hi) {
                    const mid = (lo + hi) >> 1;
                    const s = snapshotStartOf(domBlocks[mid]) ?? -1;
                    if (s <= position.start) { idx = mid; lo = mid + 1; }
                    else hi = mid - 1;
                }
                let target: HTMLElement | undefined;
                if (idx >= 0 && snapshotStartOf(domBlocks[idx]) === position.start) {
                    if (resolveElement(domBlocks[idx])) target = domBlocks[idx];
                }
                // Undoing the first text in a newly inserted paragraph leaves
                // an empty source gap. Keep a real empty editing surface there.
                if (!target && position.start <= source().length) {
                    let prevEl: HTMLElement | null = null;
                    let prevRange: ReaderEditRange | null = null;
                    for (let i = idx; i >= 0; i--) {
                        const r = resolveElement(domBlocks[i]);
                        if (r && r.end <= position.start) { prevEl = domBlocks[i]; prevRange = r; break; }
                    }
                    let nextRange: ReaderEditRange | null = null;
                    for (let i = idx + 1; i < domBlocks.length; i++) {
                        const r = resolveElement(domBlocks[i]);
                        if (r && r.start > position.start) { nextRange = r; break; }
                    }
                    const from = prevRange?.end ?? (source().length - parseFrontmatter(source()).body.length);
                    const to = nextRange?.start ?? source().length;
                    if (from >= 0 && position.start >= from && /^\s*$/.test(source().slice(from, to))) {
                        target = document.createElement("p"); target.setAttribute("data-reader-block", "true"); target.tabIndex = 0;
                        if (prevEl) prevEl.after(target); else container?.prepend(target);
                        ranges.current.set(target, { start: position.start, end: position.start, source: "" });
                    }
                }
                if (target) activate(target, position);
                else clearSnapshotState();
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [options.docKey, options.enabled, options.content, revision]);

    const h = histories.current.get(options.docKey);
    const sameTab = shownKey.current === options.docKey;
    return {
        active: sameTab ? active.current : null, snapshot: sameTab ? snapshot.current : null, revision, notice,
        canUndo: !!h?.undo.length, canRedo: !!h?.redo.length,
        begin, finish, write, undo, command, keyDown, rollback, appendParagraph, style, styleOptions: styleOptions(), inlineCode, linkHref,
        frozen: sameTab && snapshot.current != null,
    };
}
