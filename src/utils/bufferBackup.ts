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
  // An unresolved conflict still needs a decision after restart. A detached
  // last-good copy has no disk target at all. Neither can autosave. EXT-23.
  if (backup.filePath === null || backup.conflict) return false;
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
  // A detached deletion has no retained baseline text. Count its one
  // synthetic dirty marker as metadata so a full snapshot can still shrink.
  if (b.filePath === null && !b.content && (b.originalContent === " " || b.originalContent === "\0")) return 0;
  // Saved-path originals become fingerprints at write time.
  return b.content.length + (b.filePath === null ? b.originalContent?.length ?? 0 : 0);
}

function readBackups(): BufferBackup[] | null {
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
    // Recovery can still be on disk if storage is temporarily inaccessible.
    // Distinguish a failed read from an empty store before replacing it.
    return null;
  }
}

// A failed boot read says nothing about the contents. Keep those records
// ahead of every subsequent mirror, including the empty on-close snapshot.
// They were never presented to the user for a save/discard decision. HOT-13.
let unseen: BufferBackup[] | null = [];

export function loadBufferBackups(onUnavailable?: () => void): BufferBackup[] {
  const loaded = readBackups();
  loaded?.forEach((data, slot) => storageOrigins.set(data, { filePath: data.filePath, fileName: data.fileName, slot }));
  unseen = loaded ? [] : null;
  if (!loaded) onUnavailable?.();
  return loaded ?? [];
}

export interface BackupOptions {
  /** The first N drafts have not yet been shown during a slow launch. */
  pendingCount?: number;
  /** Stable tab ids in the order of the live entries after that prefix. */
  liveIds?: readonly string[];
}

interface Draft {
  data: BufferBackup;
  id?: string;
}

// Tab ids are only unique for this process. Keep the association in memory,
// never in the file format. Remember no extra copy of the user's text.
type Origin = Pick<BufferBackup, "filePath" | "fileName"> & { slot?: number };
const origins = new Map<string, Origin>();
// Restored tabs can share a name and even a path. Track their precise row
// through a pending rewrite without persisting tab ids or retaining old text.
const storageOrigins = new WeakMap<BufferBackup, Origin>();
const sameTarget = (a: Origin, b: Origin) => a.filePath === b.filePath && a.fileName === b.fileName;

/** Link a restored tab before a rename or trash can change its target. */
export function adoptBufferBackup(id: string, backup: BufferBackup): void {
  const origin = storageOrigins.get(backup) ?? { filePath: backup.filePath, fileName: backup.fileName };
  for (const [otherId, source] of origins) if (source === origin) origins.delete(otherId);
  origins.set(id, origin);
}

/** Write a pending draft separately when its path already has a live owner. */
export function separatePendingBackup(backup: BufferBackup): BufferBackup {
  const copy = { ...detached(backup), fileName: `Recovered ${backup.fileName}` };
  const origin = storageOrigins.get(backup);
  if (origin) storageOrigins.set(copy, origin);
  return copy;
}

function tryWrite(list: Draft[]): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.map(({ data }) => compactBackup(data))));
    origins.clear();
    list.forEach(({ id, data }, slot) => {
      const origin = storageOrigins.get(data) ?? { filePath: data.filePath, fileName: data.fileName };
      Object.assign(origin, { filePath: data.filePath, fileName: data.fileName, slot });
      storageOrigins.set(data, origin);
      if (id) origins.set(id, origin);
    });
    return true;
  } catch {
    return false;
  }
}

/** A stale copy is for manual recovery only. Drop the old target and
 * fingerprint, leaving a *shorter* record even with an explicit conflict
 * mark. At a full quota, merely adding conflict:true to the old entry fails
 * and leaves a seemingly safe disk target behind. HOT-11. */
function detached(prior: BufferBackup): BufferBackup {
  if (prior.filePath === null) return prior;
  return {
    filePath: null,
    fileName: prior.fileName,
    content: prior.content,
    // A deletion is also a draft. A single space is a different baseline
    // without the six bytes JSON would need to escape a NUL.
    originalContent: prior.content ? "" : " ",
    // Legacy full-text records may have no spare bytes for this flag.
    // A null path alone prevents writing back to disk in every version.
    ...(prior.originalHash || prior.conflict ? { conflict: true } : {}),
  };
}

