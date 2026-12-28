// REL-03. Consume only named files whose digests were already verified in
// the first job. Never execute a download in this credentialed step.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repo = "Razee4315/Paperling";
const { RUNNER_TEMP, GITHUB_OUTPUT, DRAFT_DIGESTS } = process.env;
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const target = process.argv[2];
const apk = (v) => `Paperling_${v}_aarch64.apk`;
const prefix = `Paperling_${version}_`;
const files = {
    x64: ["x64-setup.exe", "x64_en-US.msi", "x64-portable.zip"].map((s) => prefix + s),
    arm64: ["arm64-setup.exe", "arm64_en-US.msi"].map((s) => prefix + s),
    macos: [prefix + "universal.dmg"],
    linux: [prefix + "amd64.deb", prefix + "amd64.AppImage", `Paperling-${version}-1.x86_64.rpm`],
    android: [apk(version)],
};

if (!RUNNER_TEMP || !GITHUB_OUTPUT || !DRAFT_DIGESTS || !Object.hasOwn(files, target) ||
    !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a draft verification job and a package target");

async function download(tag, folder, names, digests) {
    const dir = join(RUNNER_TEMP, folder);
    mkdirSync(dir);
    execFileSync("gh", ["release", "download", tag, "-R", repo, "-D", dir,
        ...names.flatMap((name) => ["-p", name])], { stdio: "inherit" });
    for (const name of names) {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(join(dir, name))) hash.update(chunk);
        if (digests[name] !== `sha256:${hash.digest("hex")}`) throw new Error(`Digest mismatch for ${name}`);
        console.log(`Verified ${name} ${digests[name]}`);
    }
}

await download(`v${version}`, "paperling-download", files[target], JSON.parse(DRAFT_DIGESTS));

if (["android", "x64", "arm64"].includes(target)) {
    // Always upgrade from the public stable channel. The emulator preflight
    // also checks both signers, package IDs and the increasing version code.
    const latest = JSON.parse(execFileSync("gh", ["api", `repos/${repo}/releases/latest`], { encoding: "utf8" }));
    if (latest.draft || latest.prerelease || !/^v\d+\.\d+\.\d+$/.test(latest.tag_name)) {
        throw new Error("No stable previous release");
    }
    const from = latest.tag_name.slice(1);
    const name = target === "android" ? apk(from) : `Paperling_${from}_${target}-setup.exe`;
    const asset = latest.assets.find((a) => a.name === name && a.state === "uploaded");
    if (!asset?.digest) throw new Error(`Missing previous release digest for ${name}`);
    await download(latest.tag_name, "previous", [name], { [name]: asset.digest });
    appendFileSync(GITHUB_OUTPUT, `previous=${join(RUNNER_TEMP, "previous", name)}\n`);
}
