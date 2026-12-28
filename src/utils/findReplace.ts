// Pure find-and-replace primitives, extracted so the editor's find/search
// and replacement logic can be unit-tested in isolation (the component only
// wires these to inputs and the editor). Plain-text and regex modes are both
// supported; invalid regex is treated as "no match" rather than throwing, so a
// half-typed pattern never breaks the editor. QUALITY-01.

export interface FindOptions {
    caseSensitive: boolean;
    regex: boolean;
}

// Limit painted matches and the output allocated by replacement separately.
const MAX_REPLACEMENT_UNITS = 32 * 1024 * 1024;
function checkSize(size: number, max: number): void {
    if (size > max) throw new RangeError("Replacement exceeds the undo budget");
}

export const MAX_FIND_MATCHES = 10_000;
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NON_ASCII = /[^\x00-\x7f]/;

export interface TextMatch {
    from: number;
    to: number;
}

/**
 * Whether `needle` is a usable search pattern. Plain text is always valid; in
 * regex mode a pattern the engine can't compile (a half-typed `[`, a stray
 * `\d++`) is not. Lets the UI tell "invalid pattern" apart from "no matches",
 * which `findAll` collapses into the same empty result.
 */
export function isValidPattern(needle: string, regex: boolean): boolean {
    if (!regex || !needle) return true;
    try {
        new RegExp(needle, "m");
        return true;
    } catch {
        return false;
    }
}

export interface ReplaceResult {
    /** The full document text after the replacement. */
    content: string;
    /** Where the caret should land afterwards. */
    cursor: number;
}

/**
 * All `[from, to)` match spans of `needle` in `haystack`, left to right, one at
 * a time: "replace all" runs over millions of them in a large file. Nothing for
 * an empty needle or invalid regex; advances past zero-width matches, and keeps
 * UTF-16 indices accurate on characters whose `.toLowerCase()` changes length
 * (e.g. Turkish `İ`).
 */
export function* eachMatch(haystack: string, needle: string, caseSensitive: boolean, regex: boolean): Generator<TextMatch, void> {
    if (!needle) return;
    let re: RegExp;
    if (regex) {
        try {
            re = new RegExp(needle, caseSensitive ? "gm" : "gim");
        } catch {
            return;
        }
    } else {
        // FIND-18. Lowercasing Greek sigma depends on its position, and
        // the long s folds to ASCII s without lowercasing to it. Only use
        // the indexOf shortcut when case is exact or both sides are ASCII.
        if (caseSensitive || (!NON_ASCII.test(needle) && !NON_ASCII.test(haystack))) {
            const text = caseSensitive ? haystack : haystack.toLowerCase();
            const word = caseSensitive ? needle : needle.toLowerCase();
            for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + word.length)) {
                yield { from: at, to: at + word.length };
            }
            return;
        }
        re = new RegExp(escapeRegExp(needle), "giu");
    }
    let m: RegExpExecArray | null;
    while ((m = re.exec(haystack)) !== null) {
        yield { from: m.index, to: m.index + m[0].length };
        if (m.index === re.lastIndex) re.lastIndex++; // avoid zero-width loops
    }
}

/** The first `limit` matches as a list; see `eachMatch`. */
export function findAllMatches(haystack: string, needle: string, caseSensitive: boolean, regex: boolean, limit = MAX_FIND_MATCHES): TextMatch[] {
    const result: TextMatch[] = [];
    if (limit <= 0) return [];
    for (const match of eachMatch(haystack, needle, caseSensitive, regex)) {
        result.push(match);
        if (result.length >= limit) break;
    }
    return result;
}

/**
 * All start indices of `needle` in `haystack`, left to right. Returns `[]` for
 * an empty needle or an invalid regex. Matches never overlap: plain mode steps
 * past each hit, and regex mode advances past zero-width matches so a pattern
 * like `a*` can't loop forever.
 */
export function findAll(haystack: string, needle: string, caseSensitive: boolean, regex: boolean): number[] {
    return findAllMatches(haystack, needle, caseSensitive, regex).map((m) => m.from);
}

/**
 * Length of the match that begins exactly at `idx`. Plain mode is just the
 * needle length; regex mode re-runs the pattern anchored at `idx` and returns
 * the matched length there, or `0` if nothing matches at that position (or the
 * regex is invalid).
 */
export function matchLength(haystack: string, idx: number, needle: string, caseSensitive: boolean, regex: boolean): number {
    if (regex) {
        try {
            const re = new RegExp(needle, caseSensitive ? "gm" : "gim");
            re.lastIndex = idx;
            const m = re.exec(haystack);
            return m && m.index === idx ? m[0].length : 0;
        } catch {
            return 0;
        }
    }
    return needle.length;
}

/**
 * Expand `$1`…`$99`, `$<name>`, `$&`, `` $` ``, `$'`, and `$$` in a regex
 * replacement template, mirroring `String.prototype.replace` semantics.
 */
