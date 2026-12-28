/**
 * Pure helpers for `[[wikilink]]` autocomplete. Kept out of the editor so the
 * matching and ranking can be unit-tested without a CodeMirror instance.
 */

import { isDocumentPath } from "./documentPaths";
import { isEscaped } from "./editorLinks";

/**
 * Detect an open `[[` immediately before the cursor on the current line.
 * Returns the offset (within `textBefore`) where the link target starts and the
 * text typed so far, or null when the cursor isn't inside a wikilink target.
 *
 * Stops at an alias or heading, a closing bracket or a line break.
 */
export function matchWikilinkPrefix(textBefore: string): { from: number; query: string } | null {
  const opening = textBefore.lastIndexOf("[[");
  if (opening < 0 || textBefore[opening - 1] === "!" || isEscaped(textBefore, opening)) return null;
  const query = textBefore.slice(opening + 2);
  if (/[\[\]\r\n|#]/.test(query)) return null;
  return { from: opening + 2, query };
}

/** Respect closing brackets already supplied by the editor or by the user. */
export function completeWikilink(name: string, after: string): { insert: string; caret: number } {
  // The source uses "#" to start a heading. Preserve literal percent
  // escapes too, so e.g. "C#" and "C%23" stay distinct. WIKI-04.
  name = name.replace(/%(?=2[35])|#/g, (ch) => ch === "#" ? "%23" : "%25");
  if (after.startsWith("|") || after.startsWith("#")) return { insert: name, caret: name.length };
  const missing = after.startsWith("]]") ? "" : after.startsWith("]") ? "]" : "]]";
  return { insert: name + missing, caret: name.length + 2 };
}

/**
 * Filter and rank candidate file names against a query. Prefix matches rank
 * above mid-string matches; ties break by match position, then length, then
 * alphabetically. An empty query returns everything (capped), so just typing
 * `[[` lists the folder.
 */
export function rankFileNames(names: string[], query: string, limit = 50): string[] {
  const q = query.toLowerCase();
  const scored: { name: string; rank: number; idx: number; len: number }[] = [];
  for (const name of names) {
    const idx = name.toLowerCase().indexOf(q);
    if (q && idx === -1) continue;
    scored.push({ name, rank: q === "" || idx === 0 ? 0 : 1, idx: idx < 0 ? 0 : idx, len: name.length });
  }
  scored.sort(
    (a, b) => a.rank - b.rank || a.idx - b.idx || a.len - b.len || a.name.localeCompare(b.name)
  );
  return scored.slice(0, limit).map((s) => s.name);
}

/** Only shorten names the relative lookup can recover directly. */
export function toWikiName(fileName: string): string {
  const bare = fileName.replace(/\.(md|markdown)$/, "");
  return !bare || bare.trim() !== bare || bare === "." || bare === ".." ||
    isDocumentPath(bare) ? fileName : bare;
}

/** WIKI-04. Compute ambiguity before excluding the active note. If the
 * active file is Foo.md and we offer Foo.markdown as [[Foo]], the link
 * takes the user straight back to the current note. Keep both extensions. */
export function wikiCompletionEntries(
  entries: readonly { name: string; path: string; is_dir?: boolean }[],
): { name: string; path: string }[] {
  const notes = entries.filter(({ is_dir, name }) => !is_dir && isDocumentPath(name)
    && name === name.trim() && !/[\[\]|\\/:\u0000-\u001f]/.test(name));
  const counts = new Map<string, number>();
  for (const { name } of notes) {
    const key = name.replace(/\.(md|markdown)$/i, "").toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return notes.map(({ name, path }) => {
    const short = toWikiName(name);
    return { name: counts.get(short.toLowerCase()) === 1 ? short : name, path };
  });
}
