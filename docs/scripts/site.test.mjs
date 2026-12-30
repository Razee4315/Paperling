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
import {
  advanceFlight, burst, flight, flightTime, markerFrames, pose, STEP, vibration, WINDUP,
} from "../src/lib/burst.ts";
import { liftFrames, turnFrames } from "../src/scripts/reveal.ts";
import { releaseFiles } from "../../scripts/release-files.mjs";
import { assetPath, checkDownloads, checkProseSpacing, checkSitemap, requestUrl } from "./verify-site.mjs";

function preview(source) {
  const { document } = parseHTML("<html><body></body></html>");
  document.body.append(renderNote(document, source));
  return document.body;
}

function frameX({ transform }) {
  return Number(transform.match(/^translate\(([^p]+)px/)[1]);
}

test("WEB-58: vibration grows over several beats and releases at rest", () => {
  assert.ok(WINDUP >= 1.5);
  for (const phase of [0, Math.PI / 2]) {
    const wave = Array.from({ length: 601 }, (_, i) => vibration(i / 600, phase));
    const peak = (i) => Math.max(...wave.slice(i, i + 200).map(Math.abs));
    assert.ok(peak(0) < 0.3 && peak(200) > peak(0) && peak(400) > 0.9);
    assert.ok(Math.abs(wave[0]) < 1e-6 && Math.abs(wave.at(-1)) < 1e-6);
    assert.ok(Math.abs(wave[1]) < 0.002 && Math.abs(wave.at(-2)) < 0.002);
    // No single 60 Hz frame should reverse from full left to full right.
    for (let i = 1; i <= 100; i++)
      assert.ok(Math.abs(vibration(i / 100, phase) - vibration((i - 1) / 100, phase)) < 0.65);
  }
});

test("WEB-58: pieces accelerate smoothly from rest into real-time motion", () => {
  assert.equal(flightTime(-STEP), 0);
  assert.equal(flightTime(0), 0);
  let previous = 0;
  for (let i = 1; i <= 30; i++) {
    const speed = (flightTime(i * STEP) - flightTime((i - 1) * STEP)) / STEP;
    assert.ok(speed >= previous - 1e-8 && speed <= 1 + 1e-8);
    assert.ok(speed - previous < 0.16);
    previous = speed;
  }
  assert.ok(flightTime(STEP) < STEP / 50);
  assert.ok(Math.abs(previous - 1) < 1e-8);
  const [drop] = burst({ x: 220, y: 240, size: 60, mark: "hash", tone: "ember" }, 1440);
  const { frames, duration } = flight(drop, 1440, 820);
  assert.equal(frames[0].offset, 0);
  assert.equal(frames.at(-1).offset, 1);
  assert.ok(frames[1].offset * duration <= STEP);
  assert.ok(frames.every((frame, i) => i === 0 || frame.offset > frames[i - 1].offset));
  const xs = frames.slice(0, 4).map(frameX);
  assert.equal(xs[0], drop.x);
  assert.ok(xs[0] - xs[1] < 1 && xs[1] - xs[2] < xs[2] - xs[3]);
});

test("WEB-60: precomputed turns preserve the vibration and release at rest", () => {
  for (const sign of [-1, 1]) {
    const frames = markerFrames(sign);
    assert.equal(frames.length, Math.round(WINDUP * 60) + 1);
    for (const [i, { transform }] of frames.entries()) {
      const [, angle, scale] = transform.match(/^rotate\((.+)deg\) scale\((.+)\)$/);
      const wave = vibration(i / (frames.length - 1), Math.PI / 2);
      assert.ok(Math.abs(Number(angle) - sign * 15 * wave) < 1e-7);
      assert.ok(Math.abs(Number(scale) - 1 - 0.07 * wave) < 1e-7);
    }
  }
});

test("WEB-60: a delayed first paint cannot skip the launch ramp", () => {
  assert.equal(advanceFlight(0, 0), 0);
  const late = advanceFlight(0, 200);
  assert.ok(late > 0 && flightTime(late) < STEP / 10);
  for (const hz of [30, 60, 120, 144]) {
    let age = 0;
    for (let i = 0; i < hz; i++) age = advanceFlight(age, 1000 / hz);
    assert.ok(Math.abs(age - 1000) < 1e-6);
  }
  assert.equal(advanceFlight(500, 1000) - 500, 3 * STEP);
});

test("WEB-60: marks grow in place on the same desktop and touch path", () => {
  const [drop] = burst({ x: 125, y: 180, size: 18, mark: "star", tone: "cyan" }, 390);
  const { frames } = flight(drop, 390, 770);
  const first = pose(drop.x, drop.y, 0, drop.startScale, 0);
  assert.equal(frames[0].transform, first);
  const full = pose(drop.x, drop.y, 0, 1, 0);
  assert.equal(first, full + ` scale(${drop.startScale})`);
  const scales = frames.map(({ transform }) =>
    Number(transform.match(/scale\(([^)]+)\)$/)?.[1] ?? 1));
  assert.ok(scales[0] < 1 && scales.at(-1) === 1);
  assert.ok(scales.every((s, i) => i === 0 || s >= scales[i - 1]));
});

