import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { mergeSearchResults, replaceLiteral, searchBuffer } from "./GlobalSearch";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
beforeEach(() => {
    vi.mocked(invoke).mockImplementation(async (_cmd, args) => (args as { paths: string[] }).paths);
});

describe("replace in files matcher (GS-04/05)", () => {
  it("replaces literally, honoring case and whole-word, and counts what it replaced", () => {
    expect(replaceLiteral("Cat cat concat (1+1)", "cat", "dog", false)).toEqual({ text: "dog dog condog (1+1)", count: 3 });
    expect(replaceLiteral("Cat cat concat", "cat", "dog", true)).toEqual({ text: "Cat dog condog", count: 2 });
    expect(replaceLiteral("cat concat café_cat écat", "cat", "dog", false, true)).toEqual({ text: "dog concat café_cat écat", count: 1 });
    expect(replaceLiteral("a (1+1) b", "(1+1)", "", false)).toEqual({ text: "a  b", count: 1 });
  });
    it("folds the needle independently of Unicode word boundaries", () => {
        const source = "x\u0345 \u0345X 𐐀x x𐐀 x_";
        expect(searchBuffer(source, "x", false, true).match_count).toBe(2);
        expect(replaceLiteral(source, "x", "$&", false, true)).toEqual({
            text: "$&\u0345 \u0345$& 𐐀x x𐐀 x_", count: 2,
        });
        expect(replaceLiteral(source, "x", "z", true, true).count).toBe(1);
    });

    it("allows a valid whole word overlapping a rejected occurrence", () => {
        // The first pair has a letter on the left. The next pair shares
        // the second dot and has valid boundaries.
        const source = "x... .....";
        expect(replaceLiteral(source, "..", "ok", false, true)).toEqual({ text: "x.ok okok.", count: 3 });
        expect(searchBuffer(source, "..", false, true).match_count).toBe(3);
        expect(searchBuffer("a".repeat(4096) + " Cat", "cat", false, true).match_count).toBe(1);
        expect(searchBuffer("a".repeat(4096), "a".repeat(2048), false, true).match_count).toBe(0);
    });

    it("bounds multi-chunk whole-word replacement before allocating output", () => {
        const source = "cat ".repeat(1100);
        expect(replaceLiteral(source, "cat", "$&", false, true)).toEqual({ text: "$& ".repeat(1100), count: 1100 });
        expect(() => replaceLiteral(source, "cat", "xxxx", true, true, 9899)).toThrow(RangeError);
    });
});

it("treats replacement dollars literally and limits snapshots before expansion", () => {
  expect(replaceLiteral("cat", "cat", "$&$$", true)).toEqual({ text: "$&$$", count: 1 });
  expect(() => replaceLiteral("abc", "a", "xx", true, false, 6)).toThrow(RangeError);
});

it("separates matching lines, total occurrences and clipped snippets in open tabs", () => {
  const live = searchBuffer(".".repeat(200) + "Cat cat\n" + "cat\n".repeat(60), "cat", false, true);
  expect(live.match_count).toBe(62);
  expect(live.matches).toHaveLength(50);
  expect(live.matches[0].text).toContain("Cat cat");
  expect(live.matches[49].line).toBe(50);
  expect(live.truncated).toBe(true);
});

