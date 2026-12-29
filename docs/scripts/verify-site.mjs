import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseFiles } from "../../scripts/release-files.mjs";
import { paths, absolute, faqs, SITE } from "../src/lib/site.ts";
import { moreProjects } from "../src/lib/projects.ts";

// WEB-03: exercise the rendered output, not copies of template logic. This runs
// against Astro dev locally and the exact production artifact before deployment.
const target = process.argv[2];
const remote = target?.startsWith("http");
const dist = target && !remote
  ? resolve(target)
  : fileURLToPath(new URL("../dist/", import.meta.url));

// A browser resolves links from the URL that returned 404, even when
// GitHub Pages used /404.html as the response body. Keep the two distinct.
export function requestUrl(path, origin = SITE.origin) {
  const route = path === "404.html" ? "__paperling-missing__/nested/" : path;
  return new URL(SITE.base + route, origin);
}

export function assetPath(url) {
  assert.equal(url.origin, SITE.origin, `Self-hosted asset: ${url}`);
  assert.ok(url.pathname.startsWith(SITE.base), `Asset base path: ${url}`);
  const file = decodeURIComponent(url.pathname.slice(SITE.base.length));
  assert.ok(!/[\\:]/.test(file) && file.split("/").every((p) => p && p !== "." && p !== ".."),
    `Invalid asset path: ${url}`);
  return file;
}

// WEB-50, WEB-56. Astro can remove line breaks beside inline labels, including
// Markdown examples. Check rendered paragraphs, leaving single-word fragments alone.
export function checkProseSpacing(document, path) {
  for (const inline of document.querySelectorAll(".prose p > a, .prose p > strong, .prose p > code")) {
    const label = inline.textContent;
    if (!/\S\s+\S/.test(label)) continue;
    if (/^[a-z]/i.test(label))
      assert.doesNotMatch(
        inline.previousSibling?.nodeValue ?? "", /[a-z]$/i,
        `Missing space before “${label}” on ${path}`,
      );
    if (/[a-z…\]]$/i.test(label))
      assert.doesNotMatch(
        inline.nextSibling?.nodeValue ?? "", /^[a-z]/i,
        `Missing space after “${label}” on ${path}`,
      );
  }
}

async function readRemote(url, status = 200) {
  const response = await fetch(url, { redirect: "manual" });
  assert.equal(response.status, status, `HTTP status for ${url}`);
  return response.text();
}
async function read(path) {
  if (remote) {
    // GitHub Pages serves the template itself with 200. Check the actual
    // error response, including its canonical and noindex metadata.
    return readRemote(requestUrl(path, target), path === "404.html" ? 404 : 200);
  }
  return readFile(
    resolve(dist, path.endsWith("/") || !path ? path + "index.html" : path),
    "utf8",
  );
}
const docs = new Map();
const titles = new Set(),
  descriptions = new Set();
