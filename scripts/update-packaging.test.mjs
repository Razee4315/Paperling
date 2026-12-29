import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";
import { msiUpgrade, updatePackaging } from "./update-packaging.mjs";

// B15. Exercise the actual layouts without changing packaging/ or requiring a
// newly published version. Expected output is independent of the updater.
const scoop = "scoop/bucket/paperling.json";
const winget = "winget/Razee4315.Paperling.yaml";
const locale = "winget/Razee4315.Paperling.locale.en-US.yaml";
const installer = "winget/Razee4315.Paperling.installer.yaml";
const brew = "homebrew/paperling.rb";
const originals = new Map([scoop, winget, locale, installer, brew].map((file) =>
    [file, readFileSync(new URL("../packaging/" + file, import.meta.url), "utf8").replaceAll("\r\n", "\n")]));
const previous = JSON.parse(originals.get(scoop)).version;
const version = "17.42.9";
const base = "https://github.com/Razee4315/Paperling/releases";
const hash = (hex) => hex.repeat(64);

function fixture(eol = "\n", target = version) {
    const files = new Map([...originals].map(([file, text]) => [file, text.replaceAll("\n", eol)]));
    let id = 0;
    function asset(suffix, hex) {
        const name = `Paperling_${target}_${suffix}`;
        return {
            id: ++id, name, digest: "sha256:" + hash(hex), state: "uploaded", size: 1024,
            browser_download_url: `${base}/download/v${target}/${name}`,
        };
    }
    const release = {
        tag_name: "v" + target, html_url: base + "/tag/v" + target,
        draft: false, prerelease: false, published_at: "2026-11-02T23:58:16Z",
        assets: [asset("arm64-setup.exe", "a"), asset("universal.dmg", "b"),
            asset("x64_en-US.msi", "e"), asset("x64-portable.zip", "c"), asset("x64-setup.exe", "d")],
    };
    const writes = [];
    const run = (args = [target]) => updatePackaging(args, {
        read: (file) => files.get(file),
        write(file, text) { writes.push(file); files.set(file, text); },
        release: () => release,
    });
    return { files, release, writes, run };
}

test("INST-09: skip unchanged packages and validate both tagged MSI pairs before scheduling Windows", () => {
    const unused = () => assert.fail("unexpected release lookup");
    assert.equal(msiUpgrade("1.9.0", "1.9.0", unused), null);
    assert.throws(() => msiUpgrade("1.10.0", "1.9.0", unused), /upgrade/);
    assert.throws(() => msiUpgrade("1.9", "1.10.0", unused), /version/);

    const load = (version) => {
        const { release } = fixture("\n", version);
        const x64 = release.assets.find((asset) => asset.name.endsWith("_x64_en-US.msi"));
        release.assets.push({ ...x64, id: 6, name: x64.name.replace("x64", "arm64"),
            browser_download_url: x64.browser_download_url.replace("x64", "arm64"), digest: "sha256:" + hash("f") });
        return release;
    };
    const plan = msiUpgrade("1.9.0", "1.10.0", load);
    for (const [pair, version] of [[plan.previous, "1.9.0"], [plan.current, "1.10.0"]]) {
        assert.equal(pair.version, version);
        for (const arch of ["x64", "arm64"])
            assert.deepEqual(pair[arch], { url: `${base}/download/v${version}/Paperling_${version}_${arch}_en-US.msi`,
                hash: hash(arch === "x64" ? "e" : "f") });
    }
    for (const bad of ["1.9.0", "1.10.0"]) {
        assert.throws(() => msiUpgrade("1.9.0", "1.10.0", (version) => {
            const release = load(version);
            if (version === bad) release.assets.at(-1).digest = "sha256:" + hash("e");
            return release;
        }), /SHA-256/);
    }
});

test("--check without a version looks up the existing package independently of the app version", () => {
    let requested;
    assert.throws(() => updatePackaging(["--check"], {
        read(file) {
            assert.equal(file, scoop);
            return JSON.stringify({ version: "8.15.77" });
        },
        release(v) { requested = v; return null; },
        write: () => assert.fail("unexpected write"),
    }), /published Paperling release/);
    assert.equal(requested, "8.15.77");
});

for (const eol of ["\n", "\r\n"]) {
    test(`updates only the five expected manifests with shuffled digests and ${eol.length === 1 ? "LF" : "CRLF"}`, () => {
        const { files, run, writes } = fixture(eol);
        const expected = new Map();
        for (const [file, text] of files) {
            let next = text.replaceAll(previous, version);
            if (file === scoop) next = next.replace(/[a-f0-9]{64}/, hash("c"));
            if (file === brew) next = next.replace(/[a-f0-9]{64}/, hash("b"));
            if (file === installer) next = next
                .replace(/ReleaseDate: .*/, "ReleaseDate: 2026-11-02")
                .replace(/(?<=Architecture: x64\r?\n  InstallerUrl: \S+\r?\n  InstallerSha256: )[A-F0-9]{64}/, hash("D"))
                .replace(/(?<=Architecture: arm64\r?\n  InstallerUrl: \S+\r?\n  InstallerSha256: )[A-F0-9]{64}/, hash("A"));
            expected.set(file, next);
        }
        const names = [...expected.keys()];
        assert.deepEqual(run(["v" + version]).changed, names.map((file) => "packaging/" + file));
        assert.deepEqual(writes, names);
        assert.deepEqual(files, expected);
        writes.length = 0;
        for (const args of [[version], ["--check"], ["--check", version], ["v" + version, "--check"]]) {
            assert.deepEqual(run(args), { version, changed: [] });
        }
        assert.deepEqual(writes, []);
    });
}

