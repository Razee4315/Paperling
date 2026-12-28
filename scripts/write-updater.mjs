// REL-04. Publish the manifest to the private draft once, after every build.
// Parallel tauri-action uploads used to replace each other's platform lists.
// Usage: node scripts/write-updater.mjs 1.6.0 (DRAFT_ID, RELEASE_SHA, GH_TOKEN)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const repo = "Razee4315/Paperling";
const manifest = "latest.json";
const mac = "Paperling_universal.app.tar.gz";
const digest = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

// Keep check-release.mjs independent. Each installer contributes its own
// signature, with setup.exe (INST-02) and AppImage as the legacy defaults.
function targets(version) {
    const file = (suffix) => `Paperling_${version}_${suffix}`;
    return new Map([
        [file("x64-setup.exe"), ["windows-x86_64", "windows-x86_64-nsis"]],
        [file("x64_en-US.msi"), ["windows-x86_64-msi"]],
        [file("arm64-setup.exe"), ["windows-aarch64", "windows-aarch64-nsis"]],
        [file("arm64_en-US.msi"), ["windows-aarch64-msi"]],
        [file("amd64.AppImage"), ["linux-x86_64", "linux-x86_64-appimage"]],
        [file("amd64.deb"), ["linux-x86_64-deb"]],
        [`Paperling-${version}-1.x86_64.rpm`, ["linux-x86_64-rpm"]],
        [mac, ["darwin-aarch64", "darwin-aarch64-app", "darwin-x86_64", "darwin-x86_64-app"]],
    ]);
}

function parse(bytes) {
    try { return JSON.parse(bytes.toString("utf8")); }
    catch { throw new Error("Invalid GitHub or updater JSON"); }
}

function inventory(release, { draftId, releaseSha, version }, bundles) {
    if (release.id !== Number(draftId) || release.draft !== true || release.prerelease !== false ||
        release.tag_name !== `v${version}` || release.target_commitish !== releaseSha ||
        typeof release.body !== "string" || !release.body.trim()) {
        throw new Error("Expected the original draft, release notes, version and build commit");
    }
    const missing = new Set(["universal.dmg", "x64-portable.zip", "aarch64.apk"].map((s) => `Paperling_${version}_${s}`));
    for (const name of bundles.keys()) {
        missing.add(name);
        missing.add(name + ".sig");
    }
    const files = new Map();
    const ids = new Set();
    for (const { name, id, state, size, digest } of release.assets) {
        if (files.has(name) || (name !== manifest && !missing.delete(name)) || ids.has(id) ||
            !Number.isSafeInteger(id) || id < 1 || state !== "uploaded" ||
            !Number.isSafeInteger(size) || size < 1 || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
            throw new Error("Unexpected, duplicate or incomplete draft asset");
        }
        files.set(name, { id, size, digest });
        ids.add(id);
    }
    if (missing.size) throw new Error("Missing draft assets: " + [...missing].join(", "));
    return { notes: release.body, files };
}

// Only the small sidecars and JSON are read here. The separate draft
// verifier checks the actual installers with minisign and the pinned key.
function readAsset(api, asset) {
    const bytes = api.download(asset.id);
    if (bytes.length !== asset.size || digest(bytes) !== asset.digest) throw new Error("Draft asset digest mismatch");
    return bytes;
}

function signature(bytes, name, version) {
    const text = bytes.toString("utf8");
    const decoded = Buffer.from(text, "base64");
    // Tauri wraps the minisign text in base64. The macOS filename gains
    // its architecture suffix only when tauri-action uploads the archive.
    const original = name === mac ? "Paperling.app.tar.gz" : name;
    const lines = decoded.toString("utf8").trimEnd().split(/\r?\n/);
    const validLine = (line, length) => {
        const raw = Buffer.from(line, "base64");
        return raw.length === length && raw.toString("base64") === line;
    };
    if (decoded.toString("base64") !== text || lines.length !== 4 || !lines[0].startsWith("untrusted comment: ") ||
        !lines[2].startsWith("trusted comment: ") || !lines[2].endsWith(`\tfile:${original}\tversion:${version}`) ||
        !validLine(lines[1], 74) || !validLine(lines[3], 64)) {
        throw new Error(`Invalid updater signature format or metadata for ${name}`);
    }
    return text;
}

export function writeUpdater(options, api) {
    const { version, draftId, releaseSha } = options;
    if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[1-9]\d*$/.test(draftId) ||
        !Number.isSafeInteger(Number(draftId)) || !/^[a-f0-9]{40}$/.test(releaseSha)) {
        throw new Error("Expected a version, DRAFT_ID and RELEASE_SHA");
    }
    const bundles = targets(version);
    const snapshot = () => inventory(api.release(draftId), options, bundles);
    const draft = snapshot();
    const platforms = {};
    for (const [name, keys] of bundles) {
        const sig = signature(readAsset(api, draft.files.get(name + ".sig")), name, version);
        const url = `https://github.com/${repo}/releases/download/v${version}/${name}`;
        for (const key of keys) platforms[key] = { signature: sig, url };
    }
    const existing = draft.files.get(manifest);
    const previous = existing && parse(readAsset(api, existing));
    // Preserve the timestamp on retries, comparing every other field exactly.
    const pub_date = existing ? previous?.pub_date : new Date().toISOString();
    const expected = { version, notes: draft.notes, pub_date, platforms };
    if (!isDeepStrictEqual(snapshot(), draft)) throw new Error("Draft changed while preparing latest.json");
    if (existing) {
        if (typeof pub_date !== "string" || !Number.isFinite(Date.parse(pub_date)) ||
            new Date(pub_date).toISOString() !== pub_date || !isDeepStrictEqual(previous, expected)) {
            throw new Error("Existing latest.json differs from this draft. Refusing to replace it.");
        }
        return "Verified existing latest.json";
    }
    const bytes = Buffer.from(JSON.stringify(expected, null, 2));
    const uploaded = api.upload(draftId, bytes);
    if (uploaded.name !== manifest || uploaded.state !== "uploaded" ||
        uploaded.size !== bytes.length || uploaded.digest !== digest(bytes)) {
        throw new Error("Could not confirm latest.json upload");
    }
    return "Uploaded latest.json";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { DRAFT_ID: draftId, RELEASE_SHA: releaseSha, GH_TOKEN, PATH, HOME } = process.env;
    if (process.argv.length !== 3 || !GH_TOKEN) throw new Error("Expected GH_TOKEN and one version argument");
    function gh(args, input) {
        try {
            return execFileSync("gh", ["api", ...args], {
                env: { PATH, HOME, GH_TOKEN }, input, stdio: ["pipe", "pipe", "ignore"],
            });
        } catch {
            throw new Error(`GitHub request failed for ${args[0]}`);
        }
    }
    const base = `https://api.github.com/repos/${repo}/releases`;
    console.log(writeUpdater({ version: process.argv[2], draftId, releaseSha }, {
        release: (id) => parse(gh([`${base}/${id}`])),
        download: (id) => gh([`${base}/assets/${id}`, "-H", "Accept: application/octet-stream"]),
        // Upload by release ID. GitHub rejects a duplicate name, including
        // one created in the gap between the final inventory and this POST.
        upload: (id, bytes) => parse(gh([
            `https://uploads.github.com/repos/${repo}/releases/${id}/assets?name=${manifest}`,
            "--method", "POST", "--input", "-", "-H", "Content-Type: application/json",
            "-H", `Content-Length: ${bytes.length}`,
        ], bytes)),
    }));
}
