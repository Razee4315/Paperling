import { useRef, useCallback, useEffect, useLayoutEffect, useState, useMemo, memo } from "react";
import { EditorState as CMEditorState, EditorSelection, Compartment, Prec, type Extension, type StateEffect } from "@codemirror/state";
import { selectNextOccurrence, highlightSelectionMatches } from "@codemirror/search";
import {
    EditorView,
    keymap,
    lineNumbers,
    highlightActiveLineGutter,
    drawSelection,
    dropCursor,
    type KeyBinding,
    type ViewUpdate,
} from "@codemirror/view";
import { history, defaultKeymap, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { syntaxHighlighting, HighlightStyle, syntaxTree, codeFolding, foldAll, foldGutter, foldKeymap, unfoldAll } from "@codemirror/language";
import { autocompletion, closeBrackets, closeBracketsKeymap, type CompletionContext, type CompletionResult, type Completion } from "@codemirror/autocomplete";
import { tags as t } from "@lezer/highlight";

type MergeMod = typeof import("@codemirror/merge");
type VimMod = typeof import("@replit/codemirror-vim");
let mergeModCache: MergeMod | null = null;
let vimModCache: VimMod | null = null;
const loadMergeMod = (): Promise<MergeMod> =>
    mergeModCache ? Promise.resolve(mergeModCache) : import("@codemirror/merge").then((m) => (mergeModCache = m));
const loadVimMod = (): Promise<VimMod> =>
    vimModCache ? Promise.resolve(vimModCache) : import("@replit/codemirror-vim").then((m) => (vimModCache = m));

/** Vim, with the two keys the editor's own keymap took first: in Normal mode
 *  Enter broke the line and Backspace deleted a character instead of moving.
 *  The app's Ctrl shortcuts keep their meaning in every mode. VIM-03. */
function vimExtension(mod: VimMod): Extension {
    const forVim = (key: string) => (view: EditorView) => {
        const cm = mod.getCM(view);
        if (!cm?.state.vim || cm.state.vim.insertMode) return false;
        mod.Vim.handleKey(cm as Parameters<typeof mod.Vim.handleKey>[0], key, "user");
        return true;
    };
    return [
        mod.vim(),
        Prec.highest(keymap.of([{ key: "Enter", run: forVim("<CR>") }, { key: "Backspace", run: forVim("<BS>") }])),
    ];
}
import { minimalDiff } from "../utils/rebaseEdit";
import { isRegexTooSlow } from "../utils/regexProbe";
import { getImageFromClipboard, saveImageToFile, createMarkdownImage } from "../utils/imageUtils";
import {
    handleTab,
    handleEnter,
    toggleLinePrefix,
    wrapSelection,
    insertLink,
    toggleTask,
    type EditorResult,
    type EditorState,
} from "../utils/editorActions";
import { FindBar, findSeedFromSelection, type FindController, type FindOpts } from "./FindBar";
import { replaceOne, replaceAllMatches, isValidPattern } from "../utils/findReplace";
import { findHighlightField, hasFindHighlights, setActiveFindMatch, setFindMatches } from "../utils/editorFindHighlight";
import {
    collectUnifiedMatches,
    docRanges,
    activeDocIndex,
    replaceableOffsets,
    type DeletedRegion,
    type UnifiedMatch,
} from "../utils/reviewFind";
import {
    highlightRemovedMatch,
    clearRemovedHighlight,
    deletedChunkElementAt,
} from "../utils/reviewFindHighlight";
import { FormatToolbar } from "./FormatToolbar";
import { SlashMenu, type SlashCommand } from "./SlashMenu";
import { AIBubble } from "./AIBubble";
import { TableToolbar } from "./TableToolbar";
import { pasteUrlOnSelection, pasteUrlAutolink, pasteTsvAsTable, htmlToMarkdown } from "../utils/smartPaste";
import { livePreview as livePreviewExtension } from "../utils/livePreview";
import { getAIEnabled, setTextDirection } from "../utils/persistence";
import { t as tr, useI18n } from "../i18n";
import { createDirectionChord, type TextDirection } from "../utils/textDirection";
import { textDirectionExtension } from "../utils/editorDirection";
import { IS_MOBILE } from "../utils/platform";
import { invoke } from "@tauri-apps/api/core";
import { matchWikilinkPrefix, rankFileNames, toWikiName } from "../utils/wikilinkComplete";
import { applyTableOp, type Align, type TableOp } from "../utils/tableModel";
import { toCmKey, isMac } from "../config/keybindings";
import { linkAt, type EditorLink } from "../utils/editorLinks";
import { locateText } from "../utils/revealText";
import { highlightCaretLine } from "../utils/caretLineHighlight";
import { loadEmojiNames, matchEmojiPrefix, rankEmoji } from "../utils/emoji";
import { EDITOR_COMMAND_EVENT, textCommandHint, textCommandSpec, type FoldCommandId, type TextCommandId } from "../utils/textCommands";
import type { HandoffOptions, Scroller } from "../utils/scrollSync";

interface CodeEditorProps {
    content: string;
    onChange: (content: string) => void;
    onCursorChange?: (line: number, column: number) => void;
    onSelectionChange?: (start: number, end: number) => void;
    onImagePaste?: () => void;
    onError?: (message: string) => void;
    onNotice?: (message: string) => void;
    filePath?: string | null;
    onScrollFraction?: (fraction: number) => void;
    registerScroller?: (scroller: Scroller | null) => void;
    typewriterMode?: boolean;
    showToolbar?: boolean;
    wordWrap?: boolean;
    /** Fold arrows in the gutter. Folding by keyboard stays available. EDIT-03. */
    folding?: boolean;
    spellCheck?: boolean;
    /** Auto-insert matching closing quotes/brackets when typing (issue #313, EDIT-04). */
    autoCloseBrackets?: boolean;
    /** Hide Markdown symbols except on the line being edited. LIVE-01. */
    livePreview?: boolean;
    /** Centre the text in a ~80-character column (Settings → Readable line
     *  length), matching the preview. Only applies while word wrap is on. */
    readableLineLength?: boolean;
    /** Optional vim modal editing (issue #119): h/j/k/l, modes, operators —
     *  the official @replit/codemirror-vim implementation. Off by default. */
    vimMode?: boolean;
    /** Reading order (issue #216): "auto" gives each line the direction of
     *  its first strong character; "rtl"/"ltr" force one for every line. */
    textDirection?: TextDirection;
    /** Enable Windows/Linux Ctrl+Right/Left Shift reading-order chord (issue #293). */
    directionChordEnabled?: boolean;
    aiConfig?: { endpoint: string; model: string; apiKey: string };
    /** When non-null, show this proposed document as an inline diff (CodeMirror
     *  merge view) for the user to accept/reject. Null = no review in progress. */
    reviewDoc?: string | null;
    /** Called when the user finishes a review: the final document (accept) or
     *  null (rejected everything — keep the original). */
    onReviewResolve?: (finalDoc: string | null) => void;
    /** Bumped by App on every genuine document SWAP (tab switch, file open, new
     *  file) — as opposed to an in-document edit. On each bump the editor clears
     *  its undo history so Ctrl+Z can't reach back into the previous document (a
     *  data-loss bug: undo used to "un-swap" the file). TABS-03. */
    docSwapId?: number;
    /** Identity of the document on screen (the tab id). Each document keeps
     *  its own editor state (caret, selection, scroll and undo history) so
     *  switching tabs and back is lossless. TABS-20. */
    docKey?: string | null;
    /** Ctrl/Cmd+click on a link in the source follows it. NAV-11. */
    onOpenLink?: (link: EditorLink) => void;
}

/**
 * CodeMirror's default keymap, minus the unshifted Alt+←/→ on Windows/Linux.
 * There CM binds them to cursorSyntaxLeft/Right, and handling a key calls
 * preventDefault — which the app's window handler (SHC-01) treats as
 * "already handled", so Alt+←/→ stopped switching tabs whenever the editor
 * had focus. Shift+Alt+←/→ (select by syntax node) keeps working, and macOS
 * is untouched (its binding is Ctrl+←/→ and Option+Arrows move by word).
 * SHC-09.
 */
const editorDefaultKeymap = isMac
    ? defaultKeymap
    : defaultKeymap.map((binding) =>
          binding.key === "Alt-ArrowLeft" || binding.key === "Alt-ArrowRight"
              ? { ...binding, run: undefined }
              : binding,
      );

/**
 * Folding by section, list, quote or code block (EDIT-03). Headings fold from
 * @codemirror/lang-markdown; this adds the gutter and the keys. CodeMirror's
 * Ctrl+Alt+[ / ] (fold all) are left out: Ctrl+Alt is AltGr on Windows, and
 * AltGr+8 is how a German keyboard types "[". They're in the palette instead.
 */
const foldKeys = keymap.of(foldKeymap.filter((binding) => !binding.key?.startsWith("Ctrl-Alt-")));
const foldUI = (gutter: boolean): Extension => [
    codeFolding({ placeholderText: "⋯" }),
    gutter ? foldGutter({ openText: "⌄", closedText: "›" }) : [],
];
const closeBracketsExt = (enabled: boolean): Extension =>
    enabled ? [closeBrackets(), keymap.of(closeBracketsKeymap)] : [];

/** `:rock` offers 🚀, and picking one inserts the emoji itself, which reads the
 *  same in every app, where a shortcode only renders in some. EMOJI-01. */
async function emojiCompletionSource(context: CompletionContext): Promise<CompletionResult | null> {
    const line = context.state.doc.lineAt(context.pos);
    const match = matchEmojiPrefix(line.text.slice(0, context.pos - line.from));
    if (!match) return null;
    const ranked = rankEmoji(await loadEmojiNames(), match.query);
    if (ranked.length === 0) return null;
    return {
        from: line.from + match.from,
        filter: false,
        options: ranked.map(({ name, emoji }) => ({ label: `:${name}:`, detail: emoji, apply: emoji })),
    };
}

const EDITOR_FONT_FAMILY =
    "'JetBrains Mono', ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace";

// Markdown syntax colours, driven by the same CSS variables the rest of the app
// themes with — so light/dark/paper/dracula all "just work" in the editor too.
const markdownHighlight = HighlightStyle.define([
    { tag: t.heading1, color: "var(--syntax-h1)", fontWeight: "bold" },
    { tag: t.heading2, color: "var(--syntax-h2)", fontWeight: "bold" },
    { tag: [t.heading3, t.heading4, t.heading5, t.heading6], color: "var(--syntax-h3)", fontWeight: "600" },
    { tag: t.strong, color: "var(--syntax-bold)", fontWeight: "bold" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.strikethrough, textDecoration: "line-through" },
    { tag: t.link, color: "var(--syntax-link)" },
    { tag: t.url, color: "var(--syntax-link)" },
    { tag: t.monospace, color: "var(--syntax-code)" },
    { tag: t.quote, color: "var(--syntax-quote)", fontStyle: "italic" },
    { tag: t.list, color: "var(--syntax-list)" },
    { tag: t.processingInstruction, color: "var(--syntax-list)" },
]);

const editorTheme = EditorView.theme({
    "&": {
        height: "100%",
        color: "var(--text-primary)",
        backgroundColor: "var(--bg-editor)",
        // Follows Settings → Font size (was a hardcoded 14px, so the setting
        // never touched the editor). Line height scales with it.
        fontSize: "var(--editor-font-size, 14px)",
    },
    ".cm-scroller": {
        fontFamily: EDITOR_FONT_FAMILY,
        lineHeight: "1.72",
        overflow: "auto",
    },
    ".cm-content": {
        caretColor: "var(--accent)",
        // Room at the end so the last lines can scroll clear of the
        // floating mode pill (bottom-right) instead of ending under it.
        // RLL-04.
        padding: "16px 0 112px",
    },
    ".cm-gutters": {
        backgroundColor: "var(--bg-gutter)",
        color: "var(--text-muted)",
        border: "none",
        borderRight: "1px solid var(--border-subtle)",
    },
    // Fully opaque again: highlightCaretLine drops this decoration entirely
    // while a selection exists, so it can no longer paint over the selection
    // layer, and the caret-only case gets a line tint you can actually see.
    ".cm-activeLine": { backgroundColor: "var(--bg-hover)" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text-primary)" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
        backgroundColor: "var(--selection-bg)",
    },
    // CodeMirror's base theme paints the FOCUSED selection through a
    // higher-specificity selector (&light.cm-focused > .cm-scroller > ...), so
    // without this mirror rule every theme showed the CM default lavender —
    // near-invisible against light-theme text. Selected-text color comes from
    // the global ::selection rule in index.css.
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
        backgroundColor: "var(--selection-bg)",
    },
    ".cm-foldPlaceholder": { backgroundColor: "var(--bg-hover)", color: "var(--text-secondary)", border: "none", padding: "0 6px", borderRadius: "4px" },
    ".cm-foldGutter .cm-gutterElement": { cursor: "pointer", width: "16px", textAlign: "center" },
    // The arrows appear with the pointer, as in VS Code, so the gutter stays
    // quiet while writing. A closed fold keeps its arrow.
    ".cm-foldGutter span": { opacity: 0, transition: "opacity 0.15s" },
    ".cm-gutters:hover .cm-foldGutter span, .cm-foldGutter span[title='Unfold line']": { opacity: 1 },
});