test("WEB-60: the two typefaces share a turning point without animating font metrics", () => {
  let prior = 0;
  for (let i = 0; i < 4; i++) {
    const { raw, clean } = turnFrames(-75, 0.8, 0.6, i);
    assert.equal(raw[2].offset, clean[1].offset);
    assert.ok(raw[2].offset > prior);
    prior = raw[2].offset;
    assert.equal(raw[2].rotate, "x 90deg");
    assert.equal(clean[1].rotate, "x -90deg");
    assert.equal(raw[0].transform, "translateX(-75px) scale(0.6)");
    assert.equal(clean[0].transform, "translateX(-75px) scale(0.8, 0.6)");
    assert.equal(clean.at(-1).transform, "none");
    for (const frame of [...raw, ...clean])
      assert.ok(Object.keys(frame).every((key) => ["transform", "rotate", "offset", "easing"].includes(key)));
  }
});

test("WEB-61: a resize during wind-up preserves the on-screen pose at release", () => {
  const { document } = parseHTML('<span class="word">page</span>');
  const word = document.querySelector(".word");
  Object.defineProperty(word, "clientHeight", { value: 100 });
  assert.equal(liftFrames(word)[0].transform, "translateY(4px) scaleY(0.92)");
  // The word was 66px tall when the compression started. Its final height
  // cannot be used to recover how far it moved before the resize.
  word.style.transform = "translate(0px, 2.64px) scale(1, 0.92)";
  const frames = liftFrames(word);
  assert.equal(frames[0].transform, word.style.transform);
  assert.equal(frames.at(-1).transform, "none");
  assert.equal(frames.at(-1).opacity, 1);
});

test("WEB-59: each piece gets one independent, bounded arc per visit", () => {
  const source = { x: 450, y: 270, size: 20, mark: "bold", tone: "ember" };
  const slow = burst(source, 1280, () => 0);
  const fast = burst(source, 1280, () => 1);
  const rolls = [0, 0, 0, 1, 1, 1];
  const mixed = burst(source, 1280, () => rolls.shift());
  assert.deepEqual(mixed, [slow[0], fast[1]]);
  assert.equal(rolls.length, 0);
  for (const [i, a] of slow.entries()) {
    const b = fast[i];
    assert.equal(a.x, b.x);
    assert.equal(a.y, b.y);
    assert.ok(a.push * b.push > 0 && Math.abs(a.push) < Math.abs(b.push));
    assert.ok(a.spin * b.spin > 0 && Math.abs(a.spin) < Math.abs(b.spin));
    assert.ok(a.lift > 0 && a.lift < b.lift);
    const arc = flight(a, 1280, 800);
    assert.deepEqual(flight(a, 1280, 800), arc, "A piece must never re-roll mid-flight");
    const other = flight(b, 1280, 800);
    assert.ok(Math.abs(frameX(arc.frames.at(-1)) - frameX(other.frames.at(-1))) > 40);
  }
});

