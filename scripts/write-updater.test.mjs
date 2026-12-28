import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { writeUpdater } from "./write-updater.mjs";

const options = { version: "1.5.0", draftId: "123", releaseSha: "a".repeat(40) };
const setup = "Paperling_1.5.0_x64-setup.exe";
const msi = "Paperling_1.5.0_x64_en-US.msi";
const armSetup = "Paperling_1.5.0_arm64-setup.exe";
const armMsi = "Paperling_1.5.0_arm64_en-US.msi";
const appImage = "Paperling_1.5.0_amd64.AppImage";
const mac = "Paperling_universal.app.tar.gz";
const updates = {
    "windows-x86_64": setup,
    "windows-x86_64-nsis": setup,
    "windows-x86_64-msi": msi,
    "windows-aarch64": armSetup,
    "windows-aarch64-nsis": armSetup,
    "windows-aarch64-msi": armMsi,
    "linux-x86_64": appImage,
    "linux-x86_64-appimage": appImage,
    "linux-x86_64-deb": "Paperling_1.5.0_amd64.deb",
    "linux-x86_64-rpm": "Paperling-1.5.0-1.x86_64.rpm",
    "darwin-x86_64": mac,
    "darwin-x86_64-app": mac,
    "darwin-aarch64": mac,
    "darwin-aarch64-app": mac,
};

// All API operations stay in memory. The signatures exercise the envelope
// and file naming conventions, with dummy bytes in place of real signatures.
function fixture() {
    const draft = {
        id: 123, draft: true, prerelease: false, target_commitish: options.releaseSha,
        tag_name: "v1.5.0", body: "## What's new\n\nRead **and** edit. 東京", assets: [],
    };
    const contents = new Map();
    function add(name, bytes = Buffer.from(name)) {
        const id = draft.assets.length + 1;
        const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
        const asset = { id, name, size: bytes.length, digest, state: "uploaded" };
        contents.set(id, bytes);
        draft.assets.push(asset);
        return asset;
    }
    const signatures = new Map();
    for (const name of new Set(Object.values(updates))) {
        add(name);
        const original = name === mac ? "Paperling.app.tar.gz" : name;
        const signature = Buffer.from([
            "untrusted comment: fixture", Buffer.alloc(74).toString("base64"),
            `trusted comment: timestamp:1\tfile:${original}\tversion:1.5.0`,
            Buffer.alloc(64).toString("base64"), "",
        ].join("\n")).toString("base64");
        add(name + ".sig", Buffer.from(signature));
        signatures.set(name, signature);
    }
    add("Paperling_1.5.0_universal.dmg");
    add("Paperling_1.5.0_x64-portable.zip");
    add("Paperling_1.5.0_aarch64.apk");
    const writes = [];
    const api = {
        release(id) {
            assert.equal(id, options.draftId);
            return structuredClone(draft);
        },
        download(id) {
            assert.match(draft.assets.find((asset) => asset.id === id).name, /\.sig$|^latest\.json$/);
            return contents.get(id);
        },
        upload(id, bytes) {
            writes.push(JSON.parse(bytes.toString()));
            assert.equal(id, options.draftId);
            assert.equal(draft.assets.length, 19);
            return add("latest.json", bytes);
        },
    };
    return { draft, api, contents, writes, signatures, add };
}

test("REL-04: one manifest covers the 14 public URLs with exact base64 signatures and release notes", () => {
    const { draft, api, writes, signatures } = fixture();
    writeUpdater(options, api);
    assert.equal(writes.length, 1);
    const [result] = writes;
    assert.equal(result.version, options.version);
    assert.equal(result.notes, draft.body);
    assert.equal(new Date(result.pub_date).toISOString(), result.pub_date);
    assert.deepEqual(Object.keys(result.platforms).sort(), Object.keys(updates).sort());
    for (const [platform, name] of Object.entries(updates)) {
        assert.deepEqual(result.platforms[platform], {
            url: "https://github.com/Razee4315/Paperling/releases/download/v1.5.0/" + name,
            signature: signatures.get(name),
        });
    }
    draft.assets.reverse();
    writeUpdater(options, api);
    assert.equal(writes.length, 1, "A retry must leave the existing file alone");
});

