import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { fileHistory } from "./fileHistory";
import { needsTheUser } from "./fileErrors";
import {
  adoptOpenedVersion,
  checkExportTarget,
  hasPendingSave,
  hasPendingSaveWithin,
  prepareSaveTarget,
  releaseClosedVersions,
  encodingLabel,
  idleWriteToken,
  readTextFile,
  retargetEncodings,
  saveTextFile,
  statBeforeWrite,
  type FileEncoding,
} from "./fileIO";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));
vi.mock("./fileHistory", () => ({ fileHistory: { record: vi.fn() } }));

/** save_file's refusal, as pinned by refused_encodings_never_touch_the_file. */
const REFUSED = "Unrepresentable text: windows-1252 cannot store U+4E2D";
const AMBIGUOUS = "Ambiguous encoding: windows-1252";

/**
 * A disk holding one encoding. save_file refuses like Rust does, and each
 * get_file_info answers with the next value of `mtimes`.
 */
function backend(encoding: FileEncoding, mtimes: (number | Error)[] = [1, 1]): void {
  (invoke as Mock).mockReset().mockImplementation(async (cmd: string, args: { path: string; content: string; encoding?: FileEncoding }) => {
    if (cmd === "read_file") return { path: args.path, content: encoding === "utf-8-bom" ? "\uFEFFx" : "x", encoding };
    if (cmd === "get_file_info") {
      const next = mtimes.shift();
      if (next instanceof Error) throw next;
      return { modified: next };
    }
    // A closed-file edit omits encoding so Rust infers it from the checked bytes.
    if ((args.encoding ?? encoding) === "windows-1252" && args.content.includes("中")) throw REFUSED;
    return 7;
  });
}

const saves = () => (invoke as Mock).mock.calls.filter(([cmd]) => cmd === "save_file").map(([, args]) => args);

describe("document revisions and creation (EXT-25)", () => {
  afterEach(() => releaseClosedVersions([]));

  it("keeps the tab's encoding and reviewed version across probes and subsequent saves", async () => {
    const path = "/notes/mine.md";
    adoptOpenedVersion(path, { encoding: "utf-16be", revision: "one" });
    (invoke as Mock).mockReset().mockImplementation(async (command: string) => {
      if (command === "read_file") return { path, content: "\uFEFFother", encoding: "utf-8-bom", revision: "other" };
      return { modified: 17, encoding: "utf-16be", revision: "two" };
    });
    await readTextFile(path, { recordHistory: false });
    expect(encodingLabel(path)).toBe("UTF-16 BE");
    await saveTextFile(path, "own", { openDocument: true });
    await saveTextFile(path, "new", { openDocument: true });
    expect(saves()).toEqual([
      { path, content: "own", encoding: "utf-16be", expectedRevision: "one" },
      { path, content: "new", encoding: "utf-16be", expectedRevision: "two" },
    ]);
  });

    it("pins open encodings and the BOM across more than 500 incidental reads", async () => {
        const live = "/bulk/live.md";
        const other = "/bulk/legacy.md";
        backend("utf-8-bom");
        adoptOpenedVersion(live, { encoding: "utf-8-bom", revision: "bom" });
        adoptOpenedVersion(other, { encoding: "windows-1252", revision: "legacy" });
        try {
            for (let i = 0; i <= 500; i++) await readTextFile(`/bulk/${i}.md`);
            expect(encodingLabel(live)).toBe("UTF-8 BOM");
            expect(encodingLabel(other)).toBe("Windows-1252");
            expect(encodingLabel("/bulk/0.md")).toBeNull();
            await saveTextFile(live, "still open", { openDocument: true });
            await saveTextFile(other, "also open", { openDocument: true });
            expect(saves()).toEqual([
                { path: live, content: "\uFEFFstill open", encoding: "utf-8-bom", expectedRevision: "bom" },
                { path: other, content: "also open", encoding: "windows-1252", expectedRevision: "legacy" },
            ]);
        } finally {
            retargetEncodings("/bulk", null);
        }
    });

  it("does not let a failed stat authorize a save or a stale encoding leak into a new file", async () => {
    const path = "/work/renamed.md";
    (invoke as Mock).mockReset().mockRejectedValueOnce("Failed to read file: permission denied")
      .mockRejectedValueOnce("File not found: renamed.md").mockResolvedValue(3);
    await expect(prepareSaveTarget(path)).rejects.toMatch(/permission denied/);
    expect(saves()).toHaveLength(0);
    const target = await prepareSaveTarget(path);
    adoptOpenedVersion(path, { encoding: "utf-8-bom", revision: "old" });
    await saveTextFile(path, "new", target!);
    expect(saves()).toEqual([{ path, content: "new", createOnly: true }]);
  });

    it.each([".md", "/sub/note.md"])("drops stale destination metadata on rename after a tab closes (%s)", async (suffix) => {
        const from = "/rename/source";
        const to = "/rename/destination";
        const path = to + suffix;
        const neighbor = to + "-other.md";
        backend("utf-8");
        adoptOpenedVersion(path, { encoding: "utf-8-bom", revision: "closed" });
        adoptOpenedVersion(neighbor, { encoding: "utf-16be", revision: "other" });
        adoptOpenedVersion(from + suffix, { revision: "current" });
        releaseClosedVersions([from + suffix, neighbor]);
        expect(encodingLabel(path)).toBe("UTF-8 BOM");
        if (suffix === ".md") retargetEncodings(from + suffix, path);
        else retargetEncodings(from, to);
        expect(encodingLabel(neighbor)).toBe("UTF-16 BE");
        expect(encodingLabel(path)).toBeNull();
        await saveTextFile(path, "no BOM", { openDocument: true });
        expect(saves()).toEqual([{ path, content: "no BOM", expectedRevision: "current" }]);
    });

  it("uses the verified disk encoding for folder edits, ignoring a closed tab's stale BOM", async () => {
    const path = "/folder/replaced.md";
    adoptOpenedVersion(path, { revision: "old", encoding: "utf-8-bom" });
    releaseClosedVersions([]);
    backend("windows-1252");
    await saveTextFile(path, "changed", { expectedRevision: "on-disk" });
    expect(saves()).toEqual([{ path, content: "changed", expectedRevision: "on-disk" }]);
  });

  it("keeps the byte precondition across a conversion prompt", async () => {
    backend("windows-1252");
    (ask as Mock).mockResolvedValue(true);
    const path = "/folder/convert.md";
    await readTextFile(path);
    await saveTextFile(path, "中", { expectedRevision: "original" });
    expect(saves()).toEqual([
      { path, content: "中", expectedRevision: "original" },
      { path, content: "中", expectedRevision: "original", encoding: "utf-8" },
    ]);
  });
});

