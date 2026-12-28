import { createFenceTracker } from "./codeFence";
import { isDocumentPath, isUnsafeRelativePath } from "./documentPaths";
import { parseFrontmatter } from "./frontmatter";
import { extractHeadings, headingIdAllocator, slugify } from "./outline";
import { stripNoteComments } from "./remarkNoteSyntax";

/**
 * Obsidian-style wikilink anchors (NAV-09): `[[Note#Heading]]`,
 * `[[Note#^block-id]]` and same-note `[[#Heading]]`. The whole target used to
 * be treated as a file name, so clicking `[[Note#Section]]` offered to CREATE
 * "Note#Section.md".
 */

// WIKI-04. Only these two filename escapes belong to [[...]]. Do not
// reinterpret a literal "%20", a separator, or a filesystem traversal.
function decodeWikiName(value: string): string {
    return value.replace(/%23|%25/g, (escape) => escape === "%23" ? "#" : "%");
}

/** Split before decoding: a filename or a heading may itself contain "#". */
export function splitWikilinkTarget(target: string): { file: string; anchor: string | null } {
    const hash = target.indexOf("#");
    const file = decodeWikiName((hash < 0 ? target : target.slice(0, hash)).trim());
    let anchor = hash < 0 ? "" : target.slice(hash + 1).trim();
    try { anchor = decodeURIComponent(anchor); }
    catch { anchor = decodeWikiName(anchor); } // e.g. "C%23 at 50%"
    return { file, anchor: anchor || null };
}

/** Display label for a wikilink with no alias, the way Obsidian shows it. */
export function wikilinkLabel(target: string): string {
    // This label is embedded directly in Markdown. A general URL decode
    // here could introduce closing brackets or other Markdown syntax.
    const hash = target.indexOf("#");
    if (hash < 0) return decodeWikiName(target.trim());
    const file = decodeWikiName(target.slice(0, hash).trim());
    const anchor = target.slice(hash + 1).trim();
    if (!anchor || anchor.startsWith("^")) return file || anchor;
    const heading = decodeWikiName(anchor.slice(anchor.lastIndexOf("#") + 1).trim() || anchor);
    return file ? `${file} › ${heading}` : heading;
}