async function checkPage(path, parseHTML) {
  const base = requestUrl(path);
  const { document } = parseHTML(await read(path));
  docs.set(path, document);
  checkProseSpacing(document, path);
  const meta = (selector) => document.head.querySelector(selector)?.getAttribute("content");
  const title = document.querySelector("title")?.textContent;
  const description = meta('meta[name="description"]');
  assert.ok(title && !titles.has(title), `Unique title: ${path}`);
  assert.ok(
    description && !descriptions.has(description),
    `Unique description: ${path}`,
  );
  titles.add(title);
  descriptions.add(description);
  assert.equal(document.querySelectorAll("h1").length, 1, `Single h1: ${path}`);
  assert.equal(document.querySelector("html")?.getAttribute("lang"), "en");
  const viewport = meta('meta[name="viewport"]')?.split(",").map((rule) => rule.trim());
  assert.ok(viewport?.includes("width=device-width"), `Mobile viewport: ${path}`);
  assert.ok(viewport.includes("initial-scale=1"), `Initial scale: ${path}`);
  const canonical = document.head.querySelectorAll('link[rel="canonical"]');
  assert.equal(canonical.length, 1, `Single canonical: ${path}`);
  assert.equal(canonical[0].getAttribute("href"), absolute(path));
  const sitemapLink = document.head.querySelector('link[rel="sitemap"]');
  assert.equal(
    new URL(sitemapLink?.getAttribute("href"), base).href,
    absolute("sitemap.xml"),
    `Sitemap link: ${path}`,
  );
  assert.equal(meta('meta[property="og:url"]'), absolute(path));
  assert.equal(meta('meta[property="og:title"]'), title);
  assert.equal(meta('meta[name="twitter:title"]'), title);
  const imageAlt = meta('meta[property="og:image:alt"]');
  assert.equal(meta('meta[property="og:image"]'), absolute("og.png"), `Open Graph image: ${path}`);
  assert.equal(meta('meta[name="twitter:image"]'), absolute("og.png"), `Twitter image: ${path}`);
  assert.equal(meta('meta[property="og:image:width"]'), "1200");
  assert.equal(meta('meta[property="og:image:height"]'), "630");
  assert.ok(imageAlt?.includes(SITE.name) && imageAlt.trim() !== SITE.name, `Social image description: ${path}`);
  assert.equal(meta('meta[name="twitter:image:alt"]'), imageAlt, `Social image alt: ${path}`);
  assert.equal(
    meta('meta[name="robots"]')?.includes("noindex"),
    path === "404.html",
  );
  const graph = [];
  for (const script of document.querySelectorAll(
    'script[type="application/ld+json"]',
  )) {
    const data = JSON.parse(script.textContent);
    assert.equal(data["@context"], "https://schema.org");
    assert.ok(
      !script.textContent.includes("aggregateRating"),
      "No fabricated ratings",
    );
    graph.push(...(data["@graph"] ?? []));
  }
  assert.ok(
    graph.some((node) => node["@type"] === "WebSite"),
    `Missing site schema: ${path}`,
  );
  // WEB-28. The landing page has five visible excerpts. Only the FAQ
  // page promises a full FAQPage graph. Compare the submitted question
  // and its own answer, ignoring only decorative disclosure marks.
  const questions = graph
    .filter((node) => node["@type"] === "FAQPage")
    .flatMap((node) => node.mainEntity ?? []);
  const rows = [...document.querySelectorAll("main .faq-list details")];
  const spaced = (text) => text.replace(/\s+/g, " ").trim();
  if (path === "" || path === "faq/" || questions.length) {
    const expected = path === "" ? faqs.slice(0, 5) : faqs;
    assert.ok(rows.length > 0, `Missing visible FAQs: ${path}`);
    assert.equal(rows.length, expected.length, `Visible FAQ count: ${path}`);
    const checkSchema = path === "faq/" || questions.length > 0;
    if (checkSchema)
      assert.equal(questions.length, rows.length, "One FAQ entry per question");
    for (const [i, row] of rows.entries()) {
      const summary = row.querySelector("summary").cloneNode(true);
      for (const mark of summary.querySelectorAll('[aria-hidden="true"]'))
        mark.remove();
      const title = spaced(summary.textContent);
      const answer = spaced(row.querySelector("p").textContent);
      assert.equal(title, spaced(expected[i][0]));
      assert.equal(answer, spaced(expected[i][1]));
      if (!checkSchema) continue;
      const { name, acceptedAnswer } = questions[i];
      assert.equal(questions[i]["@type"], "Question");
      assert.equal(acceptedAnswer["@type"], "Answer");
      assert.equal(title, spaced(name));
      assert.equal(answer, spaced(acceptedAnswer.text), name);
    }
  }
  const ids = [...document.querySelectorAll("[id]")].map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, `Unique IDs: ${path}`);
  for (const img of document.querySelectorAll("img")) {
    assert.ok(img.hasAttribute("alt"), `Image alt: ${path}`);
    for (const dimension of ["width", "height"])
      assert.match(img.getAttribute(dimension), /^[1-9]\d*$/, `Image ${dimension}: ${path}`);
  }
  if (!remote) {
    const assets = [...document.querySelectorAll(
      'img, script[src], link[rel="stylesheet"], link[rel="icon"], link[rel="preload"][as="font"]',
    )].map((asset) => asset.getAttribute("src") || asset.getAttribute("href"));
    // Astro emits local files with width or density descriptors. A fallback
    // can mask a missing phone or high-density candidate in browser tests.
    for (const image of document.querySelectorAll("img[srcset], source[srcset]")) {
      const descriptors = new Set();
      const byWidth = image.getAttribute("srcset").trim().endsWith("w");
      if (byWidth) assert.ok(image.getAttribute("sizes")?.trim(), `Responsive image sizes: ${path}`);
      for (const candidate of image.getAttribute("srcset").split(",")) {
        const match = (byWidth ? /^(\S+)\s+([1-9]\d*)w$/ : /^(\S+)(?:\s+(\d+(?:\.\d+)?)x)?$/)
          .exec(candidate.trim());
        assert.ok(match, `Invalid responsive image: ${path} → ${candidate}`);
        const size = Number(match[2] ?? 1);
        assert.ok(size > 0 && !descriptors.has(size), `Invalid or repeated size: ${path} → ${candidate}`);
        descriptors.add(size);
        assets.push(match[1]);
      }
    }
    for (const source of new Set(assets)) {
      assert.ok(source, `Missing asset URL: ${path}`);
      await access(resolve(dist, assetPath(new URL(source, base))));
    }
  }
}
async function checkLinks(path, document) {
  const base = requestUrl(path);
  for (const anchor of document.querySelectorAll("a[href]")) {
    const href = anchor.getAttribute("href");
    const link = new URL(href, base);
    if (link.origin !== SITE.origin) continue;
    // WEB-17: sibling projects on the same github.io origin, exact casing only.
    if (moreProjects.some(([project]) => project === href)) continue;
    assert.ok(
      link.pathname.startsWith(SITE.base),
      `Base path retained: ${path} → ${href}`,
    );
    // A fragment like #content on the missing URL stays in this response.
    const local = link.pathname === base.pathname ? path : link.pathname.slice(SITE.base.length);
    if (docs.has(local)) {
      if (link.hash)
        assert.ok(
          docs
            .get(local)
            .getElementById(decodeURIComponent(link.hash.slice(1))),
          `Anchor exists: ${path} → ${href}`,
        );
    } else if (extname(local)) {
      if (!remote) await access(resolve(dist, assetPath(link)));
    } else assert.fail(`Missing internal page: ${path} → ${href}`);
  }
}
// WEB-48. The public release can still be one version behind this preview.
// Compare the rendered cards with the inventory checked for this build.
export function checkDownloads(page, files) {
  // WEB-51. The icon in the README heading makes #installation a dead link.
  const warning = page.querySelector(`.prose a[href="${SITE.repo}#if-your-system-shows-a-warning"]`);
  assert.match(warning?.textContent ?? "", /\bwarning\b/i, "README warning link");
  const packages = {
    Windows: ["x64-setup.exe", "arm64-setup.exe", "x64_en-US.msi", "arm64_en-US.msi", "x64-portable.zip"],
    macOS: ["universal.dmg"],
    Linux: ["amd64.AppImage", "amd64.deb", "x86_64.rpm"],
    Android: ["aarch64.apk"],
  };
  const link = SITE.repo + "/releases/latest";
  assert.equal(page.querySelector(".packages .release a.button")?.getAttribute("href"), link);
  assert.equal(page.querySelectorAll(".packages details.platform").length, Object.keys(packages).length);
  for (const [platform, suffixes] of Object.entries(packages)) {
    const card = page.querySelector(`.packages details.platform#${platform.toLowerCase()}`);
    assert.equal(card?.querySelector("summary strong")?.textContent.trim(), platform);
    // WEB-52. Keep platform help separate from the download link.
    const download = card.querySelector("a.text-link:not(.warning-guide)");
    assert.equal(download?.getAttribute("href"), link, `${platform} release link`);
    const help = card.querySelector("a.warning-guide")?.getAttribute("href");
    if (platform === "macOS" || platform === "Windows")
      assert.equal(help, warning.getAttribute("href"), `${platform} warning link`);
    if (platform === "Android")
      assert.equal(help, SITE.base + "markdown-viewer-android/#backup", "Android backup link");
    // Both Windows architectures share one visible .msi label.
    const labels = new Set(suffixes.map((name) => name.endsWith(".msi") ? ".msi" : name));
    const text = card.querySelector("summary span:not([aria-hidden])")?.textContent;
    assert.deepEqual(text?.split("·").map((s) => s.trim()).sort(), [...labels].sort(), `${platform} formats`);
    for (const suffix of suffixes)
      assert.ok(files.some((file) => file.endsWith(suffix)), `Missing ${platform} installer ending in ${suffix}`);
  }
}

