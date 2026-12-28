/**
 * A table of contents inside the document. TOC-05.
 *
 * Two forms, because both are in everyday use:
 *
 * - The "Insert table of contents" command writes a real linked list between
 *   `<!-- toc -->` markers (the markdown-toc / VS Code convention). It renders
 *   on GitHub and everywhere else, and running the command again refreshes it.
 * - A `[TOC]` line (Typora and many static-site tools) renders as the same list
 *   in the preview only; the source keeps the marker.
 *
 * Anchors follow the preview's ids: the GitHub slug, `{#custom}` when there is
 * one, and -1, -2… on repeats (dedupeHeadingIds).
 */

import { extractHeadings, headingIdAllocator, slugify } from "./outline";
import { createFenceTracker } from "./codeFence";
import { parseFrontmatter } from "./frontmatter";
import { stripNoteComments } from "./remarkNoteSyntax";

export const TOC_START = "<!-- toc -->";
export const TOC_END = "<!-- tocstop -->";

const MARKER_LINE = /^\s*\[toc\]\s*$/i;

/** Is this paragraph exactly a `[TOC]` marker? */
export const isTocMarker = (text: string): boolean => MARKER_LINE.test(text);

const escapeLabel = (text: string) => text.replace(/([[\]\\])/g, "\\$1");

/** The linked list for `content`, or "" without headings. A lone H1 is the
 *  document's title, not a section of it, so it stays out of the list. */
export function tocMarkdown(content: string): string {
    const headings = extractHeadings(content);
    const allocate = headingIdAllocator();
    const entries = headings.map((heading) => {
        const base = heading.customId ?? (slugify(heading.text) || "section");
        return { ...heading, id: allocate(base) };
    });
    const isLoneTitle = entries.length > 1 && entries[0].level === 1 && entries.filter((e) => e.level === 1).length === 1;
    const listed = isLoneTitle ? entries.slice(1) : entries;
    if (listed.length === 0) return "";
    const top = listed.reduce((level, e) => Math.min(level, e.level), 6);
    return listed.map((e) => `${"  ".repeat(e.level - top)}- [${escapeLabel(e.text)}](#${e.id})`).join("\n");
}

export interface TocEdit {
    from: number;
    to: number;
    insert: string;
}

// Only these lines can have come from tocMarkdown. A hand-written paragraph
// between marker examples must never be replaced, even if both markers are
// on their own lines. TOC-06.
const GENERATED_LINK = /^(?:  ){0,5}- \[(?:\\[\\[\]]|[^\[\]\\])+\]\(#[\p{L}\p{N}_-]+\)$/u;

/** Refresh one unambiguous managed list, or insert safely at the caret. */
export function upsertToc(content: string, caret: number): TocEdit | null {
    const { body } = parseFrontmatter(content);
    const fenced = createFenceTracker();
    const lines = body.split("\n");
    const visible = body.includes("%%") ? stripNoteComments(body).split("\n") : lines;
    let offset = content.length - body.length;
    let safeCaret = false;
    let start = -1;
    let end = -1;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\r$/, "");
        const protectedLine = fenced(visible[i]) || visible[i] !== lines[i] || /^(?: {4}| {0,3}\t)/.test(line);
        if (caret >= offset && caret <= offset + line.length) safeCaret = !protectedLine;
        if (!protectedLine && line === TOC_START) {
            if (start !== -1) return null;
            start = offset;
        } else if (!protectedLine && line === TOC_END) {
            if (start === -1 || end !== -1) return null;
            end = offset + line.length;
        } else if (start !== -1 && end === -1 && line.trim() && !GENERATED_LINK.test(line)) {
            return null;
        }
        offset += lines[i].length + 1;
    }
    if (start !== -1 ? end === -1 : !safeCaret) return null;
    const list = tocMarkdown(content);
    if (!list) return null;
    const eol = content.match(/\r?\n/)?.[0] ?? "\n";
    const block = [TOC_START, "", ...list.split("\n"), "", TOC_END].join(eol);
    if (start !== -1) return { from: start, to: end, insert: block };
    // If the cursor is in prose, keep the markers on standalone lines so the
    // next refresh finds this very table, without deleting adjacent text.
    const before = caret > 0 && content[caret - 1] !== "\n" ? eol + eol : "";
    const after = caret < content.length && !/^[\r\n]/.test(content[caret]) ? eol + eol : "";
    return { from: caret, to: caret, insert: before + block + after };
}