const normalizeHeading = (s: string) =>
    s
        .toLowerCase()
        .replace(/[*_`~[\]]/g, "")
        .replace(/\s+/g, " ")
        .trim();

/**
 * 1-based source line an anchor points at, or null. Headings match by text
 * (case/format-insensitive; full heading before the last path step); `^id`
 * matches a line ending in ` ^id`. Lines inside code fences are ignored.
 */
export function findAnchorLine(content: string, anchor: string): number | null {
    if (anchor.startsWith("^")) {
        const block = anchor.trim();
        if (!/^\^[^\s^]+$/.test(block)) return null;
        const { body } = parseFrontmatter(content);
        const offset = content.slice(0, content.length - body.length).split("\n").length;
        const inFence = createFenceTracker();
        const lines = stripNoteComments(body).split("\n");
        const idx = lines.findIndex((line) => {
            if (inFence(line)) return false;
            const text = line.trimEnd();
            return text === block || (text.endsWith(block) && /\s/.test(text[text.length - block.length - 1]));
        });
        return idx === -1 ? null : idx + offset;
    }
    // Match the outline and generated TOC, including duplicate slugs,
    // explicit IDs, setext headings, comments and long fences. NAV-15.
    // NAV-20. A decoded fragment like "C# basics" is a heading, not
    // automatically an Obsidian path to the unrelated heading "basics".
    const full = anchor.trim();
    if (!full) return null;
    const target = full.slice(full.lastIndexOf("#") + 1).trim();
    const entireHeading = full !== target ? normalizeHeading(full) : null;
    const wanted = normalizeHeading(target);
    let nestedHeading: { length: number; line: number } | null = null;
    let nestedId: number | null = null;
    const allocate = headingIdAllocator();
    let fallback: number | null = null;
    for (const heading of extractHeadings(content)) {
        const id = allocate(heading.customId ?? (slugify(heading.text) || "section"));
        const text = normalizeHeading(heading.text);
        if (entireHeading === text) return heading.line;
        // [[Note#Languages#C%23]] still ends with the heading "C#".
        if (entireHeading && text.includes("#") && text.length > (nestedHeading?.length ?? 0) &&
            entireHeading.endsWith("#" + text)) {
            nestedHeading = { length: text.length, line: heading.line };
        }
        if (!target) continue;
        if (id === target) {
            if (entireHeading == null) return heading.line;
            nestedId = heading.line;
        }
        if (fallback == null && (text === wanted || id.toLowerCase() === target.toLowerCase())) {
            fallback = heading.line;
        }
    }
    return nestedHeading?.line ?? nestedId ?? fallback;
}

/** Never probe a dotfile or another non-note as a fallback for a bare
 *  wikilink. Explicit supported extensions should stay intact. WIKI-03. */
export function wikilinkCandidates(relative: string): string[] {
    if (isUnsafeRelativePath(relative) || /[:\u0000-\u001f]/.test(relative) ||
        relative.split(/[\\/]/).some((part) => !part.trim() || /^\.{1,2}\s*$/.test(part))) return [];
    return isDocumentPath(relative) ? [relative] : [relative + ".md", relative + ".markdown"];
}

export function stripDocumentExtension(path: string): string {
    return isDocumentPath(path) ? path.slice(0, path.lastIndexOf(".")) : path;
}

/**
 * Resolve a wikilink target (`[[Welcome]]` or `[[Projects/Roadmap]]`) against
 * already-open tabs when no workspace folder is open or the active note lives
 * in a deeper subfolder than the linked tab. WIKI-02.
 */
export function matchOpenTabForWikilink(
    tabs: ReadonlyArray<{ filePath: string | null }>,
    targetSlash: string,
): string | null {
    return matchWorkspaceNote(tabs.flatMap(({ filePath }) =>
        filePath && isDocumentPath(filePath) ? [{ name: filePath, path: filePath }] : [],
    ), targetSlash, true);
}

export interface WorkspaceNote {
    name: string;
    path: string;
    is_dir?: boolean;
}

export type WorkspaceListing = WorkspaceNote[] | { files: WorkspaceNote[]; partial: boolean };

/** Prefer exact spelling even if another case variant appears first in the
 * directory listing. Keep the case-insensitive fallback for existing vaults.
 * Qualified links must match their whole subpath, never just a basename. */
export function matchWorkspaceNote(
    entries: readonly WorkspaceNote[],
    target: string,
    absolutePaths = false,
): string | null {
    const wanted = target.replace(/\\/g, "/").trim();
    if (!wanted) return null;
    const folded = wanted.toLowerCase();
    // [[Foo.md]] is explicit. It must never resolve to Foo.md.md
    // through the stem fallback, even if the latter is already open.
    const explicit = isDocumentPath(wanted);
    const levels = wanted.split("/").length;
    let best: { rank: number; length: number; path: string } | null = null;
    for (const { name, path, is_dir } of entries) {
        if (is_dir || !isDocumentPath(name)) continue;
        const normalized = name.replace(/\\/g, "/");
        const candidate = absolutePaths || levels === 1 ? normalized.split("/").slice(-levels).join("/") : normalized;
        const stem = explicit ? "" : stripDocumentExtension(candidate);
        const rank = candidate === wanted ? 0 : stem === wanted ? 1
            : candidate.toLowerCase() === folded ? 2 : stem.toLowerCase() === folded ? 3 : -1;
        if (rank < 0) continue;
        if (!best || rank < best.rank || (rank === best.rank &&
            (name.length < best.length || (name.length === best.length && path < best.path)))) {
            best = { rank, length: name.length, path };
        }
    }
    return best?.path ?? null;
}
