// Duplicate @codemirror/state copies in the PRODUCTION bundle throw
// "Unrecognized extension value in extension set" the moment the editor
// mounts — the packaged app booted straight into the error boundary while
// dev (esbuild pre-bundling) looked fine. vite.config.ts dedupes the
// CodeMirror family; this counts the copies actually bundled so a lockfile
// re-resolution can't silently reintroduce nested duplicates. Runs against
// dist/, which CI builds before testing; skips locally when dist is absent.
import { beforeAll, describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

const ASSETS = resolve(__dirname, "../../dist/assets");
// Appears exactly twice in @codemirror/state's source, so copies = count / 2.
const STATE_MARKER = /Unrecognized extension value/g;

const requireBundle = process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_WORKFLOW === "CI";
describe.skipIf(!requireBundle && !existsSync(ASSETS))("production bundle integrity", () => {
    let occurrences = 0;
    const devChunks: string[] = [];
    beforeAll(() => {
        const files = readdirSync(ASSETS).filter((name) => name.endsWith(".js"));
        expect(files.length, "Production JavaScript chunks").toBeGreaterThan(0);
        expect(readFileSync(resolve(ASSETS, "../index.html"), "utf8").trim()).not.toBe("");
        // Scan once per suite without retaining the contents of large chunks.
        for (const file of files) {
            const source = readFileSync(join(ASSETS, file), "utf8");
            occurrences += (source.match(STATE_MARKER) ?? []).length;
            if (source.includes("[fakefs]") || source.includes("paperling.fakefs.v1")) devChunks.push(file);
        }
    });

    it("bundles exactly one copy of @codemirror/state", () => {
        expect(occurrences, "occurrences of the state marker string (2 per copy)").toBe(2);
    });

    // src/dev/fakeTauri.ts is a browser-testing shim behind import.meta.env.DEV;
    // it answers file commands from localStorage and must never ship.
    it("does not bundle the dev-only fake Tauri backend", () => {
        expect(devChunks).toEqual([]);
    });
});
