// Guardrail for the subsetted Material Symbols Outlined font.
// Ensures the shipped woff2 stays compact (< 200 KB vs 4.00 MB upstream) and
// that every Material Symbols ligature icon referenced anywhere in src/ is
// included in scripts/subset-material-symbols.py's manifest so no icon can
// silently render as raw text (e.g. "folder_open") after adding a new button.
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../..");
const SUBSET_FONT = join(REPO_ROOT, "src/assets/fonts/material-symbols-outlined.woff2");
const SUBSET_CSS = join(REPO_ROOT, "src/assets/fonts/material-symbols.css");
const FONTS_TS = join(REPO_ROOT, "src/fonts.ts");
const SUBSET_SCRIPT = join(REPO_ROOT, "scripts/subset-material-symbols.py");
const SRC_DIR = join(REPO_ROOT, "src");

const ICON_RE = /^[a-z][a-z0-9_]*$/;

function walkSourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...walkSourceFiles(full));
        } else if (/\.(ts|tsx|css)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
}

/** Extract icon literal results from an inline JS expression (string literal,
 *  ternary branches `? "a" : "b"`, or nullish coalescing `?? "a"`), ignoring
 *  string literals used only in comparison conditions like `mode === "preview"`. */
function extractResultIconLiterals(expr: string): string[] {
    const found: string[] = [];
    const trimmed = expr.trim();
    const direct = trimmed.match(/^["']([a-z][a-z0-9_]*)["']$/);
    if (direct) {
        found.push(direct[1]);
        return found;
    }
    // Extract string literals that appear as the result of `?`, `:`, or `??`.
    for (const m of trimmed.matchAll(/(?:\?\?|[?:])\s*["']([a-z][a-z0-9_]*)["']/g)) {
        found.push(m[1]);
    }
    return found;
}

function parseManifestIcons(scriptText: string): string[] {
    const block = scriptText.match(/ICONS(?:\s*:\s*list\[str\])?\s*=\s*\[([\s\S]*?)\]/);
    if (!block) throw new Error("Could not locate ICONS manifest in scripts/subset-material-symbols.py");
    return [...block[1].matchAll(/["']([a-z][a-z0-9_]*)["']/g)].map((m) => m[1]);
}

function collectUsedIcons(): Map<string, string[]> {
    const usage = new Map<string, string[]>();
    const record = (name: string, file: string) => {
        if (!ICON_RE.test(name)) return;
        const list = usage.get(name) ?? [];
        const rel = file.slice(REPO_ROOT.length + 1).replace(/\\/g, "/");
        if (!list.includes(rel)) list.push(rel);
        usage.set(name, list);
    };

    for (const file of walkSourceFiles(SRC_DIR)) {
        const text = readFileSync(file, "utf8");

        if (file.endsWith(".css")) {
            // Callout pseudo-elements render Material Symbols ligatures via CSS content.
            for (const m of text.matchAll(/callout-title[^{]*\{[^}]*content:\s*["']([a-z][a-z0-9_]*)["']/g)) {
                record(m[1], file);
            }
            continue;
        }

        // 1. Direct <span ... material-symbols-outlined ...>...</span>
        for (const m of text.matchAll(/<span\b[^>]*material-symbols-outlined[^>]*>([\s\S]*?)<\/span>/g)) {
            const inner = m[1].trim();
            if (ICON_RE.test(inner)) {
                record(inner, file);
            } else {
                for (const name of extractResultIconLiterals(inner)) {
                    record(name, file);
                }
            }
        }

        // 2. JSX prop icon="..." or icon={...}
        for (const m of text.matchAll(/\bicon=["']([a-z][a-z0-9_]*)["']/g)) {
            record(m[1], file);
        }
        for (const m of text.matchAll(/\bicon=\{([^}]+)\}/g)) {
            for (const name of extractResultIconLiterals(m[1])) {
                record(name, file);
            }
        }

        // 3. Object property `icon: ...` (command palette, slash menu, menus, toolbars)
        for (const m of text.matchAll(/\bicon\s*:\s*([^\n,}\]]+)/g)) {
            for (const name of extractResultIconLiterals(m[1])) {
                record(name, file);
            }
        }

        // 4. Dedicated heading-icon helper (TableOfContents.tsx)
        const helper = text.match(/const getIcon\s*=\s*\([^)]*\)[^{]*\{([\s\S]*?)\};/);
        if (helper) {
            for (const m of helper[1].matchAll(/return\s+["']([a-z][a-z0-9_]*)["']/g)) {
                record(m[1], file);
            }
        }
    }

    return usage;
}

describe("Material Symbols font subset", () => {
    it("ships a valid, compact subset woff2 (< 200 KB) wired through src/fonts.ts", () => {
        expect(existsSync(SUBSET_FONT), "subset woff2 must exist").toBe(true);
        const bytes = statSync(SUBSET_FONT).size;
        expect(bytes).toBeGreaterThan(10_000);
        expect(bytes).toBeLessThan(200_000);

        // Verify WOFF2 signature ("wOF2").
        const header = readFileSync(SUBSET_FONT).subarray(0, 4).toString("ascii");
        expect(header).toBe("wOF2");

        const css = readFileSync(SUBSET_CSS, "utf8");
        expect(css).toContain('font-family: "Material Symbols Outlined"');
        expect(css).toContain('url("./material-symbols-outlined.woff2") format("woff2")');

        // CHROME-07: unlayered, this rule overrides Tailwind's text-[14px] and
        // every icon in the app renders at 24px whatever size it asks for.
        expect(css).toMatch(/@layer base \{\s*\.material-symbols-outlined \{/);

        const fontsTs = readFileSync(FONTS_TS, "utf8");
        expect(fontsTs).toContain("./assets/fonts/material-symbols.css");
        expect(fontsTs).not.toContain('"material-symbols/outlined.css"');
    });

    it("includes every Material Symbols icon referenced in src/ in the subset manifest", () => {
        const manifest = parseManifestIcons(readFileSync(SUBSET_SCRIPT, "utf8"));
        const manifestSet = new Set(manifest);
        expect(manifestSet.size, "manifest must not contain duplicate icons").toBe(manifest.length);

        const used = collectUsedIcons();
        expect(used.size).toBeGreaterThan(100);

        const missing: string[] = [];
        for (const [icon, files] of used.entries()) {
            if (!manifestSet.has(icon)) {
                missing.push(`${icon} (${files.join(", ")})`);
            }
        }
        expect(
            missing,
            "Add missing icon(s) to ICONS in scripts/subset-material-symbols.py and re-run it",
        ).toEqual([]);
    });
});
