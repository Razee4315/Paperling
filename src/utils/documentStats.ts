/**
 * Pure markdown-document statistics. Strips frontmatter and code blocks before
 * counting prose-y things (words, sentences) so a fenced code listing doesn't
 * inflate the word count. Headings and links inside examples are excluded
 * from the document structure for the same reason.
 *
 * `countWords` / `countSourceWords` are THE word counters for the whole app —
 * the status bar, the stats dialog, and selection counts all route through
 * here so every surface shows the same number (STATS-01).
 */

import { parseFrontmatter } from "./frontmatter";

export interface DocumentStats {
    chars: number;
    charsNoSpaces: number;
    words: number;
    sentences: number;
    paragraphs: number;
    lines: number;
    headings: number;
    links: number;
    images: number;
    codeBlocks: number;
    readingTimeMin: number;
}

const stripFrontmatter = (s: string): string =>
    s.startsWith("---") ? parseFrontmatter(s).body : s;
const stripInlineCode = (s: string): string =>
    s.includes("`") ? s.replace(/`[^`\n]*`/g, "") : s;

/**
 * Remove fenced code blocks line-by-line. Handles both ``` and ~~~ fences and
 * treats an unclosed fence as running to the end of the document (matching how
 * markdown renderers display it). Returns the prose lines plus the number of
 * fenced blocks encountered (an unclosed trailing fence still counts as one).
 */
function stripFencedCode(s: string): { text: string; blocks: number } {
    if (!s.includes("```") && !s.includes("~~~")) return { text: s, blocks: 0 };
    const lines = s.split("\n");
    const out: string[] = [];
    let fence: string | null = null;
    let blocks = 0;
    for (const line of lines) {
        const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)\r?$/);
        if (fence) {
            // As in codeFence.ts, a shorter fence or a marker with an
            // info string cannot finish the block. Count only openers.
            if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
            continue;
        }
        if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
            fence = marker[1];
            blocks++;
            out.push("");
        } else out.push(line);
    }
    return { text: out.join("\n"), blocks };
}

// CJK ideographs + kana: these scripts don't use spaces, so each character
// counts as one word (the convention used by Word, Pages, and iA Writer).
// Matches [⺀-⻿぀-ヿ㇀-㇯㐀-䶿一-鿿豈-﫿].
function isCjkCode(code: number): boolean {
    return (
        (code >= 0x4E00 && code <= 0x9FFF) ||
        (code >= 0x3400 && code <= 0x4DBF) ||
        (code >= 0x3040 && code <= 0x30FF) ||
        (code >= 0x2E80 && code <= 0x2EFF) ||
        (code >= 0x31C0 && code <= 0x31EF) ||
        (code >= 0xF900 && code <= 0xFAFF)
    );
}

const ASTRAL_IDEOGRAPH = /\p{Unified_Ideograph}/u;
const UNICODE_WORD_CHAR = /[\p{L}\p{N}]/u;
const NON_ASCII_SPACE = /\s/;

function isAsciiSpace(code: number): boolean {
    return code === 32 || (code >= 9 && code <= 13);
}

/**
 * Count words in already-stripped prose. A token only counts when it contains
 * at least one letter or digit — so leftover markdown syntax tokens (`#`,
 * `-`, `|`, `---`, `**`) never inflate the count, while `**bold**` attached
 * to a word still counts as one word. CJK characters count individually.
 *
 * Single-pass zero-array scanner: avoids allocating intermediate CJK match
 * arrays, replaced strings, and split-token arrays on large documents.
 */
export function countWords(prose: string): number {
    const len = prose.length;
    if (len === 0) return 0;
    let words = 0;
    let tokenHasWordChar = false;
    for (let i = 0; i < len; i++) {
        const code = prose.charCodeAt(i);
        if (code < 128) {
            if (isAsciiSpace(code)) {
                if (tokenHasWordChar) {
                    words++;
                    tokenHasWordChar = false;
                }
            } else if (
                !tokenHasWordChar &&
                ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57))
            ) {
                tokenHasWordChar = true;
            }
            continue;
        }
        if (isCjkCode(code)) {
            if (tokenHasWordChar) {
                words++;
                tokenHasWordChar = false;
            }
            words++;
            continue;
        }
        const point = prose.codePointAt(i)!;
        const ch = point > 0xFFFF ? prose.slice(i, ++i + 1) : prose[i];
        if (point > 0xFFFF && ASTRAL_IDEOGRAPH.test(ch)) {
            words += tokenHasWordChar ? 2 : 1;
            tokenHasWordChar = false;
        } else if (NON_ASCII_SPACE.test(ch)) {
            if (tokenHasWordChar) {
                words++;
                tokenHasWordChar = false;
            }
        } else if (!tokenHasWordChar && UNICODE_WORD_CHAR.test(ch)) {
            tokenHasWordChar = true;
        }
    }
    if (tokenHasWordChar) words++;
    return words;
}

