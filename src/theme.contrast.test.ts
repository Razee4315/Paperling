import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Selected text in the editor is NOT recolored: CodeMirror's drawSelection
// paints --selection-bg as a layer BEHIND the content, so the text keeps its
// syntax color and --selection-text never applies there. That made the light and
// paper themes unreadable when selected (#146) — a near-black selection block
// under near-black text. The invariant below is what guarantees it can't
// regress: every theme's selection background must contrast with the theme's
// own text color, not just with the text color it *wishes* selected text had.

const css = readFileSync(resolve(__dirname, "index.css"), "utf-8");

/** Pull one theme's custom properties out of index.css by its selector. */
function themeVars(selector: string): Record<string, string> {
    // Blocks are flat (no nesting), so up to the first closing brace is the block.
    const start = css.indexOf(selector);
    if (start === -1) throw new Error(`theme block not found: ${selector}`);
    const block = css.slice(start, css.indexOf("}", start));
    const vars: Record<string, string> = {};
    for (const [, name, value] of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
        vars[name] = value.trim();
    }
    return vars;
}

function luminance(hex: string): number {
    const h = hex.replace("#", "");
    const channel = (i: number) => {
        const v = parseInt(h.slice(i * 2, i * 2 + 2), 16) / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

function contrast(a: string, b: string): number {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

const THEMES = [
    ['[data-theme="dark"]', "dark"],
    ['[data-theme="light"]', "light"],
    ['[data-theme="paper"]', "paper"],
    ['[data-theme="dracula"]', "dracula"],
    ['[data-theme="graphite"]', "graphite"],
    ['[data-theme="nord"]', "nord"],
    ['[data-theme="midnight"]', "midnight"],
] as const;

describe("theme selection contrast", () => {
    it.each(THEMES)("%s keeps unrecolored text readable on the selection", (selector) => {
        const vars = themeVars(selector);
        expect(vars["--selection-bg"]).toMatch(/^#[0-9a-f]{6}$/i);
        expect(contrast(vars["--selection-bg"], vars["--text-primary"])).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)("%s keeps the selection distinguishable from the editor background", (selector) => {
        const vars = themeVars(selector);
        // The other half of #146: a selection that vanishes into the page. 1.45
        // is where the four themes currently sit (dark, the strongest, is 1.9);
        // anything much below reads as "did my selection take?".
        expect(contrast(vars["--selection-bg"], vars["--bg-editor"])).toBeGreaterThanOrEqual(1.45);
    });

    it.each(THEMES)("%s recolors natively-selected text readably too", (selector) => {
        const vars = themeVars(selector);
        // The global ::selection rule (preview, inputs) DOES apply
        // --selection-text, so that pairing has to hold as well.
        expect(contrast(vars["--selection-bg"], vars["--selection-text"])).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)("%s keeps secondary and muted text at WCAG AA (>= 4.5) on primary and secondary surfaces", (selector) => {
        const vars = themeVars(selector);
        expect(contrast(vars["--text-secondary"], vars["--bg-primary"])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(vars["--text-secondary"], vars["--bg-secondary"])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(vars["--text-muted"], vars["--bg-primary"])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(vars["--text-muted"], vars["--bg-secondary"])).toBeGreaterThanOrEqual(4.5);
        // Shortcut hints and paths sit on the row under the mouse.
        expect(contrast(vars["--text-muted"], vars["--bg-hover"])).toBeGreaterThanOrEqual(4.5);
    });
});

describe("editor text contrast (THEME-07)", () => {
    it.each(THEMES)("%s keeps quoted text readable while editing", (selector) => {
        const vars = themeVars(selector);
        expect(contrast(vars["--syntax-quote"], vars["--bg-editor"] ?? vars["--bg-primary"])).toBeGreaterThanOrEqual(4.5);
    });
});

describe("reduced motion (MMV-12)", () => {
    it("starts no transition at all, or Mermaid measures labels mid-way", () => {
        const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
        expect(block.slice(0, block.indexOf("scroll-behavior"))).toMatch(/transition-duration: 0s !important/);
    });
});

describe("danger text and custom accents (THEME-08)", () => {
    const mix = (a: string, b: string, share: number) => "#" + [1, 3, 5].map((i) =>
        Math.round(parseInt(a.slice(i, i + 2), 16) * share + parseInt(b.slice(i, i + 2), 16) * (1 - share)).toString(16).padStart(2, "0")).join("");
    const accents = [...readFileSync(resolve(__dirname, "../index.html"), "utf-8").matchAll(/^\s+(?:blue|violet|magenta|green|amber|orange|cyan): "(#[0-9a-f]{6})"/gm)].map((m) => m[1]);

    it.each(THEMES)("%s: errors are readable on both surfaces", (selector) => {
        const vars = themeVars(selector);
        expect(contrast(vars["--danger"], vars["--bg-primary"])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(vars["--danger"], vars["--bg-secondary"])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(vars["--danger"], vars["--bg-hover"])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(vars["--syntax-code"], vars["--code-bg"])).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)("%s: every accent is readable as text and under text", (selector) => {
        const vars = themeVars(selector);
        expect(accents).toHaveLength(7);
        for (const accent of accents) {
            const ink = mix(accent, vars["--text-primary"], 0.34);
            expect(contrast(ink, vars["--bg-primary"]), accent).toBeGreaterThanOrEqual(4.5);
            expect(contrast(ink, vars["--bg-secondary"]), accent).toBeGreaterThanOrEqual(4.5);
            expect(contrast(accent, luminance(accent) > 0.18 ? "#0a0a0a" : "#ffffff"), accent).toBeGreaterThanOrEqual(4.5);
        }
    });
});