/** False means at least one dirty draft is missing from this snapshot. */
export function saveBufferBackups(backups: BufferBackup[], options: BackupOptions = {}): boolean {
  try {
    if (unseen === null) {
      const retry = readBackups();
      if (retry === null) return false;
      // Never give a previously unseen version an automatic write target.
      unseen = retry.map(detached);
    }
    if (backups.length === 0 && unseen.length === 0) return clearBufferBackups();
    const prefix = options.pendingCount ?? 0;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > backups.length) return false;
    if (options.liveIds && options.liveIds.length !== backups.length - prefix) return false;
    const pending = prefix + unseen.length;
    const drafts = [...unseen, ...backups].map((data, index): Draft => ({
      data, id: index < pending ? undefined : options.liveIds?.[index - pending],
    }));
    const fits = drafts.length <= MAX_BUFFERS && drafts.every(({ data }) => data.content.length <= MAX_BUFFER_CHARS)
      && drafts.reduce((total, { data }) => total + backupCharCount(data), 0) <= MAX_TOTAL_BACKUP_CHARS;
    if (fits && tryWrite(drafts)) return true;

    // HOT-12. A small new edit cannot evict an unread recovery record.
    // Start with those and the last good copies of still-dirty tabs. A tab
    // that was saved or discarded must not reappear on the next launch.
    const previous = readBackups();
    if (previous === null) return false;
    const fallback = new Map<number, Draft>();
    for (let i = 0; i < pending; i++) fallback.set(i, drafts[i]);
    const unread = drafts.slice(0, pending);
    const owners = [...origins];
    for (const [slot, prior] of previous.entries()) {
      // Only count an unread row once. During restoration a pending saved
      // version which collides with a new live tab gets a detached name.
      // Identical text in a different untitled tab is not the same draft.
      const reserved = unread.findIndex(({ data }) => data.content === prior.content &&
        (sameTarget(data, prior) || (prior.filePath !== null && data.filePath === null &&
          data.fileName === `Recovered ${prior.fileName}`)));
      if (reserved >= 0) {
        unread.splice(reserved, 1);
        continue;
      }
      const ownerIndex = owners.findIndex(([, origin]) =>
        (origin.slot === undefined || origin.slot === slot) && sameTarget(origin, prior));
      const owner = ownerIndex < 0 ? undefined : owners.splice(ownerIndex, 1)[0][0];
      const index = drafts.findIndex(({ id, data }, i) =>
        i >= pending && !fallback.has(i) &&
        (owner && options.liveIds ? owner === id : (!id || !origins.has(id)) && sameTarget(data, prior)));
      if (index >= 0) fallback.set(index, { id: drafts[index].id, data: detached(prior) });
    }

    // Prefer upgrades costing the fewest extra characters. The browser may
    // enforce a tighter quota (including escaped JSON and other settings).
    // Undo upgrades largest-first, never dropping a protected slot.
    const chosen = new Map(fallback);
    let total = [...chosen.values()].reduce((sum, { data }) => sum + backupCharCount(data), 0);
    const upgrades = drafts.map(({ data }, index) => {
      const old = fallback.get(index);
      return { index, cost: backupCharCount(data) - (old ? backupCharCount(old.data) : 0) };
    }).slice(pending).sort((a, b) => a.cost - b.cost);
    const applied: number[] = [];
    for (const { index, cost } of upgrades) {
      if (drafts[index].data.content.length > MAX_BUFFER_CHARS || total + cost > MAX_TOTAL_BACKUP_CHARS) continue;
      if (chosen.size >= MAX_BUFFERS && !chosen.has(index)) continue;
      chosen.set(index, drafts[index]);
      total += cost;
      applied.push(index);
    }
    if (chosen.size > MAX_BUFFERS || total > MAX_TOTAL_BACKUP_CHARS) return false;
    while (chosen.size) {
      // The complete list already failed above. Each subsequent attempt is
      // atomic, so the previous copy survives even if writes are disabled.
      if ((!fits || applied.length < drafts.length - pending) &&
          tryWrite([...chosen].sort(([a], [b]) => a - b).map(([, draft]) => draft))) return false;
      const index = applied.pop();
      if (index === undefined) return false;
      const old = fallback.get(index);
      if (old) chosen.set(index, old);
      else chosen.delete(index);
    }
    if (previous.length) clearBufferBackups();
  } catch {
    // Storage is unavailable. The caller warns without interrupting editing.
  }
  return false;
}

/** Forget every backup — the user explicitly saved or discarded (HOT-03). */
export function clearBufferBackups(): boolean {
  try {
    localStorage.removeItem(KEY);
    unseen = [];
    origins.clear();
    baselineHashes.clear();
    return true;
  } catch {
    return false;
  }
}
