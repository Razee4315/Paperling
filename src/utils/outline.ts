/**
 * Headings for the outline panel, read from the markdown source. TOC-03.
 *
 * The outline used to show the raw source of each heading ("**Setup** for
 * [Windows](https://…) {#win} ##"), missed setext headings (`Title` over a
 * `===` line) and accepted `#` lines indented like code. Lines are 1-based
 * and content-relative, the same numbering the editor and preview use.
 */

import { stripInlineMarkdown } from "./saveName";
import { parseFrontmatter } from "./frontmatter";
import { stripNoteComments } from "./remarkNoteSyntax";

export interface OutlineHeading {
    text: string;
    level: number;
    line: number;
    /** The `{#custom-id}` written on the heading, when there is one. */
    customId?: string;
}

/** Slugify heading text into a stable, URL-safe id (GitHub-style). Unicode
 *  letters/digits (CJK, Cyrillic, accented Latin) are kept so those headings
 *  get distinct anchors and in-document links can resolve — the old ASCII-only
 *  class collapsed every CJK heading to `section`, `section-1`, … (NAV-06). */
export const slugify = (text: string): string =>
    text
        .toLowerCase()
        .trim()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");

/** Allocate in document order. A generated "a-1" is already taken when
 *  the author subsequently names a heading "A-1" (and vice versa). NAV-09. */
export function headingIdAllocator(): (base: string) => string {
    const next = new Map<string, number>();
    return (base) => {
        let index = next.get(base) ?? 0;
        let id = base;
        while (next.has(id)) id = `${base}-${++index}`;
        next.set(base, index);
        next.set(id, 0);
        return id;
    };
}

const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const CUSTOM_ID = /[ \t]*\{#([A-Za-z][A-Za-z0-9_-]*)\}[ \t]*$/;

/** Can this line be (part of) a setext heading's paragraph? */
const isParagraphLine = (line: string) =>
    line.trim() !== "" &&
    !/^(?: {4}| {0,3}\t)/.test(line) &&
    !ATX.test(line) &&
    !/^\s*([-*+]|\d+[.)])(\s|$)/.test(line) &&
    !/^\s*>/.test(line) &&
    !FENCE.test(line) &&
    !/^\s*\|/.test(line) &&
    !SETEXT_UNDERLINE.test(line);

const clean = (raw: string) => stripInlineMarkdown(raw.replace(CUSTOM_ID, "")).trim();

export function extractHeadings(content: string): OutlineHeading[] {
    const { body } = parseFrontmatter(content);
    const offset = content.length - body.length;
    const startLine = (content.slice(0, offset).match(/\n/g) ?? []).length;
    const visible = stripNoteComments(body);
    const lines = (visible.includes("\r") ? visible.replace(/\r\n?/g, "\n") : visible).split("\n");
    const out: OutlineHeading[] = [];
    let i = 0;
    let fence: { char: string; len: number } | null = null;
    let htmlComment = false;
    // Earliest line that may belong to a setext paragraph above the current
    // line; updated after frontmatter, fences, ATX and setext headings so
    // isParagraphLine only runs backwards when a rare SETEXT_UNDERLINE appears.
    let blockFloor = i;
    for (; i < lines.length; i++) {
        const line = lines[i];
        let first = 0;
        while (first < 3 && line.charCodeAt(first) === 32) first++;
        const ch = line.charCodeAt(first);
        if (fence) {
            if (ch === 96 || ch === 126) {
                const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
                if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
                    fence = null;
                    blockFloor = i + 1;
                }
            }
            continue;
        }
        // TOC-07. HTML comment blocks start at most three spaces in and
        // consume the whole closing line. Ignore Markdown (including fence
        // markers) inside them, while keeping the original source indices.
        if (htmlComment || (ch === 60 && line.startsWith("<!--", first))) {
            htmlComment = !line.includes("-->");
            blockFloor = i + 1;
            continue;
        }
        if (ch === 96 || ch === 126) {
            const open = line.match(FENCE);
            if (open && !(ch === 96 && line.slice(open[0].length).includes("`"))) {
                fence = { char: open[1][0], len: open[1].length };
                blockFloor = i + 1;
                continue;
            }
        }
        if (ch === 35) {
            const atx = line.match(ATX);
            if (atx) {
                const text = clean(atx[2] ?? "");
                const customId = atx[2]?.match(CUSTOM_ID)?.[1];
                if (text) out.push({ text, level: atx[1].length, line: startLine + i + 1, ...(customId ? { customId } : {}) });
                blockFloor = i + 1;
                continue;
            }
        }
        if (ch === 61 || ch === 45) {
            const underline = line.match(SETEXT_UNDERLINE);
            if (underline) {
                let start = i;
                while (start > blockFloor && isParagraphLine(lines[start - 1])) start--;
                if (start < i) {
                    const raw = lines.slice(start, i).map((l) => l.trim()).join(" ");
                    const text = clean(raw);
                    const customId = raw.match(CUSTOM_ID)?.[1];
                    if (text) out.push({ text, level: underline[1][0] === "=" ? 1 : 2, line: startLine + start + 1, ...(customId ? { customId } : {}) });
                }
                blockFloor = i + 1;
                continue;
            }
        }
    }
    return out;
}