test("WEB-59: touch pieces turn at the wall even between regular samples", () => {
  const [drop] = burst({ x: 207, y: 180, size: 30, mark: "hash", tone: "ember" }, 390, () => 0.5);
  for (const push of [-7.2, 7.2]) {
    const { frames } = flight({ ...drop, push }, 390, 780);
    const xs = frames.map(frameX);
    const edge = push < 0 ? Math.min(...xs) : Math.max(...xs);
    assert.ok(Math.abs(edge - (push < 0 ? 15 : 375)) < 0.01);
    const turn = xs.indexOf(edge);
    assert.ok((xs[turn] - xs[turn - 1]) * (xs[turn + 1] - xs[turn]) < 0);
  }
});

test("WEB-55: paired marks split at the source and link brackets fly apart", () => {
  const source = { x: 600, y: 270, size: 20, mark: "bold", tone: "ember" };
  const stars = burst(source, 1280);
  assert.deepEqual(stars.map((piece) => piece.mark), ["star", "star"]);
  assert.ok(stars[0].x < source.x && stars[1].x > source.x);
  assert.ok(stars[0].push < 0 && stars[1].push > 0);
  assert.ok(stars.every(({ size, startScale, lift }) =>
    size > source.size && Math.abs(startScale * size - source.size) < 0.01 && lift > 0));
  const hat = burst({ ...source, hat: true }, 1280);
  assert.deepEqual(hat.map((piece) => piece.mark), ["bold"]);
  for (const x of [200, 920]) {
    const [left] = burst({ ...source, x, mark: "openBracket" }, 1280);
    const [right] = burst({ ...source, x: x + 120, mark: "closeBracket" }, 1280);
    assert.ok(left.push < 0 && right.push > 0);
    assert.ok(left.spin < 0 && right.spin > 0);
  }
});

test("WEB-55: lightweight arcs rise, stay in the hero and fade at its floor", () => {
  for (const [width, height, roll] of [
    [320, 504, 0], [320, 504, 1], [844, 345, 0], [844, 345, 1], [1440, 823, 0], [1440, 823, 1],
  ]) {
    const source = { x: width * 0.14, y: height * 0.25, size: width * 0.05, mark: "hash", tone: "ember" };
    const [drop] = burst(source, width, () => roll);
    const { duration, frames } = flight(drop, width, height);
    const points = frames.map(({ transform }) =>
      transform.match(/^translate\(([^p]+)px, ([^p]+)px\)/).slice(1).map(Number));
    assert.ok(duration > 0 && Number.isFinite(duration));
    assert.ok(points.every(([x, y]) => x >= 0 && x <= width && y >= 0 && y <= height + 0.01));
    assert.ok(Math.min(...points.map(([, y]) => y)) < source.y / 2);
    assert.ok(Math.abs(points.at(-1)[1] - height) < 0.01);
    assert.equal(frames[0].opacity, 1);
    assert.equal(frames.at(-1).opacity, 0);
  }
});

