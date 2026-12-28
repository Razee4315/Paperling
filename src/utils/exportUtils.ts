import { Theme, FontFamily, FontSize } from '../context/ThemeContext';
import { save } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import { checkExportTarget, prepareSaveTarget } from './fileIO';
import { ReadyMadeError } from './fileErrors';
import { getRemoteImages } from './persistence';
import { getFontName, getFontStack } from './fontFamily';
import { t, formatDate, getLocale } from "../i18n";

// All export writes go through the validated Rust command `write_export_file`
// (dialog-chosen path, atomic write) instead of the fs plugin, so the webview
// carries no filesystem permission at all. Issue #91, item 1.
async function writeExportFile(path: string, data: Uint8Array, expectedRevision?: string): Promise<void> {
    checkExportTarget(path);
    await invoke('write_export_file', { path, data: Array.from(data), expectedRevision });
}

// Theme color definitions for export
const themeColors: Record<Theme, Record<string, string>> = {
    dark: {
        bgPrimary: '#0a0a0a',
        bgSecondary: '#141414',
        textPrimary: '#ffffff',
        textSecondary: '#737373',
        border: '#262626',
        codeBg: '#141414',
        codeText: '#a3a3a3',
        blockquoteBg: 'rgba(20, 20, 20, 0.8)',
        accent: '#ffffff',
        syntaxH1: '#ffffff',
        syntaxH2: '#e5e5e5',
        syntaxH3: '#d4d4d4',
        syntaxLink: '#a3a3a3',
        syntaxBold: '#ffffff',
        markBg: 'rgba(255, 196, 0, 0.35)',
    },
    light: {
        bgPrimary: '#ffffff',
        bgSecondary: '#fafafa',
        textPrimary: '#171717',
        textSecondary: '#525252',
        border: '#e5e5e5',
        codeBg: '#f5f5f5',
        codeText: '#dc2626',
        blockquoteBg: 'rgba(250, 250, 250, 0.8)',
        accent: '#171717',
        syntaxH1: '#171717',
        syntaxH2: '#262626',
        syntaxH3: '#404040',
        syntaxLink: '#2563eb',
        syntaxBold: '#171717',
        markBg: '#ffe28a',
    },
    paper: {
        bgPrimary: '#f5f0e6',
        bgSecondary: '#ebe5d8',
        textPrimary: '#3d3d3d',
        textSecondary: '#6b6352',
        border: '#d4cfc2',
        codeBg: '#ebe5d8',
        codeText: '#8b5a2b',
        blockquoteBg: 'rgba(235, 229, 216, 0.6)',
        accent: '#5c4033',
        syntaxH1: '#3d3029',
        syntaxH2: '#5c4033',
        syntaxH3: '#6b5344',
        syntaxLink: '#2d5a7b',
        syntaxBold: '#5c4033',
        markBg: '#efd489',
    },
    dracula: {
        bgPrimary: '#282a36',
        bgSecondary: '#343746',
        textPrimary: '#f8f8f2',
        textSecondary: '#d6d6d6',
        border: '#44475a',
        codeBg: '#21222c',
        codeText: '#f8f8f2',
        blockquoteBg: 'rgba(68, 71, 90, 0.35)',
        accent: '#bd93f9',
        syntaxH1: '#ff79c6',
        syntaxH2: '#ff79c6',
        syntaxH3: '#bd93f9',
        syntaxLink: '#8be9fd',
        syntaxBold: '#f8f8f2',
        markBg: 'rgba(255, 184, 108, 0.35)',
    },
    graphite: {
        bgPrimary: '#1c1917',
        bgSecondary: '#262220',
        textPrimary: '#e7e5e4',
        textSecondary: '#a8a29e',
        border: '#38332e',
        codeBg: '#262220',
        codeText: '#a8a29e',
        blockquoteBg: 'rgba(38, 34, 32, 0.8)',
        accent: '#e7e5e4',
        syntaxH1: '#ffffff',
        syntaxH2: '#e7e5e4',
        syntaxH3: '#d6d3d1',
        syntaxLink: '#b8b0a8',
        syntaxBold: '#ffffff',
        markBg: 'rgba(245, 158, 11, 0.35)',
    },
    nord: {
        bgPrimary: '#2e3440',
        bgSecondary: '#3b4252',
        textPrimary: '#eceff4',
        textSecondary: '#b9c2d0',
        border: '#434c5e',
        codeBg: '#3b4252',
        codeText: '#d8dee9',
        blockquoteBg: 'rgba(59, 66, 82, 0.8)',
        accent: '#88c0d0',
        syntaxH1: '#eceff4',
        syntaxH2: '#e5e9f0',
        syntaxH3: '#d8dee9',
        syntaxLink: '#88c0d0',
        syntaxBold: '#eceff4',
        markBg: 'rgba(235, 203, 139, 0.35)',
    },
    midnight: {
        bgPrimary: '#0f172a',
        bgSecondary: '#1e293b',
        textPrimary: '#e2e8f0',
        textSecondary: '#94a3b8',
        border: '#334155',
        codeBg: '#1e293b',
        codeText: '#94a3b8',
        blockquoteBg: 'rgba(30, 41, 59, 0.8)',
        accent: '#38bdf8',
        syntaxH1: '#f1f5f9',
        syntaxH2: '#e2e8f0',
        syntaxH3: '#cbd5e1',
        syntaxLink: '#7dd3fc',
        syntaxBold: '#f1f5f9',
        markBg: 'rgba(251, 191, 36, 0.35)',
    },
};

// Font size definitions
const fontSizes: Record<FontSize, { base: string; h1: string; h2: string; h3: string; lineHeight: string }> = {
    small: { base: '14px', h1: '1.875em', h2: '1.5em', h3: '1.125em', lineHeight: '1.6' },
    medium: { base: '16px', h1: '2.25em', h2: '1.75em', h3: '1.25em', lineHeight: '1.7' },
    large: { base: '18px', h1: '2.5em', h2: '2em', h3: '1.375em', lineHeight: '1.8' },
    xlarge: { base: '20px', h1: '2.5em', h2: '2em', h3: '1.375em', lineHeight: '1.8' },
};

