import { test } from "node:test";
import assert from "node:assert/strict";
import {
  absolute,
  url,
  paths,
  comparisonSlugs,
  features,
} from "../src/lib/site.ts";
import { comparisons } from "../src/lib/comparisons.ts";
import { parseHTML } from "linkedom";
import { renderNote, sample } from "../src/lib/note.ts";
import { dashes, route, smooth } from "../src/lib/curve.ts";

function preview(source) {
  const { document } = parseHTML("<html><body></body></html>");
  document.body.append(renderNote(document, source));
  return document.body;
}

test("WEB-23: Markdown renders inside the page's heading hierarchy", () => {
  const note = preview(sample);
  assert.equal(note.querySelector("h2").textContent, "Paper plane club");
  assert.equal(note.querySelector("strong").textContent, "paper planes");
  assert.equal(note.querySelector("li").textContent, "Fold the wings");
  assert.deepEqual(
    [...note.querySelectorAll("input")].map((box) => box.checked),
    [true, false],
  );
  assert.ok(note.querySelector("blockquote"));
  assert.equal(preview("").textContent, "");
  assert.equal(preview("**a & b**").textContent, "a & b");
});

test("WEB-23: raw tags, URLs and embedded media stay inert", () => {
  const note = preview(
    [
      '<img src=x onerror="alert(1)">',
      '<svg onload="alert(1)"></svg>',
      "<script>alert(1)</script>",
      "[click](javascript:alert(1))",
      "![remote](https://example.com/a.png)",
      '<iframe srcdoc="x"></iframe>',
      "| A | B |\n|---|---|\n| <style> | <video> |",
    ].join("\n\n"),
  );
  assert.equal(
    note.querySelector(
      "img,svg,a,script,style,video,iframe,[src],[href],[onerror],[onload]",
    ),
    null,
  );
  assert.ok(note.textContent.includes("<script>"));
  assert.ok(note.querySelector("table"));
});
test("WEB-01: preserve the homepage and resolve deep links under the GitHub project", () => {
  assert.equal(absolute(), "https://razee4315.github.io/Paperling/");
  assert.equal(url("/compare/typora/"), "/Paperling/compare/typora/");
  assert.equal(url("#download"), "#download");
  assert.equal(
    url("https://github.com/Razee4315/Paperling"),
    "https://github.com/Razee4315/Paperling",
  );
});
test("WEB-03: every comparison and feature is discoverable without indexing the 404", () => {
  assert.equal(new Set(paths).size, paths.length);
  assert.ok(!paths.some((p) => p.includes("404")));
  assert.deepEqual(
    comparisons.map((c) => c.slug).sort(),
    [...comparisonSlugs].sort(),
  );
  for (const c of comparisons) {
    assert.ok(paths.includes(`compare/${c.slug}/`));
    assert.ok(c.sources.length);
  }
  for (const f of features) assert.ok(paths.includes(`features/${f.slug}/`));
});
test("WEB-17: cross-links use each repo's exact casing and skip Paperling", async () => {
  const { moreProjects } = await import("../src/lib/projects.ts");
  assert.deepEqual(
    moreProjects.map(([href]) => href),
    [
      "https://razee4315.github.io/",
      "https://razee4315.github.io/snipflag/",
      "https://razee4315.github.io/Vuoom/",
      "https://razee4315.github.io/coldframe/",
    ],
  );
  assert.ok(!moreProjects.some(([href]) => /paperling/i.test(href)));
});
test("WEB-18: lastmod follows each page's own content, never site chrome", async () => {
  const { contentSources, lastmod } = await import("../src/lib/lastmod.ts");
  const today = new Date().toISOString().slice(0, 10);
  const chrome =
    /layouts\/|Nav\.astro|Footer\.astro|Aside\.astro|global\.css|motion\.ts|projects\.ts/;
  for (const path of paths) {
    for (const file of contentSources(path))
      assert.ok(!chrome.test(file), file);
    const date = await lastmod(path);
    assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(date <= today, path);
  }
  assert.ok(
    contentSources("shortcuts/").includes("../src/config/keybindings.ts"),
  );
  assert.throws(() => contentSources("nope/deeper/still/"));
});
test("WEB-18: editing one feature's copy moves only that feature's slice", async () => {
  const { siteSlice } = await import("../src/lib/lastmod.ts");
  const before = structuredClone({ features, faqs: [] });
  const after = structuredClone(before);
  after.features[0].sections[0][1] += " Edited.";
  const moved = (path) =>
    JSON.stringify(siteSlice(path)(before)) !==
    JSON.stringify(siteSlice(path)(after));
  assert.ok(moved(`features/${features[0].slug}/`));
  assert.ok(!moved(`features/${features[1].slug}/`));
  assert.ok(!moved("features/"), "index cards don't show section copy");
  assert.ok(!moved("faq/"));
});
test("WEB-40: the plane circles the headline and lands where it is told", () => {
  for (const [width, height, left, right, below] of [
    [1440, 822, 255, 1185, 320],
    [390, 780, 20, 370, 335],
    [320, 520, 12, 308, 300],
  ]) {
    const title = { left, right, top: 120, bottom: 220 };
    const start = { x: width / 2 + 40, y: height - 170 };
    const home = { x: width / 2, y: height - 170 };
    const points = route(width, height, title, below, start, home);
    assert.deepEqual(points[0], start);
    assert.deepEqual(points.at(-1), home);
    // It clears the top of the headline without leaving the page.
    assert.ok(points.some(({ y }) => y < title.top && y > 0));
    for (const { x, y } of points) {
      assert.ok(x > 0 && x < width, `x ${x} of ${width}`);
      assert.ok(y > 0 && y < height, `y ${y} of ${height}`);
    }
    const path = smooth(points);
    assert.ok(path.startsWith(`M${start.x} ${start.y}C`));
    assert.ok(path.endsWith(` ${home.x} ${home.y}`));
    assert.equal(path.match(/C/g).length, points.length - 1);
    assert.ok(!path.includes("NaN"));
  }
});
test("WEB-40: the trail's dashes stay put while its window moves", () => {
  // Read the pattern back as the places where ink starts.
  const inked = (pattern) => {
    let at = 0;
    const starts = [];
    pattern.split(" ").forEach((part, i) => {
      if (i % 2 === 0 && Number(part) > 0) starts.push(at);
      at += Number(part);
    });
    return starts;
  };
  assert.deepEqual(inked(dashes(0, 60)), [0, 26]);
  assert.deepEqual(inked(dashes(20, 70)), [26, 52]);
  assert.deepEqual(inked(dashes(-500, 40)), [0, 26]);
  for (const nothing of [dashes(-500, 0), dashes(300, 280)])
    assert.deepEqual(inked(nothing), []);
});