export function checkSitemap(xml) {
  // The generated format is one loc followed by one date per URL. Checking
  // their totals separately lets one entry borrow its neighbour's location.
  const today = new Date().toISOString().slice(0, 10);
  const entries = [];
  for (const [, row] of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const fields = /^\s*<loc>([^<]+)<\/loc>\s*<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>\s*$/.exec(row);
    assert.ok(fields, "Expected one loc and one lastmod per sitemap URL");
    const [, location, date] = fields;
    const day = new Date(date + "T00:00:00Z");
    assert.ok(
      day.getUTCFullYear() > 0 && day.toISOString().slice(0, 10) === date && date <= today,
      `Invalid sitemap lastmod for ${location}: ${date}`,
    );
    entries.push(location);
  }
  assert.equal(xml.match(/<loc>/g)?.length, entries.length, "Sitemap loc outside a URL");
  assert.deepEqual(entries.sort(), paths.map(absolute).sort(), "Sitemap matches every indexable page");
}

function checkFooter(document) {
  const more = [...document.querySelectorAll(".footer-more a")].map((a) =>
    a.getAttribute("href"),
  );
  assert.deepEqual(
    more,
    moreProjects.map(([href]) => href),
    "WEB-17: footer links to the other projects",
  );
}
async function checkHome(home, version) {
  // WEB-28: the languages named to search engines are the ones the app ships.
  const app = [...home.querySelectorAll('script[type="application/ld+json"]')]
    .flatMap((script) => JSON.parse(script.textContent)["@graph"])
    .find((node) => node["@type"] === "SoftwareApplication");
  assert.ok(app, "Missing SoftwareApplication");
  assert.equal(app.softwareVersion, version, "Published app version");
  assert.equal(app.installUrl, absolute("download/"));
  const screenshot = assetPath(new URL(app.screenshot));
  if (!remote) await access(resolve(dist, screenshot));
  assert.ok(!("downloadUrl" in app), "The release page is not a package download");
  assert.equal(app.softwareHelp?.["@type"], "WebPage");
  assert.equal(app.softwareHelp.url, absolute("guide/"));
  const locales = /LOCALES[^=]*= \[([^\]]+)\]/
    .exec(
      await readFile(
        new URL("../../src/i18n/locale.ts", import.meta.url),
        "utf8",
      ),
    )[1]
    .match(/[\w-]+/g)
    .map((code) => ({ "zh-CN": "zh-Hans", "zh-TW": "zh-Hant" })[code] ?? code);
  assert.deepEqual(app.inLanguage, locales, "App languages");
  // WEB-34: one idea per section, in this order.
  assert.deepEqual(
    [...home.querySelectorAll("main > section")].map((section) => section.id),
    ["top", "features", "editor", "new", "faq", "download"],
  );
  assert.equal(
    home.querySelector("h1").textContent.replace(/\s+/g, " ").trim(),
    "Just the page.",
    "WEB-30: the falling marks stay out of the headline's text",
  );
  // WEB-35: the raw note and the finished page are the same words in the same order.
  // The scroll scene pairs them by position, so a mismatch would scramble it.
  const wordsIn = (selector) =>
    [...home.querySelectorAll(selector)].map((word) => word.textContent);
  assert.ok(wordsIn("#features .raw .word").length > 20);
  assert.deepEqual(
    wordsIn("#features .raw .word"),
    wordsIn("#features .page .word"),
  );
  // WEB-24: keep the demo and its controls usable under the Pages base.
  for (const id of [
    "demo",
    "themes",
    "note",
    "preview",
    "reset",
    "compare",
    "open-source",
  ]) {
    assert.ok(home.getElementById(id), `Missing story element: ${id}`);
  }
  // Compare the Markdown a reader can copy. The serializer escapes the
  // blockquote marker in innerHTML even when the text is identical.
  assert.equal(
    home.querySelector("#note").textContent.trim(),
    docs.get("guide/").querySelector("pre code").textContent.trim(),
  );
  // WEB-36: every theme the app ships, and none it does not.
  const shipped = [
    ...(
      await readFile(new URL("../../src/index.css", import.meta.url), "utf8")
    ).matchAll(/^\[data-theme="(\w+)"\] \{/gm),
  ].map(([, name]) => name);
  assert.deepEqual(
    [...home.querySelectorAll("#themes [data-theme]")]
      .map((button) => button.dataset.theme.toLowerCase())
      .sort(),
    [...new Set(shipped)].sort(),
  );
  if (!remote) {
    const card = await readFile(resolve(dist, "og.png"));
    assert.equal(card.readUInt32BE(16), 1200, "Social card width");
    assert.equal(card.readUInt32BE(20), 630, "Social card height");
  }
  const verification = "google0d979f7b74e3dae0.html";
  assert.equal(
    (await read(verification)).trim(),
    `google-site-verification: ${verification}`,
  );
}