describe("export targets (SAVE-13)", () => {
  const path = "C:/Notes/Report.html";
  const alias = "c:\\notes\\report.html";

  beforeEach(() => {
    vi.mocked(ask).mockReset();
    vi.mocked(invoke).mockReset();
  });
  afterEach(() => releaseClosedVersions([]));

  it("blocks open and currently saving paths before even checking the disk", async () => {
    adoptOpenedVersion(path, { revision: "open" });
    await expect(prepareSaveTarget(alias, true)).rejects.toMatchObject({ needsUser: true });
    expect(invoke).not.toHaveBeenCalled();
    releaseClosedVersions([]);
    let release!: (value: number) => void;
    vi.mocked(invoke).mockImplementationOnce(() => new Promise<number>((resolve) => { release = resolve; }));
    const saving = saveTextFile(path, "text");
    try {
      expect(hasPendingSaveWithin("c:\\notes")).toBe(true);
      expect(hasPendingSaveWithin("C:/Note")).toBe(false);
      await expect(prepareSaveTarget(alias, true)).rejects.toMatchObject({ needsUser: true });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(ask).not.toHaveBeenCalled();
    } finally {
      release(7);
      await saving;
    }
    expect(hasPendingSaveWithin("C:/Notes")).toBe(false);
    expect(() => checkExportTarget(alias)).not.toThrow();
  });

  it.each(["missing", "existing", "confirm"])("rechecks after the %s destination becomes an open note", async (when) => {
    const open = () => adoptOpenedVersion(alias, { revision: "open" });
    vi.mocked(invoke).mockImplementationOnce(async () => {
      if (when !== "confirm") open();
      if (when === "missing") throw "File not found: Report.html";
      return { revision: "disk" };
    });
    vi.mocked(ask).mockImplementation(async () => { open(); return true; });
    await expect(prepareSaveTarget(path, true)).rejects.toMatchObject({ needsUser: true });
    expect(invoke).toHaveBeenCalledWith("get_file_info", { path, withRevision: true, forExport: true });
    expect(ask).toHaveBeenCalledTimes(when === "confirm" ? 1 : 0);
  });

  it("requires an explicit choice and revision, and guards again before publishing", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ modified: 1 }).mockResolvedValue({ revision: "export" });
    vi.mocked(ask).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(prepareSaveTarget(path, true)).rejects.toThrow(/revision/);
    expect(ask).not.toHaveBeenCalled();
    await expect(prepareSaveTarget(path, true)).resolves.toBeNull();
    await expect(prepareSaveTarget(path, true)).resolves.toEqual({ expectedRevision: "export", newTarget: true });
    adoptOpenedVersion(alias, { revision: "opened-during-export" });
    expect(() => checkExportTarget(path)).toThrow(/Report\.html/);
  });
});