// Generate CSS for export
function generateExportCSS(theme: Theme, font: FontFamily, fontSize: FontSize, customFont = ''): string {
    const colors = themeColors[theme];
    const fontFamily = getFontStack(font, customFont);
    const sizes = fontSizes[fontSize];

    // No Google Fonts @import here — exporting must succeed offline, and the
    // resulting HTML must render reasonably on machines that can't reach the
    // CDN. The font-family declarations below use the same display names as
    // the editor (Inter, Merriweather, Lora, Source Serif 4, Fira Sans,
    // JetBrains Mono); the recipient sees those if installed locally,
    // otherwise the cascade falls back to a safe system font in the same
    // genre (sans-serif, serif, or monospace).
    return `
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }

        body {
            font-family: ${fontFamily};
            font-size: ${sizes.base};
            line-height: ${sizes.lineHeight};
            background-color: ${colors.bgPrimary};
            color: ${colors.textPrimary};
            -webkit-font-smoothing: antialiased;
            -moz-osx-font-smoothing: grayscale;
            padding: 3rem;
            max-width: 800px;
            margin: 0 auto;
        }

        @page {
            margin: 18mm 16mm;
        }

        article { overflow-wrap: anywhere; }
        .table-scroll { overflow-x: auto; }
        @media screen and (max-width: 600px) {
            body { padding: 1rem; }
        }

        h1 {
            font-size: ${sizes.h1};
            font-weight: 800;
            padding-bottom: 0.3em;
            border-bottom: 1px solid ${colors.border};
            color: ${colors.syntaxH1};
            margin-bottom: 1rem;
            margin-top: 0;
        }

        h2 {
            font-size: ${sizes.h2};
            font-weight: 700;
            padding-bottom: 0.3em;
            border-bottom: 1px solid ${colors.border};
            color: ${colors.syntaxH2};
            margin-top: 2rem;
            margin-bottom: 1rem;
        }

        h3 {
            font-size: ${sizes.h3};
            font-weight: 600;
            color: ${colors.syntaxH3};
            margin-top: 1.5rem;
            margin-bottom: 0.5rem;
        }

        h4, h5, h6 {
            font-weight: 600;
            color: ${colors.syntaxH3};
            margin-top: 1.25rem;
            margin-bottom: 0.5rem;
        }

        p {
            margin-bottom: 1rem;
        }

        a {
            color: ${colors.syntaxLink};
            text-decoration: none;
        }

        a:hover {
            text-decoration: underline;
        }

        strong {
            font-weight: 600;
            color: ${colors.syntaxBold};
        }

        /* ==highlight== (remark-flexible-markers) — mirrors the preview's
           .markdown-body mark rule; amber-ish per theme, text stays the
           theme's primary color for legibility. */
        mark {
            background: ${colors.markBg};
            color: ${colors.textPrimary};
            padding: 0.05em 0.15em;
            border-radius: 0.2em;
        }

        /* Definition lists (remark-definition-list) — mirrors the preview. */
        dl {
            margin: 0 0 1rem;
        }

        dt {
            font-weight: 600;
            color: ${colors.syntaxBold};
            margin-top: 0.5rem;
        }

        dd {
            margin: 0 0 0.25rem;
            margin-inline-start: 1.5rem;
        }

        em {
            font-style: italic;
        }

        code {
            font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
            background: ${colors.codeBg};
            border: 1px solid ${colors.border};
            border-radius: 0.25rem;
            padding: 0.1em 0.3em;
            font-size: 0.875em;
            color: ${colors.codeText};
        }

        /* Code stays left-to-right inside RTL text (BIDI-03). */
        pre, code, kbd {
            direction: ltr;
            unicode-bidi: isolate;
        }

        pre {
            text-align: left;
            background: ${colors.codeBg};
            border: 1px solid ${colors.border};
            border-radius: 0.375rem;
            padding: 1rem;
            overflow-x: auto;
            margin: 1rem 0;
        }

        pre code {
            background: none;
            border: none;
            padding: 0;
            color: ${colors.textPrimary};
            font-size: 0.9em;
        }

        ul, ol {
            padding-inline-start: 1.5rem;
            margin-bottom: 1rem;
        }

        li {
            margin-bottom: 0.25rem;
        }

        /* GFM task items: the checkbox takes the bullet's place, so a list
           mixing tasks and plain items keeps its bullets (PREV-01). */
        li.task-list-item {
            list-style-type: none;
        }

        li.task-list-item > input[type="checkbox"] {
            margin-block: 0 0.2em;
            margin-inline: -1.4em 0.45em;
            vertical-align: middle;
        }

        li > ul, li > ol {
            margin-top: 0.25rem;
            margin-bottom: 0;
        }

        blockquote {
            border-inline-start: 4px solid ${colors.accent};
            background: ${colors.blockquoteBg};
            padding: 0.5rem 1rem;
            margin: 1rem 0;
            font-style: italic;
            color: ${colors.textSecondary};
            border-start-end-radius: 0.25rem;
            border-end-end-radius: 0.25rem;
        }

        blockquote p:last-child {
            margin-bottom: 0;
        }

        /* Callouts + #tags (SYNTAX-02) — icon-free for portability. */
        .callout {
            --callout: #4a8fe7;
            border-inline-start: 4px solid var(--callout);
            background: color-mix(in srgb, var(--callout) 10%, transparent);
            border-start-end-radius: 0.375rem;
            border-end-end-radius: 0.375rem;
            padding: 0.6rem 1rem;
            margin: 1rem 0;
        }
        [data-callout="note"], [data-callout="info"], [data-callout="todo"] { --callout: #4a8fe7; }
        [data-callout="abstract"], [data-callout="summary"], [data-callout="tldr"] { --callout: #2ab3c4; }
        [data-callout="tip"], [data-callout="hint"], [data-callout="important"] { --callout: #1fb89a; }
        [data-callout="success"], [data-callout="check"], [data-callout="done"] { --callout: #3fb950; }
        [data-callout="question"], [data-callout="help"], [data-callout="faq"] { --callout: #d99a1e; }
        [data-callout="warning"], [data-callout="caution"], [data-callout="attention"] { --callout: #e8792b; }
        [data-callout="failure"], [data-callout="fail"], [data-callout="missing"], [data-callout="danger"], [data-callout="error"], [data-callout="bug"] { --callout: #e5534b; }
        [data-callout="example"] { --callout: #9b72e8; }
        [data-callout="quote"], [data-callout="cite"] { --callout: #8b949e; }
        .callout-title { font-weight: 600; color: var(--callout); }
        summary.callout-title { cursor: pointer; }
        .callout-content { margin-top: 0.35rem; }
        .callout-content > :last-child { margin-bottom: 0; }
        .md-tag {
            padding: 0 0.45em;
            border-radius: 999px;
            background: color-mix(in srgb, ${colors.accent} 14%, transparent);
            color: ${colors.accent};
            font-size: 0.9em;
        }

        hr {
            border: none;
            border-top: 1px solid ${colors.border};
            margin: 2rem 0;
        }

        table {
            width: 100%;
            border-collapse: collapse;
            margin: 1rem 0;
        }

        th, td {
            border: 1px solid ${colors.border};
            padding: 0.5rem 0.75rem;
            text-align: start;
        }

        th {
            background: ${colors.bgSecondary};
            font-weight: 600;
        }

        img {
            max-width: 100%;
            height: auto;
            border-radius: 0.375rem;
            margin: 1rem 0;
        }

        /* Exports capture the preview DOM, so rendered mermaid SVGs arrive
           with mermaid's inline natural-size max-width; mirror the preview's
           column scaling (see index.css .mermaid-rendered). The container's
           Tailwind classes don't exist in exports, hence the margin here. */
        .mermaid-rendered {
            margin: 1rem 0;
        }
        .mermaid-rendered > svg,
        .mermaid-sizer > svg {
            width: 100%;
            height: auto;
            max-width: none !important;
        }
        /* The viewer's sizer pins the diagram to its fit/zoom width (see
           MermaidBlock). Cap it to the export column so zoomed-in diagrams
           don't overflow the page. MMV-01. */
        .mermaid-sizer {
            max-width: 100%;
            margin: 0 auto;
        }

        /* Task lists */
        input[type="checkbox"] {
            margin-inline-end: 0.5rem;
            transform: scale(1.1);
        }

        /* Syntax highlighting */
        .hljs-keyword { color: ${colors.syntaxH2}; }
        .hljs-string { color: ${colors.syntaxBold}; }
        .hljs-number { color: ${colors.syntaxH1}; }
        .hljs-function { color: #22c55e; }
        .hljs-comment { color: ${colors.textSecondary}; font-style: italic; }
        .hljs-title { color: #22c55e; }
        .hljs-params { color: ${colors.textSecondary}; }
        .hljs-built_in { color: ${colors.syntaxLink}; }
        .hljs-attr { color: #22c55e; }
        .hljs-literal { color: ${colors.syntaxH1}; }

        /* Footer */
        .export-footer {
            margin-top: 3rem;
            padding-top: 1rem;
            border-top: 1px solid ${colors.border};
            text-align: center;
            font-size: 0.75rem;
            color: ${colors.textSecondary};
        }

        /* Last in the cascade, including rules with more specific selectors
           than the bare element names, so dark-theme exports print on white. */
        @media print {
            html, body {
                background: #ffffff;
            }
            body {
                padding: 0;
                max-width: none;
                color: #171717;
            }
            h1, h2, h3, h4, h5, h6, strong, b {
                color: #111111;
            }
            a {
                color: #0969da;
            }
            pre, code {
                background: #f6f8fa;
                color: #171717;
                border-color: #d0d7de;
            }
            th {
                background: #f3f4f6;
                color: #111111;
            }
            blockquote {
                color: #374151;
                border-left-color: #d1d5db;
                background: #f9fafb;
            }
            /* Browsers drop background fills when printing unless asked; keep
               code blocks, table headers and blockquote tints visible. */
            pre, code, th, blockquote, .hljs, mark {
                -webkit-print-color-adjust: exact;
                print-color-adjust: exact;
            }
            /* Keep atomic blocks and their headings from splitting awkwardly. */
            pre, blockquote, table, img, tr, .mermaid-rendered {
                page-break-inside: avoid;
                break-inside: avoid;
            }
            h1, h2, h3, h4, h5, h6 {
                page-break-after: avoid;
                break-after: avoid;
            }
            pre, pre code { white-space: pre-wrap; overflow-wrap: anywhere; }
            pre code, pre code *, .hljs, .hljs *, .export-footer, dt, .md-tag, .callout, .callout-title {
                color: #171717;
                background: transparent;
            }
            .table-scroll { overflow: visible; }
            tr, td, th { border-color: #d0d7de; }
            img, .mermaid-rendered { max-height: 240mm; object-fit: contain; }
        }
    `;
}

