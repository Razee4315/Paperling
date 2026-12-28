import type TurndownService from "turndown";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { isTocMarker } from "./tableOfContents";
import { emojiNamesCache, hasEmojiShortcode } from "./emoji";

/** Set on a rendered island while Reader editing is on; holds its exact source. */
export const READER_ISLAND_ATTR = "data-md-src";

// PERF-A3: lazy-load `turndown` so MarkdownPreview does not pull it into the
// initial preview chunk until a Reader editing session actually begins. While
// the dynamic chunk is loading (or in synchronous unit tests), a minimal
// built-in serializer covers the narrow editable subset (p, h1-h6, ul, ol,
// li, blockquote, strong, em, del, code, a, br, and [data-md-src] islands).
let converterCache: TurndownService | null = null;
let converterPromise: Promise<TurndownService> | null = null;

/** Two dollar signs make math, also when one of them is in bold: count them over
 *  everything that is written back together, not per piece of text. READ-08. */
let severalDollars = false;

function escapeLiterals(text: string): string {
    const escaped = text.replace(/<(?=[a-z/!?])|&(?=#?\w+;)/gi, "\\$&");
    return severalDollars ? escaped.replace(/\$/g, "\\$") : escaped;
}

function buildConverter(Ctor: typeof TurndownService): TurndownService {
    const converter = new Ctor({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-", emDelimiter: "*" });
    // READ-07: text that would come back as something else. `Vec<String>` turned
    // into an unknown HTML tag and vanished, `$5 to $10` became math.
    const escape = converter.escape.bind(converter);
    converter.escape = (text) => escapeLiterals(escape(text));
    converter.addRule("strike", { filter: ["del", "s"], replacement: (text) => `~~${text}~~` });
    // READ-05: an island writes back exactly the source it was rendered from.
    converter.addRule("island", {
        filter: (node) => node.nodeType === 1 && (node as HTMLElement).hasAttribute(READER_ISLAND_ATTR),
        replacement: (_content, node) => (node as HTMLElement).getAttribute(READER_ISLAND_ATTR) ?? "",
    });
    // READ-04: Turndown pads list markers ("-   item", "1.  item"), so touching one
    // item rewrote the spacing of every item in the list. Emit the single-space
    // markers people actually type; continuation lines indent to the marker width.
    converter.addRule("listItem", {
        filter: "li",
        replacement(content, node, options) {
            const parent = node.parentNode as HTMLElement | null;
            let prefix = `${options.bulletListMarker} `;
            if (parent?.nodeName === "OL") {
                const start = listStart(parent);
                prefix = `${start + Array.prototype.indexOf.call(parent.children, node)}. `;
            }
            return formatItem(node as Element, prefix, content);
        },
    });
    return converter;
}

/** Preload the full Turndown converter when a Reader editing session starts. */
export function preloadReaderConverter(): Promise<void> {
    if (converterCache) return Promise.resolve();
    if (!converterPromise) {
        converterPromise = import("turndown")
            .then((mod) => {
                converterCache = buildConverter(mod.default);
                return converterCache;
            })
            .catch((err) => {
                converterPromise = null;
                throw err;
            });
    }
    return converterPromise.then(() => undefined);
}

/** A list may start at 0. */
function listStart(list: HTMLElement): number {
    const start = Number(list.getAttribute("start") ?? 1);
    return Number.isInteger(start) ? start : 1;
}

// READ-12: both converters must keep a loose item's paragraphs distinct.
// Indent continuation text to the marker width, including multi-digit lists.
// Leave blank lines empty so the two paths agree even before Turndown loads.
function formatItem(item: Element, prefix: string, content: string): string {
    let text = content.replace(/^\n+|\n+$/g, "");
    if (item.firstElementChild?.matches("input[type='checkbox']")) {
        // Browsers can remove the space after a newly created checkbox.
        text = text.replace(/^(\[[ xX]\])[ \t]*/, "$1 ");
    }
    const body = text.replace(/\n(?=[^\n])/g, "\n" + " ".repeat(prefix.length));
    const loose = item.querySelector(":scope > p, :scope > div");
    return prefix + body + (item.nextElementSibling ? loose ? "\n\n" : "\n" : "");
}

function serializeFallbackNode(node: Node): string {
    if (node.nodeType === 3) {
        // Match the full converter's escaping for pasted punctuation while
        // the lazy chunk is in flight. This only applies to ordinary text.
        const raw = node.textContent ?? "";
        return escapeLiterals(raw.replace(/([\\*`_\[\]])/g, "\\$1")
            .replace(/^(\s*)([-+#>])(?=\s)/gm, "$1\\$2")
            .replace(/^(\s*\d+)\.(?=\s)/gm, "$1\\."));
    }
    if (node.nodeType !== 1) return "";
    const el = node as HTMLElement;
    if (el.hasAttribute(READER_ISLAND_ATTR)) {
        return el.getAttribute(READER_ISLAND_ATTR) ?? "";
    }
    const tag = el.tagName;
    if (tag === "BR") return "  \n";
    if (tag === "CODE") {
        const raw = el.textContent ?? "";
        if (!raw) return "";
        const runs = raw.match(/`+/g);
        const fence = "`".repeat((runs ?? []).reduce((longest, run) => Math.max(longest, run.length), 0) + 1);
        const pad = raw.startsWith("`") || raw.endsWith("`") ? " " : "";
        return `${fence}${pad}${raw}${pad}${fence}`;
    }
    const children = () => Array.from(el.childNodes).map(serializeFallbackNode).join("");
    if (tag === "STRONG" || tag === "B") {
        const inner = children();
        return inner ? `**${inner}**` : "";
    }
    if (tag === "EM" || tag === "I") {
        const inner = children();
        return inner ? `*${inner}*` : "";
    }
    if (tag === "DEL" || tag === "S") {
        const inner = children();
        return inner ? `~~${inner}~~` : "";
    }
    if (tag === "A") {
        const href = el.getAttribute("href");
        const inner = children();
        const title = el.getAttribute("title");
        const suffix = title ? " " + JSON.stringify(title) : "";
        const dest = href?.replace(/[()]/g, "\\$&");
        return dest ? `[${inner}](${dest}${suffix})` : inner;
    }
    if (/^H[1-6]$/.test(tag)) {
        const inner = children().trim();
        return inner ? `${"#".repeat(Number(tag[1]))} ${inner}` : "";
    }
    if (tag === "UL" || tag === "OL") {
        const start = tag === "OL" ? listStart(el) : 1;
        const items: string[] = [];
        let idx = 0;
        for (const child of Array.from(el.children)) {
            if (child.tagName !== "LI") continue;
            const prefix = tag === "OL" ? `${start + idx}. ` : "- ";
            idx++;
            let text = "";
            let previousBlock = false;
            for (const part of Array.from(child.childNodes)) {
                const nested = /^(UL|OL)$/.test(part.nodeName);
                const block = nested || /^(P|DIV|BLOCKQUOTE|H[1-6])$/.test(part.nodeName);
                const value = serializeFallbackNode(part);
                if (!value || ((!text || previousBlock) && !value.trim())) continue;
                if (text && (previousBlock || block)) text += nested && !previousBlock ? "\n" : "\n\n";
                text += value;
                previousBlock = block;
            }
            items.push(formatItem(child, prefix, text));
        }
        return items.join("");
    }
    if (tag === "BLOCKQUOTE") {
        const inner = Array.from(el.childNodes)
            .map(serializeFallbackNode)
            .filter((s) => s.trim().length > 0)
            .join("\n\n");
        return inner.replace(/^/gm, "> ");
    }
    if (tag === "P" || tag === "DIV") {
        return children().trim();
    }
    return children();
}

function fallbackHtmlToMarkdown(html: string): string {
    const host = document.createElement("div");
    host.innerHTML = html;
    return Array.from(host.childNodes)
        .map(serializeFallbackNode)
        .filter((s) => s.length > 0)
        .join("\n\n")
        .trim();
}

export interface ReaderEditRange {
    start: number;
    end: number;
    source: string;
    /** Precomputed islands for this block so stampIslands skips a redundant parse (PERF-A3). */
    islands?: readonly ReaderIsland[];
}

/** Precompute 0-based character offset of each 1-based line in `document` (O(L)). */
export function computeLineStarts(document: string): number[] {
    const starts: number[] = [0];
    let idx = document.indexOf("\n");
    while (idx !== -1) {
        starts.push(idx + 1);
        idx = document.indexOf("\n", idx + 1);
    }
    return starts;
}

function resolveLineOffsets(
    document: string,
    startLine: number,
    endLine: number,
    lineStarts?: readonly number[],
): [number, number] | null {
    if (lineStarts) {
        if (endLine > lineStarts.length) return null;
        const start = lineStarts[startLine - 1];
        let end = endLine < lineStarts.length ? lineStarts[endLine] - 1 : document.length;
        if (end > start && document.charCodeAt(end - 1) === 13) end--;
        return [start, end];
    }
    let line = 1;
    let pos = 0;
    while (line < startLine) {
        const nl = document.indexOf("\n", pos);
        if (nl === -1) return null;
        pos = nl + 1;
        line++;
    }
    const start = pos;
    while (line < endLine) {
        const nl = document.indexOf("\n", pos);
        if (nl === -1) return null;
        pos = nl + 1;
        line++;
    }
    const nl = document.indexOf("\n", pos);
    let end = nl === -1 ? document.length : nl;
    if (end > start && document.charCodeAt(end - 1) === 13) end--;
    return [start, end];
}

/** READ-03: punctuation inside code spans/escapes is literal, not an extension.
 * Use the existing Markdown parser so multi-backtick spans are handled too. */
function unprotectedSyntax(source: string): string {
    // Fast path: without backticks or backslashes, Lezer cannot produce any
    // InlineCode or Escape nodes. PERF-A3.
    if (!source.includes("`") && !source.includes("\\")) return source;
    const literal: { from: number; to: number }[] = [];
    markdownLanguage.parser.parse(source).iterate({ enter(node) {
        if (node.name === "InlineCode" || node.name === "Escape") {
            literal.push({ from: node.from, to: node.to });
            return false;
        }
    } });
    if (literal.length === 0) return source;
    let out = "", end = 0;
    for (const span of literal) {
        out += source.slice(end, span.from) + source.slice(span.from, span.to).replace(/[^\r\n]/g, " ");
        end = span.to;
    }
    return out + source.slice(end);
}

export type ReaderIslandKind = "task" | "math" | "wikilink" | "highlight" | "tag";
export interface ReaderIsland { kind: ReaderIslandKind; text: string; from: number; to: number }

// Leftmost match wins, mirroring the preview: inline math shields what it
// contains from the wikilink/tag passes, and `![[embed]]` is an image, not a
// link, so it stays out (and keeps its block read-only).
const ISLAND_RE = /(?<task>(?<=^[ \t>]*(?:[-*+]|\d+[.)])[ \t]+)\[[ xX]\](?=[ \t]))|(?<math>(?<!\$)\$(?:[^\s$]|[^\s$][^\n$]*?[^\s$])\$(?!\$))|(?<wikilink>(?<!!)\[\[[^\]|\n]+?(?:\|[^\]\n]+)?\]\])|(?<highlight>==[^=\n]+?==)|(?<tag>(?<=^|\s)#[\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gmu;

function extractIslands(source: string, syntax: string): ReaderIsland[] {
    const islands: ReaderIsland[] = [];
    for (const match of syntax.matchAll(ISLAND_RE)) {
        const kind = (Object.keys(match.groups!) as ReaderIslandKind[]).find((name) => match.groups![name] != null)!;
        islands.push({ kind, text: source.slice(match.index, match.index + match[0].length), from: match.index, to: match.index + match[0].length });
    }
    return islands;
}

/** READ-05 (#213): note syntax the Reader shows as one rendered piece — a
 * wikilink, #tag, ==highlight==, inline $math$ or a task checkbox. HTML export
 * cannot rebuild these, which used to make every paragraph or list containing
 * one read-only. They are now carried through an edit as verbatim source
 * ("islands"), so the text around them is editable and their bytes never change. */
export function readerIslands(source: string): ReaderIsland[] {
    return extractIslands(source, unprotectedSyntax(source));
}

const UNSUPPORTED_SYNTAX_RE = /%%|<\/?[a-zA-Z!\?]|\[\[|!\[|\[\^|\]\s*\[|\{#|==|`{3,}|~{3,}|(?:^|\s)#[\p{L}\p{N}_-]+|\$\$|\$(?:[^\s$]|[^\s$][^\n$]*?[^\s$])\$|\^([^\s^]+)\^|(?<!~)~([^\s~]+)~(?!~)|^\s*[-*+]\s+\[[ xX]\]|^\s*>\s*\[!|^\s*\[[^\]]+\]:|^[ \t>]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\||$)/mu;

/** Links the page shows without their address (obsidian:, file:, tel:, a path on
 *  C:). Writing the block back from the page dropped the address. READ-06. */
const UNSHOWN_LINK_RE = /\]\(\s*<?(?!(?:https?|ircs?|mailto|xmpp):)[a-z][a-z\d+.-]*:/i;

/** READ-02 (#213): edit one source-addressed text block. Extended syntax and
 * embedded media remain read-only rather than being flattened by HTML export.
 * Every byte outside the chosen block, including frontmatter, stays intact. */
export function readerEditRange(
    document: string,
    startLine: number,
    endLine: number,
    tag: string,
    lineStarts?: readonly number[],
): ReaderEditRange | null {
    if (!/^(P|H[1-6]|UL|OL|BLOCKQUOTE)$/.test(tag) || !Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) return null;
    const offsets = resolveLineOffsets(document, startLine, endLine, lineStarts);
    if (!offsets) return null;
    const [start, end] = offsets;
    const source = document.slice(start, end);
    // A `[TOC]` line renders as a generated list; editing it would swap the
    // marker for a stale copy of that list. TOC-05.
    if (isTocMarker(source)) return null;
    // These constructs require a richer Markdown model; keep them available in
    // Code. The reader must never silently erase comments, refs, math or ids.
    // Islands are preserved verbatim (READ-05), so only what remains around
    // them decides whether the block is plain enough to edit.
    // PERF-A3: compute unprotectedSyntax and islands ONCE per block instead of 3×.
    const rawSyntax = unprotectedSyntax(source);
    const islands = extractIslands(source, rawSyntax);
    let syntax = rawSyntax;
    if (islands.length > 0) {
        let masked = "";
        let cursor = 0;
        for (const island of islands) {
            masked += rawSyntax.slice(cursor, island.from) + " ".repeat(island.to - island.from);
            cursor = island.to;
        }
        syntax = masked + rawSyntax.slice(cursor);
    }
    if (UNSUPPORTED_SYNTAX_RE.test(syntax) || UNSHOWN_LINK_RE.test(syntax)) return null;
    // The preview substitutes a Unicode glyph for a shortcode. Rewriting the
    // block from that glyph silently drops the author's exact name. Keep such
    // blocks in Source, allowing harmless unknown codes and times once loaded.
    if (hasEmojiShortcode(syntax)) {
        const names = emojiNamesCache;
        if (!names || Array.from(syntax.matchAll(/:([a-z0-9_+-]+):/gi)).some((match) =>
            Object.prototype.hasOwnProperty.call(names, match[1]))) return null;
    }
    return { start, end, source, islands };
}

export function readerHtmlToMarkdown(html: string, crlf: boolean): string {
    let markdown: string;
    severalDollars = html.indexOf("$") !== html.lastIndexOf("$");
    if (severalDollars) {
        const text = new DOMParser().parseFromString(html, "text/html");
        text.querySelectorAll(`[${READER_ISLAND_ATTR}], code`).forEach((el) => el.remove());
        severalDollars = (text.body.textContent?.match(/\$/g)?.length ?? 0) > 1;
    }
    if (converterCache) {
        markdown = converterCache.turndown(html);
    } else {
        void preloadReaderConverter().catch(() => {});
        markdown = fallbackHtmlToMarkdown(html);
    }
    // READ-10. Adjacent text nodes and transparent spans can each contribute
    // a single percent sign. Protect the joined output, using the same inline
    // code boundaries as stripNoteComments, before %% can hide the next page.
    if (markdown.includes("%%")) {
        markdown = markdown.replace(/(`+[^`\n]*`+)|%{2,}/g,
            (run, code) => code ? run : "&#37;".repeat(run.length));
    }
    return crlf ? markdown.replace(/\n/g, "\r\n") : markdown;
}

/** Reject stale offsets instead of overwriting another tab or external edit. */
export function applyReaderEdit(document: string, range: ReaderEditRange, replacement: string): string | null {
    if (!Number.isInteger(range.start) || !Number.isInteger(range.end) ||
        range.start < 0 || range.end < range.start || range.end > document.length ||
        document.slice(range.start, range.end) !== range.source) return null;
    return document.slice(0, range.start) + replacement + document.slice(range.end);
}

export interface ReaderChange { from: number; before: string; after: string }

// READ-15. Keep the original aggregate limit even when a single edit
// needs more than one tab's usual share. Count both sides of the diff.
const HISTORY_TABS = 20;
const TAB_UNITS = 1_000_000;
export const READER_HISTORY_UNITS = HISTORY_TABS * TAB_UNITS;

export function trimReaderUndo(stack: { change: ReaderChange }[]): number {
    let first = stack.length, units = 0;
    while (first > 0 && stack.length - first < 200) {
        const change = stack[first - 1].change;
        const next = units + change.before.length + change.after.length;
        // Only the newest step may borrow space. A change larger than
        // the entire budget remains unrecorded, as before.
        if (next > (first === stack.length ? READER_HISTORY_UNITS : TAB_UNITS)) break;
        units = next;
        first--;
    }
    if (first) stack.splice(0, first);
    return units;
}

/** Moving a step between Undo and Redo does not change its retained size. */
export function rememberReaderHistory<K, H extends { units: number }>(tabs: Map<K, H>, key: K, history: H): void {
    tabs.delete(key);
    tabs.set(key, history);
    let units = 0;
    for (const tab of tabs.values()) units += tab.units;
    for (const [id, tab] of tabs) {
        if (tabs.size <= HISTORY_TABS && units <= READER_HISTORY_UNITS) break;
        units -= tab.units;
        tabs.delete(id);
    }
}

/** Store only a changed span in undo history, not a full large note per key. */
export function readerChange(before: string, after: string): ReaderChange | null {
    if (before === after) return null;
    let from = 0, oldEnd = before.length, newEnd = after.length;
    while (from < oldEnd && from < newEnd && before[from] === after[from]) from++;
    while (oldEnd > from && newEnd > from && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
    return { from, before: before.slice(from, oldEnd), after: after.slice(from, newEnd) };
}

export function applyReaderChange(document: string, change: ReaderChange, undo = false): string | null {
    const source = undo ? change.after : change.before;
    return applyReaderEdit(document, { start: change.from, end: change.from + source.length, source }, undo ? change.before : change.after);
}