/** Bold/italic across several cursors (Ctrl+D): wrap every range. Returns
 *  false for a single range so the tested single-range toggle handles it. */
function wrapEachRange(view: EditorView, mark: string): boolean {
    if (view.state.selection.ranges.length < 2) return false;
    view.dispatch(
        view.state.changeByRange((r) => ({
            changes: [
                { from: r.from, insert: mark },
                { from: r.to, insert: mark },
            ],
            range: EditorSelection.range(r.from + mark.length, r.to + mark.length),
        })),
    );
    return true;
}

/**
 * Typing an emphasis marker over a selection wraps it instead of replacing
 * it (`*` → *text*, `_`, `~`, `=` for ==highlight==), like Typora. The
 * cheatsheet promised this for years, backed by helpers that were never
 * wired; closeBrackets already covers brackets and quotes. EDIT-01.
 *
 * Kept separate from closeBracketsExt (EDIT-04): this only fires when a
 * non-empty selection is active and never auto-inserts closing characters on an
 * empty caret.
 */
const WRAP_ON_TYPE = new Set(["*", "_", "~", "="]);
const wrapSelectionOnType = EditorView.inputHandler.of((view, from, to, text) => {
    if (view.composing || !WRAP_ON_TYPE.has(text) || from === to) return false;
    const { ranges } = view.state.selection;
    if (ranges.some((r) => r.empty)) return false;
    view.dispatch(
        view.state.changeByRange((r) => ({
            changes: [
                { from: r.from, insert: text },
                { from: r.to, insert: text },
            ],
            range: EditorSelection.range(r.from + 1, r.to + 1),
        })),
        { userEvent: "input.type" },
    );
    return true;
});

function isInSyntaxNode(view: EditorView, pos: number, names: Set<string>): boolean {
    let cur: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(view.state).resolveInner(pos, -1);
    while (cur) {
        if (names.has(cur.name)) return true;
        cur = cur.parent;
    }
    return false;
}
const CODE_BLOCK_NODES = new Set(["FencedCode", "CodeBlock"]);
const CODE_OR_INLINE_NODES = new Set(["FencedCode", "CodeBlock", "InlineCode"]);
// Matches lines where `handleEnter` can act (blockquotes, bullet/numbered/task lists).
// Plain prose, headings, fences, and blank lines fail this in O(line) and skip `doc.toString()`.
const ENTER_SPECIAL_LINE_RE = /^\s*(?:>\s+|(?:[-*+]|\d+\.)\s+)/;
const PASTE_URL_RE = /^https?:\/\/\S+$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

interface AppliedCompSettings {
    wordWrap: boolean;
    folding: boolean;
    spellCheck: boolean;
    autoCloseBrackets: boolean;
    livePreview: boolean;
    vimMode: boolean;
    textDirection: TextDirection;
    keymapVersion: number;
}

interface CachedEditorState {
    state: CMEditorState;
    scroll: StateEffect<unknown>;
    text: string;
    settingsVersion: number;
    settings: AppliedCompSettings;
}

function isInFrontmatterRange(doc: CMEditorState["doc"], pos: number): boolean {
    if (doc.lines < 2 || doc.line(1).text.trimEnd() !== "---") return false;
    for (let ln = 2; ln <= Math.min(doc.lines, 200); ln++) {
        const line = doc.line(ln);
        const t = line.text.trimEnd();
        if (t === "---" || t === "...") return pos <= line.to;
    }
    return false;
}

/** Build the EditorState shape the (tested) editorActions helpers expect. */
function toEdState(view: EditorView): EditorState {
    const s = view.state.selection.main;
    return { text: view.state.doc.toString(), selStart: s.from, selEnd: s.to };
}

/** Apply an EditorResult (full new text + selection) as a MINIMAL change
 *  (keeps undo granular and avoids full-doc churn). Selection is set atomically,
 *  so there's no one-frame caret flicker (fixes the old rAF restore). */
function applyResultToView(view: EditorView, r: EditorResult) {
    view.dispatch({
        changes: minimalDiff(view.state.doc.toString(), r.text),
        selection: { anchor: r.selStart, head: r.selEnd },
        scrollIntoView: true,
    });
}

