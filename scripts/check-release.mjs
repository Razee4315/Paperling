// Checks a release, draft or published, before anyone relies on it (REL-02):
// every file is there, and latest.json offers every platform this version with
// a link that will work once published and a signature that matches the file.
//
// Usage: node scripts/check-release.mjs 1.5.0
// Needs the GitHub CLI, signed in with write access when it is still a draft.
// Add --verify-draft on the release runner with GITHUB_SHA, DRAFT_ID and minisign.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = "Razee4315/Paperling";
const version = process.argv[2]?.replace(/^v/, "");
const verifyDraft = process.argv[3] === "--verify-draft";
if (!/^\d+\.\d+\.\d+$/.test(version ?? "") || process.argv.length !== (verifyDraft ? 4 : 3)) {
    console.error("Usage: node scripts/check-release.mjs <version> [--verify-draft]");
    process.exit(1);
}
const tag = `v${version}`;
// Only gh needs GitHub authentication. Keep signing credentials and unrelated
// runner variables out of child processes and suppress raw subprocess errors.
const { PATH, HOME, GH_CONFIG_DIR, GH_TOKEN, GITHUB_TOKEN, GITHUB_SHA } = process.env;
const gh = (...args) => execFileSync("gh", args, {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    ...(verifyDraft && {
        env: { PATH, HOME, GH_CONFIG_DIR, GH_TOKEN: GH_TOKEN || GITHUB_TOKEN },
        stdio: ["ignore", "pipe", "ignore"],
    }),
});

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

function getRelease() {
    const fields = "isDraft,targetCommitish,assets" + (verifyDraft ? ",databaseId,tagName,isPrerelease,body" : "");
    const release = JSON.parse(gh("release", "view", tag, "-R", REPO, "--json", fields));
    if (verifyDraft && (!/^[0-9a-f]{40}$/.test(GITHUB_SHA ?? "") || release.targetCommitish !== GITHUB_SHA ||
        release.tagName !== tag || release.isDraft !== true || release.isPrerelease !== false ||
        !release.databaseId || String(release.databaseId) !== process.env.DRAFT_ID)) {
        throw new Error(`Expected a draft for ${tag} targeting GITHUB_SHA`);
    }
    return release;
}

// Tauri base64-wraps both minisign text files. Buffer.from alone silently
// accepts corrupt base64 that a client may reject during the update.
function unwrap(text) {
    const encoded = text.trim();
    const bytes = Buffer.from(encoded, "base64");
    if (!encoded || bytes.toString("base64") !== encoded) throw new Error("Invalid Tauri base64");
    return bytes;
}

async function verifyFiles(dir) {
    const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
    if (config.version !== version) throw new Error("Draft version differs from tauri.conf.json");
    const key = join(dir, "minisign.pub");
    writeFileSync(key, unwrap(config.plugins.updater.pubkey));
    for (const name of EXPECTED) {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(join(dir, name))) hash.update(chunk);
        if (uploaded.get(name).digest !== `sha256:${hash.digest("hex")}`) throw new Error(`SHA-256 mismatch for ${name}`);
    }
    for (const name of signed) {
        const path = join(dir, name);
        writeFileSync(`${path}.minisig`, unwrap(readFileSync(`${path}.sig`, "utf8")));
        const comment = execFileSync("minisign", ["-V", "-Q", "-p", key, "-m", path], {
            env: { PATH }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        });
        // tauri-action adds the architecture to the macOS name after signing.
        const original = name === macUpdate ? "Paperling.app.tar.gz" : name;
        if (!comment.trimEnd().endsWith(`\tfile:${original}\tversion:${version}`)) {
            throw new Error(`Wrong signed filename or version for ${name}`);
        }
    }
    // Downloading all the bundles takes time. Refuse a replaced or edited draft.
    const current = getRelease();
    const assets = new Map(current.assets.map((a) => [a.name, a]));
    if (current.databaseId !== release.databaseId || current.body !== release.body || current.assets.length !== EXPECTED.length ||
        EXPECTED.some((name) => assets.get(name)?.state !== "uploaded" || assets.get(name).digest !== uploaded.get(name).digest)) {
        throw new Error("Draft changed during verification");
    }
}

const problems = [];
const release = getRelease();
const uploaded = new Map(release.assets.map((a) => [a.name, a]));

for (const name of EXPECTED) {
    const asset = uploaded.get(name);
    if (!asset) problems.push(`missing file: ${name}`);
    else if (asset.state !== "uploaded" || asset.size === 0) problems.push(`incomplete upload: ${name}`);
}
for (const name of uploaded.keys()) {
    if (!EXPECTED.includes(name)) problems.push(`unexpected file: ${name}`);
}

if (verifyDraft && (problems.length || release.assets.length !== EXPECTED.length)) {
    throw new Error("Draft inventory is incomplete or unexpected");
}

const dir = mkdtempSync(join(tmpdir(), "paperling-release-"));
try {
    if (uploaded.has("latest.json")) {
        const patterns = verifyDraft ? EXPECTED : ["latest.json", "*.sig"];
        gh("release", "download", tag, "-R", REPO, "-D", dir, ...patterns.flatMap((name) => ["-p", name]));
        if (verifyDraft) await verifyFiles(dir);
        const latest = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
        if (latest.version !== version) problems.push(`latest.json must specify version ${version}`);
        if (verifyDraft && (!release.body?.trim() || latest.notes !== release.body)) {
            problems.push("The updater notes differ from the draft release");
        }
        if (verifyDraft && (typeof latest.pub_date !== "string" || !Number.isFinite(Date.parse(latest.pub_date)) ||
            new Date(latest.pub_date).toISOString() !== latest.pub_date)) {
            problems.push("Invalid updater publication date");
        }
        if (verifyDraft && Object.keys(latest.platforms ?? {}).length !== Object.keys(UPDATES).length) {
            problems.push("Unexpected number of updater entries");
        }
        for (const [platform, name] of Object.entries(UPDATES)) {
            const entry = latest.platforms?.[platform];
            if (!entry) {
                problems.push(`latest.json has no ${platform} entry`);
                continue;
            }
            const url = `https://github.com/${REPO}/releases/download/${tag}/${name}`;
            if (entry.url !== url) problems.push(`${platform} must point at ${url}`);
            if (uploaded.has(`${name}.sig`) && (typeof entry.signature !== "string" ||
                entry.signature.trim() !== readFileSync(join(dir, `${name}.sig`), "utf8").trim())) {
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
if (verifyDraft) {
    console.log(`Verified ${EXPECTED.length} SHA-256 digests and ${signed.length} minisign signatures for draft ${release.databaseId}.`);
    const digests = Object.fromEntries(EXPECTED.map((name) => [name, uploaded.get(name).digest]));
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `digests=${JSON.stringify(digests)}\n`);
}
console.log(`All ${EXPECTED.length} files are there and latest.json is right for ${Object.keys(UPDATES).length} updater entries.`);