function checkRobots(text, path) {
  assert.ok(
    text.split(/\r?\n/).some((line) => line.trim() === `Sitemap: ${absolute("sitemap.xml")}`),
    `Missing Paperling sitemap in ${path}`,
  );
}
if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const { parseHTML } = await import("linkedom");
  for (const path of [...paths, "404.html"]) await checkPage(path, parseHTML);
  for (const [path, document] of docs) {
    await checkLinks(path, document);
    checkFooter(document);
  }
  checkSitemap(await read("sitemap.xml"));
  const { version } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  await checkHome(docs.get(""), version);
  // WEB-49. The site and updater must lead to the same tagged instructions.
  const notes = `${SITE.repo}/blob/v${version}/release-notes/v${version}.md`;
  for (const path of ["", "changelog/"]) {
    assert.ok(docs.get(path).querySelector(`main a[href="${notes}"]`), `Versioned release notes on /${path}`);
  }
  const changelog = await readFile(new URL("../../CHANGELOG.md", import.meta.url), "utf8");
  const entry = changelog.split(/^## \[/m).find((section) => section.startsWith(version + "]"));
  assert.ok(entry?.split(/^### Thank you/im)[0].includes(`](${notes})`), "Release notes in the updater");
  await access(new URL(`../../release-notes/v${version}.md`, import.meta.url));
  checkDownloads(docs.get("download/"), releaseFiles(version).EXPECTED);
  checkRobots(await read("robots.txt"), SITE.base + "robots.txt");
  // Only the host-root file controls crawling. It belongs to the separate
  // GitHub Pages hub, so local previews and artifact checks stay offline.
  if (remote && new URL(target).origin === SITE.origin)
    checkRobots(await readRemote(new URL("/robots.txt", target)), "/robots.txt");
  console.log(
    `Verified ${docs.size} pages: metadata, canonicals, structured data, headings, links, anchors, sitemap, and search verification.`,
  );
}