/**
 * Clean the live preview's innerHTML for export (EXPORT-01):
 *  - strips UI chrome that leaked in from interactive renderers: code-block
 *    "Copy" buttons and heading anchor buttons (whose Material Symbols
 *    ligatures render as literal words like "link" without the icon font);
 *  - inlines blob: image URLs as data: URIs — blob URLs are session-bound, so
 *    exported files referencing them show broken images;
 *  - unwraps internal wikilinks, preserving their visible children.
 */
export interface PrepareExportOptions {
    /** Re-render Mermaid diagrams in the light palette for white-paper PDF/print exports. */
    lightDiagrams?: boolean;
    /** Optional diagram renderer override (primarily for tests). */
    renderMermaid?: (code: string) => Promise<string>;
    /** Fold DOCX-specific KaTeX/checkbox flattening into the same inert parsing pass. */
    forDocx?: boolean;
}

const BLOB_INLINE_CONCURRENCY = 6;

function applyDocxTransforms(doc: Document, root: HTMLElement): void {
    root.querySelectorAll(".katex").forEach((katexEl) => {
        const tex = katexEl.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim()
            || katexEl.querySelector(".katex-mathml")?.textContent?.trim()
            || katexEl.textContent?.trim()
            || "";
        const code = doc.createElement("code");
        code.textContent = tex;
        katexEl.replaceWith(code);
    });

    root.querySelectorAll('input[type="checkbox"]').forEach((box) => {
        const marker = doc.createTextNode(box.hasAttribute("checked") ? "☑ " : "☐ ");
        box.replaceWith(marker);
    });
}

