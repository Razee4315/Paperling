import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { stripTypeScriptTypes } from "node:module";

// WEB-18: a sitemap <lastmod> is the date the page's own content last changed,
// read from git. Search engines only trust lastmod that tracks real content
// edits, so site-wide chrome (Base layout, Nav, Footer, the repeated Aside
// card, global.css) is deliberately left out: a footer edit must
// not stamp every page with the same new date. Paths are relative to docs/.
const fixed: Record<string, string[]> = {
  "": [
    "src/pages/index.astro",
    "src/components/Hero.astro",
    "src/components/Transform.astro",
    "src/components/TryIt.astro",
    "src/components/Release.astro",
    "src/lib/note.ts",
    "src/components/Faq.astro",
    "src/components/CTA.astro",
  ],
  "features/": [
    "src/pages/features/index.astro",
    "src/lib/art.ts",
    "src/components/Palette.astro",
  ],
  "compare/": ["src/pages/compare/index.astro", "src/lib/comparisons.ts"],
  "guide/": ["src/pages/guide.astro", "src/lib/note.ts"],
  "download/": ["src/pages/download.astro"],
  "faq/": ["src/pages/faq.astro", "src/components/Faq.astro"],
  // The shortcut table is generated from the app's own keybinding config.
  "shortcuts/": ["src/pages/shortcuts.astro", "../src/config/keybindings.ts"],
};

export function contentSources(path: string): string[] {
  if (fixed[path]) return fixed[path];
  if (/^features\/[^/]+\/$/.test(path))
    return ["src/pages/features/[slug].astro", "src/lib/art.ts"];
  if (/^compare\/[^/]+\/$/.test(path))
    return ["src/pages/compare/[slug].astro", "src/lib/comparisons.ts"];
  if (/^[a-z-]+\/$/.test(path)) return [`src/pages/${path.slice(0, -1)}.astro`];
  throw new Error(`WEB-18: no content sources mapped for "${path}"`);
}

// site.ts holds every feature's copy and every FAQ in one file, so its file
// date would move all of those pages whenever any one of them is edited.
// Instead each page names the slice of site.ts it renders, and is dated by the
// newest commit that changed that slice.
type SiteData = { features?: any[]; faqs?: any[] };
export function siteSlice(path: string) {
  if (path === "") return (d: SiteData) => d.faqs?.slice(0, 5);
  if (path === "features/")
    return (d: SiteData) =>
      d.features?.map((f) => [f.slug, f.name, f.description]);
  if (path === "faq/") return (d: SiteData) => d.faqs;
  const slug = /^features\/([^/]+)\/$/.exec(path)?.[1];
  if (slug) return (d: SiteData) => d.features?.find((f) => f.slug === slug);
}

// Resolved from the repo root, so it works whether Astro runs from docs/ (CI)
// or from the root with --root docs (the local preview config).
// Dates are UTC (TZ below plus format-local). A commit's own time zone put a page
// edited after midnight in Asia one day in the future for the sitemap.
let top: string | undefined;
const UTC_DAY = "--date=format-local:%Y-%m-%d";
function git(...args: string[]): string {
  top ??= execFileSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  }).trim();
  return execFileSync("git", args, {
    cwd: top,
    env: { ...process.env, TZ: "UTC" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

const siteAt = new Map<string, Promise<SiteData | null>>();
function loadSite(rev: string): Promise<SiteData | null> {
  if (!siteAt.has(rev)) {
    let source: string;
    try {
      source = git("show", `${rev}:docs/src/lib/site.ts`);
    } catch (error) {
      // A parent before the introduction of site.ts is legitimately empty.
      // A failed read of a tracked historical blob must fail the build.
      if (!rev.endsWith("^") || git("ls-tree", "--name-only", rev, "--", "docs/src/lib/site.ts")) throw error;
      siteAt.set(rev, Promise.resolve(null));
      return siteAt.get(rev)!;
    }
    const js = stripTypeScriptTypes(source);
    siteAt.set(
      rev,
      import(
        /* @vite-ignore */ "data:text/javascript," + encodeURIComponent(js)
      ),
    );
  }
  return siteAt.get(rev)!;
}

async function sliceDate(
  slice: (d: SiteData) => unknown,
  history: typeof git,
): Promise<string> {
  const log = history(UTC_DAY, "--format=%H %cd", "--", "docs/src/lib/site.ts");
  if (!log) throw new Error("WEB-18: no committed history for docs/src/lib/site.ts");
  for (const line of log.split("\n")) {
    const [sha, date] = line.split(" ");
    const [now, before] = await Promise.all([
      loadSite(sha),
      loadSite(sha + "^"),
    ]);
    const key = (d: SiteData | null) => JSON.stringify(d ? slice(d) ?? null : null);
    if (key(now) !== key(before)) return date;
  }
  throw new Error("WEB-18: site.ts slice never changed in history");
}

let checked = false;

// WEB-40. A sitemap asks for the same template history for every feature
// and the same site.ts log for several independent slices. Cache the exact
// log arguments for one pass only. A later request can see a newer HEAD.
export function createLastmod(run = git) {
  const logs = new Map<string, string>();
  const history = (...args: string[]) => {
    const key = JSON.stringify(args);
    if (!logs.has(key)) logs.set(key, run("log", ...args));
    return logs.get(key)!;
  };
  const dates = new Map<string, Promise<string>>();
  return (path: string): Promise<string> => {
    if (!dates.has(path)) dates.set(path, compute(path, history));
    return dates.get(path)!;
  };
}

// YYYY-MM-DD of the newest commit that changed the page's own content. Fails
// the build instead of guessing: a shallow clone would date every page to the
// checkout commit, which is exactly the fixed-date lie this avoids.
async function compute(path: string, history: typeof git): Promise<string> {
  if (!checked) {
    if (git("rev-parse", "--is-shallow-repository") === "true")
      throw new Error(
        "WEB-18: shallow git clone; sitemap lastmod needs full history (actions/checkout fetch-depth: 0)",
      );
    checked = true;
  }
  const files = contentSources(path).map((file) => posix.join("docs", file));
  for (const file of files)
    if (!existsSync(posix.join(top!, file)))
      throw new Error(`WEB-18: missing source ${file}`);
  const dates = [history("-1", UTC_DAY, "--format=%cd", "--", ...files)];
  // WEB-45. The homepage schema and download instructions use the app
  // version. Dependency and script edits in package.json don't change it.
  if (path === "" || path === "download/") {
    dates.push(history(
      "-1", UTC_DAY, "--format=%cd",
      "-G", '^[[:space:]]*"version"[[:space:]]*:', "--", "package.json",
    ));
  }
  const slice = siteSlice(path);
  if (slice) dates.push(await sliceDate(slice, history));
  for (const date of dates)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
      throw new Error(`WEB-18: no committed history for "${path}"`);
  return dates.sort().at(-1)!;
}