test("a different valid timestamp survives a retry, but incorrect manifest data is never replaced", () => {
    const first = fixture();
    writeUpdater(options, first.api);
    const saved = first.writes[0];
    saved.pub_date = "2026-12-23T07:12:41.814Z";
    const retry = fixture();
    retry.add("latest.json", Buffer.from(JSON.stringify(saved)));
    writeUpdater(options, retry.api);
    assert.deepEqual(retry.writes, []);
    for (const edit of [
        (m) => { m.version = "1.4.0"; },
        (m) => { m.notes = "unrelated"; },
        (m) => { m.pub_date = "invalid"; },
        (m) => { delete m.platforms["linux-x86_64-rpm"]; },
        (m) => { m.platforms.extra = {}; },
        (m) => { m.platforms["windows-x86_64"] = m.platforms["windows-x86_64-msi"]; },
        (m) => { m.platforms["darwin-aarch64"].signature = "different"; },
    ]) {
        const { api, add, writes } = fixture();
        const copy = structuredClone(saved);
        edit(copy);
        add("latest.json", Buffer.from(JSON.stringify(copy)));
        assert.throws(() => writeUpdater(options, api), /Refusing to replace/);
        assert.deepEqual(writes, []);
    }
});

test("rejects unpinned input, a public or replaced release, and incomplete or unexpected assets", () => {
    for (const change of [{ draftId: "../1" }, { releaseSha: "main" }, { version: "1.5" }]) {
        assert.throws(() => writeUpdater({ ...options, ...change }, {}), /DRAFT_ID/);
    }
    for (const change of [
        { draft: false }, { prerelease: true }, { target_commitish: "b".repeat(40) },
        { id: 321 }, { tag_name: "v1.5.1" }, { body: "" },
    ]) {
        const { api, draft, writes } = fixture();
        Object.assign(draft, change);
        assert.throws(() => writeUpdater(options, api), /original draft/);
        assert.deepEqual(writes, []);
    }
    for (const edit of [
        (files) => files.pop(),
        (files) => files.push({ ...files[0] }),
        (files) => { files[0].id = files[1].id; },
        (files) => { files[0].name = "other"; },
        (files) => { files[0].size = 0; },
        (files) => { files[0].state = "starter"; },
        (files) => { files[0].digest = null; },
    ]) {
        const { api, draft, writes } = fixture();
        edit(draft.assets);
        assert.throws(() => writeUpdater(options, api), /draft asset/);
        assert.deepEqual(writes, []);
    }
});

test("sidecar corruption, mismatched signed filenames and changed drafts stop before any upload", () => {
    for (const failure of ["corrupt", "swapped", "changed"]) {
        const { api, draft, writes, contents } = fixture();
        const [binary, sig, , other] = draft.assets;
        if (failure === "corrupt") contents.set(sig.id, Buffer.from("bad"));
        if (failure === "swapped") [sig.name, other.name] = [other.name, sig.name];
        if (failure === "changed") api.download = (id) => {
            binary.digest = "sha256:" + "0".repeat(64);
            return contents.get(id);
        };
        assert.throws(() => writeUpdater(options, api), /digest mismatch|signature format|Draft changed/);
        assert.deepEqual(writes, []);
    }
});

test("rejects malformed signatures even when the recorded asset digest matches", () => {
    for (const problem of ["wrapper", "signature", "version"]) {
        const { draft, api, contents, writes } = fixture();
        const asset = draft.assets[1];
        const text = contents.get(asset.id).toString("utf8");
        const lines = Buffer.from(text, "base64").toString("utf8").split("\n");
        if (problem === "signature") lines[1] += "!";
        if (problem === "version") lines[2] = lines[2].replace("version:1.5.0", "version:1.4.0");
        const bytes = Buffer.from(problem === "wrapper" ? text + "!" : Buffer.from(lines.join("\n")).toString("base64"));
        contents.set(asset.id, bytes);
        asset.size = bytes.length;
        asset.digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
        assert.throws(() => writeUpdater(options, api), /signature format/);
        assert.deepEqual(writes, []);
    }
});

test("requires a matching upload receipt", () => {
    const { api } = fixture();
    api.upload = () => ({ name: "latest.json", state: "starter" });
    assert.throws(() => writeUpdater(options, api), /confirm latest/);
});