describe("fileIO encodings (ENC-03)", () => {
  beforeEach(() => { (ask as Mock).mockReset(); });

  it("saves in the encoding the file was read with, whatever the path's case", async () => {
    backend("utf-16le");
    await readTextFile("C:/Enc/Wide.md");
    await saveTextFile("c:/enc/wide.md", "edited");
    expect(saves()).toEqual([{ path: "c:/enc/wide.md", content: "edited", encoding: "utf-16le" }]);
  });

  it("replaces the remembered encoding on every read", async () => {
    backend("utf-16be");
    await readTextFile("C:/Enc/Reread.md");
    backend("utf-8");
    await readTextFile("C:/Enc/Reread.md");
    await saveTextFile("C:/Enc/Reread.md", "edited");
    expect(saves()).toEqual([{ path: "C:/Enc/Reread.md", content: "edited", encoding: "utf-8" }]);
  });

  it("sends no encoding for a path it never read, so Rust keeps the file's own", async () => {
    backend("utf-8");
    await saveTextFile("C:/Enc/Never-read.md", "text");
    expect(saves()).toEqual([{ path: "C:/Enc/Never-read.md", content: "text" }]);
  });

  it("restores a UTF-8 BOM alongside the encoding", async () => {
    backend("utf-8-bom");
    const data = await readTextFile<{ content: string }>("C:/Enc/Bom.md");
    expect(data.content).toBe("x");
    await saveTextFile("C:/Enc/Bom.md", "edited");
    expect(saves()).toEqual([{ path: "C:/Enc/Bom.md", content: "\uFEFFedited", encoding: "utf-8-bom" }]);
  });

  it("gives file history the text without its BOM", async () => {
    (fileHistory.record as Mock).mockClear();
    backend("utf-8-bom");
    await readTextFile("C:/Enc/Bom-history.md");
    await saveTextFile("C:/Enc/Bom-history.md", "edited");
    expect(fileHistory.record).toHaveBeenLastCalledWith("C:/Enc/Bom-history.md", "edited", "saved");
  });

  it("names the encoding for the status bar, and nothing for plain UTF-8", async () => {
    const labels: [FileEncoding, string | null][] = [
      ["utf-8", null],
      ["utf-8-bom", "UTF-8 BOM"],
      ["utf-16le", "UTF-16 LE"],
      ["utf-16be", "UTF-16 BE"],
      ["windows-1252", "Windows-1252"],
    ];
    for (const [encoding, label] of labels) {
      backend(encoding);
      await readTextFile("C:/Enc/Label.md");
      expect(encodingLabel("C:/Enc/Label.md")).toBe(label);
    }
    expect(encodingLabel("C:/Enc/Unread.md")).toBeNull();
    expect(encodingLabel(null)).toBeNull();
  });

  it("follows a renamed file or folder and forgets a trashed one", async () => {
    backend("utf-16le");
    await readTextFile("C:/Enc/Old/a.md");
    await readTextFile("C:/Enc/Old/sub/b.md");
    await readTextFile("C:/Enc/Older/c.md");
    await readTextFile("C:/Enc/Gone.md");

    retargetEncodings("C:/Enc/Old", "C:/Enc/New");
    expect(encodingLabel("C:/Enc/New/a.md")).toBe("UTF-16 LE");
    expect(encodingLabel("C:/Enc/New/sub/b.md")).toBe("UTF-16 LE");
    expect(encodingLabel("C:/Enc/Old/a.md")).toBeNull();
    // A sibling that merely shares the prefix stays where it is.
    expect(encodingLabel("C:/Enc/Older/c.md")).toBe("UTF-16 LE");

    retargetEncodings("C:/Enc/Gone.md", null);
    expect(encodingLabel("C:/Enc/Gone.md")).toBeNull();
  });
});

describe("queued saves (SAVE-14)", () => {
  afterEach(() => releaseClosedVersions([]));

  it("uses the preceding receipt when dequeued but never replaces an explicit revision", async () => {
    const path = "C:/queue/revisions.md";
    const alias = "c:\\QUEUE\\Revisions.md";
    adoptOpenedVersion(path, { revision: "opened", encoding: "utf-8" });
    let release!: () => void;
    vi.mocked(invoke).mockReset()
      .mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve({ modified: 1, revision: "first", encoding: "utf-8" });
      }))
      .mockResolvedValueOnce({ modified: 2, revision: "second", encoding: "utf-8" })
      .mockRejectedValueOnce("File changed: stale approval");
    const first = saveTextFile(path, "first", { openDocument: true });
    const second = saveTextFile(alias, "second", { openDocument: true });
    const stale = saveTextFile(path, "stale", { openDocument: true, expectedRevision: "approved" });
    const outcome = Promise.all([first, second, stale.catch((error) => error)]);
    expect(saves()).toHaveLength(1);
    release();
    expect(await outcome).toEqual([1, 2, "File changed: stale approval"]);
    expect(saves().map((args) => args.expectedRevision)).toEqual(["opened", "first", "approved"]);
    expect(hasPendingSave(alias)).toBe(false);
  });

  it.each([
    ["windows-1252", "utf-8", "next"],
    ["utf-8-bom", "utf-8", "next"],
    ["utf-8", "utf-8-bom", "\uFEFFnext"],
  ] as const)("uses the new encoding and BOM after %s becomes %s in flight", async (from, to, expected) => {
    const path = "C:/queue/encoding.md";
    adoptOpenedVersion(path, { revision: "initial", encoding: from });
    let release!: () => void;
    vi.mocked(invoke).mockReset()
      .mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve({ modified: 1, revision: "converted", encoding: to });
      }))
      .mockResolvedValueOnce({ modified: 2, revision: "edited", encoding: to });
    const first = saveTextFile(path, "first", { openDocument: true });
    const queued = saveTextFile(path, "next", { openDocument: true });
    release();
    await Promise.all([first, queued]);
    expect(saves()[1]).toEqual({ path, content: expected, encoding: to, expectedRevision: "converted" });
  });

  it("re-checks the tab after an older write releases the path", async () => {
    let release!: (value: number) => void;
    (invoke as Mock).mockReset().mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const first = saveTextFile("C:/queue.md", "started");
    let current = true;
    const second = saveTextFile("C:/queue.md", "stale", { isCurrent: () => current });
    current = false;
    release(7);
    await first;
    await expect(second).rejects.toThrow(/changed while saving/);
    expect(saves()).toHaveLength(1);
  });

  it("pins the original revision even if another save finishes while choosing UTF-8", async () => {
    const path = "C:/question.md";
    backend("windows-1252");
    adoptOpenedVersion(path, { revision: "first", encoding: "windows-1252" });
    (ask as Mock).mockImplementationOnce(async () => {
      adoptOpenedVersion(path, { revision: "later", encoding: "windows-1252" });
      return true;
    });
    await saveTextFile(path, "中", { openDocument: true });
    expect(saves().map((args) => args.expectedRevision)).toEqual(["first", "first"]);
  });
});