function CodeEditorImpl({
    content,
    onChange,
    onCursorChange,
    onSelectionChange,
    onImagePaste,
    onError,
    onNotice,
    filePath,
    onScrollFraction,
    registerScroller,
    typewriterMode,
    showToolbar,
    wordWrap = true,
    folding = true,
    spellCheck = false,
    autoCloseBrackets = true,
    livePreview = false,
    vimMode = false,
    readableLineLength = false,
    textDirection = "auto",
    directionChordEnabled = true,
    aiConfig,
    reviewDoc,
    onReviewResolve,
    docSwapId,
    docKey = null,
    onOpenLink,
}: CodeEditorProps) {
    // Re-renders on a language switch; strings come from the module-level `tr`.
    const { locale } = useI18n();
    const containerRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);

    const [findOpen, setFindOpen] = useState(false);
    const [findMode, setFindMode] = useState<"find" | "replace">("find");
    // Each open request (incl. a repeat Ctrl+F) carries the selection to
    // search for. FIND-06/07.
    const [findRequest, setFindRequest] = useState<{ nonce: number; text?: string }>({ nonce: 0 });
    const requestFind = useCallback((mode: "find" | "replace") => {
        const v = viewRef.current;
        const sel = v?.state.selection.main;
        const text = v && sel && !sel.empty ? v.state.sliceDoc(sel.from, sel.to) : undefined;
        setFindMode(mode);
        setFindOpen(true);
        setFindRequest((r) => ({ nonce: r.nonce + 1, text: findSeedFromSelection(text) }));
    }, []);
    const requestFindRef = useRef(requestFind);
    requestFindRef.current = requestFind;
    const [slashState, setSlashState] = useState<{ from: number; pos: { x: number; y: number } } | null>(null);
    const [slashQuery, setSlashQuery] = useState("");
    const dismissedSlashFromRef = useRef<number | null>(null);
    const [aiBubble, setAIBubble] = useState<{ x: number; y: number; selStart: number; selEnd: number; text: string } | null>(null);
    const aiBubbleAnchor = useMemo(() => (aiBubble ? { x: aiBubble.x, y: aiBubble.y } : null), [aiBubble?.x, aiBubble?.y]);
    const [reviewActive, setReviewActive] = useState(false);
    // Floating table toolbar: set when the caret is inside a markdown table.
    const [tableUI, setTableUI] = useState<{ x: number; y: number; align: Align } | null>(null);
    const tableUIRef = useRef(tableUI);
    tableUIRef.current = tableUI;
    const tableUIAnchor = useMemo(() => (tableUI ? { x: tableUI.x, y: tableUI.y } : null), [tableUI?.x, tableUI?.y]);

    // Latest props read by the once-created CodeMirror extensions, kept in refs so
    // the view never has to be torn down and rebuilt on a callback/flag change.
    const onChangeRef = useRef(onChange); onChangeRef.current = onChange;
    const onCursorChangeRef = useRef(onCursorChange); onCursorChangeRef.current = onCursorChange;
    const onSelectionChangeRef = useRef(onSelectionChange); onSelectionChangeRef.current = onSelectionChange;
    const onScrollFractionRef = useRef(onScrollFraction); onScrollFractionRef.current = onScrollFraction;
    const onImagePasteRef = useRef(onImagePaste); onImagePasteRef.current = onImagePaste;
    const onErrorRef = useRef(onError); onErrorRef.current = onError;
    const onNoticeRef = useRef(onNotice); onNoticeRef.current = onNotice;
    const onReviewResolveRef = useRef(onReviewResolve); onReviewResolveRef.current = onReviewResolve;
    const onOpenLinkRef = useRef(onOpenLink); onOpenLinkRef.current = onOpenLink;
    const filePathRef = useRef(filePath); filePathRef.current = filePath;
    // One-shot latch for Ctrl+Shift+V ("paste as plain text"): the keydown sets
    // it, the very next paste event consumes it and skips HTML conversion
    // (PASTE-03).
    const forcePlainTextRef = useRef(false);
    // Sibling markdown files in the active folder, for `[[` autocomplete. Kept
    // as `{ path, name }` entries keyed by folder so switching tabs within the
    // same folder skips redundant `list_directory_files` IPC while still
    // excluding the currently active file.
    const wikiEntriesRef = useRef<Array<{ path: string; name: string }>>([]);
    const aiConfigRef = useRef(aiConfig); aiConfigRef.current = aiConfig;
    const typewriterRef = useRef(typewriterMode); typewriterRef.current = typewriterMode;
    const slashStateRef = useRef(slashState); slashStateRef.current = slashState;
    // The range the AI bubble will act on, MAPPED through every later edit.
    // It used to be the raw offsets captured when the bubble opened, so typing
    // while the model generated made Replace splice the wrong text. Null when
    // no bubble is open. AI-06.
    const aiRangeRef = useRef<{ from: number; to: number; text: string } | null>(null);
    // Where a paste that is still being prepared (an image being saved, HTML
    // being converted) has to go, mapped through later edits the same way. A
    // paste used to vanish without a word when the caret moved first. PASTE-05.
    const pendingPastesRef = useRef(new Set<{ from: number; to: number; docKey: string | null }>());

    // The last value WE emitted via onChange — lets the external-content sync
    // effect below skip the O(n) doc.toString() comparison on the common case
    // (the prop change is just our own keystroke echoing back through App state).
    const lastEmittedRef = useRef(content);
    // Live mirror of the `content` prop, read by the doc-swap effect without
    // making `content` one of its deps (it must fire ONLY on docSwapId).
    const contentPropRef = useRef(content);
    contentPropRef.current = content;

    // Per-document editor states, keyed by docKey (TABS-20). A tab switch
    // stores the outgoing EditorState (it carries the undo history, the
    // selection and every extension's state) plus its scroll offset, and
    // restores the incoming one when its text still matches. Before, every
    // switch replaced the text wholesale and wiped the history: the caret
    // jumped to the start of its line, the viewport jumped, and Ctrl+Z no
    // longer worked after looking at another tab.
    const stateCacheRef = useRef(new Map<string, CachedEditorState>());
    const docKeyRef = useRef(docKey);
    docKeyRef.current = docKey;
    const shownKeyRef = useRef(docKey);
    const appliedSwapRef = useRef(docSwapId);
    // Set when a swap restored a cached state; the tab-restore goto-line /
    // scroll-top that useFileSession fires for the same switch is then
    // skipped, or it would throw away the exact position just restored.
    const restoredFromCacheRef = useRef(false);
    // Live setting values for rebuilding extensions on a restored state.
    const liveSettingsRef = useRef({ wordWrap, folding, spellCheck, autoCloseBrackets, vimMode, textDirection, livePreview });
    liveSettingsRef.current = { wordWrap, folding, spellCheck, autoCloseBrackets, vimMode, textDirection, livePreview };
    const directionChordEnabledRef = useRef(directionChordEnabled);
    directionChordEnabledRef.current = directionChordEnabled;
    const dirChordRef = useRef(createDirectionChord());
    const buildEditingKeymapRef = useRef<() => Extension>(() => []);
    const buildFreshStateRef = useRef<(doc: string) => CMEditorState>(() => CMEditorState.create());
    const settingsVersionRef = useRef(0);
    const keymapVersionRef = useRef(0);
    const appliedCompsRef = useRef<AppliedCompSettings>({
        wordWrap,
        folding,
        spellCheck,
        autoCloseBrackets,
        livePreview,
        vimMode: false,
        textDirection,
        keymapVersion: 0,
    });

    // Reconfigurable extensions.
    const wrapCompRef = useRef(new Compartment());
    const foldCompRef = useRef(new Compartment());
    const spellCompRef = useRef(new Compartment());
    const closeBracketsCompRef = useRef(new Compartment());
    const livePreviewCompRef = useRef(new Compartment());
    // Vim modal editing (issue #119) — toggled live from Settings.
    const vimCompRef = useRef(new Compartment());
    // Text direction (auto per line / forced RTL / forced LTR). BIDI-01.
    const dirCompRef = useRef(new Compartment());
    // history() lives in a compartment so a document swap can reset undo state
    // (reconfigure to [] then back) without rebuilding the whole editor. TABS-03.
    const historyCompRef = useRef(new Compartment());
    // The editing keymap (bold/italic/find/…), rebuilt on rebinds. SHC-10.
    const keymapCompRef = useRef(new Compartment());
    // AI review (merge view) state.
    const mergeCompRef = useRef(new Compartment());
    const reviewingRef = useRef(false);
    const reviewOriginalRef = useRef("");
    const lastReviewRef = useRef<string | null>(null);
    // Whether the current review has ever reported at least one chunk. Guards
    // against a false "all resolved" completion: right after entering review the
    // merge field can momentarily report 0 chunks before it computes them.
    const reviewHadChunksRef = useRef(false);

    // `[[` autocomplete: when the caret is inside an open wikilink target, offer
    // the folder's other markdown files. Reads wikiNamesRef (refreshed below) so
    // the once-created editor always sees the current list. NAV-06.
    const wikiCompletionSource = useCallback((context: CompletionContext): CompletionResult | null => {
        const line = context.state.doc.lineAt(context.pos);
        const textBefore = line.text.slice(0, context.pos - line.from);
        const m = matchWikilinkPrefix(textBefore);
        if (!m) return null;
        const fp = filePathRef.current;
        const candidates = fp
            ? wikiEntriesRef.current.filter((e) => e.path !== fp).map((e) => e.name)
            : wikiEntriesRef.current.map((e) => e.name);
        const names = rankFileNames(candidates, m.query);
        if (names.length === 0) return null;
        const from = line.from + m.from;
        // closeBrackets usually inserts `]]` already; only add it if it's missing.
        const hasClose = context.state.doc.sliceString(context.pos, context.pos + 2) === "]]";
        const options: Completion[] = names.map((name) => ({
            label: name,
            type: "text",
            apply: (view: EditorView, _c: Completion, fromPos: number, toPos: number) => {
                const insert = hasClose ? name : `${name}]]`;
                view.dispatch({
                    changes: { from: fromPos, to: toPos, insert },
                    // Land the caret just past the closing `]]`.
                    selection: { anchor: fromPos + name.length + 2 },
                });
            },
        }));
        return { from, options, validFor: /^[^\]\n|]*$/ };
    }, []);

    // Derive the containing folder so switching tabs within the same folder
    // does not re-fetch `list_directory_files`.
    const wikiDir = useMemo(() => {
        if (!filePath) return null;
        const norm = filePath.replace(/\\/g, "/");
        const lastSlash = norm.lastIndexOf("/");
        return lastSlash > 0 ? filePath.slice(0, lastSlash) : null;
    }, [filePath]);

    // Refresh the sibling-file list for `[[` autocomplete when the folder
    // changes, and when the window regains focus (files may have been
    // added/removed elsewhere). The open file itself is filtered at lookup time.
    useEffect(() => {
        let cancelled = false;
        if (!wikiDir) { wikiEntriesRef.current = []; return; }
        const load = () => {
            invoke<{ name: string; path: string }[]>("list_directory_files", { directory: wikiDir })
                .then((entries) => {
                    if (cancelled) return;
                    wikiEntriesRef.current = entries
                        .map((e) => ({ path: e.path, name: toWikiName(e.name) }))
                        .filter((e) => Boolean(e.name));
                })
                .catch(() => { if (!cancelled) wikiEntriesRef.current = []; });
        };
        load();
        window.addEventListener("focus", load);
        return () => { cancelled = true; window.removeEventListener("focus", load); };
    }, [wikiDir]);

    const openAIBubble = useCallback(() => {
        const view = viewRef.current;
        if (!view) return;
        if (!aiConfigRef.current?.endpoint) {
            onNoticeRef.current?.(tr("editor.aiNotSetUp"));
            return;
        }
        const sel = view.state.selection.main;
        if (sel.from === sel.to) {
            // Every remaining AI action needs a selection; opening the bubble with
            // an empty selection would show no action buttons at all.
            onNoticeRef.current?.(tr("editor.aiNeedsSelection"));
            return;
        }
        const coords = view.coordsAtPos(sel.head);
        const rect = view.scrollDOM.getBoundingClientRect();
        const x = coords ? coords.left : rect.left + 28;
        const y = (coords ? coords.bottom : rect.top + 24) + 6;
        aiRangeRef.current = { from: sel.from, to: sel.to, text: view.state.doc.sliceString(sel.from, sel.to) };
        setAIBubble({ x, y, selStart: sel.from, selEnd: sel.to, text: view.state.doc.sliceString(sel.from, sel.to) });
    }, []);

    // === One-time CodeMirror setup ===
    useEffect(() => {
        if (!containerRef.current) return;

        const wrapComp = wrapCompRef.current;
        const foldComp = foldCompRef.current;
        const spellComp = spellCompRef.current;
        const closeBracketsComp = closeBracketsCompRef.current;
        const livePreviewComp = livePreviewCompRef.current;
        const vimComp = vimCompRef.current;
        const dirComp = dirCompRef.current;
        const mergeComp = mergeCompRef.current;
        const historyComp = historyCompRef.current;
        const keymapComp = keymapCompRef.current;

        // Built from the (user-overridable) binding config and kept in a
        // compartment, so a rebind in Settings → Shortcuts applies to the
        // open editor immediately. SHC-10 / SHC-12 (omit disabled bindings).
        const buildEditingKeymap = () => {
            const bindings: KeyBinding[] = [
                {
                    key: "Tab",
                    run: (v) => runAction(v, (st) => handleTab(st, false, { inCodeBlock: isInSyntaxNode(v, v.state.selection.main.head, CODE_BLOCK_NODES) })),
                    shift: (v) => runAction(v, (st) => handleTab(st, true, { inCodeBlock: isInSyntaxNode(v, v.state.selection.main.head, CODE_BLOCK_NODES) })),
                },
                {
                    key: "Enter",
                    run: (v) => {
                        if (v.state.selection.ranges.length > 1) return false;
                        const sel = v.state.selection.main;
                        if (!sel.empty) return false;
                        const line = v.state.doc.lineAt(sel.from);
                        const beforeCaret = line.text.slice(0, sel.from - line.from);
                        if (!ENTER_SPECIAL_LINE_RE.test(beforeCaret)) return false;
                        return runAction(v, (st) => handleEnter(st, { inCodeBlock: isInSyntaxNode(v, sel.head, CODE_BLOCK_NODES) }));
                    },
                },
                { key: toCmKey("bold"), run: (v) => wrapEachRange(v, "**") || (applyResultToView(v, wrapSelection(toEdState(v), "**", "**", "bold")), true) },
                { key: toCmKey("italic"), run: (v) => wrapEachRange(v, "*") || (applyResultToView(v, wrapSelection(toEdState(v), "*", "*", "italic")), true) },
                { key: toCmKey("strikethrough"), run: (v) => wrapEachRange(v, "~~") || (applyResultToView(v, wrapSelection(toEdState(v), "~~", "~~", "text")), true) },
                { key: toCmKey("inlineCode"), run: (v) => wrapEachRange(v, "`") || (applyResultToView(v, wrapSelection(toEdState(v), "`", "`", "code")), true) },
                // Ctrl+D: add the next occurrence of the selection/word as another
                // cursor (VS Code). @codemirror/search was bundled but unused.
                { key: toCmKey("selectNextOccurrence"), run: selectNextOccurrence, preventDefault: true },
                { key: toCmKey("link"), run: (v) => { applyResultToView(v, insertLink(toEdState(v))); return true; } },
                // Ctrl/Cmd+Enter ticks the task on the caret line(s). TASK-01.
                { key: toCmKey("toggleTask"), run: (v) => runAction(v, toggleTask) },
                { key: toCmKey("blockquote"), run: (v) => runAction(v, (st) => toggleLinePrefix(st, "> ")) },
                { key: toCmKey("find"), run: () => { requestFindRef.current("find"); return true; } },
                { key: toCmKey("replace"), run: () => { requestFindRef.current("replace"); return true; } },
                // NB: the AI shortcut (Alt+J / ⌘J) is handled at the App window level
                // so it fires regardless of editor focus — see App.tsx. The editor
                // opens the bubble via the paperling:ai-assist event listener below.
            ];
            return Prec.highest(keymap.of(bindings.filter((entry) => Boolean(entry.key))));
        };

        buildEditingKeymapRef.current = buildEditingKeymap;

        const updateListener = EditorView.updateListener.of((update: ViewUpdate) => {
            if (update.docChanged) {
                for (const paste of pendingPastesRef.current) {
                    // Typing in another tab says nothing about this one's text.
                    if (paste.docKey !== shownKeyRef.current) continue;
                    const from = update.changes.mapPos(paste.from, 1);
                    const to = update.changes.mapPos(paste.to, -1);
                    // Typed over the text the paste was to replace: it is gone, and the
                    // new words stay. The paste goes after them.
                    let typedOver = false;
                    update.changes.iterChanges((a, b) => { typedOver ||= paste.to > paste.from && a <= paste.from && b >= paste.to; });
                    if (typedOver) paste.from = paste.to = update.changes.mapPos(paste.to, 1);
                    else { paste.from = from; paste.to = Math.max(from, to); }
                }
            }
            if (reviewingRef.current) {
                // During an AI review the editor shows the full PROPOSED text, but
                // the preview should show "original + the changes accepted so far".
                // @codemirror/merge's acceptChunk folds an accepted change into its
                // original document (rejectChunk reverts the editor doc instead), so
                // getOriginalDoc() IS exactly that running result — sync it to the
                // preview so accepting/rejecting a single change updates it live.
                let accepted: string | null = null;
                try { accepted = mergeModCache ? mergeModCache.getOriginalDoc(update.state).toString() : null; } catch { /* merge field not ready */ }
                if (accepted !== null && accepted !== lastEmittedRef.current) {
                    lastEmittedRef.current = accepted;
                    onChangeRef.current?.(accepted);
                }
                let chunkCount = -1;
                try { chunkCount = mergeModCache ? (mergeModCache.getChunks(update.state)?.chunks.length ?? -1) : -1; } catch { /* merge field not ready */ }
                if (chunkCount > 0) reviewHadChunksRef.current = true;
                if (reviewHadChunksRef.current && chunkCount === 0) {
                    requestAnimationFrame(() => {
                        const v = viewRef.current;
                        if (!v || !reviewingRef.current || !mergeModCache) return;
                        let stillZero = false;
                        try { stillZero = (mergeModCache.getChunks(v.state)?.chunks.length ?? -1) === 0; } catch { /* ignore */ }
                        if (stillZero) finishReview(v.state.doc.toString());
                    });
                }
            } else if (update.docChanged) {
                const range = aiRangeRef.current;
                if (range) {
                    aiRangeRef.current = {
                        ...range,
                        from: update.changes.mapPos(range.from, 1),
                        to: Math.max(update.changes.mapPos(range.from, 1), update.changes.mapPos(range.to, -1)),
                    };
                }
                const value = update.state.doc.toString();
                lastEmittedRef.current = value;
                onChangeRef.current?.(value);
            }
            if (update.selectionSet || update.docChanged) {
                const head = update.state.selection.main.head;
                const line = update.state.doc.lineAt(head);
                onCursorChangeRef.current?.(line.number, head - line.from + 1);
                const sel = update.state.selection.main;
                onSelectionChangeRef.current?.(sel.from, sel.to);
                // Opening the menu is a TYPING affordance: a pure caret move
                // must never open it, or clicking after an existing "/table"
                // in prose armed Enter to rewrite the sentence. SLASH-02.
                detectSlash(update.view, update.docChanged && update.transactions.some((tr) => tr.isUserEvent("input.type")));
                detectTable(update.view);
                // Typewriter mode: recenter only while TYPING (docChanged), not on
                // mouse clicks / arrow navigation — clicking shouldn't yank the
                // viewport around.
                if (typewriterRef.current && update.docChanged) {
                    const pos = head;
                    requestAnimationFrame(() => {
                        const v = viewRef.current;
                        if (v) v.dispatch({ effects: EditorView.scrollIntoView(Math.min(pos, v.state.doc.length), { y: "center" }) });
                    });
                }
            }
        });

        // the modifier is held, links show a pointer cursor as the hint.
        const modHeld = (e: MouseEvent) => (isMac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey;
        const linkUnder = (view: EditorView, e: MouseEvent) => {
            const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
            if (pos == null) return null;
            const line = view.state.doc.lineAt(pos);
            return linkAt(line.text, pos - line.from);
        };
        // Ctrl+Right Shift / Ctrl+Left Shift switch the reading order, the
        // Win32 edit-control convention RTL writers expect (issue #216).
        // Scoped to the focused editor, like Notepad, and to Windows/Linux:
        // macOS has no such convention. BIDI-02 / BIDI-04 (#293).
        const dirChord = dirChordRef.current;
        const onDirectionChord = (next: "rtl" | "auto") => {
            if (next === liveSettingsRef.current.textDirection) return;
            setTextDirection(next);
            window.dispatchEvent(new CustomEvent("paperling:text-direction-change", { detail: { direction: next } }));
            onNoticeRef.current?.(next === "rtl"
                ? tr("toast.directionChordRtl")
                : tr("toast.directionChordAuto"));
        };
        let mouseMoveRaf = 0;
        let lastMouseEvent: MouseEvent | null = null;
        const pasteHandler = EditorView.domEventHandlers({
            paste: (event, view) => handlePaste(event, view),
            keydown: (event) => {
                if (!isMac && !IS_MOBILE && directionChordEnabledRef.current) dirChord.keydown(event);
                return false;
            },
            keyup: (event) => {
                if (isMac || IS_MOBILE || !directionChordEnabledRef.current) return false;
                const next = dirChord.keyup(event);
                if (next) onDirectionChord(next);
                return false;
            },
            blur: () => {
                dirChord.reset();
                return false;
            },
            mousedown: (event, view) => {
                if (event.button !== 0 || !modHeld(event) || !onOpenLinkRef.current) return false;
                const link = linkUnder(view, event);
                if (!link) return false;
                event.preventDefault();
                onOpenLinkRef.current(link);
                return true;
            },
            mousemove: (event, view) => {
                if (!modHeld(event) || !onOpenLinkRef.current) {
                    if (mouseMoveRaf) {
                        cancelAnimationFrame(mouseMoveRaf);
                        mouseMoveRaf = 0;
                    }
                    lastMouseEvent = null;
                    if (view.contentDOM.style.cursor !== "") view.contentDOM.style.cursor = "";
                    return false;
                }
                lastMouseEvent = event;
                if (!mouseMoveRaf) {
                    mouseMoveRaf = requestAnimationFrame(() => {
                        mouseMoveRaf = 0;
                        const ev = lastMouseEvent;
                        lastMouseEvent = null;
                        if (!ev || viewRef.current !== view) return;
                        const pointer = modHeld(ev) && !!onOpenLinkRef.current && !!linkUnder(view, ev);
                        const want = pointer ? "pointer" : "";
                        if (view.contentDOM.style.cursor !== want) view.contentDOM.style.cursor = want;
                    });
                }
                return false;
            },
        });

        // Arm the paste-as-plain-text latch (PASTE-03), scoped to the editor DOM.
        const editorHost = containerRef.current;
        const onPasteShortcutKeydown = (e: KeyboardEvent) => {
            const mod = isMac ? e.metaKey : e.ctrlKey;
            const modOk = mod && e.shiftKey && (isMac ? !e.ctrlKey : !e.altKey);
            if (modOk && (e.key === "v" || e.key === "V")) {
                forcePlainTextRef.current = true;
            }
        };
        editorHost.addEventListener("keydown", onPasteShortcutKeydown, true);

        const baseExtensions: Extension[] = [
            lineNumbers(),
            highlightActiveLineGutter(),
            // Not CodeMirror's highlightActiveLine: ours yields while a
            // selection is up, so the line tint can't hide it (#146).
            highlightCaretLine,
            drawSelection(),
            dropCursor(),
            wrapSelectionOnType,
            // Multiple cursors (Ctrl+D, Ctrl/Cmd+click). Without this
            // facet CodeMirror silently keeps only the main range.
            CMEditorState.allowMultipleSelections.of(true),
            autocompletion({ override: [wikiCompletionSource, emojiCompletionSource], icons: false, aboveCursor: false }),
            markdown(),
            syntaxHighlighting(markdownHighlight),
            findHighlightField,
            // Other occurrences of the selected word get a subtle
            // highlight, as in every code editor.
            highlightSelectionMatches({ minSelectionLength: 2 }),
            editorTheme,
            keymap.of([...editorDefaultKeymap, ...historyKeymap]),
            foldKeys,
            updateListener,
            pasteHandler,
            // A function, so the name follows the interface language. A11Y-04.
            EditorView.contentAttributes.of(() => ({ "aria-label": tr("editor.ariaLabel") })),
            EditorView.theme({ "&": { outline: "none" } }),
        ];

        const buildFreshState = (doc: string): CMEditorState => {
            const live = liveSettingsRef.current;
            return CMEditorState.create({
                doc,
                extensions: [
                    ...baseExtensions,
                    historyComp.of(history()),
                    closeBracketsComp.of(closeBracketsExt(live.autoCloseBrackets)),
                    wrapComp.of(live.wordWrap ? EditorView.lineWrapping : []),
                    foldComp.of(foldUI(live.folding)),
                    spellComp.of(EditorView.contentAttributes.of(spellAttrs(live.spellCheck))),
                    livePreviewComp.of(livePreviewExtension(live.livePreview)),
                    vimComp.of(live.vimMode && vimModCache ? vimExtension(vimModCache) : []),
                    dirComp.of(textDirectionExtension(live.textDirection)),
                    mergeComp.of([]),
                    keymapComp.of(buildEditingKeymap()),
                ],
            });
        };
        buildFreshStateRef.current = buildFreshState;

        const view = new EditorView({
            parent: containerRef.current,
            state: buildFreshState(content),
        });
        viewRef.current = view;
        appliedCompsRef.current = {
            wordWrap,
            folding,
            spellCheck,
            autoCloseBrackets,
            livePreview,
            vimMode: Boolean(vimMode && vimModCache),
            textDirection,
            keymapVersion: keymapVersionRef.current,
        };
        lastEmittedRef.current = content;
        view.focus();

        const onBindingsChanged = () => {
            keymapVersionRef.current += 1;
            appliedCompsRef.current.keymapVersion = keymapVersionRef.current;
            settingsVersionRef.current += 1;
            view.dispatch({ effects: keymapComp.reconfigure(buildEditingKeymap()) });
        };
        window.addEventListener("paperling:keybindings-changed", onBindingsChanged);

        let tableScrollRaf = 0;
        const onScrollHideTable = () => {
            if (tableUIRef.current === null || tableScrollRaf) return;
            tableScrollRaf = requestAnimationFrame(() => {
                tableScrollRaf = 0;
                if (tableUIRef.current === null || viewRef.current !== view) return;
                detectTable(view);
            });
        };
        view.scrollDOM.addEventListener("scroll", onScrollHideTable, { passive: true });

        return () => {
            if (mouseMoveRaf) cancelAnimationFrame(mouseMoveRaf);
            if (tableScrollRaf) cancelAnimationFrame(tableScrollRaf);
            editorHost.removeEventListener("keydown", onPasteShortcutKeydown, true);
            window.removeEventListener("paperling:keybindings-changed", onBindingsChanged);
            view.scrollDOM.removeEventListener("scroll", onScrollHideTable);
            view.destroy();
            viewRef.current = null;
        };
        // Created once; prop changes flow in via the effects + refs below.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // An empty transaction makes the view read its translated name again.
    const namedInRef = useRef(locale);
    useEffect(() => {
        if (namedInRef.current === locale) return;
        namedInRef.current = locale;
        viewRef.current?.dispatch({});
    }, [locale]);

    // Helper used by the editing keymap: run a (tested) editorActions function and
    // apply its result, or fall through to CodeMirror's default if it returns null.
    function runAction(view: EditorView, fn: (st: EditorState) => EditorResult | null): boolean {
        // The (single-range) helpers would collapse a multi-cursor selection
        // to its main range; with several cursors, let CodeMirror's own
        // Enter / indent commands handle every range instead.
        if (view.state.selection.ranges.length > 1) return false;
        const r = fn(toEdState(view));
        if (!r) return false;
        applyResultToView(view, r);
        return true;
    }

    // Slash-command lifecycle, mirroring the previous textarea behaviour but
    // reading only the current line (no full-doc scans).
    function detectSlash(view: EditorView, typed: boolean) {
        const head = view.state.selection.main.head;
        const doc = view.state.doc;
        const cur = slashStateRef.current;
        if (cur) {
            if (head < cur.from + 1 || isInSyntaxNode(view, head, CODE_OR_INLINE_NODES)) {
                setSlashState(null);
                setSlashQuery("");
                return;
            }
            const between = doc.sliceString(cur.from + 1, head);
            if (between.includes("\n") || between.includes(" ")) {
                dismissedSlashFromRef.current = null;
                setSlashState(null);
                setSlashQuery("");
                return;
            }
            setSlashQuery(between);
            return;
        }
        // Everything below OPENS the menu — only for text the user just typed.
        if (!typed) {
            if (dismissedSlashFromRef.current !== null) {
                const line = doc.lineAt(head);
                const between = head >= dismissedSlashFromRef.current ? doc.sliceString(dismissedSlashFromRef.current, head) : "\n";
                if (between.includes("\n") || between.includes(" ") || head < line.from || head <= dismissedSlashFromRef.current) {
                    dismissedSlashFromRef.current = null;
                }
            }
            return;
        }
        if (isInSyntaxNode(view, head, CODE_OR_INLINE_NODES)) return;
        if (head > 0 && doc.sliceString(head - 1, head) === "/") {
            dismissedSlashFromRef.current = null;
            const line = doc.lineAt(head);
            const lineHead = doc.sliceString(line.from, head - 1);
            if (lineHead === "" || /^\s*$/.test(lineHead) || /\s$/.test(lineHead)) {
                const coords = view.coordsAtPos(head - 1);
                if (coords) {
                    setSlashState({ from: head - 1, pos: { x: coords.left, y: coords.bottom + 4 } });
                    setSlashQuery("");
                }
            }
            return;
        }
        // Self-healing open: SLASH-01. Skip if the user explicitly dismissed this token.
        {
            const line = doc.lineAt(head);
            const upToCaret = doc.sliceString(line.from, head);
            const slashIdx = upToCaret.lastIndexOf("/");
            if (slashIdx >= 0) {
                const slashPos = line.from + slashIdx;
                if (dismissedSlashFromRef.current === slashPos) return;
                const before = upToCaret.slice(0, slashIdx);
                const query = upToCaret.slice(slashIdx + 1);
                if (
                    query.length > 0 &&
                    query.length <= 48 &&
                    !query.includes(" ") &&
                    (before === "" || /\s$/.test(before))
                ) {
                    const coords = view.coordsAtPos(slashPos);
                    if (coords) {
                        setSlashState({ from: slashPos, pos: { x: coords.left, y: coords.bottom + 4 } });
                        setSlashQuery(query);
                    }
                }
            }
        }
    }

    function updateTableUI(next: { x: number; y: number; align: Align } | null) {
        setTableUI((prev) => {
            if (prev === next) return prev;
            if (prev && next && prev.x === next.x && prev.y === next.y && prev.align === next.align) return prev;
            return next;
        });
    }

    function detectTable(view: EditorView) {
        if (reviewingRef.current) { updateTableUI(null); return; }
        const head = view.state.selection.main.head;
        if (isInSyntaxNode(view, head, CODE_BLOCK_NODES)) { updateTableUI(null); return; }
        const doc = view.state.doc;
        const curLine = doc.lineAt(head);
        if (!curLine.text.includes("|")) { updateTableUI(null); return; }

        // Fast-path table detection: walk up to the first contiguous pipe line
        // (capped at 500 rows), validate the separator row, and parse ONLY the
        // separator row for column alignment (O(columns) instead of parsing
        // every row via findTableAt).
        const CAP = 500;
        let first = curLine.number;
        while (first > 1 && curLine.number - first < CAP && doc.line(first - 1).text.includes("|")) first--;
        if (first === curLine.number && (first >= doc.lines || !doc.line(first + 1).text.includes("|"))) {
            updateTableUI(null);
            return;
        }
        const sepText = doc.line(first + 1).text;
        if (!TABLE_SEPARATOR_RE.test(sepText) || !sepText.includes("-")) {
            updateTableUI(null);
            return;
        }

        const coords = view.coordsAtPos(doc.line(first).from);
        const scrollRect = view.scrollDOM.getBoundingClientRect();
        if (!coords || coords.bottom < scrollRect.top || coords.top > scrollRect.bottom) {
            updateTableUI(null);
            return;
        }

        // Column index = number of unescaped pipes before the caret, minus leading pipe.
        const curText = curLine.text;
        const localPos = head - curLine.from;
        let pipes = 0;
        for (let i = 0; i < curText.length && i < localPos; i++) {
            if (curText[i] === "|" && curText[i - 1] !== "\\") pipes++;
        }
        let sep = sepText.trim();
        if (sep.startsWith("|")) sep = sep.slice(1);
        if (sep.endsWith("|")) sep = sep.slice(0, -1);
        const sepCells = sep.split(/(?<!\\)\|/);
        const colIdx = Math.max(0, pipes - 1);
        const sepCell = colIdx < sepCells.length ? sepCells[colIdx].trim() : "";
        const left = sepCell.startsWith(":");
        const right = sepCell.endsWith(":");
        const align: Align = left && right ? "center" : right ? "right" : left ? "left" : "none";

        updateTableUI({ x: coords.left, y: coords.top, align });
    }

    /** Claims the selection for a paste whose text comes later. */
    function beginPaste(view: EditorView) {
        const { from, to } = view.state.selection.main;
        const range = { from, to, docKey: shownKeyRef.current };
        pendingPastesRef.current.add(range);
        return {
            insert(text: string) {
                const now = view.state.selection.main;
                // The caret follows the paste only if it is still waiting there.
                const waiting = now.from === range.from && now.to === range.to;
                view.dispatch({
                    changes: { from: range.from, to: range.to, insert: text },
                    ...(waiting ? { selection: { anchor: range.from + text.length } } : {}),
                });
            },
            end: () => { pendingPastesRef.current.delete(range); },
        };
    }

    function handlePaste(event: ClipboardEvent, view: EditorView): boolean {
        const forcePlain = forcePlainTextRef.current;
        forcePlainTextRef.current = false;

        const imageFile = getImageFromClipboard(event);
        if (imageFile) {
            event.preventDefault();
            if (!filePathRef.current) { onErrorRef.current?.(tr("editor.saveBeforeImage")); return true; }
            const targetPath = filePathRef.current;
            const originDocKey = docKeyRef.current;
            const paste = beginPaste(view);
            (async () => {
                try {
                    const imagePath = await saveImageToFile(imageFile, targetPath);
                    if (viewRef.current !== view || docKeyRef.current !== originDocKey) return;
                    paste.insert(createMarkdownImage(imagePath, `image-${Date.now()}`));
                    onImagePasteRef.current?.();
                } catch (error) {
                    const msg = typeof error === "string" ? error : (error as { message?: string })?.message;
                    onErrorRef.current?.(msg || tr("editor.imageSaveFailed"));
                } finally {
                    paste.end();
                }
            })();
            return true;
        }
        if (forcePlain) return false;
        const cd = event.clipboardData;
        if (!cd) return false;
        const html = cd.getData("text/html");
        const text = cd.getData("text/plain");
        const sel = view.state.selection.main;
        const pos = sel.from;
        const skipSmart = isInSyntaxNode(view, pos, CODE_OR_INLINE_NODES) || isInFrontmatterRange(view.state.doc, pos);

        if (!skipSmart) {
            const trimmed = text.trim();
            if (PASTE_URL_RE.test(trimmed)) {
                const selected = sel.empty ? "" : view.state.sliceDoc(sel.from, sel.to);
                const mini: EditorState = { text: selected, selStart: 0, selEnd: selected.length };
                const res = sel.empty ? pasteUrlAutolink(mini, text) : pasteUrlOnSelection(mini, text);
                if (res) {
                    event.preventDefault();
                    view.dispatch({
                        changes: { from: sel.from, to: sel.to, insert: res.text },
                        selection: { anchor: sel.from + res.selStart, head: sel.from + res.selEnd },
                        scrollIntoView: true,
                    });
                    return true;
                }
            }
            // TSV→table runs BEFORE HTML for Excel/Sheets clipboards. PASTE-02.
            if (text.includes("\t")) {
                const prevChar = sel.from > 0 ? view.state.doc.sliceString(sel.from - 1, sel.from) : "";
                const mini: EditorState = { text: prevChar, selStart: prevChar.length, selEnd: prevChar.length };
                const tsv = pasteTsvAsTable(mini, text);
                if (tsv) {
                    const inserted = tsv.text.slice(prevChar.length);
                    event.preventDefault();
                    view.dispatch({
                        changes: { from: sel.from, to: sel.to, insert: inserted },
                        selection: { anchor: sel.from + inserted.length },
                        scrollIntoView: true,
                    });
                    return true;
                }
            }
        }
        if (!skipSmart && html && /<\w+/.test(html)) {
            event.preventDefault();
            const originDocKey = docKeyRef.current;
            const paste = beginPaste(view);
            (async () => {
                let insert = text;
                try { const md = (await htmlToMarkdown(html)).trim(); if (md) insert = md; } catch {/* fall back to plain text */ }
                if (viewRef.current === view && docKeyRef.current === originDocKey) paste.insert(insert);
                paste.end();
            })();
            return true;
        }
        return false; // let CodeMirror insert plain text
    }

    // Sync external content changes (file open, AI replace via App, preview
    // task-checkbox toggles, frontmatter edits) into the editor — skipping our
    // own keystroke echoes cheaply. Dispatch a minimal diff, NOT a whole-doc
    // replace: replacing the entire document maps CodeMirror's scroll anchor
    // to position 0, which yanked the editor (and, through split-mode scroll
    // sync, the preview) to the top every time a checkbox was clicked in the
    // preview (#111).
    // useLayoutEffect: run in the same task as the commit. As a passive effect it
    // could run after the next keystroke (Android delivers typing outside React's
    // urgent lane), take the older text for an outside change and delete the
    // letter just typed. TYPE-01.
    useLayoutEffect(() => {
        if (content === lastEmittedRef.current) return;
        // A document swap is being committed in this same render: the swap
        // effect below owns it. Diffing the new file into the OLD state here
        // would record the swap in the outgoing tab's history and poison its
        // cached state. TABS-20.
        if (docSwapId !== appliedSwapRef.current) return;
        const view = viewRef.current;
        if (!view) return;
        const old = view.state.doc.toString();
        if (content !== old) {
            view.dispatch({ changes: minimalDiff(old, content) });
        }
        lastEmittedRef.current = content;
    }, [content]);

    // Reset undo history whenever App swaps the whole document for a different
    // file (tab switch, file open, new file). Without this, Ctrl+Z would undo
    // the swap itself and restore the PREVIOUS file's text into the current tab —
    // which autosave could then write to the wrong path. In-document edits
    // (checkbox toggles, AI, frontmatter) don't bump docSwapId, so they stay
    // undoable. Robust to effect order: if the content-sync effect above ran
    // first it recorded the swap in the OLD history, which we then discard; if it
    // hasn't run yet, `content` already equals the new doc so we set it here.
    // TABS-03.
    // useLayoutEffect: the swap lands in the same paint as the new tab, so
    // the previous note never flashes in the editor for a frame. SWITCH-01.
    useLayoutEffect(() => {
        const view = viewRef.current;
        if (!view) return;
        if (appliedSwapRef.current === docSwapId) return;
        appliedSwapRef.current = docSwapId;
        const doc = contentPropRef.current;
        const cache = stateCacheRef.current;
        const outgoingKey = shownKeyRef.current;
        const incomingKey = docKeyRef.current;
        shownKeyRef.current = incomingKey;
        restoredFromCacheRef.current = false;

        if (outgoingKey && outgoingKey === incomingKey && !reviewingRef.current) {
            // Same document reloaded (external change, "Load from disk"):
            // apply the difference as an edit so the caret, the viewport and
            // the undo history survive; Ctrl+Z can even bring back what was
            // there before the reload, like VS Code. TABS-20.
            const old = view.state.doc.toString();
            if (doc !== old) view.dispatch({ changes: minimalDiff(old, doc) });
            lastEmittedRef.current = doc;
        } else {
            // Park the outgoing document's state (never mid-review: that state
            // carries the merge view of a proposal that is being discarded).
            if (outgoingKey && !reviewingRef.current) {
                cache.delete(outgoingKey);
                // scrollSnapshot() anchors the viewport to a document
                // position, not a pixel offset: setState rebuilds the height
                // map from estimates, so a raw scrollTop restored to the
                // wrong place on long documents.
                const outgoingText =
                    view.state.doc.length === lastEmittedRef.current.length
                        ? lastEmittedRef.current
                        : view.state.doc.toString();
                cache.set(outgoingKey, {
                    state: view.state,
                    scroll: view.scrollSnapshot(),
                    text: outgoingText,
                    settingsVersion: settingsVersionRef.current,
                    settings: { ...appliedCompsRef.current },
                });
                // Bounded: closed tabs are never looked up again.
                while (cache.size > 40) cache.delete(cache.keys().next().value as string);
            }
            const live = liveSettingsRef.current;
            const wantVim = Boolean(live.vimMode && vimModCache);
            const curKeymapVersion = keymapVersionRef.current;
            const cached = incomingKey ? cache.get(incomingKey) : undefined;
            if (cached && cached.text === doc) {
                view.setState(cached.state);
                // Only reconfigure compartments whose settings actually changed
                // since this tab was parked (avoids rebuilding 9 compartments on
                // every normal tab switch).
                const effects: StateEffect<unknown>[] = [cached.scroll];
                const prev = cached.settings;
                const settingsChanged =
                    cached.settingsVersion !== settingsVersionRef.current ||
                    prev.wordWrap !== live.wordWrap ||
                    prev.folding !== live.folding ||
                    prev.spellCheck !== live.spellCheck ||
                    prev.autoCloseBrackets !== live.autoCloseBrackets ||
                    prev.livePreview !== live.livePreview ||
                    prev.vimMode !== wantVim ||
                    prev.textDirection !== live.textDirection ||
                    prev.keymapVersion !== curKeymapVersion;
                if (settingsChanged) {
                    if (prev.wordWrap !== live.wordWrap) effects.push(wrapCompRef.current.reconfigure(live.wordWrap ? EditorView.lineWrapping : []));
                    if (prev.folding !== live.folding) effects.push(foldCompRef.current.reconfigure(foldUI(live.folding)));
                    if (prev.spellCheck !== live.spellCheck) effects.push(spellCompRef.current.reconfigure(EditorView.contentAttributes.of(spellAttrs(live.spellCheck))));
                    if (prev.autoCloseBrackets !== live.autoCloseBrackets) effects.push(closeBracketsCompRef.current.reconfigure(closeBracketsExt(live.autoCloseBrackets)));
                    if (prev.livePreview !== live.livePreview) effects.push(livePreviewCompRef.current.reconfigure(livePreviewExtension(live.livePreview)));
                    if (prev.vimMode !== wantVim) effects.push(vimCompRef.current.reconfigure(wantVim && vimModCache ? vimExtension(vimModCache) : []));
                    if (prev.textDirection !== live.textDirection) effects.push(dirCompRef.current.reconfigure(textDirectionExtension(live.textDirection)));
                    if (prev.keymapVersion !== curKeymapVersion) effects.push(keymapCompRef.current.reconfigure(buildEditingKeymapRef.current()));
                }
                if (hasFindHighlights(cached.state)) {
                    effects.push(setFindMatches.of({ ranges: [], activeIndex: -1 }));
                }
                view.dispatch({ effects });
                clearRemovedHighlight();
                appliedCompsRef.current = {
                    wordWrap: live.wordWrap,
                    folding: live.folding,
                    spellCheck: live.spellCheck,
                    autoCloseBrackets: live.autoCloseBrackets,
                    livePreview: live.livePreview,
                    vimMode: wantVim,
                    textDirection: live.textDirection,
                    keymapVersion: curKeymapVersion,
                };
                if (live.vimMode && !vimModCache) {
                    void loadVimMod().then((m) => {
                        if (viewRef.current === view && liveSettingsRef.current.vimMode) {
                            appliedCompsRef.current.vimMode = true;
                            settingsVersionRef.current += 1;
                            view.dispatch({ effects: vimCompRef.current.reconfigure(vimExtension(m)) });
                        }
                    });
                }
                restoredFromCacheRef.current = true;
                const sel = view.state.selection.main;
                const line = view.state.doc.lineAt(sel.head);
                onCursorChangeRef.current?.(line.number, sel.head - line.from + 1);
                onSelectionChangeRef.current?.(sel.from, sel.to);
                updateTableUI(null); // it belongs to the note that just left
            } else {
                // Single atomic state swap: starts with clean undo history and
                // current live settings, without 3 dispatches or spurious onChange.
                lastEmittedRef.current = doc;
                view.setState(buildFreshStateRef.current(doc));
                clearRemovedHighlight();
                appliedCompsRef.current = {
                    wordWrap: live.wordWrap,
                    folding: live.folding,
                    spellCheck: live.spellCheck,
                    autoCloseBrackets: live.autoCloseBrackets,
                    livePreview: live.livePreview,
                    vimMode: wantVim,
                    textDirection: live.textDirection,
                    keymapVersion: curKeymapVersion,
                };
                if (live.vimMode && !vimModCache) {
                    void loadVimMod().then((m) => {
                        if (viewRef.current === view && liveSettingsRef.current.vimMode) {
                            appliedCompsRef.current.vimMode = true;
                            settingsVersionRef.current += 1;
                            view.dispatch({ effects: vimCompRef.current.reconfigure(vimExtension(m)) });
                        }
                    });
                }
                onCursorChangeRef.current?.(1, 1);
                onSelectionChangeRef.current?.(0, 0);
                updateTableUI(null);
            }
            lastEmittedRef.current = doc;
        }
        // Anything anchored to the previous document is now meaningless: an
        // open AI bubble would write its result into THIS file at the old
        // file's offsets (AI-06), and a slash menu would replace text here.
        aiRangeRef.current = null;
        setAIBubble(null);
        setSlashState(null);
        setSlashQuery("");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [docSwapId]);

    // Reconfigure compartments only when a setting actually changed since mount/restore.
    useEffect(() => {
        if (appliedCompsRef.current.wordWrap === wordWrap) return;
        appliedCompsRef.current.wordWrap = wordWrap;
        settingsVersionRef.current += 1;
        viewRef.current?.dispatch({ effects: wrapCompRef.current.reconfigure(wordWrap ? EditorView.lineWrapping : []) });
    }, [wordWrap]);
    useEffect(() => {
        if (appliedCompsRef.current.folding === folding) return;
        appliedCompsRef.current.folding = folding;
        settingsVersionRef.current += 1;
        viewRef.current?.dispatch({ effects: foldCompRef.current.reconfigure(foldUI(folding)) });
    }, [folding]);
    useEffect(() => {
        const onCommand = (event: Event) => {
            const view = viewRef.current;
            const id = (event as CustomEvent<{ id: TextCommandId | FoldCommandId }>).detail?.id;
            if (!view || !id) return;
            event.preventDefault();
            if (id === "foldAll") { foldAll(view); view.focus(); return; }
            if (id === "unfoldAll") { unfoldAll(view); view.focus(); return; }
            if (reviewingRef.current) return;
            const spec = textCommandSpec(view.state, id, new Date());
            if (spec) view.dispatch(spec);
            else onNoticeRef.current?.(textCommandHint(id));
            view.focus();
        };
        window.addEventListener(EDITOR_COMMAND_EVENT, onCommand);
        return () => window.removeEventListener(EDITOR_COMMAND_EVENT, onCommand);
    }, []);
    useEffect(() => {
        if (appliedCompsRef.current.spellCheck === spellCheck) return;
        appliedCompsRef.current.spellCheck = spellCheck;
        settingsVersionRef.current += 1;
        viewRef.current?.dispatch({ effects: spellCompRef.current.reconfigure(EditorView.contentAttributes.of(spellAttrs(spellCheck))) });
    }, [spellCheck]);
    useEffect(() => {
        if (appliedCompsRef.current.autoCloseBrackets === autoCloseBrackets) return;
        appliedCompsRef.current.autoCloseBrackets = autoCloseBrackets;
        settingsVersionRef.current += 1;
        viewRef.current?.dispatch({ effects: closeBracketsCompRef.current.reconfigure(closeBracketsExt(autoCloseBrackets)) });
    }, [autoCloseBrackets]);
    useEffect(() => {
        if (appliedCompsRef.current.livePreview === livePreview) return;
        appliedCompsRef.current.livePreview = livePreview;
        settingsVersionRef.current += 1;
        viewRef.current?.dispatch({ effects: livePreviewCompRef.current.reconfigure(livePreviewExtension(livePreview)) });
    }, [livePreview]);
    useEffect(() => {
        const view = viewRef.current;
        if (!view) return;
        if (!vimMode) {
            if (!appliedCompsRef.current.vimMode) return;
            appliedCompsRef.current.vimMode = false;
            settingsVersionRef.current += 1;
            view.dispatch({ effects: vimCompRef.current.reconfigure([]) });
            return;
        }
        if (appliedCompsRef.current.vimMode) return;
        if (vimModCache) {
            appliedCompsRef.current.vimMode = true;
            settingsVersionRef.current += 1;
            view.dispatch({ effects: vimCompRef.current.reconfigure(vimExtension(vimModCache)) });
            return;
        }
        let cancelled = false;
        void loadVimMod().then((mod) => {
            if (cancelled || viewRef.current !== view) return;
            appliedCompsRef.current.vimMode = true;
            settingsVersionRef.current += 1;
            view.dispatch({ effects: vimCompRef.current.reconfigure(vimExtension(mod)) });
        });
        return () => { cancelled = true; };
    }, [vimMode]);
    useEffect(() => {
        if (appliedCompsRef.current.textDirection === textDirection) return;
        appliedCompsRef.current.textDirection = textDirection;
        settingsVersionRef.current += 1;
        viewRef.current?.dispatch({ effects: dirCompRef.current.reconfigure(textDirectionExtension(textDirection)) });
    }, [textDirection]);
    useEffect(() => {
        if (!directionChordEnabled) dirChordRef.current.reset();
    }, [directionChordEnabled]);

    // Enter / refresh / exit the AI review (CodeMirror unified merge view), loading
    // @codemirror/merge on demand.
    useEffect(() => {
        const view = viewRef.current;
        if (!view) return;
        if (reviewDoc != null) {
            if (reviewingRef.current && reviewDoc === lastReviewRef.current) return;
            const applyReview = (mod: MergeMod) => {
                if (viewRef.current !== view) return;
                if (!reviewingRef.current) {
                    reviewOriginalRef.current = view.state.doc.toString();
                    reviewHadChunksRef.current = false;
                }
                reviewingRef.current = true;
                lastReviewRef.current = reviewDoc;
                setReviewActive(true);
                view.dispatch({
                    changes: { from: 0, to: view.state.doc.length, insert: reviewDoc },
                    effects: mergeCompRef.current.reconfigure(mod.unifiedMergeView({ original: reviewOriginalRef.current })),
                });
                requestAnimationFrame(() => {
                    const v = viewRef.current;
                    if (!v || !reviewingRef.current) return;
                    const chunks = mod.getChunks(v.state)?.chunks;
                    if (chunks && chunks.length) {
                        v.dispatch({ effects: EditorView.scrollIntoView(chunks[0].fromB, { y: "center" }) });
                    }
                });
            };
            if (mergeModCache) {
                applyReview(mergeModCache);
                return;
            }
            let cancelled = false;
            void loadMergeMod().then((mod) => {
                if (!cancelled) applyReview(mod);
            });
            return () => { cancelled = true; };
        } else if (reviewingRef.current) {
            reviewingRef.current = false;
            lastReviewRef.current = null;
            reviewHadChunksRef.current = false;
            setReviewActive(false);
            clearRemovedHighlight();
            // Dropped without an answer (a new message, another chat). Only the
            // marks used to go: the proposed text stayed in the editor, and the
            // next keystroke made it the document. Put back what the app holds,
            // the original plus the changes accepted so far. AI-16.
            const kept = contentPropRef.current;
            view.dispatch({
                changes: minimalDiff(view.state.doc.toString(), kept),
                effects: mergeCompRef.current.reconfigure([]),
            });
            lastEmittedRef.current = kept;
        }
    }, [reviewDoc]);

    // Tear down the merge view and resolve with `final` (the current editor doc,
    // which — once every chunk is accepted/rejected — already equals the final
    // result). Shared by acceptAllChanges and the individual-resolve completion
    // path in the updateListener. Stable identity (reads only refs) so the
    // one-time updateListener can call it without going stale.
    const finishReview = useCallback((final: string) => {
        reviewingRef.current = false;
        lastReviewRef.current = null;
        reviewHadChunksRef.current = false;
        setReviewActive(false);
        // The removed lines are gone, so drop any find highlight pinned to them
        // rather than leave a stale registration behind (#111).
        clearRemovedHighlight();
        viewRef.current?.dispatch({ effects: mergeCompRef.current.reconfigure([]) });
        lastEmittedRef.current = final; // keep the App content-sync from re-dispatching
        onReviewResolveRef.current?.(final);
    }, []);

    const acceptAllChanges = useCallback(() => {
        const view = viewRef.current;
        if (!view) return;
        finishReview(view.state.doc.toString());
    }, [finishReview]);

    const rejectAllChanges = useCallback(() => {
        const view = viewRef.current;
        if (!view) return;
        const orig = reviewOriginalRef.current;
        reviewingRef.current = false;
        lastReviewRef.current = null;
        setReviewActive(false);
        clearRemovedHighlight();
        view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: orig },
            effects: mergeCompRef.current.reconfigure([]),
        });
        lastEmittedRef.current = orig;
        // Pass the original explicitly (not null): the preview was live-tracking the
        // accepted-so-far document during review, so we must reset it all the way
        // back, not leave it on a partially-accepted state.
        onReviewResolve?.(orig);
    }, [onReviewResolve]);

    // Scroll-fraction sync (rAF-throttled — PREVIEW-04) + imperative scroller.
    const scrollRafRef = useRef(0);
    useEffect(() => {
        const view = viewRef.current;
        if (!view) return;
        const scroller = view.scrollDOM;
        const onScroll = () => {
            if (scrollRafRef.current) return;
            scrollRafRef.current = requestAnimationFrame(() => {
                scrollRafRef.current = 0;
                const max = scroller.scrollHeight - scroller.clientHeight;
                onScrollFractionRef.current?.(max > 0 ? scroller.scrollTop / max : 0);
            });
        };
        scroller.addEventListener("scroll", onScroll, { passive: true });
        return () => {
            scroller.removeEventListener("scroll", onScroll);
            // Reset the id too: StrictMode (dev) remounts effects, and a stale
            // non-zero id made every later scroll bail out as "frame pending".
            if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
            scrollRafRef.current = 0;
        };
    }, []);

    useEffect(() => {
        if (!registerScroller) return;
        // Offset of the document's first line inside the scroller's content
        // (the content padding), so line heights map onto scrollTop.
        const docOffset = (view: EditorView) =>
            view.documentTop - view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.scrollTop;
        registerScroller({
            setFraction: (f: number) => {
                const view = viewRef.current;
                if (!view) return;
                const s = view.scrollDOM;
                const max = s.scrollHeight - s.clientHeight;
                if (max > 0) s.scrollTop = max * f;
            },
            // Line-anchored sync + mode handoff (SYNC-01 / MODE-01).
            getTopLine: () => {
                const view = viewRef.current;
                if (!view || view.scrollDOM.clientHeight === 0) return null; // hidden
                const h = Math.max(0, view.scrollDOM.scrollTop - docOffset(view));
                const block = view.lineBlockAtHeight(h);
                const line = view.state.doc.lineAt(block.from).number;
                const frac = block.height > 0 ? Math.min(1, Math.max(0, (h - block.top) / block.height)) : 0;
                return line + frac;
            },
            scrollToLine: (target: number, opts?: HandoffOptions) => {
                const view = viewRef.current;
                if (!view || view.scrollDOM.clientHeight === 0) return;
                const doc = view.state.doc;
                const n = Math.min(Math.max(1, Math.floor(target)), doc.lines);
                if (opts?.handoff) {
                    // The editor was just shown: its height map may be stale
                    // or estimated, so let CodeMirror resolve the scroll in
                    // its own measure cycle. A caret left somewhere off
                    // screen comes to the first visible line, or the next
                    // keystroke would yank the view back to it.
                    const first = Math.min(doc.lines, target - n > 0.5 ? n + 1 : n);
                    const lineStart = doc.line(first).from;
                    const topBlock = view.lineBlockAt(doc.line(n).from);
                    const viewportBottom = topBlock.top + view.scrollDOM.clientHeight;
                    const caretTop = view.lineBlockAt(view.state.selection.main.head).top;
                    const caretVisible = caretTop >= topBlock.top && caretTop < viewportBottom - 24;
                    view.dispatch({
                        ...(caretVisible ? {} : { selection: { anchor: lineStart } }),
                        effects: EditorView.scrollIntoView(doc.line(n).from, { y: "start", yMargin: 0 }),
                    });
                    if (opts.focus) view.focus();
                    return;
                }
                const frac = Math.max(0, target - Math.floor(target));
                const block = view.lineBlockAt(doc.line(n).from);
                view.scrollDOM.scrollTop = docOffset(view) + block.top + frac * block.height;
            },
        });
        return () => registerScroller(null);
    }, [registerScroller]);

    // Jump-to-line requests from the TOC / command palette (NAV-01). The editor
    // moves its caret and scrolls the line to the top; in preview-only mode this
    // pane is display:none so the scroll is a harmless no-op.
    useEffect(() => {
        const handler = (e: Event) => {
            // The tab switch already restored the exact caret and viewport.
            if ((e as CustomEvent).detail?.source === "tab-restore" && restoredFromCacheRef.current) return;
            const line = Number((e as CustomEvent).detail?.line);
            const v = viewRef.current;
            if (!v || !Number.isFinite(line) || line < 1) return;
            const docLine = v.state.doc.line(Math.min(Math.floor(line), v.state.doc.lines));
            v.dispatch({
                selection: { anchor: docLine.from },
                effects: EditorView.scrollIntoView(docLine.from, { y: "start", yMargin: 8 }),
            });
            // Outline clicks ask the visible editor to take focus. PANEL-01.
            if ((e as CustomEvent).detail?.focus && v.scrollDOM.clientHeight > 0) v.focus();
        };
        window.addEventListener("paperling:goto-line", handler);
        return () => window.removeEventListener("paperling:goto-line", handler);
    }, []);

    // Open the find / find-and-replace bar from outside the editor (the Edit
    // menu and command palette), mirroring the internal Mod-f / Mod-h keymap.
    // The editor's find bar has no other external trigger; this is the same
    // outside→editor idiom as paperling:goto-line above. The matching
    // paperling:close-find is the Android back handler's way in (see App.tsx).
    useEffect(() => {
        const openFind = (e: Event) => { e.preventDefault(); requestFindRef.current("find"); };
        const openReplace = (e: Event) => { e.preventDefault(); requestFindRef.current("replace"); };
        const closeFind = () => setFindOpen(false);
        window.addEventListener("paperling:open-find", openFind);
        window.addEventListener("paperling:open-replace", openReplace);
        window.addEventListener("paperling:close-find", closeFind);
        // After the swap to the next tab, which parks the closed one's state.
        const forget = (e: Event) => { setTimeout(() => stateCacheRef.current.delete((e as CustomEvent<{ id: string }>).detail.id)); };
        window.addEventListener("paperling:tab-closed", forget);
        return () => {
            window.removeEventListener("paperling:open-find", openFind);
            window.removeEventListener("paperling:open-replace", openReplace);
            window.removeEventListener("paperling:close-find", closeFind);
            window.removeEventListener("paperling:tab-closed", forget);
        };
    }, []);

    useEffect(() => {
        if (!IS_MOBILE) return;
        let frame = 0;
        const revealCaret = () => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                const view = viewRef.current;
                if (!view?.hasFocus) return;
                view.requestMeasure();
                view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head,
                    { y: "nearest", yMargin: 24 }) });
            });
        };
        // IME-02 (#252): reveal the caret after the keyboard changes geometry,
        // including adjustResize where the measured overlay inset is zero.
        window.addEventListener("paperling:keyboard-resize", revealCaret);
        window.addEventListener("resize", revealCaret);
        return () => {
            cancelAnimationFrame(frame);
            window.removeEventListener("paperling:keyboard-resize", revealCaret);
            window.removeEventListener("resize", revealCaret);
        };
    }, []);

    // Mirror the find bar's open state onto `window` so the Android back
    // handler (App.tsx) can tell whether "close find" is a meaningful step
    // without owning this internal state. Cleanup covers unmount (which also
    // closes the bar — highlights are dropped by FindBar's own unmount effect).
    useEffect(() => {
        const w = window as unknown as { __paperlingEditorFindOpen?: boolean };
        w.__paperlingEditorFindOpen = findOpen;
        return () => { w.__paperlingEditorFindOpen = false; };
    }, [findOpen]);

    // Snap the caret and viewport to the start when a different file opens, so
    // you don't begin a new file at the previous file's cursor/scroll. NAV-04.
    useEffect(() => {
        const toTop = (e: Event) => {
            if ((e as CustomEvent).detail?.source === "tab-restore" && restoredFromCacheRef.current) return;
            const v = viewRef.current;
            if (!v) return;
            v.dispatch({
                selection: { anchor: 0 },
                effects: EditorView.scrollIntoView(0, { y: "start" }),
            });
            v.scrollDOM.scrollTop = 0;
        };
        window.addEventListener("paperling:scroll-top", toTop);
        // "Focus the document" (FOCUS-01): the visible editor takes focus.
        const focusDoc = () => {
            const v = viewRef.current;
            if (v && v.scrollDOM.clientHeight > 0) v.focus();
        };
        window.addEventListener("paperling:focus-document", focusDoc);
        // Reader -> Edit with a selection: select that text in the source.
        // MODE-03.
        const reveal = (e: Event) => {
            const v = viewRef.current;
            const detail = (e as CustomEvent).detail as { line?: number; text?: string } | undefined;
            if (!v || !detail?.text || v.scrollDOM.clientHeight === 0) return;
            const hit = locateText(v.state.doc.toString(), Math.max(1, detail.line ?? 1), detail.text);
            if (!hit) return;
            v.dispatch({
                selection: { anchor: hit.from, head: hit.to },
                effects: EditorView.scrollIntoView(hit.from, { y: "nearest", yMargin: 48 }),
            });
            v.focus();
        };
        window.addEventListener("paperling:reveal-text", reveal);
        // External insertion (e.g. image drag-and-drop into the active editor).
        const insertText = (e: Event) => {
            const v = viewRef.current;
            const detail = (e as CustomEvent<{ text?: string; handled?: boolean }>).detail;
            if (!v || !detail?.text || v.scrollDOM.clientHeight === 0) return;
            const sel = v.state.selection.main;
            v.dispatch({
                changes: { from: sel.from, to: sel.to, insert: detail.text },
                selection: { anchor: sel.from + detail.text.length },
                scrollIntoView: true,
            });
            detail.handled = true;
            v.focus();
        };
        window.addEventListener("paperling:insert-text", insertText);
        return () => {
            window.removeEventListener("paperling:insert-text", insertText);
            window.removeEventListener("paperling:reveal-text", reveal);
            window.removeEventListener("paperling:scroll-top", toTop);
            window.removeEventListener("paperling:focus-document", focusDoc);
        };
    }, []);

    // Alt+J (and the command palette's "AI assist") is selection-aware, matching
    // the docs: with text selected it opens the inline selection-assist bubble;
    // with no selection it opens the docked AI side panel (chat about the doc).
    // App owns the panel's open state, so we ask it to toggle via an event.
    useEffect(() => {
        const handler = () => {
            // AI can be switched off entirely in Settings — Alt+J and the
            // command palette dispatch this event regardless, so gate here.
            if (!getAIEnabled()) return;
            const view = viewRef.current;
            if (!view) return;
            const sel = view.state.selection.main;
            if (sel.from !== sel.to) {
                view.focus();
                openAIBubble();
            } else {
                window.dispatchEvent(new CustomEvent("paperling:toggle-ai-panel"));
            }
        };
        window.addEventListener("paperling:ai-assist", handler);
        return () => window.removeEventListener("paperling:ai-assist", handler);
    }, [openAIBubble]);

    // Mirror of the Settings "Enable AI" switch; drives whether the format
    // toolbar shows its AI sparkle. Event-synced so flipping the setting
    // updates an already-mounted editor.
    const [aiEnabled, setAiEnabled] = useState(getAIEnabled);
    useEffect(() => {
        const h = (e: Event) => setAiEnabled(!!(e as CustomEvent).detail?.enabled);
        window.addEventListener("paperling:ai-enabled-toggle", h);
        return () => window.removeEventListener("paperling:ai-enabled-toggle", h);
    }, []);

    // === Imperative helpers for child UI (toolbar, find/replace, slash, AI) ===
    const getState = useCallback((): EditorState | null => {
        const v = viewRef.current;
        return v ? toEdState(v) : null;
    }, []);
    const applyResult = useCallback((r: EditorResult) => {
        const v = viewRef.current;
        if (v) { applyResultToView(v, r); v.focus(); }
    }, []);
    const insertAtCaret = useCallback((text: string) => {
        const v = viewRef.current;
        if (!v) return;
        const sel = v.state.selection.main;
        v.dispatch({ changes: { from: sel.from, to: sel.to, insert: text }, selection: { anchor: sel.from + text.length } });
        v.focus();
    }, []);

    // Editor adapter for the shared FindBar: match the live doc with the pure
    // findReplace helpers, paint matches via the findHighlightField decoration,
    // and replace through applyResultToView. Stable identity (refs + module-level
    // helpers only) so FindBar's effects don't churn.
    const findMatchesRef = useRef<UnifiedMatch[]>([]);
    // Track the match index already painted as active so setActive avoids
    // redundant dispatches immediately after doSearch.
    const activeFindIndexRef = useRef(-1);
    // setActive() gets only an index, so the query that produced the matches is
    // stashed here for the removed-side highlighter to reuse.
    const findQueryRef = useRef({ query: "", caseSensitive: false, regex: false });
    // The text the matches were found in. Their offsets mean nothing in any other:
    // an AI review swaps the text without the find bar hearing of it, and Replace
    // then wrote into the middle of unrelated words. FIND-11.
    const findDocRef = useRef<unknown>(null);
    const editorFindController = useMemo<FindController>(() => {
        // During an AI review the document holds only the proposed text; the
        // removed original lines are merge widgets, absent from the document.
        // Feed them to the search as extra regions so a match the user can
        // plainly see is actually found. Outside review this is empty and the
        // search collapses to a plain document search. Issue #111.
        const removedRegions = (v: EditorView): { regions: DeletedRegion[]; original: string } => {
            if (!reviewingRef.current || !mergeModCache) return { regions: [], original: "" };
            const chunks = mergeModCache.getChunks(v.state)?.chunks;
            if (!chunks?.length) return { regions: [], original: "" };
            return {
                original: mergeModCache.getOriginalDoc(v.state).toString(),
                // A pure insertion has toA === fromA and renders no removed lines.
                regions: chunks
                    .filter((c) => c.toA > c.fromA)
                    .map((c) => ({ fromA: c.fromA, toA: c.toA, anchor: c.fromB })),
            };
        };
        const doSearch = (query: string, opts: FindOpts) => {
            const v = viewRef.current;
            if (!v) {
                findMatchesRef.current = [];
                activeFindIndexRef.current = -1;
                return { count: 0, activeIndex: -1 };
            }
            const { regions, original } = removedRegions(v);
            const matches = collectUnifiedMatches(v.state.doc.toString(), original, regions, query, opts);
            findMatchesRef.current = matches;
            findDocRef.current = v.state.doc;
            findQueryRef.current = { query, caseSensitive: opts.caseSensitive, regex: opts.regex };
            clearRemovedHighlight();

            let activeIndex = -1;
            if (matches.length) {
                // Order by on-screen position, so `anchor` (not `from`, which
                // indexes the original doc for removed matches) is the cursor
                // comparison.
                const caret = v.state.selection.main.from;
                activeIndex = matches.findIndex((m) => m.anchor >= caret);
                if (activeIndex === -1) activeIndex = 0;
            }
            activeFindIndexRef.current = activeIndex;
            const ranges = docRanges(matches);
            const docIdx = activeIndex >= 0 ? activeDocIndex(matches, activeIndex) : -1;
            v.dispatch({ effects: setFindMatches.of({ ranges, activeIndex: docIdx }) });
            return { count: matches.length, activeIndex };
        };
        return {
            supportsReplace: true,
            supportsRegex: true,
            isValidPattern: (query, opts) => isValidPattern(query, opts.regex),
            isTooSlow: (query, opts) => {
                const v = viewRef.current;
                if (!v || !opts.regex) return Promise.resolve(false);
                return isRegexTooSlow([v.state.doc.toString(), removedRegions(v).original], query, opts.caseSensitive);
            },
            search: doSearch,
            setActive: (index, reveal = true) => {
                const v = viewRef.current;
                const matches = findMatchesRef.current;
                const m = matches[index];
                if (!v || !m) return;
                const alreadyActive = activeFindIndexRef.current === index;
                activeFindIndexRef.current = index;
                const effects: StateEffect<unknown>[] = [];
                if (!alreadyActive) {
                    effects.push(setActiveFindMatch.of(m.side === "doc" ? { from: m.from, to: m.to } : null));
                }
                if (reveal) {
                    effects.push(EditorView.scrollIntoView(m.anchor, { y: "center" }));
                }
                const setSel = reveal && m.side === "doc";
                if (setSel || effects.length > 0) {
                    v.dispatch({
                        ...(setSel ? { selection: { anchor: m.from, head: m.to } } : {}),
                        ...(effects.length > 0 ? { effects } : {}),
                    });
                }
                if (m.side !== "deleted") {
                    clearRemovedHighlight();
                    return;
                }
                const paint = () => {
                    const view = viewRef.current;
                    if (!view) return;
                    const { query, caseSensitive, regex } = findQueryRef.current;
                    highlightRemovedMatch(deletedChunkElementAt(view, m.anchor), query, caseSensitive, m.ordinalInRegion, regex);
                };
                if (reveal) requestAnimationFrame(paint);
                else paint();
            },
            clear: () => {
                const hadMatches = findMatchesRef.current.length > 0;
                findMatchesRef.current = [];
                activeFindIndexRef.current = -1;
                clearRemovedHighlight();
                const v = viewRef.current;
                if (v && (hadMatches || hasFindHighlights(v.state))) {
                    v.dispatch({ effects: setFindMatches.of({ ranges: [], activeIndex: -1 }) });
                }
            },
            replaceActive: (index, replacement, query, opts) => {
                const v = viewRef.current;
                // Show the matches as they are now; the next press replaces.
                if (v && findDocRef.current !== v.state.doc) return doSearch(query, opts);
                const m = findMatchesRef.current[index];
                if (!v || !m || m.side !== "doc") return;
                const res = replaceOne(v.state.doc.toString(), m.from, query, replacement, opts.caseSensitive, opts.regex);
                if (!res) return;
                applyResultToView(v, { text: res.content, selStart: res.cursor, selEnd: res.cursor });
                return doSearch(query, opts);
            },
            replaceAll: (replacement, query, opts) => {
                const v = viewRef.current;
                if (!v) return;
                if (findDocRef.current !== v.state.doc) doSearch(query, opts);
                const starts = replaceableOffsets(findMatchesRef.current);
                const res = replaceAllMatches(v.state.doc.toString(), starts, query, replacement, opts.caseSensitive, opts.regex);
                if (!res) return;
                applyResultToView(v, { text: res.content, selStart: res.cursor, selEnd: res.cursor });
                return doSearch(query, opts);
            },
        };
    }, []);

    const handleSlashSelect = useCallback((cmd: SlashCommand) => {
        const v = viewRef.current;
        const cur = slashStateRef.current;
        if (!v || !cur) return;
        const head = v.state.selection.main.head;
        const caretAt = cur.from + (cmd.caretOffset ?? cmd.snippet.length);
        // A command item has an empty snippet: this removes the "/query", and
        // the command then acts at the caret.
        v.dispatch({ changes: { from: cur.from, to: head, insert: cmd.snippet }, selection: { anchor: caretAt } });
        if (cmd.command) window.dispatchEvent(new CustomEvent(EDITOR_COMMAND_EVENT, { detail: { id: cmd.command } }));
        setSlashState(null);
        setSlashQuery("");
        v.focus();
    }, []);

    const handleSlashClose = useCallback(() => {
        dismissedSlashFromRef.current = slashStateRef.current?.from ?? null;
        setSlashState(null);
        setSlashQuery("");
    }, []);

    const handleFindClose = useCallback(() => {
        setFindOpen(false);
        viewRef.current?.focus();
    }, []);

    const handleTableOp = useCallback((op: TableOp) => {
        const v = viewRef.current;
        if (!v) return;
        const r = applyTableOp(toEdState(v), op);
        if (r) applyResultToView(v, r);
        v.focus();
    }, []);

    return (
        <main className="flex-1 flex flex-col overflow-hidden relative">
            {reviewActive && (
                <div className="flex items-center gap-2 px-3 h-9 shrink-0 bg-[var(--bg-secondary)] border-b border-[var(--accent)] text-xs no-select">
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-pulse"></span>
                    <span className="shrink-0 whitespace-nowrap text-[var(--text-primary)] font-medium">{tr("editor.reviewTitle")}</span>
                    <span className="min-w-0 truncate text-[var(--text-muted)] hidden sm:inline">{tr("editor.reviewHint")}</span>
                    <div className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                        <button onClick={rejectAllChanges} className="px-2.5 py-1 rounded-[var(--radius-sm)] font-medium text-[var(--danger)] hover:bg-[var(--danger)]/10 transition-colors">{tr("editor.rejectAll")}</button>
                        <button onClick={acceptAllChanges} className="px-2.5 py-1 rounded-[var(--radius-sm)] font-medium bg-[var(--accent)] text-[var(--accent-text)] hover:opacity-90 transition-colors">{tr("editor.acceptAll")}</button>
                    </div>
                </div>
            )}
            {showToolbar && (
                <FormatToolbar getState={getState} apply={applyResult} insert={insertAtCaret} onAIAssist={aiEnabled ? openAIBubble : undefined} />
            )}
            <div className="flex-1 overflow-hidden relative">
                <div
                    ref={containerRef}
                    className={`absolute inset-0 [&_.cm-editor]:h-full [&_.cm-editor]:outline-none ${readableLineLength && wordWrap ? "readable-editor" : ""}`}
                />

                <FindBar
                    isOpen={findOpen}
                    initialMode={findMode}
                    controller={editorFindController}
                    openRequest={findRequest}
                    revision={content}
                    onClose={handleFindClose}
                />

                <SlashMenu
                    isOpen={!!slashState}
                    position={slashState?.pos ?? null}
                    query={slashQuery}
                    onSelect={handleSlashSelect}
                    onClose={handleSlashClose}
                />

                {aiConfig && aiBubble && (
                    <AIBubble
                        key={`${aiBubble.selStart}:${aiBubble.selEnd}:${aiBubble.text}`}
                        anchor={aiBubbleAnchor}
                        selectedText={aiBubble.text}
                        config={aiConfig}
                        onReplace={(out) => {
                            const v = viewRef.current;
                            const range = aiRangeRef.current;
                            // Only replace while the mapped range still holds
                            // exactly the text the model was given; if the user
                            // edited inside it, replacing would destroy that edit.
                            if (v && range && v.state.doc.sliceString(range.from, range.to) === range.text) {
                                v.dispatch({ changes: { from: range.from, to: range.to, insert: out }, selection: { anchor: range.from + out.length } });
                            } else {
                                onNoticeRef.current?.(tr("editor.aiTextChanged"));
                            }
                            aiRangeRef.current = null;
                            setAIBubble(null);
                            v?.focus();
                        }}
                        onInsert={(out) => {
                            const v = viewRef.current;
                            const range = aiRangeRef.current;
                            const ins = "\n\n" + out;
                            if (v && range) {
                                v.dispatch({ changes: { from: range.to, to: range.to, insert: ins }, selection: { anchor: range.to + ins.length } });
                            }
                            aiRangeRef.current = null;
                            setAIBubble(null);
                            v?.focus();
                        }}
                        onClose={() => { aiRangeRef.current = null; setAIBubble(null); viewRef.current?.focus(); }}
                    />
                )}

                {tableUI && (
                    <TableToolbar
                        anchor={tableUIAnchor}
                        activeAlign={tableUI.align}
                        onOp={handleTableOp}
                    />
                )}
            </div>
        </main>
    );
}

function spellAttrs(spellCheck: boolean): Record<string, string> {
    return {
        spellcheck: spellCheck ? "true" : "false",
        autocorrect: spellCheck ? "on" : "off",
        autocapitalize: "off",
    };
}

export const CodeEditor = memo(CodeEditorImpl);
