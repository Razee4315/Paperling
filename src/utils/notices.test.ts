import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(__dirname, "../..", path), "utf8");

// LEGAL-02. A correct heading once hid a different, shorter licence.
it("ships the MIT notice condition under MIT, separately from MIT-0", () => {
    const notices = read("src/assets/third-party-notices.txt").replace(/\r\n/g, "\n");
    const section = notices.split("\nMIT\n" + "=".repeat(72) + "\n")[1]?.split("\n" + "=".repeat(72))[0];
    expect(section?.trim()).toBe(read("node_modules/react/LICENSE").replace(/\r\n/g, "\n").trim());
    expect(section?.replace(/\s+/g, " ")).toContain("this permission notice shall be included in all copies");
});

// LEGAL-01: the licences have to ship with the app and keep up with it.
it("lists every direct dependency (run scripts/make-notices.mjs after a change)", () => {
    const notices = read("src/assets/third-party-notices.txt");
    const npm = Object.keys(JSON.parse(read("package.json")).dependencies).filter((name) => !/tailwindcss/.test(name));
    const sections = read("src-tauri/Cargo.toml").split(/^\[/m).filter((s) => /^(dependencies|target\..*\.dependencies)\]/.test(s));
    const crates = sections.flatMap((s) => [...s.matchAll(/^([\w-]+) = /gm)].map((m) => m[1]));
    expect(crates.length).toBeGreaterThan(15);
    for (const name of [...npm, ...crates]) expect(notices, name).toContain(`\n${name} `);
    for (const licence of ["MIT", "Apache-2.0", "OFL-1.1", "MPL-2.0", "EPL-2.0", "ISC", "BSD-3-Clause", "Unicode-3.0"]) {
        expect(notices, licence).toMatch(new RegExp(`^${licence.replaceAll(".", "\\.")}\\r?$`, "m"));
    }
});