test("WEB-23: Markdown renders inside the page's heading hierarchy", () => {
  const note = preview(sample);
  assert.equal(note.querySelector("h2").textContent, "Paper plane club");
  assert.equal(note.querySelector("strong").textContent, "paper planes");
  assert.equal(note.querySelector("li").textContent, "Fold the wings");
  assert.deepEqual(
    [...note.querySelectorAll("input")].map((box) => [
      box.checked,
      box.disabled,
      box.getAttribute("aria-label"),
    ]),
    [
      [true, true, "Done"],
      [false, true, "To do"],
    ],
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
  assert.ok(note.textContent.includes("remote"), "Keep image descriptions");
  assert.equal(note.querySelector("u")?.textContent, "click");
  assert.deepEqual(
    [...note.querySelectorAll("table th[scope=col]")].map((th) => th.textContent),
    ["A", "B"],
  );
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
test("WEB-01: canonical routes and the sitemap stay under the published project", () => {
  // The generator and verifier share absolute(). Check its output against
  // the deployed base independently, including case and trailing slashes.
  const base = "https://razee4315.github.io/Paperling/";
  assert.equal(absolute("sitemap.xml"), base + "sitemap.xml");
  assert.equal(absolute("robots.txt"), base + "robots.txt");
  for (const path of paths) {
    assert.match(path, /^(?:[a-z0-9-]+\/)*$/);
    assert.equal(absolute(path), base + path);
  }
});
test("WEB-03: resolve 404 links at the requested depth and keep screenshots in this project", () => {
  const missing = requestUrl("404.html");
  assert.equal(new URL("#content", missing).href, missing.href + "#content");
  assert.equal(new URL("../../guide/", missing).href, absolute("guide/"));
  assert.notEqual(new URL("guide/", missing).href, absolute("guide/"));
  const shot = "_astro/reader.webp";
  assert.equal(assetPath(new URL(absolute(shot))), shot);
  assert.notEqual(assetPath(new URL(shot, missing)), shot);
  assert.throws(() => assetPath(new URL("/" + shot, missing)), /Asset base/);
  assert.throws(() => assetPath(new URL("https://example.org/Paperling/" + shot)), /Self-hosted/);
});
test("WEB-50 and WEB-56: keep spaces around prose links, controls and Markdown examples", () => {
  function check(html) {
    const { document } = parseHTML(
      `<html><body><article class="prose"><p>${html}</p></article></body></html>`,
    );
    checkProseSpacing(document, "guide/");
  }
  assert.throws(() => check("in<strong>Settings → AI</strong>"), /Missing space before/);
  assert.throws(() => check("<strong>Save a copy…</strong>to keep both"), /Missing space after/);
  assert.throws(() => check('<a href="#android">backup steps</a>before uninstalling'), /Missing space after/);
  assert.throws(() => check("Use <code>- [ ]</code>for an open task."), /Missing space after/);
  check("Use <code>- [ ]</code> for an open task.");
  check('Choose <strong>Save a copy…</strong> to keep both. See <a href="#android">backup steps</a>.');
  check("Paper<strong>ling</strong> accepts <strong>Markdown editor</strong>-specific shortcuts.");
});
test("WEB-48 and WEB-51: verify installer formats, release links and warning guidance", () => {
  const repo = "https://github.com/Razee4315/Paperling";
  const link = repo + "/releases/latest";
  const card = (name, labels) => `<details class="platform" id="${name.toLowerCase()}">
    <summary><strong>${name}</strong><span>${labels}</span><span aria-hidden="true">+</span></summary>
    ${name === "macOS" || name === "Windows" ? `<a class="text-link warning-guide" href="${repo}#if-your-system-shows-a-warning">Security warnings</a>` : ""}
    ${name === "Android" ? '<a class="text-link warning-guide" href="/Paperling/markdown-viewer-android/#backup">Back up your notes</a>' : ""}
    <a class="text-link" href="${link}">Download</a></details>`;
  const { document } = parseHTML(`<html><body><div class="packages">
    <div class="release"><a class="button" href="${link}">Releases</a></div>
    ${card("Windows", "x64-setup.exe · arm64-setup.exe · .msi · x64-portable.zip")}
    ${card("macOS", "universal.dmg")}
    ${card("Linux", "amd64.AppImage · amd64.deb · x86_64.rpm")}
    ${card("Android", "aarch64.apk")}
  </div>
  <article class="prose">
    <p>Read <a href="${repo}#if-your-system-shows-a-warning">what to do if your system shows a warning</a>.</p>
  </article></body></html>`);
  const files = releaseFiles("1.6.0").EXPECTED;
  checkDownloads(document, files);
  const warning = document.querySelector(".prose a");
  warning.setAttribute("href", repo + "#installation");
  assert.throws(() => checkDownloads(document, files), /README warning link/);
  warning.setAttribute("href", repo + "#if-your-system-shows-a-warning");
  const macWarning = document.querySelector("#macos .warning-guide");
  macWarning.setAttribute("href", link);
  assert.throws(() => checkDownloads(document, files), /macOS warning link/);
  macWarning.setAttribute("href", warning.getAttribute("href"));
  const noArmMsi = files.filter((file) => !file.endsWith("arm64_en-US.msi"));
  assert.throws(() => checkDownloads(document, noArmMsi), /arm64_en-US\.msi/);
  const backup = document.querySelector("#android .warning-guide");
  backup.setAttribute("href", link);
  assert.throws(() => checkDownloads(document, files), /Android backup link/);
  backup.setAttribute("href", "/Paperling/markdown-viewer-android/#backup");
  const android = document.querySelector("#android a:not(.warning-guide)");
  android.setAttribute("href", link + "/download/latest.json");
  assert.throws(() => checkDownloads(document, files), /Android release link/);
  android.setAttribute("href", link);
  document.querySelector("#windows summary span").textContent = "x64-setup.exe · .msi · x64-portable.zip";
  assert.throws(() => checkDownloads(document, files), /Windows formats/);
});
test("WEB-18: every sitemap row owns one location and a genuine UTC calendar date", () => {
  const locations = paths.map((path) => `<loc>${absolute(path)}</loc>`);
  const sitemap = (rows) => "<urlset>" + rows.map((loc) =>
    `<url>\n${loc}<lastmod>2024-02-29</lastmod>\n</url>`,
  ).join("") + "</urlset>";
  const valid = sitemap(locations);
  checkSitemap(valid);
  // Preserve both totals while moving the second location to the first URL.
  const moved = [locations[0] + locations[1], "", ...locations.slice(2)];
  assert.throws(() => checkSitemap(sitemap(moved)), /one loc/);
  assert.throws(() => checkSitemap(valid.replace("<urlset>", "<urlset>" + locations[0])), /loc outside/);
  for (const day of ["0000-01-01", "2023-02-29", "2024-04-31", "2024-13-01", "9999-12-31"])
    assert.throws(() => checkSitemap(valid.replace("2024-02-29", day)), /Invalid sitemap lastmod/);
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
});
test("WEB-18: lastmod follows each page's own content, never site chrome", async () => {
  const { contentSources, createLastmod } = await import("../src/lib/lastmod.ts");
  const lastmod = createLastmod();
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
test("WEB-40: only identical git logs share a result within one sitemap", async () => {
  const { createLastmod } = await import("../src/lib/lastmod.ts");
  const calls = [];
  let updated = "2025-04-01";
  const run = (...args) => {
    calls.push(args);
    return args.includes("docs/src/pages/compare/[slug].astro")
      ? updated
      : "2025-03-01";
  };
  const lastmod = createLastmod(run);
  const pages = ["compare/obsidian/", "compare/", "compare/typora/"];
  assert.deepEqual(await Promise.all(pages.map(lastmod)), [
    updated, "2025-03-01", updated,
  ]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [
    "log", "-1", "--date=format-local:%Y-%m-%d", "--format=%cd", "--",
    "docs/src/pages/compare/[slug].astro", "docs/src/lib/comparisons.ts",
  ]);

  updated = "2025-05-01";
  const next = createLastmod(run);
  assert.equal(await next(pages[0]), updated);
  assert.equal(calls.length, 3);
  const empty = createLastmod(() => "");
  await assert.rejects(empty(pages[0]), /no committed history/);
  const noSiteLog = createLastmod((...args) => args.includes("--format=%H %cd") ? "" : updated);
  await assert.rejects(noSiteLog("faq/"), /no committed history for docs\/src\/lib\/site\.ts/);
});

test("WEB-45: only pages showing the app version follow version changes", async () => {
  const { createLastmod } = await import("../src/lib/lastmod.ts");
  const { execFileSync } = await import("node:child_process");
  const versionLogs = [];
  const lastmod = createLastmod((...args) => {
    if (args.at(-1) === "package.json") {
      versionLogs.push(args);
      return "2099-01-01";
    }
    return execFileSync("git", args, {
      cwd: new URL("../../", import.meta.url), encoding: "utf8",
    }).trim();
  });
  assert.equal(await lastmod(""), "2099-01-01");
  assert.equal(await lastmod("download/"), "2099-01-01");
  assert.notEqual(await lastmod("guide/"), "2099-01-01");
  assert.equal(versionLogs.length, 1);
  assert.ok(versionLogs[0].includes("-G"));
  assert.ok(versionLogs[0].some((arg) => arg.includes('"version"')));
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