/**
 * Word count for a full markdown source: strips frontmatter, fenced code and
 * inline code first, then counts prose words. This is what the status bar
 * shows; computeStats() uses the same pipeline so the numbers always agree.
 */
export function countSourceWords(source: string): number {
    if (!source) return 0;
    const { text } = stripFencedCode(stripFrontmatter(source));
    return countWords(stripInlineCode(text));
}

// Honorifics also precede capitalised names.
const ABBREV_RE = /\b(?:e\.g|i\.e|etc|vs|cf|Mr|Mrs|Ms|Dr|Prof|St|No|Fig|approx)\.(?=\s+[a-z(])|\b(?:Mr|Mrs|Ms|Dr|Prof)\.(?=\s+\p{Lu})/gu;

/** Latin terminal punctuation needs whitespace/EOL, CJK punctuation does not. */
const SENTENCE_END_RE = /(?<![.!?])[.!?]+(?=\s|$)|[。！？]+/g;
const PARAGRAPH_GAP_RE = /\n\s*\n+/g;
const HEADING_RE = /^ {0,3}#{1,6}[ \t]+\S/gm;
const INLINE_LINK_RE = /(?<!\!)\[[^\[\]\n]*\]\([^)\n]+\)/g;
const REF_LINK_RE = /(?<!\!)\[[^\[\]\n]+\]\[[^\[\]\n]*\]/g;
const AUTO_LINK_RE = /<https?:\/\/[^>\s]+>/g;
const WIKI_LINK_RE = /\[\[[^\[\]\n]+\]\]/g;
const IMAGE_RE = /!\[[^\[\]\n]*\]\([^)\n]+\)/g;

function countRegexMatches(text: string, re: RegExp): number {
    re.lastIndex = 0;
    let count = 0;
    while (re.exec(text) !== null) count++;
    return count;
}

export function computeStats(source: string): DocumentStats {
    let lines = source.length === 0 ? 0 : 1;
    let charsNoSpaces = 0;
    for (let i = 0; i < source.length; i++) {
        const code = source.charCodeAt(i);
        if (code === 10) {
            lines++;
            continue;
        }
        if (code < 128) {
            if (!isAsciiSpace(code)) charsNoSpaces++;
        } else if (!NON_ASCII_SPACE.test(source[i])) {
            charsNoSpaces++;
        }
    }

    const body = stripFrontmatter(source);
    const { text: noFences, blocks: codeBlocks } = stripFencedCode(body);
    const prose = stripInlineCode(noFences);

    const trimmed = prose.trim();
    const words = countWords(trimmed);

    let sentences = 0;
    if (trimmed.length > 0) {
        const ends = countRegexMatches(trimmed, SENTENCE_END_RE);
        const abbrevs = countRegexMatches(trimmed, ABBREV_RE);
        sentences = Math.max(ends - abbrevs, 0);
        if (sentences === 0) sentences = 1;
    }

    const paragraphs = trimmed.length === 0
        ? 0
        : 1 + countRegexMatches(trimmed, PARAGRAPH_GAP_RE);

    const headings = countRegexMatches(prose, HEADING_RE);
    // Links: inline [t](u), reference [t][ref], autolink <http://…>, wikilink [[t]].
    const inlineLinks = countRegexMatches(prose, INLINE_LINK_RE);
    const refLinks = countRegexMatches(prose, REF_LINK_RE);
    const autoLinks = countRegexMatches(prose, AUTO_LINK_RE);
    const wikiLinks = countRegexMatches(prose, WIKI_LINK_RE);
    const links = inlineLinks + refLinks + autoLinks + wikiLinks;
    const images = countRegexMatches(prose, IMAGE_RE);

    return {
        chars: source.length,
        charsNoSpaces,
        words,
        sentences,
        paragraphs,
        lines,
        headings,
        links,
        images,
        codeBlocks,
        readingTimeMin: words / 200,
    };
}
