import { describe, it, expect } from "vitest";
import { splitWikilinkTarget, wikilinkCandidates } from "./wikilinkAnchor";
import { completeWikilink, matchWikilinkPrefix, rankFileNames, toWikiName, wikiCompletionEntries } from "./wikilinkComplete";

describe("matchWikilinkPrefix", () => {
  it("matches an open [[ with the typed query", () => {
    expect(matchWikilinkPrefix("see [[Foo")).toEqual({ from: 6, query: "Foo" });
  });

  it("matches an empty target right after [[", () => {
    expect(matchWikilinkPrefix("text [[")).toEqual({ from: 7, query: "" });
  });

  it("returns null when there is no open [[", () => {
    expect(matchWikilinkPrefix("just some text")).toBeNull();
    expect(matchWikilinkPrefix("a [ single bracket")).toBeNull();
  });

  it("returns null once the link is closed", () => {
    expect(matchWikilinkPrefix("[[Foo]] and more")).toBeNull();
  });

  it("does not match across a ] or newline", () => {
    expect(matchWikilinkPrefix("[[Foo] bar")).toBeNull();
  });

  it("stops completing once an alias pipe is typed", () => {
    expect(matchWikilinkPrefix("[[Foo|al")).toBeNull();
  });

  it("does not offer note names inside image embeds or escaped brackets", () => {
    expect(matchWikilinkPrefix("![[photo")).toBeNull();
    expect(matchWikilinkPrefix("\\[[literal")).toBeNull();
    expect(matchWikilinkPrefix("\\\\[[note")?.query).toBe("note");
  });

  it("uses the last open [[ on the line", () => {
    expect(matchWikilinkPrefix("[[Done]] then [[Bar")).toEqual({ from: 16, query: "Bar" });
  });
});

describe("rankFileNames", () => {
  const names = ["Index", "Inbox", "Project Ideas", "ideas-archive", "Notes"];

  it("returns everything for an empty query", () => {
    expect(rankFileNames(names, "")).toHaveLength(5);
  });

  it("filters case-insensitively by substring", () => {
    expect(rankFileNames(names, "idea")).toEqual(["ideas-archive", "Project Ideas"]);
  });

  it("ranks prefix matches above mid-string matches", () => {
    const r = rankFileNames(["my-inbox", "Inbox"], "inbox");
    expect(r[0]).toBe("Inbox"); // prefix beats mid-string
  });

  it("respects the limit", () => {
    const many = Array.from({ length: 100 }, (_, i) => `note-${i}`);
    expect(rankFileNames(many, "note", 10)).toHaveLength(10);
  });

  it("returns nothing when nothing matches", () => {
    expect(rankFileNames(names, "zzz")).toEqual([]);
  });
});

describe("toWikiName", () => {
  it("strips .md and .markdown", () => {
    expect(toWikiName("Foo.md")).toBe("Foo");
    expect(toWikiName("Bar.markdown")).toBe("Bar");
    expect(toWikiName("no-ext")).toBe("no-ext");
  });
});

it("uses the latest unescaped opener and stops at a heading", () => {
  expect(matchWikilinkPrefix("[[Old [[New")).toEqual({ from: 8, query: "New" });
  expect(matchWikilinkPrefix("\\[[literal")).toBeNull();
  expect(matchWikilinkPrefix("[[Note#section")).toBeNull();
});

it("does not duplicate closing brackets or cut off aliases when completing a link", () => {
  expect(completeWikilink("Note", "")).toEqual({ insert: "Note]]", caret: 6 });
  expect(completeWikilink("Note", "]")).toEqual({ insert: "Note]", caret: 6 });
  expect(completeWikilink("Note", "]]")).toEqual({ insert: "Note", caret: 6 });
  expect(completeWikilink("Note", "|alias]]")).toEqual({ insert: "Note", caret: 4 });
  expect(completeWikilink("Note", "#heading]]")).toEqual({ insert: "Note", caret: 4 });
});

describe("unambiguous sibling destinations (WIKI-04)", () => {
  it("keeps extensions for ambiguous names even when one is the current note", () => {
    const notes = ["Foo.md", "Foo.markdown", "Foo.md.md", "Foo.txt.md", "C#.md", "C%23.md", "Ref.MD", "Home.md"];
    const entries = wikiCompletionEntries(notes.map((name) => ({ name, path: "/notes/" + name })));
    expect(entries.filter((e) => e.path !== "/notes/Foo.md").map((e) => e.name))
      .toEqual(["Foo.markdown", "Foo.md.md", "Foo.txt.md", "C#", "C%23", "Ref.MD", "Home"]);
    for (const { name, path } of entries) {
      const { insert } = completeWikilink(name, "]]");
      const { file, anchor } = splitWikilinkTarget(insert);
      expect(anchor).toBeNull();
      const found = wikilinkCandidates(file).find((candidate) => notes.includes(candidate));
      expect("/notes/" + found).toBe(path);
    }
  });

  it("preserves the alias, heading, caret and percent signs when completing C#", () => {
    expect(completeWikilink("C#", "")).toEqual({ insert: "C%23]]", caret: 6 });
    expect(completeWikilink("C#", "#setup")).toEqual({ insert: "C%23", caret: 4 });
    expect(completeWikilink("C%23", "|alias")).toEqual({ insert: "C%2523", caret: 6 });
    expect(completeWikilink("50%", "]]")).toEqual({ insert: "50%", caret: 5 });
  });

  it("omits folders and filenames whose syntax cannot form one target", () => {
    const listings = ["[Broken].md", "a|b.md", "literal\\\\path.md", "image.png", " space.md"]
      .map((name) => ({ name, path: "/" + name }));
    expect(wikiCompletionEntries([...listings, { name: "folder.md", path: "/folder.md", is_dir: true }])).toEqual([]);
  });
});