/** Cache resources, never a previous document's selection of faces. */
let katexCssCache: string | null = null;
const katexFontCache = new Map<string, string>();
const KATEX_FONT_URLS = import.meta.glob<string>("/node_modules/katex/dist/fonts/*.woff2", { query: "?url", import: "default" });

/** The KaTeX font families that `html` is styled with, read off the stylesheet. */
export function usedKatexFamilies(css: string, html: string): Set<string> {
    const classes = new Set(Array.from(html.matchAll(/\bclass=(?:"([^"]*)"|'([^']*)')/gi))
        .flatMap((m) => (m[1] ?? m[2]).split(/\s+/)));
    const used = new Set<string>();
    for (const [, selectors, rules] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const families = rules.match(/KaTeX_\w+/g);
        if (!families || selectors.trim().startsWith("@")) continue;
        const applies = selectors.split(",").some((selector) =>
            (selector.match(/\.[\w-]+/g) ?? []).every((name) => classes.has(name.slice(1))));
        if (applies) families.forEach((family) => used.add(family));
    }
    return used;
}

/**
 * KaTeX's stylesheet with the fonts inside. Its own `url(fonts/...)` points at
 * files that don't exist next to an exported page, and KaTeX tells \u211d from R
 * by font alone, so math in exports changed its meaning. EXPORT-07.
 */
const FACE = /@font-face\s*\{[^{}]*\}/gi;

function katexAssets(css: string, html: string) {
    const used = usedKatexFamilies(css, html);
    const faces: { face: string; file: string }[] = [];
    const found = new Set<string>();
    for (const face of css.match(FACE) ?? []) {
        const family = /font-family:\s*["']?(KaTeX_\w+)/.exec(face)?.[1];
        if (!family || !used.has(family)) continue;
        const file = /url\(\s*["']?(?:\.\/)?fonts\/(KaTeX_[\w-]+\.woff2)["']?\s*\)/i.exec(face)?.[1];
        if (!file || !/\bsrc\s*:/i.test(face)) throw incompleteExport();
        found.add(family);
        faces.push({ face, file });
    }
    if (found.size !== used.size) throw incompleteExport();
    return faces;
}

/** Include only faces used by this export. Do not fall back to glyphs
 * with a different meaning if even one local font failed to load. */
export function embedKatexFonts(css: string, html: string, fonts: ReadonlyMap<string, string>): string {
    const embedded = katexAssets(css, html).map(({ face, file }) => {
        const data = fonts.get(file);
        if (!data?.startsWith("data:")) throw incompleteExport();
        return face.replace(/\bsrc\s*:[^;}]+/i, () => `src:url(${data}) format("woff2")`);
    });
    return embedded.join("") + css.replace(FACE, "");
}

// EXPORT-16: a stalled local resource used to leave Export busy forever.
// Bound the asset read only. A native picker may stay open indefinitely and
// must never outlive a timed-out handler that can still write the file.
async function readAsset<T>(load: (signal: AbortSignal) => Promise<T>, controller = new AbortController()): Promise<T> {
    const { signal } = controller;
    if (signal.aborted) throw incompleteExport();
    // EXPORT-19. A group of local pictures shares cancellation, but each
    // read keeps its own deadline. Release the timer even if a stalled
    // response ignores the abort signal.
    const timer = setTimeout(() => controller.abort(), 15_000);
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(incompleteExport());
        signal.addEventListener("abort", cancel, { once: true });
    });
    try {
        return await Promise.race([load(signal), cancelled]);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
    }
}

async function loadKatexCss(html: string): Promise<void> {
    const css = (await readAsset(() => import("katex/dist/katex.min.css?raw"))).default;
    // Copy-as-text also uses prepareExportHtml. Missing fonts are fatal
    // only for an actual styled document, checked at generateHTML time.
    await Promise.all(katexAssets(css, html).map(async ({ file }) => {
        if (katexFontCache.has(file)) return;
        const data = await readAsset((signal) => loadKatexFont(file, signal)).catch(() => null);
        if (data) katexFontCache.set(file, data);
    }));
    katexCssCache = css;
}

async function loadKatexFont(file: string, signal: AbortSignal): Promise<string | null> {
    const url = await KATEX_FONT_URLS[`/node_modules/katex/dist/fonts/${file}`]?.();
    if (!url) return null;
    // The build puts the smallest font into the program as a data address, which
    // our own content policy doesn't let us fetch. It is what we need already.
    if (url.startsWith("data:")) return url;
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    return blobToDataUrl(await response.blob(), signal);
}

function blobToDataUrl(blob: Blob, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(incompleteExport());
        const reader = new FileReader();
        const stop = () => reader.abort();
        reader.onabort = () => reject(incompleteExport());
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.onloadend = () => signal.removeEventListener("abort", stop);
        signal.addEventListener("abort", stop, { once: true });
        reader.readAsDataURL(blob);
    });
}

function incompleteExport(): ReadyMadeError {
    return new ReadyMadeError(t("toast.exportIncomplete"));
}

// EXPORT-15. A queued diagram, save dialog or print frame can outlive the
// permission in force when the preview was captured. Never publish a stale
// drawing or start a conversion with different permissions.
function watchImagePermission(html: string, allowed: boolean) {
    const relevant = /<(?:img|image|svg)\b|data-mermaid-source=/i.test(html);
    return () => {
        if (relevant && getRemoteImages() !== allowed) throw incompleteExport();
    };
}

export async function prepareExportHtml(rawHtml: string, opts: PrepareExportOptions = {}): Promise<string> {
    const { html, checkPermission } = await prepareExport(rawHtml, opts);
    checkPermission();
    return html;
}

