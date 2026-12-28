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

// CSS color-mix(in srgb, …) and translucent fills composite before
// linearisation. Keep fractional channels through the contrast check.
type Colour = string | number[];

function rgb(colour: Colour): number[] {
    if (Array.isArray(colour)) return colour;
    if (!/^#[a-f\d]{6}$/i.test(colour)) throw new Error("Expected an sRGB hex colour: " + colour);
    return [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16));
}

function mix(a: Colour, b: Colour, share: number): number[] {
    const base = rgb(b);
    return rgb(a).map((channel, i) => channel * share + base[i] * (1 - share));
}

function luminance(colour: Colour): number {
    const [r, g, b] = rgb(colour).map((channel) => {
        const v = channel / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Colour, b: Colour): number {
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
        // A selection that disappears into the page makes it hard to tell
        // whether the next keystroke will replace text.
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

const editor = readFileSync(resolve(__dirname, "components/CodeEditor.tsx"), "utf-8");
const tokens = new Set([...editor.matchAll(/var\((--syntax-[\w-]+)\)/g)].map((m) => m[1]));

describe("syntax contrast (THEME-07 / THEME-09)", () => {
    const highlights = new Set([...css.matchAll(/\.hljs[\w-]*\s*\{[^}]*?color:\s*var\((--[\w-]+)\)/g)].map((m) => m[1]));

    it.each(THEMES)("%s keeps each editor token readable on ordinary, active and selected lines", (selector) => {
        const vars = themeVars(selector);
        expect(tokens.has("--syntax-quote")).toBe(true);
        expect(tokens.size).toBeGreaterThanOrEqual(8);
        for (const token of tokens) {
            for (const bg of ["--bg-editor", "--bg-hover", "--selection-bg"]) {
                expect(contrast(vars[token], vars[bg]), token + " on " + bg).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it.each(THEMES)("%s keeps inline code and highlighted fences readable", (selector) => {
        const vars = themeVars(selector);
        expect(highlights.has("--status-saved")).toBe(true);
        for (const token of ["--code-text", ...highlights]) {
            expect(contrast(vars[token], vars["--code-bg"]), token).toBeGreaterThanOrEqual(4.5);
        }
    });
});

describe("tinted preview and review surfaces (THEME-09)", () => {
    const callouts = new Set([...css.matchAll(/--callout:\s*(#[\da-f]{6});/gi)].map((m) => m[1]));
    const tint = css.match(/background: color-mix\(in srgb, var\(--callout\) (\d+)%, transparent\)/);

    it.each(THEMES)("%s keeps every callout title readable against its actual tint", (selector) => {
        const vars = themeVars(selector);
        expect(callouts.size).toBeGreaterThanOrEqual(9);
        expect(css).toContain("color-mix(in srgb, var(--text-primary) var(--callout-ink-mix), var(--callout))");
        const share = parseFloat(vars["--callout-ink-mix"]) / 100;
        for (const colour of callouts) {
            const fill = mix(colour, vars["--bg-primary"], Number(tint?.[1]) / 100);
            const ink = mix(vars["--text-primary"], colour, share);
            expect(contrast(ink, fill), colour).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each(THEMES)("%s keeps changed text readable even with nested insertion highlights", (selector, name) => {
        const vars = themeVars(selector);
        // The default rules are followed by a joint Light and Paper override.
        const index = name === "light" || name === "paper" ? 1 : 0;
        const fills = (pattern: RegExp) => [...css.matchAll(pattern)][index][1].split(",").map(Number);
        const add = fills(/--diff-add-bg:\s*rgba\(([\d., ]+)\)/g);
        const del = fills(/--diff-del-bg:\s*rgba\(([\d., ]+)\)/g);
        const line = mix(add.slice(0, 3), vars["--bg-editor"], add[3]);
        const span = mix(add.slice(0, 3), line, add[3]);
        for (const token of ["--text-primary", ...tokens]) {
            expect(contrast(vars[token], span), token).toBeGreaterThanOrEqual(4.5);
        }
        const deleted = mix(del.slice(0, 3), vars["--bg-editor"], del[3]);
        expect(css).toContain("--diff-del-text: color-mix(in srgb, var(--danger) 90%, var(--text-primary))");
        const ink = mix(vars["--danger"], vars["--text-primary"], 0.9);
        expect(contrast(ink, deleted)).toBeGreaterThanOrEqual(4.5);
    });
});

describe("reduced motion (MMV-12)", () => {
    it("starts no transition at all, or Mermaid measures labels mid-way", () => {
        const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
        expect(block.slice(0, block.indexOf("scroll-behavior"))).toMatch(/transition-duration: 0s !important/);
    });
});

describe("danger text and custom accents (THEME-08)", () => {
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
        const paperInk = themeVars('[data-theme="paper"] body')["--accent-ink"];
        const share = selector === '[data-theme="paper"]' ? Number(paperInk.match(/(\d+)%/)?.[1]) / 100 : 0.34;
        for (const accent of accents) {
            const ink = mix(accent, vars["--text-primary"], share);
            for (const bg of ["--bg-primary", "--bg-secondary", "--bg-titlebar", "--bg-hover"]) {
                expect(contrast(ink, vars[bg]), accent + " on " + bg).toBeGreaterThanOrEqual(4.5);
            }
            expect(contrast(ink, mix(accent, vars["--bg-primary"], 0.14)), accent).toBeGreaterThanOrEqual(4.5);
            expect(contrast(vars["--text-primary"], mix(accent, vars["--bg-primary"], 0.24)), accent).toBeGreaterThanOrEqual(4.5);
            expect(contrast(accent, luminance(accent) > 0.18 ? "#0a0a0a" : "#ffffff"), accent).toBeGreaterThanOrEqual(4.5);
        }
    });
});

describe("interaction feedback", () => {
    it.each(THEMES)("%s keeps controls, status dots, and scrollbar thumbs distinguishable", (selector) => {
        const vars = themeVars(selector);
        const accentInk = vars["--accent-ink"] ?? vars["--accent"];
        for (const bg of ["--bg-primary", "--bg-secondary", "--bg-titlebar", "--bg-hover"]) {
            expect(contrast(accentInk, vars[bg]), bg).toBeGreaterThanOrEqual(4.5);
            expect(contrast(vars["--text-muted"], vars[bg]), bg).toBeGreaterThanOrEqual(4.5);
            for (const dot of ["--status-saved", "--status-unsaved"]) {
                expect(contrast(vars[dot], vars[bg]), dot + " on " + bg).toBeGreaterThanOrEqual(3);
            }
        }
        expect(contrast(vars["--accent"], vars["--accent-text"])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(vars["--status-saved"], vars["--bg-primary"])).toBeGreaterThanOrEqual(4.5);
        for (const thumb of ["--scrollbar-thumb", "--scrollbar-hover"]) {
            expect(contrast(vars[thumb], vars["--scrollbar-track"]), thumb).toBeGreaterThanOrEqual(3);
        }
    });

    it("shows current find matches without relying on colour alone", () => {
        const vars = themeVars(":root {");
        for (const bg of ["--find-bg", "--find-active-bg"]) {
            expect(contrast(vars["--find-ink"], vars[bg]), bg).toBeGreaterThanOrEqual(4.5);
        }
        expect(css).toMatch(/::highlight\(paperling-find-active\)[^{]*\{[^}]*text-decoration: underline/);
        expect(css).toMatch(/\.cm-find-match-active[^{]*\{[^}]*text-decoration: underline/);
    });

    it("keeps links discoverable, disclosure focus visible and tab close touch-sized", () => {
        expect(css).toMatch(/\.markdown-body a\[href\]\s*\{[^}]*text-decoration: underline/);
        expect(css).toMatch(/summary:focus-visible[^{]*\{[^}]*outline: 2px solid/);
        expect(css).toMatch(/\.tab-strip \[data-tab-close\]\s*\{[^}]*width: 44px;[^}]*height: 44px;/);
        expect(css).toMatch(/\.frontmatter-switch\[aria-checked="true"\] > span\s*\{[^}]*var\(--accent-text\)/);
    });

    it("keeps Reader controls legible and focus visible inside the scrolling toolbar", () => {
        expect(css).toMatch(/\.reader-edit-toolbar [^{]+:focus-visible\s*\{[^}]*outline-offset: -3px/);
        expect(css).toMatch(/\.reader-edit-toolbar [^{]+:disabled\s*\{[^}]*opacity: 1;[^}]*color: var\(--text-muted\)/);
    });

    it("reserves landscape safe areas in both the shell and its fixed sheets", () => {
        expect(css).toMatch(/html\.mobile \.app-shell,\s*html\.mobile \[data-panel\]\s*\{[^}]*padding-left: var\(--safe-area-left\);[^}]*padding-right: var\(--safe-area-right\);/);
    });

    it("wraps unbroken prose without crushing tables or preformatted text", () => {
        expect(css).toMatch(/\.markdown-body\s*\{[^}]*overflow-wrap: anywhere/);
        expect(css).toMatch(/\.markdown-body :is\(pre, table,[^{]*\{[^}]*overflow-wrap: normal/);
    });
});
