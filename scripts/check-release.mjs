// Checks a release, draft or published, before anyone relies on it (REL-02):
// every file is there, and latest.json offers every platform this version with
// a link that will work once published and a signature that matches the file.
//
// Usage: node scripts/check-release.mjs 1.5.0
// Needs the GitHub CLI, signed in with write access when it is still a draft.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = "Razee4315/Paperling";
const version = process.argv[2]?.replace(/^v/, "");
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
    console.error("Usage: node scripts/check-release.mjs <version>, for example 1.5.0");
    process.exit(1);
}
const tag = `v${version}`;
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });

const linuxRpm = `Paperling-${version}-1.x86_64.rpm`;
const file = (rest) => `Paperling_${version}_${rest}`;
const macUpdate = "Paperling_universal.app.tar.gz";

// Updater entry -> the file it has to point at. The plain windows entries are
// for the portable .exe and must be the setup.exe, not the .msi (INST-02).
const UPDATES = {
    "windows-x86_64": file("x64-setup.exe"),
    "windows-x86_64-nsis": file("x64-setup.exe"),
    "windows-x86_64-msi": file("x64_en-US.msi"),
    "windows-aarch64": file("arm64-setup.exe"),
    "windows-aarch64-nsis": file("arm64-setup.exe"),
    "windows-aarch64-msi": file("arm64_en-US.msi"),
    "linux-x86_64": file("amd64.AppImage"),
    "linux-x86_64-appimage": file("amd64.AppImage"),
    "linux-x86_64-deb": file("amd64.deb"),
    "linux-x86_64-rpm": linuxRpm,
    "darwin-aarch64": macUpdate,
    "darwin-aarch64-app": macUpdate,
    "darwin-x86_64": macUpdate,
    "darwin-x86_64-app": macUpdate,
};
const signed = [...new Set(Object.values(UPDATES))];
const EXPECTED = [
    "latest.json",
    ...signed,
    ...signed.map((name) => `${name}.sig`),
    file("universal.dmg"),
    file("x64-portable.zip"),
    file("aarch64.apk"),
];

const problems = [];
const release = JSON.parse(gh("release", "view", tag, "-R", REPO, "--json", "isDraft,targetCommitish,assets"));
const uploaded = new Map(release.assets.map((a) => [a.name, a]));

for (const name of EXPECTED) {
    const asset = uploaded.get(name);
    if (!asset) problems.push(`missing file: ${name}`);
    else if (asset.state !== "uploaded" || asset.size === 0) problems.push(`incomplete upload: ${name}`);
}
for (const name of uploaded.keys()) {
    if (!EXPECTED.includes(name)) problems.push(`unexpected file: ${name}`);
}

const dir = mkdtempSync(join(tmpdir(), "paperling-release-"));
try {
    if (uploaded.has("latest.json")) {
        gh("release", "download", tag, "-R", REPO, "-D", dir, "-p", "latest.json", "-p", "*.sig");
        const latest = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
        if (latest.version !== version) problems.push(`latest.json is for ${latest.version}, not ${version}`);
        for (const [platform, name] of Object.entries(UPDATES)) {
            const entry = latest.platforms?.[platform];
            if (!entry) {
                problems.push(`latest.json has no ${platform} entry`);
                continue;
            }
            const url = `https://github.com/${REPO}/releases/download/${tag}/${name}`;
            if (entry.url !== url) problems.push(`${platform} points at ${entry.url}, expected ${url}`);
            if (uploaded.has(`${name}.sig`) && entry.signature.trim() !== readFileSync(join(dir, `${name}.sig`), "utf8").trim()) {
                problems.push(`${platform} has a signature that is not the one in ${name}.sig`);
            }
        }
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log(`${tag}: ${release.isDraft ? "draft" : "published"}, commit ${release.targetCommitish}, ${uploaded.size} files`);
if (problems.length) {
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
}
console.log(`All ${EXPECTED.length} files are there and latest.json is right for ${Object.keys(UPDATES).length} updater entries.`);