async function prepareExport(rawHtml: string, opts: PrepareExportOptions = {}, inlineImages?: Set<string>) {
    const allowed = getRemoteImages();
    const checkPermission = watchImagePermission(rawHtml, allowed);
    // Parse in the inert template document. No live <img> or <picture>
    // should make a request just because we're inspecting a captured note.
    const doc = document.createElement("template").content.ownerDocument;
    const root = doc.createElement("div");
    root.innerHTML = rawHtml;
    if (root.querySelector('[data-pending], [data-export-error="local-image"]')) throw incompleteExport();

    root.querySelectorAll("button, [data-copy-exclude]").forEach((b) => b.remove());
    root.querySelectorAll(".material-symbols-outlined").forEach((s) => s.remove());
    // An export started while a paragraph is being edited in Reader carried the
    // editor along: that paragraph could be typed into in the exported page.
    root.querySelectorAll("[contenteditable]").forEach((el) => {
        ["contenteditable", "role", "tabindex", "aria-label", "aria-multiline", "spellcheck"].forEach((name) => el.removeAttribute(name));
    });
    root.querySelectorAll("[data-md-src], [data-placeholder], [data-reader-block], [data-line-offset], [data-tag], [tabindex]").forEach((el) => {
        ["data-md-src", "data-placeholder", "data-reader-block", "data-line-offset", "data-tag", "tabindex"].forEach((name) => el.removeAttribute(name));
    });
    root.querySelectorAll('img[role="button"], .md-tag[role="button"]').forEach((el) => {
        ["role", "aria-label", "aria-haspopup"].forEach((name) => el.removeAttribute(name));
    });
    root.querySelectorAll('input[type="checkbox"]').forEach((box) => box.setAttribute("disabled", ""));
    // Keep the drawing without the zoom transform, keyboard instructions
    // and scroll position of its interactive viewport.
    root.querySelectorAll("[data-diagram-view]").forEach((view) => {
        const drawing = view.querySelector(".mermaid-rendered");
        if (drawing) view.replaceWith(drawing);
    });

    if (opts.lightDiagrams) {
        const diagrams = Array.from(root.querySelectorAll<HTMLElement>(".mermaid-rendered[data-mermaid-source]"));
        if (diagrams.length > 0) {
            try {
                const render = opts.renderMermaid ?? (await import("../components/MermaidBlock")).renderLightMermaidSvg;
                for (const diagram of diagrams) {
                    checkPermission();
                    const source = diagram.getAttribute("data-mermaid-source");
                    if (!source?.trim()) throw incompleteExport();
                    const svg = await render(source);
                    checkPermission();
                    diagram.innerHTML = svg;
                    if (diagram.childElementCount !== 1 || diagram.firstElementChild?.localName !== "svg") {
                        throw incompleteExport();
                    }
                }
            } catch {
                // The screen SVG can contain HTML labels, a dark palette or
                // images captured before an opt-out. Never silently reuse it.
                throw incompleteExport();
            }
        }
    }

    // The hidden print view can't rely on lazy loading, or on a browser
    // choosing the same source we checked. Keep only the actual fallback.
    root.querySelectorAll("picture source").forEach((source) => source.remove());
    root.querySelectorAll("[srcset]").forEach((el) => el.removeAttribute("srcset"));
    for (const image of root.querySelectorAll("img, image")) {
        image.removeAttribute("loading");
        const src = imageSource(image);
        // With auto-loading off, a user can still opt into a single picture.
        // Distinguish it from a stale capture made before the setting changed.
        const approved = image.localName === "img" && image.hasAttribute("data-remote-approved") && !image.closest("svg");
        if (!allowed && /^(?:https?:)?\/\//i.test(src) && !approved) {
            throw incompleteExport();
        }
        image.removeAttribute("data-remote-approved");
    }

    // EXPORT-17. Omit the internal target and title, keeping the sanitized
    // children. Flattening the label to text dropped nested images before
    // inlining and skipped their validation entirely.
    root.querySelectorAll("a[data-wikilink], a[href^='wikilink:']").forEach((a) => {
        a.replaceWith(...a.childNodes);
    });

    // Preview-only plumbing: source-line anchors for scroll sync and any
    // stray react-markdown `node` attribute. Classes stay — KaTeX and
    // highlight.js styling depends on them.
    root.querySelectorAll("[data-source-line], [data-source-end-line], [data-mermaid-source], [node], [data-relative-md], [data-heading-id]").forEach((el) => {
        el.removeAttribute("data-source-line");
        el.removeAttribute("data-source-end-line");
        el.removeAttribute("data-mermaid-source");
        el.removeAttribute("node");
        el.removeAttribute("data-relative-md");
        el.removeAttribute("data-heading-id");
    });
    // The preview renders block by block inside display:contents wrappers
    // (PERF-02); unwrap them so exported HTML is plain markdown output.
    root.querySelectorAll(".md-block, .md-whole").forEach((wrapper) => wrapper.replaceWith(...Array.from(wrapper.childNodes)));

    if (opts.forDocx) {
        applyDocxTransforms(doc, root);
    }

    // EXPORT-18. One local URL can occur throughout the same document.
    // Group its elements for this capture only. A later export must read
    // the source again in case its URL has since been revoked.
    const imagesByBlob = new Map<string, Attr[]>();
    for (const image of root.querySelectorAll("img, image")) {
        const src = imageSource(image);
        const legacy = image.localName === "image" ? image.getAttributeNode("xlink:href") : null;
        if (!/^blob:/i.test(src)) {
            // SVG href wins over xlink:href. Never read a shadowed blob or
            // let a legacy renderer load an unapproved alternative.
            const alternate = legacy?.value.trim() ?? "";
            if (legacy && image.hasAttribute("href") &&
                (/^blob:/i.test(alternate) || (!allowed && !/^(?:#|data:image\/)/i.test(alternate)))) {
                if (/^data:image\//i.test(src)) legacy.value = src;
                else image.removeAttributeNode(legacy);
            }
            continue;
        }
        // Only the scheme is case-insensitive. Updating the existing Attr
        // nodes preserves the namespace and any SVG 1.1 fallback.
        const key = "blob:" + src.slice(5);
        const refs: Attr[] = imagesByBlob.get(key) ?? [];
        const primary = image.getAttributeNode(image.localName === "img" ? "src" : "href");
        if (primary) refs.push(primary);
        if (legacy) refs.push(legacy);
        imagesByBlob.set(key, refs);
    }
    const pixels = inlineImages ?? new Set<string>();
    if (imagesByBlob.size) {
        const controller = new AbortController();
        const groups = imagesByBlob.entries();
        const workers = Array.from({ length: Math.min(BLOB_INLINE_CONCURRENCY, imagesByBlob.size) }, async () => {
            for (const [src, refs] of groups) {
                if (controller.signal.aborted) return;
                try {
                    const data = await readAsset(async (signal) => {
                        const response = await fetch(src, { signal });
                        if (!response.ok || signal.aborted) throw incompleteExport();
                        return blobToDataUrl(await response.blob(), signal);
                    }, controller);
                    if (controller.signal.aborted) return;
                    if (!/^data:image\//i.test(data)) throw incompleteExport();
                    for (const ref of refs) ref.value = data;
                } catch {
                    // No further reads or file conversions after the first
                    // failure. A session-bound URL cannot survive export.
                    controller.abort();
                    throw incompleteExport();
                }
            }
        });
        await Promise.all(workers);
    }

    // EXPORT-17. A hidden Reader may never decode its lazy images. Check
    // the bytes in the finished document once per unique embedded source,
    // whether they came from a local file, the note or a diagram. Native
    // PDF runs this same check after its cancellable save dialog.
    for (const image of root.querySelectorAll("img, image")) {
        const src = imageSource(image);
        if (/^data:image\//i.test(src)) pixels.add(src);
    }
    if (!inlineImages && pixels.size) await validateInlineImages(pixels);
    if (!opts.forDocx && root.querySelector(".katex")) await loadKatexCss(root.innerHTML);

    checkPermission();
    return { html: root.innerHTML, checkPermission };
}

// Escape HTML entities to prevent XSS in generated HTML
function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** An exported page only shows things: no scripts, and pictures only from the web
 *  or the page itself. It is opened from disk, also by the PDF export, where a
 *  hostile note could otherwise point an image at a local file or at a network
 *  share that collects the user's sign-in. SEC-07. */
const EXPORT_CSP = "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";

// Generate standalone HTML document. KaTeX CSS is loaded lazily on demand by
// `loadKatexCss()` (triggered in `prepareExportHtml` / `exportToHTML` /
// `exportToPDF` when the HTML contains `katex`) so the ~26 KB stylesheet stays
// out of the exportUtils chunk when exporting non-math notes (EXPORT-01).
export function generateHTML(
    htmlContent: string,
    title: string,
    theme: Theme,
    font: FontFamily,
    fontSize: FontSize,
    includeFooter: boolean = true,
    customFont: string = '',
    katexCssOverride?: string
): string {
    const css = generateExportCSS(theme, font, fontSize, customFont);
    const safeTitle = escapeHtml(title);
    const date = formatDate(new Date());

    const footer = includeFooter
        ? `<footer class="export-footer">${escapeHtml(t("exportMenu.footer", { date }))}</footer>`
        : '';

    const katexCss = htmlContent.includes('katex')
        ? katexCssOverride ?? (katexCssCache ? embedKatexFonts(katexCssCache, htmlContent, katexFontCache) : '')
        : '';

    return `<!DOCTYPE html>
<html lang="${getLocale()}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="${EXPORT_CSP}">
    <meta name="referrer" content="no-referrer">
    <meta name="generator" content="Paperling">
    <meta name="date" content="${new Date().toISOString()}">
    <title>${safeTitle}</title>
    <style>${css}</style>
    ${katexCss ? `<style>${katexCss}</style>` : ''}
</head>
<body>
    <article>
        ${htmlContent}
    </article>
    ${footer}
</body>
</html>`;
}

// Export to HTML file. Resolves `true` when a file was actually written, and
// `false` when the user cancelled the save dialog — so the caller can skip the
// "Exported" confirmation toast on cancel.
export async function exportToHTML(
    htmlContent: string,
    fileName: string,
    theme: Theme,
    font: FontFamily,
    fontSize: FontSize,
    customFont: string = ''
): Promise<boolean> {
    const title = fileName.replace(/\.(md|markdown|mdown|mkd|mdx|txt|text)$/i, '');
    const { html: cleaned, checkPermission } = await prepareExport(htmlContent);
    const fullHTML = generateHTML(cleaned, title, theme, font, fontSize, true, customFont);

    // Use Tauri save dialog
    const filePath = await save({
        defaultPath: `${title}.html`,
        filters: [{ name: 'HTML', extensions: ['html'] }],
    });

    if (!filePath) return false;
    const target = await prepareSaveTarget(filePath, true);
    if (!target) return false;
    checkPermission();
    await writeExportFile(filePath, new TextEncoder().encode(fullHTML), target.expectedRevision);
    return true;
}

// ---------------------------------------------------------------------------
// DOCX export
//
// Converts the same cleaned preview HTML we use for HTML/PDF into a real Office
// Open XML (.docx) document via @turbodocx/html-to-docx — pure JS, no headless
// browser or native binary, and Vite resolves its dedicated browser ESM build.
// The library is dynamically imported so its weight stays out of the main chunk
// (and off the cold-start path) until the user actually exports to Word.
//
// Like PDF, DOCX is always a light, print-style document — a shared Word file
// must be legible on white. Headings, lists, tables, bold/italic, links, and
// images (inlined as data URIs by prepareExportHtml) carry over faithfully. Math
// (KaTeX) and Mermaid diagrams are HTML/SVG constructs Word has no native model
// for, so they degrade to their textual/markup form — the same caveat every
// Markdown-to-Word path has. EXPORT-02.
type HtmlToDocx = (
    html: string,
    header?: string | null,
    options?: Record<string, unknown>,
    footer?: string | null
) => Promise<ArrayBuffer | Blob | Uint8Array>;

// @turbodocx/html-to-docx's browser build still reaches for Node's `global`,
// `Buffer` and `process`; the webview provides none of them, so conversion
// threw "global is not defined" the moment the chunk ran. Tests never caught
// it because vitest runs in Node, which supplies all three. Shim them right
// before the library loads — the Buffer polyfill is itself dynamically
// imported, so none of this weighs on cold start. EXPORT-05.
async function ensureDocxRuntime(): Promise<void> {
    const g = globalThis as Record<string, unknown>;
    if (typeof g.global === "undefined") g.global = g;
    if (typeof g.process === "undefined") g.process = { env: {} };
    if (typeof g.Buffer === "undefined") {
        // In the browser bundle "buffer" resolves to the npm polyfill package;
        // under Node (vitest) it resolves to the builtin. Both export Buffer.
        const { Buffer } = await import("buffer");
        g.Buffer = Buffer;
    }
}

/** Flatten KaTeX visuals and task checkboxes into clean semantic markup for DOCX conversion. */
export function prepareDocxHtml(html: string): string {
    const doc = new DOMParser().parseFromString(`<div id="__docx_root">${html}</div>`, "text/html");
    const root = doc.getElementById("__docx_root");
    if (!root) return html;

    applyDocxTransforms(doc, root);

    return root.innerHTML;
}

export async function exportToDocx(
    htmlContent: string,
    fileName: string,
    _theme: Theme,
    font: FontFamily,
    _fontSize: FontSize,
    customFont: string = ''
): Promise<boolean> {
    if (!htmlContent || htmlContent.trim() === '') {
        console.error('No HTML content to export!');
        return false;
    }

    const title = fileName.replace(/\.(md|markdown|mdown|mkd|mdx|txt|text)$/i, '');
    const { html: cleaned, checkPermission } = await prepareExport(htmlContent, { forDocx: true, lightDiagrams: true });
    // A minimal, unthemed document — the converter maps semantic HTML to Word
    // styles, so we deliberately don't inject the screen theme's colors here.
    const docHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><article>${cleaned}</article></body></html>`;

    // Prompt for the destination first so we don't do the (heavier) conversion
    // work when the user is just going to cancel.
    const filePath = await save({
        defaultPath: `${title}.docx`,
        filters: [{ name: t("exportMenu.wordDocument"), extensions: ['docx'] }],
    });
    if (!filePath) return false;

    const target = await prepareSaveTarget(filePath, true);
    if (!target) return false;
    checkPermission();
    await ensureDocxRuntime();
    const mod = await import('@turbodocx/html-to-docx');
    // The package uses `export =`; the function is the default export under the
    // browser/ESM build. Fall back to the namespace itself for the CJS shape.
    const convert = ((mod as { default?: HtmlToDocx }).default ?? (mod as unknown as HtmlToDocx)) as HtmlToDocx;

    checkPermission();
    const out = await convert(docHtml, null, {
        title,
        creator: 'Paperling',
        footer: false,
        pageNumber: false,
        font: getFontName(font, customFont),
        // Word measures run size in half-points; 22 == 11pt body text.
        fontSize: 22,
        table: { row: { cantSplit: true } },
    });

    const bytes =
        out instanceof Blob ? new Uint8Array(await out.arrayBuffer())
        : out instanceof Uint8Array ? out
        : new Uint8Array(out as ArrayBuffer);
    checkPermission();
    await writeExportFile(filePath, bytes, target.expectedRevision);
    return true;
}

// ---------------------------------------------------------------------------
// PDF export
//
// We deliberately do NOT rasterize or hand-roll a PDF layout. Instead we hand
// the same standalone HTML we produce for HTML export to a real print engine.
// That yields a vector PDF that matches the preview exactly: real Unicode and
// color emoji, selectable/searchable text and working links — none of which the
// old jsPDF standard-font path could do (it encoded text as single-byte
// WinAnsi, so anything outside Latin-1 — emoji, smart quotes, em dashes —
// printed as garbage).
//
// Windows and macOS go through the Rust `export_pdf` command, which writes the
// PDF silently (WebView2 PrintToPdf / NSPrintOperation). Linux renders in an
// isolated off-screen iframe and drives the webview's own print pipeline.
// ---------------------------------------------------------------------------

const PRINT_FRAME_ID = '__paperling_print_frame';

function imageSource(image: Element): string {
    const src = image.localName === "img" ? image.getAttribute("src")
        : image.getAttribute("href") ?? image.getAttribute("xlink:href");
    return src?.trim() ?? "";
}

/** A successful load alone doesn't guarantee that the pixels can be drawn. */
async function decodeImage(img: HTMLImageElement, signal?: AbortSignal): Promise<void> {
    // Detach a pending probe on timeout or a sibling failure. The print
    // frame owns its images and is removed separately on failure.
    const stop = () => img.removeAttribute("src");
    signal?.addEventListener("abort", stop);
    try {
        if (typeof img.decode === "function") await img.decode();
        else if (!img.complete) await new Promise<void>((resolve, reject) => {
            function cleanup() {
                img.removeEventListener("load", loaded);
                img.removeEventListener("error", failed);
                signal?.removeEventListener("abort", failed);
            }
            function loaded() { cleanup(); resolve(); }
            function failed() { cleanup(); reject(incompleteExport()); }
            img.addEventListener("load", loaded);
            img.addEventListener("error", failed);
            signal?.addEventListener("abort", failed);
        });
        if (!img.naturalWidth) throw incompleteExport();
    } catch {
        throw incompleteExport();
    } finally {
        signal?.removeEventListener("abort", stop);
    }
}

const PRINT_TIMEOUT_MS = 15000;

// Decode local and embedded images in isolation for every format. Never
// clone srcset, event handlers, or a picture's <source>. No external URL
// is probed by this preflight.
async function validateInlineImages(sources: Set<string>): Promise<void> {
    if (!sources.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(incompleteExport()), PRINT_TIMEOUT_MS);
    });
    const images = sources.values();
    const worker = async () => {
        while (!controller.signal.aborted) {
            const next = images.next();
            if (next.done) return;
            const image = new Image();
            image.src = next.value;
            await decodeImage(image, controller.signal);
        }
    };
    try {
        const workers = Array.from({ length: Math.min(BLOB_INLINE_CONCURRENCY, sources.size) }, worker);
        await Promise.race([Promise.all(workers), deadline]);
    } catch {
        throw incompleteExport();
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
}

// Render `html` in a hidden iframe and invoke the webview's native print
// dialog. Resolves as soon as the dialog has been handed off, NOT when it
// closes: WebKitGTK does not fire `afterprint` for a cancelled dialog, and
// waiting on it left the export button spinning for the full fallback window
// when the user cancelled (#111). The caller already treats the hand-off as
// terminal (EXPORT-01: the system dialog is its own feedback), so frame
// cleanup happens in the background on afterprint or a long reap timer.
export function printHtmlDocument(html: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const checkPermission = watchImagePermission(html, getRemoteImages());
        // Remove any frame left over from a previous (e.g. cancelled) export.
        document.getElementById(PRINT_FRAME_ID)?.remove();

        const iframe = document.createElement('iframe');
        iframe.id = PRINT_FRAME_ID;
        iframe.setAttribute('aria-hidden', 'true');
        iframe.setAttribute('tabindex', '-1');
        Object.assign(iframe.style, {
            position: 'fixed',
            left: '-9999px',
            top: '0',
            // A4-ish width at 96dpi so on-screen layout is sane before the print
            // engine re-flows to the real page size.
            width: '794px',
            height: '0',
            border: '0',
            opacity: '0',
            pointerEvents: 'none',
        });

        let settled = false;
        const fail = (reason: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(safetyTimer);
            iframe.onload = null;
            iframe.remove();
            reject(reason);
        };

        // A srcdoc iframe fires `load` twice in WebKit engines: once for the
        // initial about:blank document and once for the srcdoc content. The
        // handler used to call print() on both, stacking two print dialogs
        // (#111). Trigger exactly once, and only on a load whose document
        // actually has content (about:blank has an empty body).
        let preparing = false;
        // Cover the frame load AND fonts/images. A timeout must never hand
        // off a partial print later, or resolve as if a dialog had appeared.
        const safetyTimer = setTimeout(() => fail(incompleteExport()), PRINT_TIMEOUT_MS);

        iframe.onload = () => {
            const win = iframe.contentWindow;
            if (!win) { fail(new ReadyMadeError(t("toast.printUnavailable"))); return; }
            if (settled || preparing || !win.document.body?.childNodes.length) return;
            preparing = true;
            Promise.all([
                win.document.fonts?.ready,
                Promise.all(Array.from(win.document.images, (img) => decodeImage(img))),
            ]).then(() => {
                if (settled) return;
                if (!iframe.isConnected || typeof win.print !== "function") {
                    fail(new ReadyMadeError(t("toast.printUnavailable")));
                    return;
                }
                clearTimeout(safetyTimer);

                // The frame must outlive the dialog while the print engine
                // reads the document. Some engines never send afterprint.
                const reapTimer = setTimeout(() => iframe.remove(), 120000);
                const reap = () => {
                    win.removeEventListener("afterprint", reap);
                    clearTimeout(reapTimer);
                    setTimeout(() => iframe.remove(), 300);
                };
                win.addEventListener("afterprint", reap);
                try {
                    win.focus();
                    checkPermission();
                    win.print();
                    settled = true;
                    resolve();
                } catch (error) {
                    reap();
                    fail(error);
                }
            }, fail);
        };

        document.body.appendChild(iframe);
        iframe.srcdoc = html;
    });
}

// Export to PDF. The theme argument is intentionally ignored: a shared/printed
// PDF must be legible on white paper, so we always render the light theme. The
// on-screen HTML export still honours the chosen theme.
//
// On Windows and macOS we ask once where to save (like HTML export) and hand
// the HTML to the Rust `export_pdf` command, which renders it in a hidden
// webview and writes a real PDF via the native print engine — no print dialog.
// The iframe fallback is NOT an option on macOS: WKWebView has no JS
// `window.print()` at all (wry only shims it for WebView2), so it silently did
// nothing there (#96). Linux keeps the print-pipeline fallback, which WebKitGTK
// does implement.
// Resolves:
//   'saved'    — Windows/macOS: the PDF was written to the chosen path.
//   'cancelled'— Windows/macOS: the user dismissed the save dialog.
//   'printing' — Linux: the native print dialog was handed off. We can't tell
//                save from cancel there, so the caller must NOT claim
//                "Exported" — the system dialog is its own feedback. EXPORT-01.
export type PdfExportResult = 'saved' | 'cancelled' | 'printing';

export async function exportToPDF(
    htmlContent: string,
    fileName: string,
    _theme: Theme,
    font: FontFamily,
    fontSize: FontSize,
    customFont: string = ''
): Promise<PdfExportResult> {
    if (!htmlContent || htmlContent.trim() === '') {
        console.error('No HTML content to export!');
        return 'cancelled';
    }

    const title = fileName.replace(/\.(md|markdown|mdown|mkd|mdx|txt|text)$/i, '');

    const canSaveSilently =
        typeof navigator !== 'undefined' &&
        /Windows|Macintosh/i.test(navigator.userAgent);
    const inlineImages = canSaveSilently ? new Set<string>() : undefined;

    // Same cleanup as HTML export — strips UI chrome (copy buttons, heading
    // anchor icons), re-renders diagrams in light palette, and inlines blob: images.
    const { html: cleaned, checkPermission } = await prepareExport(htmlContent, { lightDiagrams: true }, inlineImages);
    const fullHTML = generateHTML(cleaned, title, 'light', font, fontSize, true, customFont);

    if (inlineImages) {
        const filePath = await save({
            defaultPath: `${title}.pdf`,
            filters: [{ name: 'PDF', extensions: ['pdf'] }],
        });
        // Dialog cancelled — nothing to do.
        if (!filePath) return 'cancelled';
        const target = await prepareSaveTarget(filePath, true);
        if (!target) return 'cancelled';
        checkPermission();
        await validateInlineImages(inlineImages);
        checkPermission();
        await invoke('export_pdf', { html: fullHTML, path: filePath, expectedRevision: target.expectedRevision });
        return 'saved';
    }

    checkPermission();
    await printHtmlDocument(fullHTML);
    return 'printing';
}
