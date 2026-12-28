// Writes src/assets/third-party-notices.txt: the licences of everything that
// ships inside the app, shown in Settings -> About (LEGAL-01).
//
// Usage: bun install && node scripts/make-notices.mjs
// Run it after changing dependencies. It needs cargo to read the Rust packages
// (nothing is compiled). src/utils/notices.test.ts fails when a direct
// dependency is missing from the file.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const LICENCE_FILE = /^(licen[cs]e|copying|copyright|notice|ofl)([-._].*)?$/i;

/** Copyright lines of a package, from its own licence files. */
function copyrights(dir) {
    const lines = new Set();
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        if (!LICENCE_FILE.test(name)) continue;
        let text;
        try { text = readFileSync(join(dir, name), "utf8"); } catch { continue; }
        for (const raw of text.split(/\r?\n/).slice(0, 400)) {
            const line = raw.replace(/^[\s/*#;-]+/, "").trim();
            // The statement itself, not the licence's sentences about copyright.
            if ((/^copyright/i.test(line) || /^(\(c\)|©).*\d{4}/i.test(line)) && /\d{4}|\(c\)|©/i.test(line) && !/\[yyyy\]|\{yyyy\}|<year>|holder|owner\]|notice/i.test(line) && line.length < 200) lines.add(line);
        }
    }
    return [...lines].slice(0, 12);
}

/** The npm packages the bundle is made of. Build tools and type files are not in it. */
function npmPackages() {
    const NOT_SHIPPED = /^(@types\/|@tailwindcss\/|tailwindcss$|@img\/|@esbuild\/|@rollup\/)/;
    const seen = new Map();
    const find = (name, from) => {
        for (let dir = from; ; dir = dirname(dir)) {
            const candidate = join(dir, "node_modules", name);
            if (existsSync(join(candidate, "package.json"))) return candidate;
            if (dir === dirname(dir)) return null;
        }
    };
    const visit = (name, from) => {
        if (NOT_SHIPPED.test(name)) return;
        const dir = find(name, from);
        if (!dir || seen.has(dir)) return;
        const pkg = json(join(dir, "package.json"));
        let licence = typeof pkg.license === "string" ? pkg.license : pkg.license?.type ?? pkg.licenses?.map((l) => l.type).join(" OR ");
        if (!licence) {
            const file = readdirSync(dir).find((f) => LICENCE_FILE.test(f));
            if (file && /MIT License|Permission is hereby granted, free of charge/i.test(readFileSync(join(dir, file), "utf8"))) licence = "MIT";
        }
        seen.set(dir, { name: pkg.name, version: pkg.version, licence: licence ?? "UNKNOWN", copyright: copyrights(dir), source: `https://www.npmjs.com/package/${pkg.name}` });
        for (const dep of Object.keys(pkg.dependencies ?? {})) visit(dep, dir);
    };
    for (const name of Object.keys(json(join(root, "package.json")).dependencies)) visit(name, root);
    return seen;
}

/** The crates linked into the desktop and Android programs, without build tools. */
function crates() {
    const found = new Map();
    for (const target of ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc", "x86_64-unknown-linux-gnu", "aarch64-apple-darwin", "x86_64-apple-darwin", "aarch64-linux-android"]) {
        const meta = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--filter-platform", target, "--manifest-path", join(root, "src-tauri", "Cargo.toml")], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }));
        const packages = new Map(meta.packages.map((p) => [p.id, p]));
        const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
        const queue = [meta.resolve.root];
        const visited = new Set(queue);
        while (queue.length) {
            const id = queue.pop();
            const pkg = packages.get(id);
            if (pkg.targets.some((t) => t.kind.includes("proc-macro"))) continue;
            if (id !== meta.resolve.root) {
                found.set(id, { name: pkg.name, version: pkg.version, licence: (pkg.license ?? "UNKNOWN").replaceAll("/", " OR "), copyright: copyrights(dirname(pkg.manifest_path)), authors: pkg.authors, source: `https://crates.io/crates/${pkg.name}` });
            }
            for (const dep of nodes.get(id).deps) {
                if (visited.has(dep.pkg) || !dep.dep_kinds.some((k) => k.kind === null)) continue;
                visited.add(dep.pkg);
                queue.push(dep.pkg);
            }
        }
    }
    return [...found.values()];
}

/** One full text per licence, taken from a package that carries it. */
const TEXTS = [
    // These two contain the MIT sentence, so they come first.
    ["OFL-1.1", /SIL OPEN FONT LICENSE\s+Version 1\.1/i],
    ["Unicode-3.0", /UNICODE LICENSE V3/i],
    ["MIT", /Permission is hereby granted, free of charge/i],
    ["Apache-2.0", /Apache License\s+Version 2\.0, January 2004/i],
    ["ISC", /Permission to use, copy, modify, and\/or distribute this software for any\s+purpose with or without fee is hereby granted/i],
    ["BSD-2-Clause", /Redistribution and use in source and binary forms/i],
    ["BSD-3-Clause", /Neither the name of/i],
    ["MPL-2.0", /Mozilla Public License Version 2\.0/i],
    ["EPL-2.0", /Eclipse Public License - v 2\.0/i],
    ["0BSD", /purpose with or without fee is hereby granted\.\s/i],
    ["Zlib", /This software is provided ['‘]as-is['’], without any express or implied\s+warranty/i],
    ["Unlicense", /This is free and unencumbered software released into the public domain/i],
    ["BlueOak-1.0.0", /Blue Oak Model License/i],
    ["CC0-1.0", /CC0 1\.0 Universal/i],
    ["BSL-1.0", /Boost Software License - Version 1\.0/i],
];
const CONTAINED = { "BSD-3-Clause": ["BSD-2-Clause"], "OFL-1.1": ["MIT"], "Unicode-3.0": ["MIT"], "0BSD": ["ISC"] };
function licenceTexts(dirs) {
    const texts = new Map();
    for (const dir of dirs) {
        for (const name of existsSync(dir) ? readdirSync(dir) : []) {
            if (!LICENCE_FILE.test(name)) continue;
            let text;
            try { text = readFileSync(join(dir, name), "utf8").replace(/\r\n/g, "\n").trim(); } catch { continue; }
            for (const [id, pattern] of TEXTS) {
                // The shortest file holding it is the licence alone.
                if (!pattern.test(text) || (id === "BSD-2-Clause" && /Neither the name of/i.test(text))) continue;
                const others = TEXTS.filter(([other, p]) => other !== id && !CONTAINED[id]?.includes(other) && p.test(text));
                if (others.length === 0 && (!texts.has(id) || text.length < texts.get(id).length)) texts.set(id, text);
            }
        }
    }
    return texts;
}

const javascript = npmPackages();
const npm = [...javascript.values()];
const rust = crates();
const cargoDirs = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--manifest-path", join(root, "src-tauri", "Cargo.toml")], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 })).packages.map((p) => dirname(p.manifest_path));
const npmDirs = readdirSync(join(root, "node_modules")).flatMap((name) => name.startsWith("@")
    ? readdirSync(join(root, "node_modules", name)).map((sub) => join(root, "node_modules", name, sub))
    : [join(root, "node_modules", name)]);
// Include nested dependencies when looking up full licence texts.
const texts = licenceTexts([...new Set([...npmDirs, ...javascript.keys(), ...cargoDirs])]);

const list = (packages) => packages
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
    .map((p) => {
        const who = p.copyright.length ? p.copyright : p.authors?.length ? [`Authors: ${p.authors.map((a) => a.replace(/\s*<[^>]*>/, "")).join(", ")}`] : [];
        return [`${p.name} ${p.version} (${p.licence})`, ...who.map((line) => `    ${line}`)].join("\n");
    }).join("\n");

const all = [...npm, ...rust];
const used = new Set(all.flatMap((p) => p.licence.replace(/[()]/g, " ").split(/\s+(?:OR|AND|WITH)\s+|\s+/i)).filter(Boolean));
const missing = [...used].filter((id) => !texts.has(id));
const unknown = all.filter((p) => p.licence === "UNKNOWN").map((p) => p.name);

const out = `THIRD-PARTY SOFTWARE IN PAPERLING

Paperling is licensed under the Apache License 2.0. It contains the software and
fonts listed here. Each keeps its own licence. Where a package offers a choice
("OR"), Paperling uses the most permissive one. The full licence texts follow
the lists.

Source code of packages under the Mozilla Public License 2.0 and the Eclipse
Public License 2.0, used unmodified, is available from the address of that
package:
${all.filter((p) => /MPL-2|EPL-2/.test(p.licence)).map((p) => `    ${p.name} ${p.version}: ${p.source}`).sort().join("\n")}

FONTS

Inter, JetBrains Mono, Merriweather, Lora, Source Serif 4, Fira Sans, KaTeX fonts:
SIL Open Font License 1.1. Copyright lines are with the @fontsource and katex
packages below.
Material Symbols: Apache License 2.0. Copyright Google LLC. Paperling ships a
subset of the font.

JAVASCRIPT PACKAGES

${list(npm)}

RUST PACKAGES

${list(rust)}

LICENCE TEXTS

${TEXTS.map(([id]) => id).filter((id) => texts.has(id) && used.has(id)).map((id) => `${"=".repeat(72)}\n${id}\n${"=".repeat(72)}\n\n${texts.get(id)}`).join("\n\n")}
`;
writeFileSync(join(root, "src", "assets", "third-party-notices.txt"), out.replace(/[ \t]+$/gm, ""));
console.log(`${npm.length} npm packages, ${rust.length} crates, ${(out.length / 1024).toFixed(0)} KB`);
console.log("No text found for:", missing.join(", ") || "none");
console.log("Unknown licence:", unknown.join(", ") || "none");
