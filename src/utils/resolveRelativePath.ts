import { isDocumentPath } from "./documentPaths";
import { pathSeparators } from "./tabsModel";

/** Strip URL metadata only for filesystem access. Do this before decoding
 * so %23 and %3F inside a filename stay part of its name. The original href
 * is still needed for heading navigation, editing and export. NAV-17. */
export function relativePathPart(href: string): string {
  return href.split(/[?#]/, 1)[0].trim();
}

function relativeSegments(href: string): string[] | null {
  const relative = relativePathPart(href);
  if (!relative || /^[\\/]/.test(relative)) return null;
  const segments: string[] = [];
  for (const raw of relative.split(/[\\/]/)) {
    let segment: string;
    try { segment = decodeURIComponent(raw); } catch { segment = raw; }
    // Only literal separators split a path. Reject schemes, drive letters,
    // control characters and a second path smuggled into one encoded name.
    if (/[\\/:\u0000-\u001f]/.test(segment)) return null;
    if (segment && segment !== ".") segments.push(segment);
  }
  return segments.length ? segments : null;
}

/** Keep Reader and editor link routing aligned with the file picker. */
export function isRelativeNoteHref(href: string): boolean {
  const segments = relativeSegments(href);
  return !!segments && isDocumentPath(segments[segments.length - 1]);
}

/**
 * Resolve a relative markdown link (`note.md`, `sub/note.md`, `../other.md`)
 * against the directory of the currently open file, the way a browser resolves a
 * relative href. Returns an absolute path using the same separator style as
 * `baseFilePath`, or null when there's nothing to resolve.
 *
 * - The query and fragment are omitted from the file path.
 * - `.` and empty segments are skipped; `..` pops a directory (never above root).
 * - Percent-encoding in segments is decoded (`my%20note.md` → `my note.md`).
 */
export function resolveRelativePath(baseFilePath: string, href: string): string | null {
  const segments = relativeSegments(href);
  if (!baseFilePath || !segments) return null;
  // NAV-22. Only restore backslash separators if we actually normalized
  // them. A POSIX name containing a backslash must keep its absolute root.
  const base = pathSeparators(baseFilePath);
  const sep = base === baseFilePath ? "/" : "\\";
  // NAV-21. The entire UNC server/share, including the extended
  // \\?\UNC\ prefix when present, is outside the stack. Treating "?"
  // as the server allowed ".." to select a different network share.
  // Never reinterpret a malformed device path as a Unix root.
  const root = base.startsWith("//")
    ? /^\/\/(?:\?\/(?:UNC\/[^/]+\/[^/]+|[a-z]:)|(?![?.]\/)[^/]+\/[^/]+)\//i.exec(base)?.[0]
    : /^(?:[a-z]:\/|\/)/i.exec(base)?.[0];
  if (!root) return null;
  const parts = base.slice(root.length).split("/").filter(Boolean);
  parts.pop();
  for (const segment of segments) {
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return (root + parts.join("/")).replace(/\//g, sep);
}
