// Refresh all five package manifests from a published GitHub release. Read
// metadata only. No installer downloads or package manager submissions.
//
//   node scripts/update-packaging.mjs 1.6.0
//   node scripts/update-packaging.mjs --check [1.6.0]
//
// A release branch can be ahead of the published packages. With no explicit
// version, --check verifies the version currently in the Scoop manifest.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repo = "Razee4315/Paperling";
const home = `https://github.com/${repo}`;
const packaging = resolve(import.meta.dirname, "../packaging");
const scoop = "scoop/bucket/paperling.json";
const cask = "homebrew/paperling.rb";
const winget = {
    "winget/Razee4315.Paperling.yaml": "version",
    "winget/Razee4315.Paperling.locale.en-US.yaml": "defaultLocale",
    "winget/Razee4315.Paperling.installer.yaml": "installer",
};
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const download = (version, suffix) => `${home}/releases/download/v${version}/Paperling_${version}_${suffix}`;

function requireValue(ok, message) {
    if (!ok) throw new Error(message);
}

function publishedRelease(version) {
    try {
        return JSON.parse(execFileSync("gh", ["api", `repos/${repo}/releases/tags/v${version}`], {
            encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        }));
    } catch {
        throw new Error(`Could not read v${version} from GitHub. Is it published, and is gh signed in?`);
    }
}

// B15. An asset name alone does not identify a complete upload. Bind each
// package to its canonical download URL and digest, independent of list order.
function metadata(version, release) {
    const tag = `v${version}`;
    const notes = `${home}/releases/tag/${tag}`;
    const date = release?.published_at;
    requireValue(release?.tag_name === tag && release.html_url === notes && release.draft === false &&
        release.prerelease === false && Array.isArray(release.assets), `Expected the published Paperling release ${tag}`);
    requireValue(typeof date === "string" && Number.isFinite(Date.parse(date)) &&
        new Date(date).toISOString() === date.replace(/(:\d\d)Z$/, "$1.000Z"),
        `Invalid publication date for ${tag}`);
    const ids = new Set();
    const hashes = new Set();
    function asset(suffix) {
        const name = `Paperling_${version}_${suffix}`;
        const url = download(version, suffix);
        const matches = release.assets.filter((item) => item?.name === name);
        const file = matches[0];
        requireValue(matches.length === 1 && Number.isSafeInteger(file.id) && file.id > 0 && !ids.has(file.id) &&
            file.browser_download_url === url && file.state === "uploaded" &&
            Number.isSafeInteger(file.size) && file.size > 0, `Expected one complete upload of ${name}`);
        ids.add(file.id);
        const hash = typeof file.digest === "string" && /^sha256:([0-9a-f]{64})$/.exec(file.digest)?.[1];
        requireValue(hash && !hashes.has(hash), `Invalid or repeated SHA-256 for ${name}`);
        hashes.add(hash);
        return { url, hash };
    }
    return {
        version, notes, date: date.slice(0, 10), portable: asset("x64-portable.zip"), dmg: asset("universal.dmg"),
        installers: { x64: asset("x64-setup.exe"), arm64: asset("arm64-setup.exe") },
    };
}

function updateScoop(text, { version, portable }) {
    const data = JSON.parse(text);
    // JSON.parse silently discards duplicate properties. Require the existing
    // four-space format so rewriting cannot drop or reformat unrelated fields.
    const render = () => JSON.stringify(data, null, 4) + (text.endsWith("\n") ? "\n" : "");
    requireValue(render() === text, "Expected consistently formatted Scoop JSON without duplicate fields");
    const pkg = data.architecture?.["64bit"];
    requireValue(data.homepage === home && data.bin === "Paperling.exe" && data.checkver === "github" &&
        data.autoupdate?.architecture?.["64bit"]?.url === download("$version", "x64-portable.zip") &&
        Object.keys(data.autoupdate.architecture).length === 1 && !("url" in data || "hash" in data) &&
        pkg && Object.keys(data.architecture).length === 1 && typeof data.version === "string" &&
        versionPattern.test(data.version) && typeof pkg.url === "string" && typeof pkg.hash === "string" &&
        /^[0-9a-f]{64}$/.test(pkg.hash), "Unexpected Scoop package or updater fields");
    data.version = version;
    Object.assign(pkg, portable);
    return render();
}