describe("fileIO text an encoding can't hold (ENC-04)", () => {
  beforeEach(() => { (ask as Mock).mockReset(); });

  it("writes representable text without asking", async () => {
    backend("windows-1252");
    await readTextFile("C:/Conv/Fine.md");
    await expect(saveTextFile("C:/Conv/Fine.md", "café")).resolves.toBe(7);
    expect(ask).not.toHaveBeenCalled();
  });

  it("converts to UTF-8 only after the user agrees, and stays UTF-8 afterwards", async () => {
    backend("windows-1252");
    (ask as Mock).mockResolvedValue(true);
    await readTextFile("C:/Conv/Yes.md");

    await expect(saveTextFile("C:/Conv/Yes.md", "中")).resolves.toBe(7);

    expect(ask).toHaveBeenCalledTimes(1);
    expect((ask as Mock).mock.calls[0][0]).toContain('"中" (U+4E2D)');
    expect(saves()).toEqual([
      { path: "C:/Conv/Yes.md", content: "中", encoding: "windows-1252" },
      { path: "C:/Conv/Yes.md", content: "中", encoding: "utf-8" },
    ]);
    expect(encodingLabel("C:/Conv/Yes.md")).toBeNull();

    await saveTextFile("C:/Conv/Yes.md", "中文");
    expect(saves().at(-1)).toEqual({ path: "C:/Conv/Yes.md", content: "中文", encoding: "utf-8" });
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when the user declines, and fails so the text stays unsaved", async () => {
    backend("windows-1252");
    (ask as Mock).mockResolvedValue(false);
    await readTextFile("C:/Conv/No.md");

    await expect(saveTextFile("C:/Conv/No.md", "中")).rejects.toThrow(/^Not saved: "No\.md" is stored as Windows-1252/);

    expect(saves()).toHaveLength(1); // only the refused attempt
    expect(encodingLabel("C:/Conv/No.md")).toBe("Windows-1252");
  });

  it("never opens a dialog from a background save", async () => {
    backend("windows-1252");
    await readTextFile("C:/Conv/Auto.md");

    await expect(saveTextFile("C:/Conv/Auto.md", "中", { background: true })).rejects.toThrow(/Save it yourself/);
    // Autosave must not promise to retry this, in any language (no text match).
    const refusal = await saveTextFile("C:/Conv/Auto.md", "中", { background: true }).catch((e) => e);
    expect(needsTheUser(refusal)).toBe(true);

    expect(ask).not.toHaveBeenCalled();
    expect(saves()).toHaveLength(2); // the two refused attempts, nothing written
  });

  it("does not count the open question as a write in flight (EXT-08)", async () => {
    backend("windows-1252");
    let tokenDuringQuestion: number | null = null;
    (ask as Mock).mockImplementation(async () => {
      tokenDuringQuestion = idleWriteToken();
      return false;
    });
    await readTextFile("C:/Conv/Token.md");
    await expect(saveTextFile("C:/Conv/Token.md", "中")).rejects.toThrow();
    expect(tokenDuringQuestion).not.toBeNull();
  });

  it("cancels the conversion when another program wrote the file during the question", async () => {
    backend("windows-1252", [1, 2]);
    (ask as Mock).mockResolvedValue(true);
    await readTextFile("C:/Conv/Raced.md");

    await expect(saveTextFile("C:/Conv/Raced.md", "中")).rejects.toThrow(/changed on disk/);

    expect(saves()).toHaveLength(1);
    expect(encodingLabel("C:/Conv/Raced.md")).toBe("Windows-1252");
  });

  it("cancels the conversion when the file was deleted during the question", async () => {
    backend("windows-1252", [1, new Error("File not found")]);
    (ask as Mock).mockResolvedValue(true);
    await readTextFile("C:/Conv/Deleted.md");

    await expect(saveTextFile("C:/Conv/Deleted.md", "中")).rejects.toThrow(/changed on disk/);

    expect(saves()).toHaveLength(1);
  });

  it("adds to file history only once a write has landed", async () => {
    const saved = () => (fileHistory.record as Mock).mock.calls.filter(([, , reason]) => reason === "saved");
    (fileHistory.record as Mock).mockClear();
    backend("windows-1252", [1, 1, 1]);
    await readTextFile("C:/Conv/History.md");

    (ask as Mock).mockResolvedValue(false);
    await expect(saveTextFile("C:/Conv/History.md", "中")).rejects.toThrow();
    expect(saved()).toEqual([]);

    await expect(saveTextFile("C:/Conv/History.md", "中", { background: true })).rejects.toThrow();
    expect(saved()).toEqual([]);

    (ask as Mock).mockResolvedValue(true);
    await saveTextFile("C:/Conv/History.md", "中");
    expect(saved()).toEqual([["C:/Conv/History.md", "中", "saved"]]);

    await saveTextFile("C:/Conv/History.md", "plain");
    expect(saved().at(-1)).toEqual(["C:/Conv/History.md", "plain", "saved"]);
    expect(saved()).toHaveLength(2);
  });

  it("passes every other save failure through untouched", async () => {
    backend("utf-16le");
    await readTextFile("C:/Conv/Full.md");
    (invoke as Mock).mockRejectedValueOnce("disk full");
    await expect(saveTextFile("C:/Conv/Full.md", "x")).rejects.toBe("disk full");
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("ambiguous legacy bytes (ENC-06)", () => {
  const path = "C:/conv/ambiguous.md";
  // Windows-1252 bytes C2 A3 are also valid UTF-8 for a different character.
  const text = "Â£";
  beforeEach(() => {
    adoptOpenedVersion(path, { revision: "legacy", encoding: "windows-1252" });
    vi.mocked(ask).mockReset();
    vi.mocked(fileHistory.record).mockClear();
    vi.mocked(invoke).mockReset().mockImplementation(async (cmd, args) => {
      if (cmd === "get_file_info") return { modified: 7 };
      const save = args as { encoding: string; content: string };
      if (save.encoding === "windows-1252" && save.content === text) throw AMBIGUOUS;
      return save.encoding === "windows-1252"
        ? { modified: 7, encoding: save.encoding, revision: "newer" }
        : { modified: 8, encoding: save.encoding, revision: "converted" };
    });
  });
  afterEach(() => releaseClosedVersions([]));

  it("only converts with consent and adopts the successful receipt", async () => {
    let reserved = false;
    vi.mocked(ask).mockImplementationOnce(async () => {
      reserved = hasPendingSave(path) && idleWriteToken() !== null;
      return true;
    });
        const onSavedRevision = vi.fn();
        await expect(saveTextFile(path, text, { openDocument: true, onSavedRevision })).resolves.toBe(8);
        expect(onSavedRevision).toHaveBeenCalledOnce();
        expect(onSavedRevision).toHaveBeenCalledWith("converted");
    expect(reserved).toBe(true);
    expect(ask).toHaveBeenCalledWith(expect.stringMatching(/Windows-1252.*UTF-8/), expect.objectContaining({
      kind: "warning", okLabel: "Convert to UTF-8", cancelLabel: "Don't save",
    }));
    expect(fileHistory.record).toHaveBeenCalledTimes(1);
    expect(encodingLabel(path)).toBeNull();
    await saveTextFile(path, "later", { openDocument: true });
    expect(saves()).toEqual([
      { path, content: text, encoding: "windows-1252", expectedRevision: "legacy" },
      { path, content: text, encoding: "utf-8", expectedRevision: "legacy" },
      { path, content: "later", encoding: "utf-8", expectedRevision: "converted" },
    ]);
  });

  it.each(["background", "decline", "edited"])("leaves the original untouched on %s", async (reason) => {
    let current = true;
    vi.mocked(ask).mockImplementationOnce(async () => {
      if (reason === "edited") current = false;
      return reason !== "decline";
    });
        const onSavedRevision = vi.fn();
        const error = await saveTextFile(path, text, {
            openDocument: true, background: reason === "background", isCurrent: () => current, onSavedRevision,
    }).catch((error) => error);
        expect(onSavedRevision).not.toHaveBeenCalled();
    expect(needsTheUser(error)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(reason === "background" ? 0 : 1);
    expect(saves()).toHaveLength(1);
    expect(fileHistory.record).not.toHaveBeenCalled();
    expect(encodingLabel(path)).toBe("Windows-1252");
    expect(hasPendingSave(path)).toBe(false);
  });

  it("rejects an older conversion approval after a complete same-time save", async () => {
    vi.mocked(ask).mockImplementationOnce(async () => {
      await saveTextFile(path, "new decision", { openDocument: true });
      // Even when the stat reports the same timestamp, Rust rejects the
      // conversion with the old revision. Never adopt a failed retry.
      vi.mocked(invoke).mockResolvedValueOnce({ modified: 7 }).mockRejectedValueOnce("File changed: retry");
      return true;
    });
    await expect(saveTextFile(path, text, { openDocument: true })).rejects.toBe("File changed: retry");
    expect(saves().map((args) => args.expectedRevision)).toEqual(["legacy", "legacy", "legacy"]);
    expect(encodingLabel(path)).toBe("Windows-1252");
    expect(fileHistory.record).toHaveBeenCalledTimes(1);
    expect(fileHistory.record).toHaveBeenCalledWith(path, "new decision", "saved");
  });
});

describe("fileIO BOM round-trip (ENC-01)", () => {
  it("strips a UTF-8 BOM on read and restores it on save; BOM-less files stay BOM-less", async () => {
    (invoke as Mock).mockImplementation((cmd: string, args: { path: string }) =>
      cmd === "read_file"
        ? Promise.resolve({ path: args.path, content: args.path.toLowerCase().endsWith("bom.md") ? "\uFEFF---\ntitle: x\n---\n" : "plain" })
        : Promise.resolve(1),
    );
    const bom = await readTextFile<{ content: string }>("C:/Notes/BOM.md");
    expect(bom.content).toBe("---\ntitle: x\n---\n");
    await saveTextFile("c:/notes/bom.md", "edited");
    expect(invoke).toHaveBeenLastCalledWith("save_file", { path: "c:/notes/bom.md", content: "\uFEFFedited" });

    await readTextFile("C:/notes/plain.md");
    await saveTextFile("C:/notes/plain.md", "edited");
    expect(invoke).toHaveBeenLastCalledWith("save_file", { path: "C:/notes/plain.md", content: "edited" });
  });
});

describe("idleWriteToken (EXT-08)", () => {
  it("is null while a save is in flight and changes once it settles, even when it fails", async () => {
    let finish!: (mtime: number) => void;
    let fail!: (err: string) => void;
    (invoke as Mock).mockImplementationOnce(() => new Promise<number>((resolve) => { finish = resolve; }));
    const before = idleWriteToken();
    expect(before).not.toBeNull();
    const saving = saveTextFile("C:/notes/a.md", "x");
    expect(idleWriteToken()).toBeNull();
    finish(5);
    expect(await saving).toBe(5);
    const afterOk = idleWriteToken();
    expect(afterOk).not.toBeNull();
    expect(afterOk).not.toBe(before);

    (invoke as Mock).mockImplementationOnce(() => new Promise<number>((_, reject) => { fail = reject; }));
    const failing = saveTextFile("C:/notes/a.md", "y");
    expect(idleWriteToken()).toBeNull();
    fail("disk full");
    await expect(failing).rejects.toBe("disk full");
    expect(idleWriteToken()).not.toBeNull();
    expect(idleWriteToken()).not.toBe(afterOk);
  });
});

describe("our own writes and the pre-write check (EXT-17)", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("writes one document's saves in order, even when the first is slow or fails", async () => {
    const landed: string[] = [];
    const gates: (() => void)[] = [];
    (invoke as Mock).mockReset().mockImplementation(async (_cmd: string, args: { path: string; content: string }) => {
      if (args.content === "old") await new Promise<void>((r) => { gates.push(r); });
      landed.push(args.content);
      if (args.content === "old") throw "disk full";
      return 9;
    });
    const older = saveTextFile("C:/order/a.md", "old");
    const newer = saveTextFile("c:/order/A.md", "new");
    // Another document is not held up.
    await saveTextFile("C:/order/b.md", "other");
    expect(landed).toEqual(["other"]);
    gates[0]();
    await expect(older).rejects.toBe("disk full");
    expect(await newer).toBe(9);
    expect(landed).toEqual(["other", "old", "new"]);
  });

  it("waits for a running write and recognises its result, but nobody else's", async () => {
    let mtime = 100;
    let finish!: () => void;
    (invoke as Mock).mockReset().mockImplementation(async (cmd: string) => {
      if (cmd === "get_file_info") return { modified: mtime };
      mtime = 200;
      await new Promise<void>((r) => { finish = r; });
      return 200;
    });
    expect(await statBeforeWrite("C:/own/a.md")).toEqual({ modified: 100, ours: false });

    const saving = saveTextFile("C:/own/a.md", "x", { openDocument: true });
    let answer: unknown = "waiting";
    const stat = statBeforeWrite("c:/own/A.md").then((info) => { answer = info; });
    await settle();
    expect(answer).toBe("waiting");
    finish();
    await saving;
    await stat;
    expect(answer).toEqual({ modified: 200, ours: true });

    mtime = 300; // another program
    expect(await statBeforeWrite("C:/own/a.md")).toEqual({ modified: 300, ours: false });
  });

  it("forgets a previous session's write stamp when a document is reopened (EXT-25)", async () => {
    const path = "C:/own/reopened.md";
    (invoke as Mock).mockReset().mockImplementation(async (cmd: string) =>
      cmd === "get_file_info" ? { modified: 200 } : { modified: 200, revision: "saved" });
    await saveTextFile(path, "saved", { openDocument: true });
    expect((await statBeforeWrite(path)).ours).toBe(true);
    adoptOpenedVersion(path, { revision: "reopened" });
    expect(await statBeforeWrite(path)).toEqual({ modified: 200, ours: false });
  });

  it("rechecks when an entire save happened while the first stat was pending", async () => {
    const path = "C:/own/late.md";
    let finish!: (result: { modified: number }) => void;
    let reads = 0;
    (invoke as Mock).mockReset().mockImplementation(async (cmd: string) => {
      if (cmd === "get_file_info") {
        if (++reads === 1) return new Promise((resolve) => { finish = resolve; });
        return { modified: 201 };
      }
      return 201;
    });
    const checking = statBeforeWrite(path);
    await saveTextFile(path, "latest", { openDocument: true });
    finish({ modified: 100 });
    expect(await checking).toEqual({ modified: 201, ours: true });
    expect(reads).toBe(2);
  });

  it("does not claim a write that did not come from the open document", async () => {
    let mtime = 100;
    (invoke as Mock).mockReset().mockImplementation(async (cmd: string) =>
      cmd === "get_file_info" ? { modified: mtime } : ++mtime);
    await saveTextFile("C:/own/c.md", "tab text", { openDocument: true });
    expect((await statBeforeWrite("C:/own/c.md")).ours).toBe(true);
    // Save As from another tab, or a folder-wide replace.
    await saveTextFile("C:/own/c.md", "someone else's text");
    expect((await statBeforeWrite("C:/own/c.md")).ours).toBe(false);
  });

  it("fails like the stat does when the file is gone", async () => {
    (invoke as Mock).mockReset().mockRejectedValue("File not found");
    await expect(statBeforeWrite("C:/own/gone.md")).rejects.toBe("File not found");
  });
});

describe("fileIO Android source write-back (#305, ANDR-02)", () => {
  const CACHE_PATH = "/data/user/0/com.paperling/cache/open/a1b2c3d4/tmp.md";
  const NOTES_PATH = "/data/user/0/com.paperling/notes/tmp.md";
  type Sync = (path: string, text: string, id: string, expected: string) => void;
  const win = window as unknown as {
    PaperlingAndroid?: { syncToSource?: Sync; syncBytesToSource?: Sync };
    __paperlingOnLateSyncFailure?: (error: string) => void;
    __paperlingOnSyncResult?: (ok: boolean, error: string | null, id: string, revision?: string) => boolean;
  };

  afterEach(() => {
    delete win.PaperlingAndroid;
    delete win.__paperlingOnSyncResult;
    delete win.__paperlingOnLateSyncFailure;
    releaseClosedVersions([]);
    retargetEncodings(CACHE_PATH, null);
    vi.doUnmock("./platform");
    vi.resetModules();
  });

  it("syncs Android cache files (with BOM) back to source BEFORE calling save_file", async () => {
    const order: string[] = [];
    (invoke as Mock).mockReset().mockImplementation(async (cmd: string) => {
      order.push(cmd);
      if (cmd === "read_file") return { path: CACHE_PATH, content: "\uFEFFold", encoding: "utf-8-bom" };
      return cmd === "encode_document" ? null : 42;
    });
    win.PaperlingAndroid = {
      syncToSource: (path, text, id) => {
        order.push(`sync:${path}:${text}`);
        win.__paperlingOnSyncResult!(true, null, id);
      },
    };

    await readTextFile(CACHE_PATH);
    await expect(saveTextFile(CACHE_PATH, "new")).resolves.toBe(42);
    expect(order).toEqual(["read_file", "encode_document", `sync:${CACHE_PATH}:\uFEFFnew`, "save_file"]);
  });

  it("keeps the encoding of the original, and leaves it alone when a letter doesn't fit (ENC-05)", async () => {
    const syncToSource = vi.fn();
    const syncBytesToSource = vi.fn((_path: string, _bytes: string, id: string) => win.__paperlingOnSyncResult!(true, null, id));
    win.PaperlingAndroid = { syncToSource, syncBytesToSource };
    (invoke as Mock).mockReset().mockImplementation(async (cmd: string) => (cmd === "encode_document" ? [0x63, 0xe9] : 42));
    await saveTextFile(CACHE_PATH, "cé", { expectedRevision: "opened-raw-bytes" });
    expect(syncBytesToSource).toHaveBeenCalledWith(CACHE_PATH, btoa("c\xe9"), expect.any(String), "opened-raw-bytes");

    syncBytesToSource.mockClear();
    (invoke as Mock).mockReset().mockRejectedValue("the file is broken");
    await expect(saveTextFile(CACHE_PATH, "c")).rejects.toBeTruthy();
    expect(syncToSource).not.toHaveBeenCalled();
    expect(syncBytesToSource).not.toHaveBeenCalled();
  });

  it("rejects before touching save_file or fileHistory when source write-back fails", async () => {
    (fileHistory.record as Mock).mockClear();
    (invoke as Mock).mockReset().mockResolvedValue(42);
    win.PaperlingAndroid = {
      syncToSource: (_path, _text, id) => {
        win.__paperlingOnSyncResult!(false, "This file was opened read-only", id);
      },
    };
    const before = idleWriteToken();
    await expect(saveTextFile(CACHE_PATH, "edited")).rejects.toThrow("This file was opened read-only");
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
    expect(fileHistory.record).not.toHaveBeenCalledWith(CACHE_PATH, "edited", "saved");
    expect(idleWriteToken()).not.toBeNull();
    expect(idleWriteToken()).not.toBe(before);
  });

  it("never issues a cache write or counts a stale provider version as saved", async () => {
    (invoke as Mock).mockReset().mockResolvedValue(null);
    win.PaperlingAndroid = {
      syncToSource: (_path, _text, id) => win.__paperlingOnSyncResult!(false, "source-changed", id),
    };
    await expect(saveTextFile(CACHE_PATH, "mine", { expectedRevision: "a" })).rejects.toMatchObject({ needsUser: true });
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
  });

  it("requires user intervention if the provider succeeds but the cache write fails", async () => {
    adoptOpenedVersion(CACHE_PATH, { revision: "original", encoding: "utf-8" });
    vi.mocked(fileHistory.record).mockClear();
    const sync = vi.fn((_path: string, _text: string, id: string, _expected: string) =>
      win.__paperlingOnSyncResult!(true, null, id));
    win.PaperlingAndroid = { syncToSource: sync };
    vi.mocked(invoke).mockReset()
      .mockResolvedValueOnce(null) // encode_document
      .mockRejectedValueOnce("File changed: private cache")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ modified: 42, revision: "updated", encoding: "utf-8" });

    const failed = await saveTextFile(CACHE_PATH, "new", { openDocument: true, background: true }).catch((e) => e);
    expect(needsTheUser(failed)).toBe(true);
    expect(failed.message).toContain("Use Save As");
    expect(sync).toHaveBeenCalledWith(CACHE_PATH, "new", expect.any(String), "original");
    expect(fileHistory.record).not.toHaveBeenCalled();
    expect(hasPendingSave(CACHE_PATH)).toBe(false);
    expect(idleWriteToken()).not.toBeNull();

    await expect(saveTextFile(CACHE_PATH, "new", { openDocument: true })).resolves.toBe(42);
    expect(sync.mock.calls.map((call) => call[3])).toEqual(["original", "original"]);
    expect(saves().map((args) => args.expectedRevision)).toEqual(["original", "original"]);
    expect(fileHistory.record).toHaveBeenCalledTimes(1);
  });

  it.each(["deleted", "moved", "replaced"])("invalidates a provider receipt when its mirror is %s", async (action) => {
    const cache = "a".repeat(64);
    const provider = "b".repeat(64);
    const sync = vi.fn((_path: string, _text: string, id: string, _expected: string) => {
      win.__paperlingOnSyncResult!(true, null, id, provider);
    });
    win.PaperlingAndroid = { syncToSource: sync };
    let writes = 0;
    (invoke as Mock).mockReset().mockImplementation(async (cmd: string) => {
      if (cmd === "encode_document") return null;
      if (!writes++) throw new Error("local mirror unavailable");
      return 42;
    });
    const save = () => saveTextFile(CACHE_PATH, "B", { openDocument: true, expectedRevision: cache });
    await expect(save()).rejects.toThrow();
    if (action === "replaced") retargetEncodings(NOTES_PATH, CACHE_PATH);
    else retargetEncodings(CACHE_PATH, action === "moved" ? NOTES_PATH : null);
    await expect(save()).resolves.toBe(42);
    expect(sync.mock.calls.map(call => call[3])).toEqual([cache, cache]);
  });

  it.each([false, true])("checks both revisions after a provider-only save (external change: %s)", async (external) => {
    const cache = "a".repeat(64);
    const provider = "b".repeat(64);
    const fresh = "c".repeat(64);
    adoptOpenedVersion(CACHE_PATH, { revision: cache, encoding: "utf-8" });
    const sync = vi.fn((_path: string, text: string, id: string, expected: string) => {
      if (text === "B") win.__paperlingOnSyncResult!(true, null, id, provider);
      else if (external || expected !== `${cache}:${provider}`) win.__paperlingOnSyncResult!(false, "source-changed", id);
      else win.__paperlingOnSyncResult!(true, null, id, fresh);
    });
    win.PaperlingAndroid = { syncToSource: sync };
    let writes = 0;
    (invoke as Mock).mockReset().mockImplementation(async (cmd: string) => {
      if (cmd === "encode_document") return null;
      if (writes++ === 0) throw new Error("local mirror unavailable");
      return { modified: 14, revision: fresh, encoding: "utf-8" };
    });
    const save = (text: string, background = false) => saveTextFile(CACHE_PATH, text, { openDocument: true, background });
    await expect(save("B")).rejects.toThrow();
    await expect(save("C", true)).rejects.toThrow();
    expect(sync).toHaveBeenCalledTimes(1);
    if (external) await expect(save("C")).rejects.toThrow();
    else await expect(save("C")).resolves.toBe(14);
    expect(sync.mock.calls.map(call => call[3])).toEqual([cache, `${cache}:${provider}`]);
    expect(writes).toBe(external ? 1 : 2);
    expect(saves().map(args => args.expectedRevision)).toEqual(external ? [cache] : [cache, cache]);
  });

  it.each(["verified", "missing revision", "wrong content"])("adopts a Downloads mirror only after readback (%s)", async (result) => {
    const sync = vi.fn();
    win.PaperlingAndroid = { syncToSource: sync };
    vi.mocked(fileHistory.record).mockClear();
    vi.mocked(invoke).mockReset().mockResolvedValue({
      content: result === "wrong content" ? "stale" : "hello\nworld",
      revision: result === "missing revision" ? undefined : "published",
      modified: 123, encoding: "utf-8",
    });
    const save = saveTextFile(CACHE_PATH, "hello\r\nworld", { openDocument: true, skipExternalSync: true });
    if (result === "verified") {
      await expect(save).resolves.toBe(123);
      expect(fileHistory.record).toHaveBeenCalledTimes(1);
      expect(() => checkExportTarget(CACHE_PATH)).toThrow();
    } else {
      await expect(save).rejects.toMatchObject({ needsUser: true });
      expect(fileHistory.record).not.toHaveBeenCalled();
      expect(() => checkExportTarget(CACHE_PATH)).not.toThrow();
    }
    expect(invoke).toHaveBeenCalledExactlyOnceWith("read_file", { path: CACHE_PATH });
    expect(sync).not.toHaveBeenCalled();
  });

  it("skips syncToSource for private notes files or when skipExternalSync is set", async () => {
    const syncSpy = vi.fn((_p: string, _c: string, id: string) => win.__paperlingOnSyncResult!(true, null, id));
    win.PaperlingAndroid = { syncToSource: syncSpy };
    (invoke as Mock).mockReset().mockResolvedValue(12);

    await saveTextFile(NOTES_PATH, "note");
    await saveTextFile(CACHE_PATH, "downloaded", { skipExternalSync: true });
    expect(syncSpy).not.toHaveBeenCalled();
    expect(saves()).toHaveLength(2);
  });

  it("refuses silently succeeding on mobile when the native sync bridge is unavailable", async () => {
    vi.resetModules();
    vi.doMock("./platform", () => ({ IS_MOBILE: true }));
    const { saveTextFile: saveMobile } = await import("./fileIO");
    (invoke as Mock).mockReset().mockResolvedValue(99);
    await expect(saveMobile(CACHE_PATH, "edited")).rejects.toThrow(/Use Save As/);
    expect(invoke).not.toHaveBeenCalledWith("save_file", expect.anything());
  });

  it("retargets BOM tracking on rename/trash and allows skipping fileHistory for internal probes", async () => {
    const { adoptOpenedVersion, hadBom, retargetEncodings, readTextFile: rtf } = await import("./fileIO");
    (fileHistory.record as Mock).mockClear();
    (invoke as Mock).mockReset().mockResolvedValue({ path: "C:/BomOld.md", content: "\uFEFFhello", encoding: "utf-8-bom" });

    const probe = await rtf("C:/BomOld.md", { recordHistory: false });
    expect(fileHistory.record).not.toHaveBeenCalled();
    expect(hadBom("C:/BomOld.md")).toBe(false);
    adoptOpenedVersion("C:/BomOld.md", probe);
    expect(hadBom("C:/BomOld.md")).toBe(true);

    retargetEncodings("C:/BomOld.md", "C:/BomNew.md");
    expect(hadBom("C:/BomOld.md")).toBe(false);
    expect(hadBom("C:/BomNew.md")).toBe(true);

    retargetEncodings("C:/BomNew.md", null);
    expect(hadBom("C:/BomNew.md")).toBe(false);
  });
});
