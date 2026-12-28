/**
 * Which link (if any) sits under a caret/click position on one source line,
 * for Ctrl/Cmd+click navigation in the editor. NAV-11.
 *
 * In the reader every link is clickable, but in the editor a link was just
 * text: following a [[wikilink]] or a URL meant switching to Reader first.
 * Obsidian and VS Code both follow links on Ctrl/Cmd+click in the source.
 */

export type EditorLink =
    | { kind: "wikilink"; target: string }
    | { kind: "url"; target: string }
    | { kind: "anchor"; target: string }
    | { kind: "relative"; target: string };

export const HTTP_URL_RE = /^https?:\/\/[^\s<>\\]+$/i;

/** A punctuation character preceded by an odd backslash run is literal. */
export function isEscaped(text: string, at: number, min = 0): boolean {
    let start = at;
    while (start > min && text[start - 1] === "\\") start--;
    // When a bounded mouse lookup cuts the run, avoid following it.
    return (start === min && min > 0 && text[min - 1] === "\\") || (at - start) % 2 === 1;
}

/** PASTE-08. Keep existing Markdown escapes, but guard unmatched brackets
 * and an odd final backslash that would escape the closing label delimiter. */
export function markdownLink(label: string, url: string): string {
    const escaped = label.replace(/\\.|[\\[\]]/g, (part) => part.length === 2 ? part : "\\" + part);
    const target = /[()]/.test(url) ? `<${url}>` : url;
    return `[${escaped}](${target})`;
}

const WIKILINK = /\[\[([^\]|\n]+?)(?:\|([^\]\n]*))?\]\]/g;
const AUTOLINK = /<((?:https?|mailto):[^>\s]+)>/gi;
const BARE_URL = /\b(?:https?:\/\/|www\.)[^\s<>\[\]]+/gi;

function destination(line: string, start: number): { target: string; end: number } | null {
    const angle = line[start] === "<";
    const from = start + (angle ? 1 : 0);
    let end = from;
    let depth = 0;
    for (; end < line.length; end++) {
        const ch = line[end];
        if (ch === "\\" && end + 1 < line.length) { end++; continue; }
        if (angle) {
            if (ch === ">") break;
            if (ch === "<") return null;
        } else if (ch === "(") depth++;
        else if (ch === ")") {
            if (!depth) break;
            depth--;
        } else if (/\s/.test(ch)) break;
    }
    if (depth || end === from || (angle && line[end] !== ">")) return null;
    const target = line.slice(from, end).replace(/\\([()<>\\])/g, "$1");
    if (angle) end++;
    const tail = /^(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/.exec(line.slice(end));
    return tail ? { target, end: end + tail[0].length } : null;
}

// NAV-18. Match paired brackets within the same small mouse window as the
// destination parser. A task checkbox or an unrelated [aside] is not part
// of a later label. A linked image follows its enclosing link, as in Reader.
function markdownTarget(line: string, col: number, clippedStart: boolean, clippedEnd: boolean): string | null | undefined {
    const labels: number[] = [];
    let match: string | undefined;
    for (let i = 0; i < line.length; i++) {
        if (line[i] === "\\") { i++; continue; }
        if (line[i] === "[") { labels.push(i); continue; }
        if (line[i] !== "]") continue;
        const open = labels.pop();
        if (line[i + 1] !== "(") continue;
        let start = i + 2;
        while (start < line.length && /\s/.test(line[start])) start++;
        const link = destination(line, start);
        if (!link) continue;
        if (open === undefined) {
            // An incomplete label can contain what looks like a bare URL.
            // Never promote it (or an explicit local path) to a website.
            if (clippedStart && col < link.end) return null;
            continue;
        }
        const image = open > 0 && line[open - 1] === "!";
        if (col >= open - (image ? 1 : 0) && (col < link.end || (col === link.end && col === line.length))) {
            match = link.target;
        }
        // A link may contain an image, but cannot contain another link.
        if (!image) labels.length = 0;
        i = link.end - 1;
    }
    if (match === undefined && clippedEnd && labels.some((open) => open <= col)) return null;
    return match;
}

function bareTarget(token: string): string {
    let depth = 0;
    let end = 0;
    for (; end < token.length; end++) {
        if (token[end] === "(") depth++;
        if (token[end] === ")" && --depth < 0) break;
    }
    return token.slice(0, end).replace(/[.,;:!?'"]+$/, "");
}

/** `#50%` is not valid percent-encoding: take it as written instead of failing. */
function decodeAnchor(anchor: string): string {
    try {
        return decodeURIComponent(anchor);
    } catch {
        return anchor;
    }
}

function classify(href: string, bare = false): EditorLink | null {
    const h = href.trim();
    if (!h) return null;
    if (/^(https?:|mailto:)/i.test(h)) return { kind: "url", target: h };
    if (bare && /^www\./i.test(h)) return { kind: "url", target: `https://${h}` };
    if (h.startsWith("#")) return h.length > 1 ? { kind: "anchor", target: decodeAnchor(h.slice(1)) } : null;
    // Any other scheme (javascript:, file:, data:) is never followed.
    if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return null;
    return { kind: "relative", target: h };
}

const LINK_WINDOW = 500;

/** The link covering 0-based column `col` of `line`, or null.
 *  Bounded to a ±500-char window around `col` so huge minified/long lines
 *  cannot trigger quadratic regex backtracking during Ctrl+mousemove. */
export function linkAt(line: string, col: number): EditorLink | null {
    if (col < 0 || col > line.length) return null;
    const winStart = Math.max(0, col - LINK_WINDOW);
    const winEnd = Math.min(line.length, col + LINK_WINDOW);
    const slice = winStart === 0 && winEnd === line.length ? line : line.slice(winStart, winEnd);
    const localCol = col - winStart;
    const covers = (start: number, end: number) =>
        localCol >= start && (localCol < end || (localCol === end && col === line.length));
    const within = (m: RegExpMatchArray) => m.index !== undefined && covers(m.index, m.index + m[0].length);
    const href = markdownTarget(slice, localCol, winStart > 0, winEnd < line.length);
    if (href === null) return null;
    if (href !== undefined) return classify(href);
    for (const m of slice.matchAll(WIKILINK)) {
        if (!within(m)) continue;
        const open = winStart + m.index!;
        // An Obsidian image embed or escaped literal must never reach
        // the note search and "Create … .md" flow. NAV-18.
        if (line[open - 1] === "!" || isEscaped(line, open, Math.max(0, open - LINK_WINDOW))) return null;
        const target = (m[2] === undefined ? m[1] : m[1].replace(/\\$/, "")).trim();
        return target ? { kind: "wikilink", target } : null;
    }
    for (const m of slice.matchAll(AUTOLINK)) {
        if (within(m)) return classify(m[1]);
    }
    for (const m of slice.matchAll(BARE_URL)) {
        if (!within(m)) continue;
        // Do not navigate to a truncated fragment of an oversized address.
        if (winEnd < line.length && m.index! + m[0].length === slice.length) continue;
        const url = bareTarget(m[0]);
        if (/^www\./i.test(url)) {
            const at = winStart + m.index!;
            const before = line.slice(Math.max(0, at - LINK_WINDOW), at);
            if (/(?:\]\(\s*<?|[\\/@.:_-])$/.test(before)) continue;
        }
        if (covers(m.index!, m.index! + url.length) && !/^(?:https?:\/\/|www)$/i.test(url)) return classify(url, true);
    }
    return null;
}