describe("folder search and live drafts (GS-15)", () => {
  const options = {
    directory: "/notes/", query: "cat", caseSensitive: false, wholeWord: true,
    isCurrent: () => true,
  };
  const disk = (path: string) => ({
    path, name: path, revision: "old", match_count: 500, truncated: true,
    matches: [{ line: 1, text: "stale cat" }],
  });

  it("replaces stale disk snippets, drops removed hits and deduplicates Windows path aliases", async () => {
    const live = "A concat écat cat_\nCat cat";
    const path = "C:\\Notes\\Sub\\a.MD";
    const alias = "c:/notes/sub/A.md";
    const other = "C:\\Notes\\Sub\\b.md";
    const files = await mergeSearchResults([disk(alias), disk(other)], {
      ...options, directory: "c:/notes/", dirtyPaths: [path, alias, other],
      getOpenBuffer: (p) => p === path ? live : "no longer here",
    });
    expect(files).toEqual([{
      path, name: "Sub/a.MD", searchedBuffer: live, match_count: 2, truncated: false,
      matches: [{ line: 2, text: "Cat cat" }],
    }]);
  });

  it.each([
    ["/", "/root:note.md", "root:note.md"],
    ["C:\\", "c:/sub/Note.md", "sub/Note.md"],
    ["\\\\NAS\\Docs\\", "//nas/docs/one.md", "one.md"],
  ])("preserves relative names under %s", async (directory, path, name) => {
    const files = await mergeSearchResults([], {
      ...options, directory, dirtyPaths: [path], getOpenBuffer: () => "cat",
    });
    expect(files?.map((file) => file.name)).toEqual([name]);
  });

  it("keeps only eligible drafts under this exact root and uses the current case and word options", async () => {
    const read: string[] = [];
    const files = await mergeSearchResults([], {
      ...options, caseSensitive: true, dirtyPaths: [
        "/notes-two/a.md", "/Notes/a.md", "/notes/../other/a.md", "/notes/sub\\..\\a.md",
        "/notes/.env.md", "/notes/.cache/a.md", "/notes/node_modules/a.md", "/notes/target/a.md",
        "/notes/icon.png", "", "untitled.md", "/notes/ref.TXT", "/notes/deep/guide.html",
      ],
      getOpenBuffer: (path) => { read.push(path); return "Cat cat scatter cat_"; },
    });
    expect([...new Set(read)]).toEqual(["/notes/ref.TXT", "/notes/deep/guide.html"]);
    expect(files?.map((f) => [f.name, f.match_count])).toEqual([["deep/guide.html", 1], ["ref.TXT", 1]]);
  });

    it("excludes symlink escapes before reading draft text", async () => {
        const escaped = "/notes/link/private.md";
        const local = "/notes/local.md";
        vi.mocked(invoke).mockResolvedValueOnce([local]);
        const read = vi.fn(() => "cat");
        const files = await mergeSearchResults([], { ...options, dirtyPaths: [escaped, local], getOpenBuffer: read });
        expect(invoke).toHaveBeenLastCalledWith("validate_search_paths", { directory: "/notes/", paths: [escaped, local] });
        expect(files?.map((file) => file.path)).toEqual([local]);
        expect(read.mock.calls).toEqual([[local]]);
    });

    it("abandons a superseded validation before reading matching drafts", async () => {
        const read = vi.fn(() => "cat");
        let current = true;
        const pending = mergeSearchResults([], {
            ...options, dirtyPaths: ["/notes/local.md"], getOpenBuffer: read, isCurrent: () => current,
        });
        current = false;
        expect(await pending).toBeNull();
        expect(read).not.toHaveBeenCalled();
    });

  it("clips surrounding text by code point and keeps the match in view", () => {
    const found = searchBuffer("🙂".repeat(150) + "cat" + "🙂".repeat(200), "cat", false, true);
    expect(found.matches).toEqual([{ line: 1, text: "…" + "🙂".repeat(81) + "cat" + "🙂".repeat(156) + "…" }]);
  });

  it("enforces UTF-8 byte limits even for a draft with a stale disk hit", async () => {
    const path = "/notes/large.md";
    const onPartial = vi.fn();
    expect(await mergeSearchResults([disk(path)], {
      ...options, dirtyPaths: [path], onPartial,
      getOpenBuffer: () => "é".repeat(5 * 1024 * 1024 / 2) + " cat",
    })).toEqual([]);
    expect(onPartial).toHaveBeenCalledOnce();
  });

  it.each([
    { diskCount: 300, draftCount: 1, partial: true },
    { diskCount: 299, draftCount: 2, partial: true },
    { diskCount: 299, draftCount: 1, partial: false },
  ])("keeps drafts first and reports omissions for $diskCount disk hits and $draftCount drafts", async ({ diskCount, draftCount, partial }) => {
    const drafts = Array.from({ length: draftCount }, (_, i) => `/notes/sub/draft${i}.md`);
    const onPartial = vi.fn();
    const files = await mergeSearchResults(Array.from({ length: diskCount }, (_, i) => disk(`/notes/${i}.md`)), {
      ...options, dirtyPaths: drafts, onPartial, getOpenBuffer: (p) => drafts.includes(p) ? "cat" : null,
    });
    expect(files).toHaveLength(300);
    expect(files?.filter((f) => f.searchedBuffer === "cat").map((f) => f.name))
      .toEqual(drafts.map((path) => path.slice("/notes/".length)));
    expect(onPartial).toHaveBeenCalledTimes(partial ? 1 : 0);
  });

  it("stops after 5,000 eligible drafts and abandons superseded requests", async () => {
    const dirtyPaths = Array.from({ length: 5001 }, (_, i) => `/notes/${i}.md`);
    let calls = 0;
        const checked = new Set<string>();
        const getOpenBuffer = (path: string) => { checked.add(path); calls++; return "elsewhere"; };
    expect(await mergeSearchResults([], { ...options, dirtyPaths, getOpenBuffer })).toEqual([]);
        // A slow run can recheck earlier buffers after yielding, but
        // must not read a 5,001st path.
        expect(checked.size).toBe(5000);
        expect(checked.has(dirtyPaths[5000])).toBe(false);
        expect(calls).toBeLessThanOrEqual(10000);
    calls = 0;
    expect(await mergeSearchResults([], {
      ...options, dirtyPaths: dirtyPaths.slice(0, 2), getOpenBuffer, isCurrent: () => calls === 0,
    })).toBeNull();
    expect(calls).toBe(1);
  });

    it("bounds continuous arrivals, reports the gap and never reads unchecked drafts", async () => {
        const files = ["/notes/0.md"];
        const onPartial = vi.fn();
        const read = vi.fn(() => "cat");
        const results = await mergeSearchResults([], {
            ...options, dirtyPaths: [...files],
            latestDirtyPaths: () => {
                files.push(`/notes/${files.length}.md`);
                return [...files];
            },
            onPartial, getOpenBuffer: read,
        });
        expect(onPartial).toHaveBeenCalled();
        expect(results?.length).toBeGreaterThan(0);
        expect(results?.length).toBeLessThan(files.length);
        expect(read).not.toHaveBeenCalledWith(files[files.length - 1]);
    });

    it("warns when another draft arrives during a yielded scan at the path limit", async () => {
        const paths = Array.from({ length: 5000 }, (_, i) => `/notes/${i}.md`);
        const onPartial = vi.fn();
        let now = 0;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
        try {
            const result = await mergeSearchResults([], {
                ...options, dirtyPaths: paths, onPartial,
                latestDirtyPaths: () => now ? [...paths, "/notes/later.md"] : paths,
                getOpenBuffer: (path) => { now = 20; return path === "/notes/later.md" ? "cat" : "dog"; },
            });
            expect(result).toEqual([]);
            expect(onPartial).toHaveBeenCalled();
        } finally {
            clock.mockRestore();
        }
    });

    it("revalidates previously scanned owners and new arrivals after yielding (GS-21)", async () => {
        const a = "/notes/a.md";
        const b = "/notes/b.md";
        const c = "/notes/c.md";
        const paths = [a, b];
        const buffers: Record<string, string> = { [a]: "cat (old)", [b]: "dog" };
        let now = 0;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
        try {
            const files = await mergeSearchResults([], {
                ...options, dirtyPaths: [...paths], latestDirtyPaths: () => [...paths],
                getOpenBuffer: (path) => {
                    if (path === a && !now) {
                        now = 20;
                        window.setTimeout(() => {
                            buffers[a] = "removed";
                            buffers[c] = "cat (new)";
                            paths.push(c);
                        }, 0);
                    }
                    return buffers[path];
                },
            });
            expect(invoke).toHaveBeenLastCalledWith("validate_search_paths", {
                directory: "/notes/", paths: [a, b, c],
            });
            expect(files?.map((f) => [f.path, f.searchedBuffer])).toEqual([[c, "cat (new)"]]);
        } finally {
            clock.mockRestore();
        }
    });

    it.each([1, 0])("rechecks matching draft identities after a same-text reload during a yield (%i retries)", async (retries) => {
        const a = "/notes/a.md", b = "/notes/b.md";
        const replacement = Symbol();
        let owner = Symbol();
        const onPartial = vi.fn();
        let now = 0;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
        try {
            const results = await mergeSearchResults([], {
                ...options, dirtyPaths: [a, b], onPartial,
                getOpenBuffer: (path) => {
                    if (path === a && !now) {
                        now = 20;
                        // The first hit is recorded synchronously. Reload
                        // before the next chunk resumes on its timer.
                        queueMicrotask(() => { owner = replacement; });
                    }
                    return path === a ? "cat" : "dog";
                },
                getOpenBufferOwner: (path) => path === a ? owner : null,
            }, retries);
            if (retries) {
                expect(results).toMatchObject([{ path: a, searchedBuffer: "cat" }]);
                expect(results?.[0].bufferOwner).toBe(replacement);
                expect(onPartial).not.toHaveBeenCalled();
            } else {
                expect(results).toEqual([]);
                expect(onPartial).toHaveBeenCalledOnce();
            }
        } finally {
            clock.mockRestore();
        }
    });

  it("drops a stale disk row even if a draft reopened with a different Windows spelling", async () => {
    const a = "C:\\Notes\\A.md", b = "C:\\Notes\\B.md";
    const onPartial = vi.fn();
    let now = 0;
    let reopened = false;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const results = await mergeSearchResults([disk("c:/notes/a.md")], {
        ...options, directory: "C:/Notes/", dirtyPaths: [a, b], onPartial,
        getOpenBuffer: (path) => {
          if (path !== a) return "dog";
          if (!now) {
            now = 20;
            queueMicrotask(() => { reopened = true; });
          }
          return reopened ? "no match" : null;
        },
      }, 0);
      expect(results).toEqual([]);
      expect(onPartial).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

    it("does not publish stale snippets if drafts keep changing during every scan", async () => {
        const a = "/notes/a.md";
        const b = "/notes/b.md";
        const partial = vi.fn();
        let now = 0;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
        try {
            const files = await mergeSearchResults([], {
                ...options, dirtyPaths: [a, b], onPartial: partial,
                getOpenBuffer: (path) => path === a ? `cat ${now += 20}` : "cat",
            });
            expect(files?.map((f) => f.path)).toEqual([b]);
            expect(partial).toHaveBeenCalled();
            expect(now).toBeLessThan(200);
        } finally {
            clock.mockRestore();
        }
    });
});