// Validate each field before replacing it. Counting by name also catches
// duplicates whose second value would fail a stricter replacement pattern.
function fields(text) {
    const lines = text.split("\n");
    function field(prefix, expected, replacement) {
        const key = prefix.endsWith(": ") ? prefix.trimEnd() : prefix;
        const matches = lines.flatMap((line, i) => line.startsWith(key) ? [i] : []);
        const i = matches[0];
        const value = lines[i]?.slice(prefix.length);
        requireValue(matches.length === 1 && lines[i].startsWith(prefix) &&
            (typeof expected === "string" ? value === expected : expected.test(value)),
            `Expected exactly one valid ${prefix.trim()} field`);
        if (replacement !== undefined) lines[i] = prefix + replacement;
        return i;
    }
    return { lines, field };
}

function updateWinget(text, kind, { version, notes, date, installers }) {
    const { lines, field } = fields(text);
    field("PackageIdentifier: ", "Razee4315.Paperling");
    field("ManifestType: ", kind);
    field("ManifestVersion: ", versionPattern);
    field("PackageVersion: ", versionPattern, version);
    if (kind === "version") field("DefaultLocale: ", "en-US");
    if (kind === "defaultLocale") {
        field("PackageLocale: ", "en-US");
        field("PackageName: ", "Paperling");
        field("ReleaseNotesUrl: ", /^https:\/\/\S+$/, notes);
    }
    if (kind === "installer") {
        field("InstallerType: ", "nullsoft");
        field("Scope: ", "user");
        field("ReleaseDate: ", /^\d{4}-\d\d-\d\d$/, date);
        const start = field("Installers:", "") + 1;
        const remaining = new Map(Object.entries(installers));
        const count = lines.filter((line) => /^[\s-]*(Architecture|InstallerUrl|InstallerSha256):/.test(line)).length;
        requireValue(count === 3 * remaining.size, "Unexpected number of WinGet installer fields");
        for (let i = start; remaining.size; i += 3) {
            const arch = /^- Architecture: (\w+)$/.exec(lines[i])?.[1];
            const installer = remaining.get(arch);
            requireValue(installer && /^  InstallerUrl: https:\/\/\S+$/.test(lines[i + 1]) &&
                /^  InstallerSha256: [0-9A-F]{64}$/.test(lines[i + 2]), "Missing or invalid WinGet installer block");
            lines[i + 1] = `  InstallerUrl: ${installer.url}`;
            lines[i + 2] = `  InstallerSha256: ${installer.hash.toUpperCase()}`;
            remaining.delete(arch);
        }
    }
    return lines.join("\n");
}

function updateHomebrew(text, { version, dmg }) {
    const { lines, field } = fields(text);
    field("cask ", '"paperling" do');
    field("  version ", /^"\d+\.\d+\.\d+"$/, `"${version}"`);
    field("  sha256 ", /^"[0-9a-f]{64}"$/, `"${dmg.hash}"`);
    field("  url ", `"${download("#{version}", "universal.dmg")}"`);
    field("  livecheck ", "do");
    field("    url ", ":url");
    field("    strategy ", ":github_latest");
    field("  auto_updates ", "true");
    field("  app ", '"Paperling.app"');
    return lines.join("\n");
}

export function updatePackaging(args, {
    release = publishedRelease,
    read = (file) => readFileSync(resolve(packaging, file), "utf8"),
    write = (file, text) => writeFileSync(resolve(packaging, file), text),
} = {}) {
    const check = args.includes("--check");
    const versions = args.filter((arg) => arg !== "--check");
    const usage = "Usage: node scripts/update-packaging.mjs <version> [--check] or --check";
    requireValue(args.length === versions.length + Number(check) && versions.length <= 1, usage);
    const version = versions[0]?.replace(/^v/, "") ?? (check ? JSON.parse(read(scoop)).version : undefined);
    requireValue(typeof version === "string" && versionPattern.test(version), usage);
    const data = metadata(version, release(version));
    const changes = [];
    for (const file of [scoop, ...Object.keys(winget), cask]) {
        try {
            const before = read(file);
            const text = before.replaceAll("\r\n", "\n");
            const updated = file === scoop ? updateScoop(text, data) : file === cask ? updateHomebrew(text, data)
                : updateWinget(text, winget[file], data);
            const after = before.includes("\r\n") ? updated.replaceAll("\n", "\r\n") : updated;
            if (after !== before) changes.push({ file, after });
        } catch (error) {
            throw new Error(`packaging/${file} — ${error.message}. Nothing was written.`);
        }
    }
    const names = changes.map(({ file }) => `packaging/${file}`);
    if (check) {
        if (names.length) throw new Error(`Outdated for v${version}\n${names.join("\n")}`);
    } else {
        for (const { file, after } of changes) write(file, after);
    }
    return { version, changed: names };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const { version, changed } = updatePackaging(process.argv.slice(2));
        for (const file of changed) console.log(`Updated ${file}`);
        console.log(`All five package manifests match v${version}`);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
