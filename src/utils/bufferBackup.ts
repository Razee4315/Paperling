/**
 * Crash-recovery persistence for unsaved buffers ("hot exit", HOT-01).
 *
 * The regular session persistence (persistence.ts) stores paths + caret lines
 * only — a crash, power loss, or OS-update reboot lost every unsaved edit.
 * This store mirrors the DIRTY buffers' full text into localStorage, debounced
 * off the tab state, and boot offers it back. Clean buffers are never stored:
 * the file on disk already holds their state, so a stale entry can't shadow
 * newer disk content.
 *
 * localStorage keeps this self-contained (no Tauri dependency, works in the
 * browser dev shell). Bounded: oversized buffers are skipped and the list is
 * capped, so a runaway document can't evict everything else.
 */

export interface BufferBackup {
  /** Absolute path for a saved file, null for an untitled buffer. */
  filePath: string | null;
  fileName: string;
  content: string;
  /** Full baseline text for untitled or legacy backups; omitted in compact saved-path backups. */
  originalContent?: string;
  /** Compact baseline fingerprint for saved-path backups (cuts localStorage JSON payload ~50%). */
  originalHash?: string;
  originalLength?: number;
  cursorLine?: number;
  /** Another program had changed the file and nobody has chosen a version yet. */
  conflict?: boolean;
}

const KEY = "paperling.buffer-backup.v1";
/** Cap on stored buffers — enough for heavy tab users, small on disk. */
const MAX_BUFFERS = 20;
/** Per-buffer cap. Larger buffers are skipped, not truncated: half a document
 *  restored as if whole is worse than not restored. It equals the total budget
 *  below, which already gives smaller notes priority: at 1M, a single long
 *  manuscript was never backed up at all although there was room. HOT-09. */
const MAX_BUFFER_CHARS = 3_000_000;
/** Global budget across all backed-up tabs so multiple large drafts don't fill localStorage quota. */
const MAX_TOTAL_BACKUP_CHARS = 3_000_000;

/** Dual 32-bit (64-bit total) fingerprint so saved-path backups can detect
 *  post-crash disk changes without duplicating the entire file in localStorage. */
function hashText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/** Whether `diskContent` still matches the baseline a backup was edited from.
 *  Supports both legacy `originalContent` entries and compact fingerprint entries. */
export function matchesBackupOriginal(backup: BufferBackup, diskContent: string): boolean {
  // Asked, not answered, and the app ended: the question comes back. After a
  // restart the other program's text is the baseline, and without this mark a
  // second crash made it look agreed to and autosave wrote over it. EXT-23.
  if (backup.conflict) return false;
  if (typeof backup.originalContent === "string") {
    return backup.originalContent === diskContent;
  }
  if (typeof backup.originalHash === "string" && typeof backup.originalLength === "number") {
    return backup.originalLength === diskContent.length && hashText(diskContent) === backup.originalHash;
  }
  return false;
}

/** The text on disk seldom changes while someone types; its fingerprint is asked
 *  for after every pause. */
const baselineHashes = new Map<string, { text: string; hash: string }>();
function baselineHash(path: string, text: string): string {
  const known = baselineHashes.get(path);
  if (known?.text === text) return known.hash;
  const hash = hashText(text);
  baselineHashes.delete(path);
  baselineHashes.set(path, { text, hash });
  if (baselineHashes.size > MAX_BUFFERS) baselineHashes.delete(baselineHashes.keys().next().value!);
  return hash;
}

function compactBackup(b: BufferBackup): BufferBackup {
  if (b.filePath !== null && typeof b.originalContent === "string") {
    const compact: BufferBackup = {
      filePath: b.filePath,
      fileName: b.fileName,
      content: b.content,
      originalHash: baselineHash(b.filePath, b.originalContent),
      originalLength: b.originalContent.length,
    };
    if (b.cursorLine !== undefined) compact.cursorLine = b.cursorLine;
    if (b.conflict) compact.conflict = true;
    return compact;
  }
  return b;
}

function backupCharCount(b: BufferBackup): number {
  return b.content.length + (b.originalContent?.length ?? 0);
}

export function loadBufferBackups(): BufferBackup[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (b): b is BufferBackup =>
        b != null &&
        typeof b === "object" &&
        typeof b.fileName === "string" &&
        typeof b.content === "string" &&
        (typeof b.originalContent === "string" ||
          (typeof b.originalHash === "string" && typeof b.originalLength === "number")) &&
        (b.filePath === null || typeof b.filePath === "string"),
    );
  } catch {
    return [];
  }
}

function tryWrite(list: BufferBackup[]): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

export function saveBufferBackups(backups: BufferBackup[]): void {
  try {
    const eligible = backups
      .filter((b) => b.content.length <= MAX_BUFFER_CHARS)
      .slice(0, MAX_BUFFERS)
      .map(compactBackup);
    // Keep within MAX_TOTAL_BACKUP_CHARS, preferring smaller documents so more
    // distinct notes survive when multiple multi-hundred-KB buffers are dirty.
    let usable = eligible;
    const totalChars = usable.reduce((sum, b) => sum + backupCharCount(b), 0);
    if (totalChars > MAX_TOTAL_BACKUP_CHARS) {
      const sorted = [...eligible].sort((a, b) => backupCharCount(a) - backupCharCount(b));
      const picked: BufferBackup[] = [];
      let budget = 0;
      for (const b of sorted) {
        const size = backupCharCount(b);
        if (budget + size <= MAX_TOTAL_BACKUP_CHARS) {
          picked.push(b);
          budget += size;
        }
      }
      usable = picked;
    }
    if (usable.length === 0) {
      localStorage.removeItem(KEY);
      return;
    }
    if (tryWrite(usable)) return;
    // Quota exceeded. The failed setItem left the PREVIOUS snapshot in place,
    // and after a crash that stale text would be "recovered" over newer work.
    // Drop it, then keep as many buffers as fit, smallest first (more whole
    // documents survive than if one huge buffer crowded out the rest). HOT-05.
    localStorage.removeItem(KEY);
    const bySize = [...usable].sort((a, b) => a.content.length - b.content.length);
    for (let n = bySize.length - 1; n > 0; n--) {
      if (tryWrite(bySize.slice(0, n))) return;
    }
  } catch {
    // Storage disabled entirely — backups are best-effort by design; never let
    // a backup failure break the app.
  }
}

/** Forget every backup — the user explicitly saved or discarded (HOT-03). */
export function clearBufferBackups(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* storage disabled */
  }
}
