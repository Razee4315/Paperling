// Points the Scoop, winget and Homebrew manifests in packaging/ at a published
// release: version, links, release date and the SHA-256 GitHub recorded for each
// file. Nothing is downloaded and nothing is published.
//
// Usage: node scripts/update-packaging.mjs 1.5.0
// Needs the GitHub CLI (gh), signed in.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO = "Razee4315/Paperling";
const DOWNLOADS = `https://github.com/${REPO}/releases/download`;
const PACKAGING = resolve(import.meta.dirname, "../packaging");

function fail(message) {
    console.error(message);
    process.exit(1);
}

const version = process.argv[2]?.replace(/^v/, "");
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
    fail("Usage: node scripts/update-packaging.mjs <version>, for example 1.5.0");
}

let release;
try {
    // A draft has no public tag yet, so this only finds published releases.
    release = JSON.parse(execFileSync("gh", ["api", `repos/${REPO}/releases/tags/v${version}`], { encoding: "utf8" }));
} catch {
    fail(`Could not read v${version} from GitHub. Is it published, and is gh signed in?`);
}

function sha256(name) {
    const digest = release.assets.find((asset) => asset.name === name)?.digest;
    const hash = /^sha256:([0-9a-f]{64})$/.exec(digest ?? "")?.[1];
    if (!hash) fail(`v${version} has no ${name} with a SHA-256 digest`);
    return hash;
}

const x64Setup = `Paperling_${version}_x64-setup.exe`;
const arm64Setup = `Paperling_${version}_arm64-setup.exe`;
const portable = `Paperling_${version}_x64-portable.zip`;
const setupHash = (name) => sha256(name).toUpperCase();

// Each pattern must match exactly once, so a manifest that changed shape stops
// the script instead of being left half updated.
const V = "\\d+\\.\\d+\\.\\d+";
const wingetVersion = [new RegExp(`(?<=^PackageVersion: )${V}$`, "m"), version];
const files = {
    "scoop/bucket/paperling.json": [
        [new RegExp(`(?<=^ {4}"version": ")${V}(?=")`, "m"), version],
        [new RegExp(`(?<="url": ")\\S+/v${V}/\\S+(?=")`), `${DOWNLOADS}/v${version}/${portable}`],
        [/(?<="hash": ")[0-9a-f]{64}(?=")/, sha256(portable)],
    ],
    "winget/Razee4315.Paperling.yaml": [wingetVersion],
    "winget/Razee4315.Paperling.locale.en-US.yaml": [
        wingetVersion,
        [new RegExp(`(?<=^ReleaseNotesUrl: \\S+/v)${V}$`, "m"), version],
    ],
    "winget/Razee4315.Paperling.installer.yaml": [
        wingetVersion,
        [/(?<=^ReleaseDate: )\d{4}-\d{2}-\d{2}$/m, release.published_at.slice(0, 10)],
        ...[["x64", x64Setup], ["arm64", arm64Setup]].flatMap(([arch, name]) => [
            [new RegExp(`(?<=Architecture: ${arch}\\n +InstallerUrl: )\\S+`), `${DOWNLOADS}/v${version}/${name}`],
            [
                new RegExp(`(?<=Architecture: ${arch}\\n +InstallerUrl: \\S+\\n +InstallerSha256: )[0-9A-F]{64}`),
                setupHash(name),
            ],
        ]),
    ],
    "homebrew/paperling.rb": [
        [new RegExp(`(?<=^  version ")${V}(?=")`, "m"), version],
        [/(?<=^ {2}sha256 ")[0-9a-f]{64}(?=")/m, sha256(`Paperling_${version}_universal.dmg`)],
    ],
};

const results = Object.entries(files).map(([file, changes]) => {
    const path = resolve(PACKAGING, file);
    const before = readFileSync(path, "utf8");
    const crlf = before.includes("\r\n");
    let text = before.replaceAll("\r\n", "\n");
    for (const [pattern, value] of changes) {
        const found = text.match(new RegExp(pattern.source, `${pattern.flags}g`))?.length ?? 0;
        if (found !== 1) fail(`packaging/${file}: expected one match for ${pattern}, found ${found}. Nothing was written.`);
        text = text.replace(pattern, () => value);
    }
    return { file, path, before, after: crlf ? text.replaceAll("\n", "\r\n") : text };
});
for (const { file, path, before, after } of results) {
    if (after !== before) writeFileSync(path, after);
    console.log(`${after === before ? "unchanged" : "updated  "} packaging/${file}`);
}
