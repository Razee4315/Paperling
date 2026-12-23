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

const WIKILINK = /!?\[\[([^\]|\n]+?)(?:\|[^\]\n]*)?\]\]/g;
// [text](href "title") and ![alt](src); the href stops at whitespace or ")".
const MD_LINK = /!?\[(?:[^\]\n]|\](?!\())*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/g;
const AUTOLINK = /<((?:https?|mailto):[^>\s]+)>/g;
const BARE_URL = /\b(?:https?:\/\/|www\.)[^\s<>()[\]]*[^\s<>()[\].,;:!?'"]/g;

/** `#50%` is not valid percent-encoding: take it as written instead of failing. */
function decodeAnchor(anchor: string): string {
    try {
        return decodeURIComponent(anchor);
    } catch {
        return anchor;
    }
}

function classify(href: string): EditorLink | null {
    const h = href.trim();
    if (!h) return null;
    if (/^(https?:|mailto:)/i.test(h)) return { kind: "url", target: h };
    if (/^www\./i.test(h)) return { kind: "url", target: `https://${h}` };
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
    const within = (m: RegExpMatchArray) => m.index !== undefined && localCol >= m.index && localCol <= m.index + m[0].length;
    for (const m of slice.matchAll(WIKILINK)) {
        if (within(m)) return { kind: "wikilink", target: m[1].trim() };
    }
    for (const m of slice.matchAll(MD_LINK)) {
        if (within(m)) return classify(m[1]);
    }
    for (const m of slice.matchAll(AUTOLINK)) {
        if (within(m)) return classify(m[1]);
    }
    for (const m of slice.matchAll(BARE_URL)) {
        if (within(m)) return classify(m[0]);
    }
    return null;
}