export function expandReplacement(m: RegExpExecArray, template: string, max = MAX_REPLACEMENT_UNITS): string {
    if (!template.includes("$")) {
        checkSize(template.length, max);
        return template;
    }
    const token = (whole: string, g: string) => {
        if (g === "$") return "$";
        if (g === "&") return m[0];
        if (g === "`") return m.input.slice(0, m.index);
        if (g === "'") return m.input.slice(m.index + m[0].length);
        const idx = Number(g);
        if (idx >= 1 && idx < m.length) return m[idx] ?? "";
        // `$12` with fewer than 12 groups is group 1 and a "2". FIND-13.
        const first = Number(g[0]);
        if (g.length === 2 && first >= 1 && first < m.length) return (m[first] ?? "") + g[1];
        return whole;
    };

    // Prefix/suffix tokens can multiply a large note many times over.
    // Check each one before concatenating it to the output.
    const tokens = /\$(\$|&|`|'|[0-9]{1,2}|<)/g;
    const lastNamedEnd = m.groups ? template.lastIndexOf(">") : -1;
    let expanded = "";
    let cursor = 0;
    for (let part; (part = tokens.exec(template)) !== null;) {
        let value: string;
        if (part[1] === "<") {
            // FIND-21. Without named captures (or a closing >), $< is
            // literal. A following $1 or $$ must still be expanded. Only
            // scan up to a terminator when one exists, even on long input.
            if (tokens.lastIndex > lastNamedEnd) continue;
            const end = template.indexOf(">", tokens.lastIndex);
            value = m.groups?.[template.slice(tokens.lastIndex, end)] ?? "";
            tokens.lastIndex = end + 1;
        } else {
            value = token(part[0], part[1]);
        }
        checkSize(expanded.length + (part.index - cursor) + value.length, max);
        expanded += template.slice(cursor, part.index) + value;
        cursor = tokens.lastIndex;
    }
    checkSize(expanded.length + template.length - cursor, max);
    return expanded + template.slice(cursor);
}

/**
 * Replace the single match starting at `start`. In regex mode the pattern must
 * actually match at `start` (and supports `$n`/`$&`/`$$` in the replacement).
 * Returns `null` when there's nothing valid to replace (no match at `start`, a
 * zero-length match, or an invalid regex) so the caller can no-op cleanly.
 */
export function replaceOne(
    content: string,
    start: number,
    query: string,
    replacement: string,
    caseSensitive: boolean,
    regex: boolean
): ReplaceResult | null {
    if (!query || !Number.isInteger(start) || start < 0 || start >= content.length) return null;
    const max = Math.max(MAX_REPLACEMENT_UNITS, content.length);
    let len: number;
    let actual = replacement;

    if (regex) {
        try {
            const re = new RegExp(query, caseSensitive ? "gm" : "gim");
            re.lastIndex = start;
            const m = re.exec(content);
            if (!m || m.index !== start) return null;
            len = m[0].length;
            if (!len) return null;
            actual = expandReplacement(m, replacement, max - (content.length - len));
        } catch (err) {
            if (err instanceof RangeError) throw err;
            return null;
        }
    } else if (caseSensitive) {
        if (!content.startsWith(query, start)) return null;
        len = query.length;
    } else {
        // Check just the requested position, with the same folding as
        // eachMatch, including Unicode characters that fold into ASCII.
        const re = new RegExp(escapeRegExp(query), "iyu");
        re.lastIndex = start;
        const m = re.exec(content);
        if (!m || m.index !== start) return null;
        len = m[0].length;
    }

    if (len === 0) return null;
    checkSize(content.length - len + actual.length, max);
    const next = content.slice(0, start) + actual + content.slice(start + len);
    return { content: next, cursor: start + actual.length };
}

/**
 * Replace every match in `content`, in a single O(N) pass. The caret is kept
 * near the first replacement rather than jumped to the end of the document.
 * Returns `null` when there's nothing to do or the regex is invalid.
 *
 * It replaces exactly what the bar counts: empty regex matches are not shown, so
 * `\d*` must not insert text between all letters. It does not stop at the
 * number of matches the bar can list, though. FIND-12.
 */
export function replaceAllMatches(
    content: string,
    matches: number[],
    query: string,
    replacement: string,
    caseSensitive: boolean,
    regex: boolean
): ReplaceResult | null {
    if (matches.length === 0) return null;

    let updated = "";
    let cursor = 0;
    let firstCaret = -1;
    const max = Math.max(MAX_REPLACEMENT_UNITS, content.length);
    if (regex) {
        let re: RegExp;
        try {
            re = new RegExp(query, caseSensitive ? "gm" : "gim");
        } catch {
            return null;
        }
        let m: RegExpExecArray | null;
        while ((m = re.exec(content)) !== null) {
            if (m[0].length === 0) {
                re.lastIndex++;
                continue;
            }
            const offset = updated.length + m.index - cursor;
            const actual = expandReplacement(m, replacement, max - offset);
            if (firstCaret < 0) firstCaret = offset + actual.length;
            updated += content.slice(cursor, m.index) + actual;
            cursor = m.index + m[0].length;
        }
    } else {
        for (const span of eachMatch(content, query, caseSensitive, false)) {
            const offset = updated.length + span.from - cursor;
            checkSize(offset + replacement.length, max);
            if (firstCaret < 0) firstCaret = offset + replacement.length;
            updated += content.slice(cursor, span.from) + replacement;
            cursor = span.to;
        }
    }
    if (cursor === 0) return null; // no match: every one moves it
    checkSize(updated.length + content.length - cursor, max);
    updated += content.slice(cursor);

    return { content: updated, cursor: firstCaret };
}
