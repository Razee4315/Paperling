// Folder search shares this matcher across drafts, replacement and the
// development backend. Keep it free of IPC, editor and UI dependencies.
export interface SearchMatch {
    line: number;
    text: string;
}

/** Literal (non-regex) matcher honoring the search's case toggle (GS-03).
 *  Counting and replacing share it, so the reported count can't disagree
 *  with what was actually replaced. */
function literalRegex(query: string, caseSensitive: boolean): RegExp {
    const esc = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(esc, caseSensitive ? "gu" : "giu");
}

// GS-16. Fold only the needle. A case-insensitive property escape also
// considers U+0345 a letter (it folds to iota). Rust checks the original
// neighboring code points, so boundary tests use a separate, caseful regex.
const WORD = /[\p{L}\p{N}_]/u;
function isWordAt(text: string, at: number): boolean {
    const unit = text.charCodeAt(at);
    if (unit < 128) return unit === 95 || (unit >= 48 && unit <= 57)
        || (unit >= 65 && unit <= 90) || (unit >= 97 && unit <= 122);
    const prev = text.charCodeAt(at - 1);
    const start = unit >= 0xdc00 && unit <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff ? at - 1 : at;
    const point = text.codePointAt(start);
    return point !== undefined && WORD.test(String.fromCodePoint(point));
}

function nextLiteral(re: RegExp, content: string, wholeWord: boolean): RegExpExecArray | null {
    for (let hit; (hit = re.exec(content)) !== null;) {
        if (!wholeWord || (!isWordAt(content, hit.index - 1) && !isWordAt(content, re.lastIndex))) return hit;
        // Rejected hits may overlap a valid one. Skip only positions
        // with a word character to the left, so a long run of letters
        // does not repeatedly compare the entire needle at each offset.
        let start = hit.index;
        do {
            start += content.codePointAt(start)! > 0xffff ? 2 : 1;
        } while (start < content.length && isWordAt(content, start - 1));
        re.lastIndex = start;
    }
    return null;
}

/** Replace every occurrence; returns the new text and how many were replaced. */
export function replaceLiteral(
    content: string,
    query: string,
    replacement: string,
    caseSensitive: boolean,
    wholeWord = false,
    maxUnits = Infinity,
): { text: string; count: number } {
    const { text, count } = planLiteralReplacement(content, query, replacement, caseSensitive, wholeWord, maxUnits);
    return { text, count };
}

/** GS-18. A case-insensitive search can normalize spellings. Check the
 * total against the search snapshot, but report only changed occurrences. */
export function planLiteralReplacement(
    content: string,
    query: string,
    replacement: string,
    caseSensitive: boolean,
    wholeWord: boolean,
    maxUnits: number,
): { text: string; count: number; changed: number } {
    if (!query) return { text: content, count: 0, changed: 0 };
    const re = literalRegex(query, caseSensitive);
    let count = 0;
    let changed = 0;
    let size = content.length * 2;
    for (let hit; (hit = nextLiteral(re, content, wholeWord)) !== null;) {
        count++;
        if (hit[0] !== replacement) changed++;
        size += replacement.length - hit[0].length;
    }
    if (!changed) return { text: content, count, changed };
    if (size > maxUnits) throw new RangeError("Undo limit exceeded");
    // Literal dollars must survive JS substitution syntax.
    if (!wholeWord) return { text: content.replace(re, replacement.replace(/\$/g, "$$$$")), count, changed };

    // Use the same accepted spans as search. Flush in chunks so a file
    // with millions of hits doesn't retain millions of string fragments.
    const chunks: string[] = [];
    const parts: string[] = [];
    let last = 0;
    for (let hit; (hit = nextLiteral(re, content, true)) !== null;) {
        parts.push(content.slice(last, hit.index), replacement);
        last = re.lastIndex;
        if (parts.length >= 1024) {
            chunks.push(parts.join(""));
            parts.length = 0;
        }
    }
    chunks.push(parts.join(""), content.slice(last));
    return { text: chunks.join(""), count, changed };
}

// Keep the live-buffer pass aligned with search_markdown_tree in commands.rs.
export const SEARCH_MAX_RESULTS = 300;
export const SEARCH_MAX_FILES = 5000;
export const SEARCH_MAX_FILE_BYTES = 5 * 1024 * 1024;
const SEARCH_MAX_MATCHES_PER_FILE = 50;
const SEARCH_SNIPPET_CHARS = 240;

// As in Rust's snippet(), count Unicode code points rather than UTF-16 units.
// Bound both slices even when a note consists of one very long line.
function snippet(content: string, start: number, end: number, hit: number): string {
    const context = Math.floor(SEARCH_SNIPPET_CHARS / 3) + 1;
    const prefix = Array.from(content.slice(Math.max(start, hit - 2 * context), hit)).slice(-context);
    const from = hit - prefix.join("").length;
    const chars = Array.from(content.slice(from, Math.min(end, from + 2 * SEARCH_SNIPPET_CHARS)));
    const text = chars.slice(0, SEARCH_SNIPPET_CHARS).join("");
    return ((from > start ? "…" : "") + text + (from + text.length < end ? "…" : "")).trim();
}

// GS-14. Count occurrences separately from displayed lines, including in dirty tabs.
export function searchBuffer(content: string, query: string, caseSensitive: boolean, wholeWord: boolean) {
    const matches: SearchMatch[] = [];
    let match_count = 0;
    let truncated = false;
    if (query) {
        const re = literalRegex(query, caseSensitive);
        let line = 1;
        let start = 0;
        let end = content.indexOf("\n");
        let previousLine = 0;
        for (let hit; (hit = nextLiteral(re, content, wholeWord)) !== null;) {
            match_count++;
            if (truncated) continue;
            while (end >= 0 && end < hit.index) {
                line++;
                start = end + 1;
                end = content.indexOf("\n", start);
            }
            if (previousLine === line) continue;
            previousLine = line;
            if (matches.length >= SEARCH_MAX_MATCHES_PER_FILE) {
                truncated = true;
                continue;
            }
            matches.push({ line, text: snippet(content, start, end < 0 ? content.length : end, hit.index) });
        }
    }
    return { matches, match_count, truncated };
}