test("--check reports the exact stale files and never writes", () => {
    const { files, run, writes } = fixture();
    const before = new Map(files);
    assert.throws(() => run(["--check", version]), (error) => {
        assert.deepEqual(error.message.split("\n").slice(1), [...before.keys()].map((file) => "packaging/" + file));
        return true;
    });
    assert.deepEqual(files, before);
    assert.deepEqual(writes, []);
});

test("a same-version check catches wrong hashes, stale links and dates separately", () => {
    for (const [file, from, to] of [
        [installer, hash("A"), hash("D")], [installer, hash("D"), hash("A")],
        [brew, hash("b"), hash("a")], [scoop, hash("c"), hash("b")],
        [installer, "2026-11-02", "2026-10-31"], [installer, "_x64-setup.exe", "_arm64-setup.exe"],
        [locale, "/tag/v" + version, "/tag/v1.0.0"], [scoop, "x64-portable.zip", "wrong.zip"],
        [winget, "PackageVersion: " + version, "PackageVersion: 1.0.0"],
    ]) {
        const { files, run, writes } = fixture();
        run();
        writes.length = 0;
        const good = files.get(file);
        files.set(file, good.replace(from, to));
        assert.throws(() => run(["--check"]), (error) => error.message.endsWith("packaging/" + file));
        assert.deepEqual(writes, []);
        assert.deepEqual(run().changed, ["packaging/" + file]);
        assert.equal(files.get(file), good);
    }
});

test("missing, repeated, incomplete and unrelated release metadata cannot authorize an update", () => {
    for (const mutate of [
        (r) => { r.draft = true; }, (r) => { r.prerelease = true; },
        (r) => { r.tag_name = "v1.1.0"; }, (r) => { r.html_url = "https://example.org"; },
        (r) => { r.published_at = null; }, (r) => { r.published_at = "2026-02-30T00:00:00Z"; },
        (r) => { delete r.assets; }, (r) => r.assets.pop(), (r) => r.assets.push(r.assets[0]),
        (r) => { delete r.assets[0].id; }, (r) => { r.assets[0].id = r.assets[1].id; },
        (r) => { r.assets[0].state = "starter"; }, (r) => { r.assets[0].size = 0; },
        (r) => { r.assets[0].browser_download_url = r.assets[1].browser_download_url; },
        (r) => { delete r.assets[0].digest; }, (r) => { r.assets[0].digest = "sha256:1234"; },
        (r) => { r.assets[1].digest = r.assets[0].digest; },
    ]) {
        const { release, run, writes } = fixture();
        mutate(release);
        assert.throws(() => run(), /published|publication|upload|SHA-256/);
        assert.deepEqual(writes, []);
    }
});

test("validate every input before writing, including the last cask and static updater templates", () => {
    for (const [file, from, to] of [
        [scoop, '"version":', '"version": "1.0.0",\n    "version":'],
        [scoop, "v$version", "v1.5.0"], [scoop, '"64bit":', '"32bit":'],
        [winget, "PackageIdentifier:", "Other:"], [locale, "PackageName: Paperling", "PackageName: Other"],
        [installer, "Architecture: arm64", "Architecture: x64"],
        [installer, "InstallerSha256:", "Missing:"], [installer, "ReleaseDate:", "ReleaseDate: invalid\nReleaseDate:"],
        [brew, ":github_latest", ":other"], [brew, "auto_updates true", "auto_updates false"],
        [brew, "universal.dmg", "x64.dmg"], [brew, "  sha256 ", '  sha256 "missing"\n  sha256 '],
    ]) {
        const { files, run, writes } = fixture();
        files.set(file, files.get(file).replace(from, to));
        assert.throws(() => run(), (error) => error.message.includes("packaging/" + file));
        assert.deepEqual(writes, []);
    }
    const { files, run, writes } = fixture();
    files.delete(brew);
    assert.throws(() => run(), /paperling\.rb/);
    assert.deepEqual(writes, []);
});

test("PKG-06: reject alternate spellings of duplicate fields even for a current package", () => {
    for (const [file, before, after] of [
        [winget, "PackageVersion:", 'PackageVersion : 9.9.9\nPackageVersion:'],
        [locale, "PackageVersion:", '"PackageVersion": 9.9.9\nPackageVersion:'],
        [installer, "ManifestType:", '  "InstallerUrl": https://example.org/other.exe\nManifestType:'],
        [installer, "ManifestType:", "  InstallerSha256 : " + hash("A") + "\nManifestType:"],
        [brew, "  sha256 ", '  sha256\t"' + hash("a") + '"\n  sha256 '],
        [scoop, '"version":', '"Version": "9.9.9",\n    "version":'],
    ]) {
        const { files, run, writes } = fixture();
        run();
        writes.length = 0;
        files.set(file, files.get(file).replace(before, after));
        for (const args of [[version, "--check"], [version]]) {
            assert.throws(() => run(args), (error) => error.message.includes("packaging/" + file));
            assert.deepEqual(writes, []);
        }
    }
});

test("reject invalid arguments before contacting GitHub or writing", () => {
    for (const args of [[], ["1.5"], ["--unknown"], ["1.5.0", "extra"], ["--check", "--check"]]) {
        assert.throws(() => updatePackaging(args, {
            read: () => assert.fail("unexpected read"), release: () => assert.fail("unexpected request"),
            write: () => assert.fail("unexpected write"),
        }), /Usage/);
    }
});
