import { CloseIcon } from "./CloseIcon";
import { useRef, useEffect, useLayoutEffect, useCallback, useMemo, useState, useTransition, memo, createContext, useContext } from "react";
import { flushSync } from "react-dom";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { defaultUrlTransform, type ExtraProps } from "react-markdown";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { VFile } from "vfile";
import { visit } from "unist-util-visit";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { toText } from "hast-util-to-text";
import { urlAttributes } from "html-url-attributes";
import { common, createLowlight } from "lowlight";
import remarkGfm from "remark-gfm";
import remarkFlexibleMarkers from "remark-flexible-markers";
import remarkSupersub from "../utils/remarkSupersub";
import { remarkDefinitionList, defListHastHandlers } from "remark-definition-list";
import remarkCustomHeadingId from "../utils/remarkCustomHeadingId";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { rehypeBlockDirection, type TextDirection } from "../utils/textDirection";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { parseFrontmatter, updateFrontmatterKey, type FrontmatterValue } from "../utils/frontmatter";
import { IS_MOBILE } from "../utils/platform";
import { createLocalImageCache } from "../utils/localImageCache";
import { activeImageRefresh } from "../utils/exportPreview";
import { errMessage } from "../utils/errors";
import { fileErrorKind } from "../utils/fileErrors";
import { writeCleanSelection } from "../utils/previewCopy";
import { readerCue, type ShownReaderSelection } from "../utils/revealText";
import { isBottomFraction, lineToOffset, offsetToLine, type AnchorList, type Scroller } from "../utils/scrollSync";
import { MermaidBlock, isMermaidLanguage } from "./MermaidBlock";
import { wikilinkLabel } from "../utils/wikilinkAnchor";
import { isEscaped } from "../utils/editorLinks";
import remarkNoteSyntax, { INLINE_PROTECTED_RE, stripNoteComments, WIKILINK_RE } from "../utils/remarkNoteSyntax";
import { splitMarkdownBlocks, type MarkdownBlock as MarkdownChunk } from "../utils/markdownBlocks";
import { joinTableTrees, splitLargeTable } from "../utils/largeTables";
import { FIRST_STEP_CHARS, FIRST_WINDOW, RENDER_ALL_EVENT, WHOLE_NOTE, nextStepChars, visibleBlockCount, widerWindow, type RenderWindow } from "../utils/progressiveBlocks";
import { createFenceTracker } from "../utils/codeFence";
import { setShownTask } from "../utils/taskToggle";
import { isUnsafeRelativePath } from "../utils/documentPaths";
import { isRelativeNoteHref, relativePathPart } from "../utils/resolveRelativePath";
import { headingIdAllocator, slugify } from "../utils/outline";
import { isTocMarker, tocMarkdown } from "../utils/tableOfContents";
import { emojiNamesCache, hasEmojiShortcode, loadEmojiNames, rehypeEmoji, type EmojiNames } from "../utils/emoji";
import { getRemoteImages, getReaderEditing } from "../utils/persistence";
import { useReaderEditor } from "../hooks/useReaderEditor";
import { matchesBinding } from "../config/keybindings";
import { orderedListMarkerCharacters } from "../utils/orderedListMarkers";
import { t, useI18n } from "../i18n";

/** Changes when the interface language does. Blocks are memoized on their
 *  text, so the labels inside them follow a language switch through this
 *  context instead of one store subscription per heading, image and code
 *  block. A11Y-04. */
const LanguageContext = createContext("");

function OrderedList({ node, children, style, ...props }: React.ComponentProps<"ol"> & ExtraProps) {
    const values = (node?.children ?? []).flatMap((child) =>
        child.type === "element" && child.tagName === "li"
            ? [typeof child.properties.value === "number" || typeof child.properties.value === "string" ? child.properties.value : undefined]
            : [],
    );
    const characters = orderedListMarkerCharacters(props.start, values, props.reversed);
    return <ol {...props} style={{ ...style, "--ordered-list-marker-characters": characters } as React.CSSProperties}>{children}</ol>;
}

// Detect KaTeX-style math so we only load the heavy katex bundle when needed.
// $$...$$ for block math, $...$ for inline math (not preceded/followed by digit
// to avoid false positives like "$5 and $10"). Bare \ce{...} / \pu{...} also
// matches, but only to warm the bundle while someone is mid-typing a chemistry
// block: RENDERING still requires math delimiters ($...$ or $$...$$), because
// nothing converts a bare \ce{} into a math node (#111).
const MATH_DETECTION_REGEX = /(\$\$[\s\S]+?\$\$)|(^ {0,3}(?:`{3,}|~{3,})[ \t]*math\b)|((?:^|[^\d$])\$(?:[^\s$]|[^\s$][^\n$]*?[^\s$])\$(?!\d))|(\\ce\{)|(\\pu\{)/m;
const hasMath = (s: string): boolean => {
    // PERF-B5: fast-exit before running the multiline regex on prose-only docs.
    if (!s.includes("$") && !s.includes("\\ce{") && !s.includes("\\pu{") && !s.includes("math")) {
        return false;
    }
    return MATH_DETECTION_REGEX.test(s);
};

// PERF-B5: zero-allocation newline counter replacing `s.split("\n").length`.
function countNewlines(s: string): number {
    let n = 0;
    let idx = s.indexOf("\n");
    while (idx !== -1) {
        n++;
        idx = s.indexOf("\n", idx + 1);
    }
    return n;
}

// PERF-A1: singleton lazy lowlight highlighter replacing per-block
// `rehypeHighlight({ detect: false })`. Initializes ONE `createLowlight(common)`
// instance on the first language-tagged `<pre><code>` element instead of
// rebuilding ~37 highlight.js grammars 100-400x per document. Preserves
// `detect: false`, `hljs` class on `<code>`, and graceful unknown-language
// fallback (PREVIEW-02).
let lowlightSingleton: ReturnType<typeof createLowlight> | null = null;
const getLowlight = () => (lowlightSingleton ??= createLowlight(common));

function extractCodeLanguage(className: unknown): false | string | undefined {
    if (!Array.isArray(className)) return undefined;
    let lang: string | undefined;
    for (let i = 0; i < className.length; i++) {
        const value = String(className[i]);
        if (value === "no-highlight" || value === "nohighlight") return false;
        if (!lang && value.startsWith("lang-")) lang = value.slice(5);
        else if (!lang && value.startsWith("language-")) lang = value.slice(9);
    }
    return lang;
}

interface HastElementLike {
    type: string;
    tagName?: string;
    value?: string;
    properties?: Record<string, unknown>;
    children?: HastElementLike[];
}

function rehypeLazyHighlight() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (tree: any) => {
        visit(tree, "element", (node: HastElementLike, _index, parent: HastElementLike | undefined) => {
            if (
                node.tagName !== "code" ||
                !parent ||
                parent.type !== "element" ||
                parent.tagName !== "pre"
            ) {
                return;
            }
            const lang = extractCodeLanguage(node.properties?.className);
            if (!lang) return; // detect: false — leave untagged / no-highlight blocks plain
            node.properties = node.properties || {};
            const classNames: unknown[] = Array.isArray(node.properties.className)
                ? node.properties.className
                : (node.properties.className = []);
            if (!classNames.includes("hljs")) {
                classNames.unshift("hljs");
            }
            // Mermaid blocks are intercepted by CodeBlock -> MermaidBlock;
            // don't wake lowlight for mermaid-only notes.
            if (lang === "mermaid") return;
            const lowlight = getLowlight();
            if (!lowlight.registered(lang)) return;
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const text = toText(node as any, { whitespace: "pre" });
                const result = lowlight.highlight(lang, text);
                if (result.children.length > 0) {
                    node.children = result.children as unknown as HastElementLike[];
                }
            } catch {
                // Unknown language or grammar error — leave plain text untouched.
            }
        });
    };
}

// GFM's strikethrough tokenizer claims single tildes by default (micromark's
// `singleTilde` defaults to true), which would consume `~sub~` at PARSE time —
// the supersub plugin only transforms plain text nodes, so it would never see
// the tildes. Turning singleTilde off keeps `~~strike~~` working (GitHub's
// actual syntax) while leaving `~x~` in the text for the subscript plugin.
// SYNTAX-01.
const GFM_OPTIONS = { singleTilde: false } as const;

// remark-definition-list only parses `Term / : definition` into mdast nodes; it
// ships the matching mdast->hast handlers separately, and they must be handed to
// remark-rehype or the defList nodes never become <dl>/<dt>/<dd>. react-markdown
// merges this as `{...remarkRehypeOptions, ...{allowDangerousHtml: true}}` — its
// own defaults are spread LAST, so allowDangerousHtml can't be clobbered from
// here, and remark-rehype's `clobberPrefix` default ("user-content-", which the
// footnote ids rely on) is untouched because neither side sets it. SYNTAX-01.
const REMARK_REHYPE_OPTIONS = { handlers: defListHastHandlers } as const;

// Inline/raw HTML support (GitHub-style). react-markdown ignores raw HTML by
// default; rehype-raw reparses it into real nodes, and rehype-sanitize then
// strips anything dangerous. Order matters: raw FIRST (it produces the unsafe
// tree), sanitize immediately AFTER (the rule is "sanitize after the last
// unsafe thing"), and the trusted markup generators (KaTeX, highlight.js) and
// the source-line stamper run LAST so sanitize can't strip their output. A
// booby-trapped downloaded .md is a real vector in a desktop app that exposes
// a Tauri IPC bridge, so sanitizing is not optional even for "local" files.
//
// The schema is GitHub's defaultSchema plus two narrow additions:
//  - `math`/`math-inline`/`math-display` classes on span/div, so remark-math's
//    markers survive sanitize and rehype-katex (which runs after) can find them;
//  - the `wikilink:` href protocol, so our internal links aren't stripped.
const SANITIZE_SCHEMA = {
    ...defaultSchema,
    // remark-rehype already prefixes every footnote id AND its matching href
    // with `user-content-`; sanitize's default clobber pass would prefix the
    // id a SECOND time (ids are on its clobber list, fragment hrefs are not),
    // so footnote refs and back-arrows pointed at ids that don't exist — in
    // the app and in every export. Markdown-generated ids stay clobber-safe
    // via the remark prefix. The cost: ids on raw HTML are no longer
    // rewritten; acceptable since the schema allows none of the elements
    // DOM-clobbering needs (form/iframe/object/embed) and the bundled app
    // never reads bare window globals an id could shadow.
    clobberPrefix: "",
    // `mark` is not in GitHub's default allowlist; the ==highlight== syntax
    // (remark-flexible-markers) emits it, so it must survive sanitize. `sup`,
    // `sub`, `dl`, `dt` and `dd` are already in defaultSchema.tagNames. SYNTAX-01.
    // `picture` and `source` go: a `srcset` there picks its own image, past the
    // "Load remote images" setting. The <img> inside still shows. IMG-07.
    tagNames: [...(defaultSchema.tagNames ?? []).filter((tag) => tag !== "picture" && tag !== "source"), "mark"],
    attributes: {
        ...defaultSchema.attributes,
        // Extended note syntax (remarkNoteSyntax, SYNTAX-02): callout boxes carry
        // their type in data-callout; #tags carry theirs in data-tag.
        span: [...(defaultSchema.attributes?.span ?? []), ["className", "math", "math-inline", "math-display", "md-tag"], "dataTag"],
        div: [...(defaultSchema.attributes?.div ?? []), ["className", "math", "math-inline", "math-display", "callout", "callout-title", "callout-content"], "dataCallout"],
        details: [...(defaultSchema.attributes?.details ?? []), ["className", "callout"], "dataCallout", "open"],
        summary: [...(defaultSchema.attributes?.summary ?? []), ["className", "callout-title"]],
    },
    protocols: {
        ...defaultSchema.protocols,
        href: [...(defaultSchema.protocols?.href ?? []), "wikilink"],
        // `data` for base64-embedded images and `wikilink` for `![[image]]`
        // embeds (IMG-EMBED-01). LocalImage restricts `data:` to `data:image/*`
        // and enforces safe relative paths inside `baseDir` before calling
        // `read_image_file`.
        src: [...(defaultSchema.protocols?.src ?? []), "data", "wikilink"],
    },
} as typeof defaultSchema;

// react-markdown's default urlTransform drops any href whose scheme isn't in a
// small safe list — which silently kills our internal `wikilink:` links (the
// click handler keys off that exact scheme) and base64-embedded images many
// other tools produce. Pass those through; defer everything else to the
// default, which still blocks javascript:, etc. (data: is additionally limited
// to image subtypes by the sanitize schema below and by LocalImage.)
const mdUrlTransform = (url: string): string =>
    url.startsWith("wikilink:") || /^data:image\//i.test(url)
        ? url
        : defaultUrlTransform(url);

// rehype plugin: stamp each top-level rendered block with the source line it came
// from (data-source-line). Lets the preview report the ACCURATE top-visible line
// instead of the `fraction * lineCount` approximation, which is wrong whenever
// blocks have non-uniform heights (headings, images, code, tables). PREVIEW-05.
interface HastBlock { type: string; position?: { start?: { line?: number }; end?: { line?: number } }; properties?: Record<string, unknown> }
function rehypeSourceLine() {
    return (tree: { children?: HastBlock[] }) => {
        if (!tree.children) return;
        for (const node of tree.children) {
            const line = node.position?.start?.line;
            if (node.type === "element" && line) {
                node.properties = node.properties || {};
                node.properties.dataSourceLine = line;
                node.properties.dataSourceEndLine = node.position?.end?.line ?? line;
            }
        }
    };
}

// rehype plugin: give every heading its GitHub-style BASE slug id ("## Setup"
// -> setup), or its `{#custom-id}`. Runs AFTER rehypeSanitize so the id isn't
// clobbered or prefixed. Making repeats unique (#setup, #setup-1, ...) is done
// on the DOM by dedupeHeadingIds, because the preview renders block by block
// (PERF-02) and no single tree sees every heading any more. NAV-02.
interface HastTextNode { type: string; tagName?: string; value?: string; children?: HastTextNode[]; properties?: Record<string, unknown> }
const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
function hastText(node: HastTextNode): string {
    if (node.type === "text") return node.value ?? "";
    return (node.children ?? []).map(hastText).join("");
}
function rehypeHeadingIds() {
    return (tree: { children?: HastTextNode[] }) => {
        const walk = (nodes?: HastTextNode[]) => {
            if (!nodes) return;
            for (const node of nodes) {
                if (node.type === "element" && node.tagName && HEADING_TAGS.has(node.tagName)) {
                    node.properties = node.properties || {};
                    // A `{#custom-id}` id (remarkCustomHeadingId -> hProperties)
                    // has already survived sanitize (clobberPrefix "") and wins;
                    // the slug is the fallback. SYNTAX-01.
                    const existing = node.properties.id;
                    if (typeof existing !== "string" || existing === "") {
                        node.properties.id = slugify(hastText(node)) || "section";
                    }
                }
                walk(node.children);
            }
        };
        walk(tree.children);
    };
}

const HEADING_ID_SELECTOR =
    "h1[data-heading-id],h2[data-heading-id],h3[data-heading-id],h4[data-heading-id],h5[data-heading-id],h6[data-heading-id]";

/**
 * Make heading ids unique across the whole rendered document, in order: the
 * first "## Setup" keeps #setup, the next becomes #setup-1, and so on (custom
 * ids are suffixed the same way). The React-rendered base id lives in
 * data-heading-id; only the DOM id is adjusted, so React never fights it.
 */
function dedupeHeadingIds(root: HTMLElement) {
    const allocate = headingIdAllocator();
    for (const h of root.querySelectorAll<HTMLElement>(HEADING_ID_SELECTOR)) {
        const base = h.getAttribute("data-heading-id") || "section";
        const id = allocate(base);
        if (h.id !== id) h.id = id;
    }
}

/** Absolute (body-relative) source line of a rendered top-level block: its
 *  block-relative data-source-line plus its block wrapper's offset. */
export function sourceLineOf(el: Element): number {
    const rel = Number(el.getAttribute("data-source-line")) || 1;
    // closest(), not parentElement: tables and code blocks sit inside their
    // own scroll / copy-button wrapper div, so the chunk wrapper is two
    // levels up for them. Reading the parent gave offset 0 and a wrong line
    // for every table and code block. SYNC-02.
    const offset = Number(el.closest("[data-line-offset]")?.getAttribute("data-line-offset")) || 0;
    return rel + offset;
}

// .preview-column's px-8, both sides: the margin a wide code block keeps from
// the pane's edges. RLL-02.
const PREVIEW_GUTTERS_PX = 64;

type PluginPair = { remark: unknown; rehype: unknown };
let mathPluginsCache: PluginPair | null = null;
let mathLoadPromise: Promise<PluginPair> | null = null;

const loadMathPlugins = (): Promise<PluginPair> => {
    if (mathPluginsCache) return Promise.resolve(mathPluginsCache);
    if (mathLoadPromise) return mathLoadPromise;
    // Load mhchem alongside KaTeX so chemistry notation like
    //   $\ce{2 Fe^x_{Fe} + O^x_{O} -> 2 Fe'_{Fe} + V_{O}^{**} + 1/2 O2 ^}$
    // renders properly in standard book-style typography. mhchem patches
    // KaTeX's macro table on import, so it must load before the first render.
    mathLoadPromise = Promise.all([
        import("remark-math"),
        import("rehype-katex"),
        import("katex/dist/katex.min.css"),
        import("katex/dist/contrib/mhchem.mjs"),
    ]).then(([rm, rk]) => {
        mathPluginsCache = { remark: rm.default, rehype: rk.default };
        return mathPluginsCache;
    }).catch((err) => {
        mathLoadPromise = null;
        throw err;
    });
    return mathLoadPromise;
};

interface MarkdownPreviewProps {
    /** False while the shell keeps a frozen preview mounted in Edit. */
    visible?: boolean;
    liveContent?: string;
    allowReaderEditing?: boolean;
    allowPropertyEditing?: boolean;
    content: string;
    /** Center the reading column (~800px, Obsidian-style). Default on;
     *  off = the preview fills the window (RLL-01). */
    readableLineLength?: boolean;
    onLineChange?: (line: number) => void;
    filePath?: string | null;
    markdownBodyRef?: React.RefObject<HTMLDivElement | null>;
    /** Reading order (issue #216): "auto" gives each block the direction of
     *  its first strong character; "rtl"/"ltr" force the whole document. */
    textDirection?: TextDirection;
    /** False when the change was refused (an AI review is open). */
    onContentChange?: (newContent: string) => boolean | void;
    /** The text as it is right now. `content` trails it in Split view. TASK-03. */
    getLiveContent?: () => string;
    onScrollFraction?: (fraction: number) => void;
    registerScroller?: (scroller: Scroller | null) => void;
    onWikilinkClick?: (target: string) => void;
    /** Open a relative `[text](note.md)` link in-app instead of externally. */
    onNavigateRelative?: (href: string) => void;
    /** Called after the body for `content` has been committed to the DOM.
     *  Export/print wait on it instead of guessing a number of frames. */
    onRendered?: (content: string) => void;
    /** Identity of the document shown (the tab id). A change is a tab switch:
     *  render at once and restore that tab's reading position. SWITCH-01. */
    docKey?: string | null;
    /** Changes on a document reload as well as on a tab switch. */
    docSwapId?: number;
    /** The text last selected in the reader and its content-relative source
     *  line (null when cleared), so Ctrl+E can put the caret on it. MODE-03. */
    onReaderSelection?: (sel: ShownReaderSelection | null) => void;
}

/** Jumps instead of gliding for someone who asked Windows for less motion. */
const scrollMotion = (): ScrollBehavior =>
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

/* ---------- Wikilink pre-processing (NAV-08) ---------- */

function parseEmbedSize(raw: string): { width: number; height?: number } | null {
    const match = /^(\d{1,4})(?:x(\d{1,4}))?$/i.exec(raw.trim());
    if (!match) return null;
    const width = Number(match[1]);
    const height = match[2] != null ? Number(match[2]) : undefined;
    if (width < 1 || width > 4096) return null;
    if (height != null && (height < 1 || height > 4096)) return null;
    return { width, height };
}

const rewriteWikilinks = (text: string): string =>
    text.replace(WIKILINK_RE, (match, bang: string, target: string, alias: string | undefined, offset: number) => {
        // NAV-19. The source editor and Reader agree on odd backslash runs.
        if (isEscaped(text, offset)) return match;
        // `[[Note\|alias]]` is how a table writes it; the backslash is the table's.
        const t = (alias != null ? target.replace(/\\$/, "") : target).trim();
        if (bang === "!") {
            let sizeHash = "";
            let a = wikilinkLabel(t);
            if (alias != null) {
                const parts = alias.split("|");
                const size = parseEmbedSize(parts[parts.length - 1] ?? "");
                if (size) {
                    parts.pop();
                    sizeHash = size.height != null ? `#w=${size.width}&h=${size.height}` : `#w=${size.width}`;
                    a = parts.join("|").trim() || wikilinkLabel(t);
                } else {
                    a = alias.trim();
                }
            }
            return `![${a}](wikilink:${encodeURIComponent(t)}${sizeHash})`;
        }
        // No alias: show Obsidian's label (`Note › Heading`, `Heading` for a
        // same-note link) instead of the raw `Note#Heading`. NAV-09.
        const a = alias != null ? alias.trim() : wikilinkLabel(t);
        return `[${a}](wikilink:${encodeURIComponent(t)})`;
    });

export function rewriteWikilinksOutsideCode(body: string): string {
    // PERF-B5: fast-exit when the document contains no wikilinks at all.
    if (!body.includes("[[")) return body;
    const out: string[] = [];
    const fenced = createFenceTracker();
    let inBlockMath = false;
    for (const line of body.split("\n")) {
        if (!inBlockMath && fenced(line)) {
            out.push(line);
            continue;
        }
        // Multi-line $$ block: everything between the $$ fences is literal.
        if (inBlockMath) {
            out.push(line);
            if (line.includes("$$")) inBlockMath = false;
            continue;
        }
        if (/^\s*\$\$\s*$/.test(line)) {
            inBlockMath = true;
            out.push(line);
            continue;
        }
        out.push(
            line
                .split(INLINE_PROTECTED_RE)
                .map((part, i) => (i % 2 === 1 ? part : rewriteWikilinks(part)))
                .join(""),
        );
    }
    return out.join("\n");
}

/** Extract the plain-text label from a React node tree (for slug + anchor link). */
function nodeText(node: React.ReactNode): string {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(nodeText).join("");
    if (node && typeof node === "object" && "props" in node) {
        // @ts-expect-error - children may exist on element
        return nodeText(node.props?.children);
    }
    return "";
}

// MIME type lookup for image extensions
const IMAGE_MIME_TYPES: Record<string, string> = {
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'gif': 'image/gif',
    'webp': 'image/webp',
    'svg': 'image/svg+xml',
    'bmp': 'image/bmp',
    'avif': 'image/avif',
    'ico': 'image/x-icon',
};

// Module-level shared cache for local image blobs, revalidated by mtime so an
// image rewritten on disk shows its new version. See localImageCache. IMG-04.
// PERF-B3: 2s stat TTL prevents focus/scroll IPC storms; unretained entries are
// evicted before actively displayed images.
const getCachedLocalImageUrl = createLocalImageCache({
    stat: (path) =>
        invoke<{ modified: number } | null>("get_file_info", { path }).then(
            // A null reply (browser mode, or a mocked backend) means "unknown
            // mtime", not a crash: the cached copy stays and the read below
            // still reports a genuinely missing file.
            (info) => info?.modified ?? null,
            (error: unknown) => {
                // A confirmed deletion or access refusal must not leave the
                // old picture eligible for export. Preserve the unknown-time
                // fallback for providers that cannot supply metadata.
                const kind = fileErrorKind(errMessage(error));
                if (kind === "missing" || kind === "denied") throw error;
                return null;
            },
        ),
    // Read via the validated Rust command (containment + symlink-safe) instead
    // of the broad plugin-fs readFile. Returns an ArrayBuffer
    // (tauri::ipc::Response).
    read: (baseDir, relPath) => invoke<ArrayBuffer>("read_image_file", { baseDir, relPath }),
    createUrl: (blob) => URL.createObjectURL(blob),
    revokeUrl: (url) => URL.revokeObjectURL(url),
    statTtlMs: 2000,
    now: () => Date.now(),
    preferEvictUnretained: true,
});

// PERF-B3: shared IntersectionObserver (`rootMargin: "600px 0px"`) for local
// image IPC loading and shared window event fan-out so 100 images register 2
// window listeners total instead of 200.
const imageVisibilityCallbacks = new Map<Element, () => void>();
let imageIO: IntersectionObserver | null = null;
const imageFocusSubscribers = new Set<() => void>();
const imageRemoteToggleSubscribers = new Set<() => void>();
const imageForceLoadSubscribers = new Set<(refresh?: symbol) => void>();
let imageWindowListenersBound = false;

const dispatchImageFocus = () => {
    for (const cb of imageFocusSubscribers) cb();
};
const dispatchImageRemoteToggle = () => {
    for (const cb of imageRemoteToggleSubscribers) cb();
};
const dispatchImageForceLoad = (event: Event) => {
    // All copies share one disk read per explicit export. Ordinary polling
    // and beforeprint still only wake images that have not loaded.
    const detail = event instanceof CustomEvent ? event.detail : null;
    const recheck = detail?.recheckLocal === true
        ? (typeof detail.refresh === "symbol" ? detail.refresh : Symbol()) : undefined;
    const wake = () => { for (const cb of imageForceLoadSubscribers) cb(recheck); };
    // Mark the previous pictures and failures pending in one commit before
    // export can sample the DOM. Disk IPC and image decoding stay async.
    if (recheck) flushSync(wake);
    else wake();
};

function bindImageWindowListeners() {
    if (imageWindowListenersBound) return;
    window.addEventListener("focus", dispatchImageFocus);
    window.addEventListener("paperling:remote-images-toggle", dispatchImageRemoteToggle);
    window.addEventListener("beforeprint", dispatchImageForceLoad);
    window.addEventListener("paperling:load-all-images", dispatchImageForceLoad);
    imageWindowListenersBound = true;
}

function maybeUnbindImageWindowListeners() {
    if (
        imageWindowListenersBound &&
        imageFocusSubscribers.size === 0 &&
        imageRemoteToggleSubscribers.size === 0 &&
        imageForceLoadSubscribers.size === 0
    ) {
        window.removeEventListener("focus", dispatchImageFocus);
        window.removeEventListener("paperling:remote-images-toggle", dispatchImageRemoteToggle);
        window.removeEventListener("beforeprint", dispatchImageForceLoad);
        window.removeEventListener("paperling:load-all-images", dispatchImageForceLoad);
        imageWindowListenersBound = false;
    }
}

function subscribeImageWindowEvents(onRemoteToggle: () => void, onFocus: () => void, onForceLoad: (refresh?: symbol) => void): () => void {
    bindImageWindowListeners();
    imageRemoteToggleSubscribers.add(onRemoteToggle);
    imageFocusSubscribers.add(onFocus);
    imageForceLoadSubscribers.add(onForceLoad);
    return () => {
        imageRemoteToggleSubscribers.delete(onRemoteToggle);
        imageFocusSubscribers.delete(onFocus);
        imageForceLoadSubscribers.delete(onForceLoad);
        maybeUnbindImageWindowListeners();
    };
}

function observeImageVisibility(el: Element, onVisible: () => void): () => void {
    if (typeof IntersectionObserver === "undefined") {
        onVisible();
        return () => {};
    }
    if (!imageIO) {
        imageIO = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    if (entry.isIntersecting) {
                        const cb = imageVisibilityCallbacks.get(entry.target);
                        if (cb) {
                            imageVisibilityCallbacks.delete(entry.target);
                            imageIO?.unobserve(entry.target);
                            cb();
                        }
                    }
                }
            },
            { rootMargin: "600px 0px" },
        );
    }
    imageVisibilityCallbacks.set(el, onVisible);
    imageIO.observe(el);
    return () => {
        imageVisibilityCallbacks.delete(el);
        imageIO?.unobserve(el);
    };
}

/**
 * Turn a markdown-derived URL back into a filesystem path.
 *
 * Every destination that goes through the parser is URI-normalized by
 * `mdast-util-to-hast` (the same normalization GitHub applies), so
 * `![图](第01章_assets/solid.png)` reaches the `img` component as
 * `%E7%AC%AC01%E7%AB%A0_.../solid.png`. The filesystem wants the decoded name,
 * so each consumer of a markdown path has to decode it: text links already do
 * (`resolveRelativePath`), images did not — every reference containing a CJK
 * character, a space or `#` asked Rust for a file whose name really has
 * `%E7%AC%AC` in it and got ENOENT, which surfaced as "Failed to load image".
 * IMG-04.
 *
 * Decode BEFORE the `isUnsafeRelativePath` guard, never after: `%2e%2e%2f`
 * must not smuggle a `..` segment past it.
 *
 * - A name with a literal `%` that is not valid escape syntax (`100%.png`)
 *   cannot be decoded; keep it as written instead of throwing.
 * - `+` is left alone: `decodeURIComponent`, unlike form-encoded parsing,
 *   treats it as a literal plus — which is what a file name means.
 * - A file that is literally NAMED `note%20one.png` (escapes that are meant
 *   literally) can't be told apart from an encoded name, so it loses: every
 *   mainstream markdown exporter writes encoded URLs, and a literal `%NN` on
 *   disk is vanishingly rare next to 474 broken CJK references.
 */
export function decodeMarkdownPath(path: string): string {
    if (!path.includes("%")) return path;
    try {
        return decodeURIComponent(path);
    } catch {
        return path;
    }
}

// Component to handle local image loading
function LocalImage({ src, alt, baseDir, ...props }: { src: string; alt: string; baseDir: string | null } & React.ImgHTMLAttributes<HTMLImageElement>) {
    useContext(LanguageContext);
    const linked = useContext(InsideLinkContext);
    type ImageResult = {
        key: string;
        tick: number;
        url: string;
        error: "placeholder" | "local" | null;
    };
    const [result, setResult] = useState<ImageResult | null>(null);
    const [remoteEnabled, setRemoteEnabled] = useState(getRemoteImages);
    const [approvedSrc, setApprovedSrc] = useState<string | null>(null);
    const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
    // EXPORT-17. The placeholder, image and failure span all belong to the
    // same export. Keep its body identifiable across those DOM replacements.
    const imageNode = useRef<Element | null>(null);
    const rememberNode = useCallback((node: Element | null) => { imageNode.current = node; }, []);
    const remote = /^https:\/\//i.test(src);
    const blocked = remote && !remoteEnabled && approvedSrc !== src;

    // Bumped on window focus so local images re-check their file, matching
    // the document's own focus-time external-change check. IMG-04.
    // Shared window listeners (PERF-B3): N images register 1 set of listeners.
    const [refreshTick, setRefreshTick] = useState(0);
    const forceRead = useRef<symbol | undefined>(undefined);
    const local = !!src && !!baseDir && !remote && !/^data:image\//i.test(src);
    // Subscribe in the same commit as the placeholder. An export of an
    // already rendered note can start before passive image effects run.
    useLayoutEffect(
        () =>
            subscribeImageWindowEvents(
                () => { setRemoteEnabled(getRemoteImages()); setApprovedSrc(null); },
                () => {
                    // Focus can retry a network failure or recheck a file, but
                    // inline bytes cannot change without a new source. Never
                    // restart a failed image during capture. EXPORT-17.
                    if ((local || remote) && !activeImageRefresh(imageNode.current)) {
                        setRefreshTick((n) => n + 1);
                    }
                },
                (recheck) => {
                    setInView(true);
                    if (!recheck || !local) return;
                    forceRead.current = recheck;
                    setRefreshTick((n) => n + 1);
                },
            ),
        [local, remote],
    );

    // Strip optional `#w=...(&h=...)` embed sizing fragment from `wikilink:`
    // images (`![[img.png|300]]` / `![[img.png|300x200]]`) before loading.
    const isWikilink = src.startsWith("wikilink:");
    const wikilinkSizeMatch = isWikilink ? /#w=(\d{1,4})(?:&h=(\d{1,4}))?$/.exec(src) : null;
    const rawEmbedW = wikilinkSizeMatch ? Number(wikilinkSizeMatch[1]) : undefined;
    const rawEmbedH = wikilinkSizeMatch?.[2] ? Number(wikilinkSizeMatch[2]) : undefined;
    const validEmbedWidth = rawEmbedW != null && rawEmbedW >= 1 && rawEmbedW <= 4096 ? rawEmbedW : undefined;
    const validEmbedHeight = rawEmbedH != null && rawEmbedH >= 1 && rawEmbedH <= 4096 ? rawEmbedH : undefined;
    const rawPath = isWikilink
        ? (wikilinkSizeMatch ? src.slice("wikilink:".length, wikilinkSizeMatch.index) : src.slice("wikilink:".length))
        : src;
    const cacheSrc = `${baseDir}\u0000${src}\u0000${blocked}`;
    const shown = result?.key === cacheSrc ? result : null;
    const imageSrc = shown?.url ?? "";
    const error = shown?.error;

    useEffect(() => {
        if (inView || error || imageSrc) return;
        const el = imageNode.current;
        if (!el) return;
        return observeImageVisibility(el, () => setInView(true));
    }, [inView, blocked, error, imageSrc]);

    useEffect(() => {
        // EXPORT-17. Discard the old result on a source change. On focus keep
        // the current picture visible, but only the new lookup can settle it.
        setResult((old) => old?.key === cacheSrc ? old : null);
        const setImageSrc = (url: string, error: ImageResult["error"] = null) => {
            setResult({ key: cacheSrc, tick: refreshTick, url, error });
        };
        if (!src) { setImageSrc("", "placeholder"); return; } // `![]()`: nothing will ever arrive
        if (blocked) return;

        // `![[image.png]]` embeds arrive pre-rewritten to wikilink: scheme —
        // resolve them as plain paths next to the document, like a text
        // wikilink would be. IMG-EMBED-01.

        // External URLs and data: URIs go straight to the <img>. They don't
        // need the document's directory, so they must load even when no file
        // is on disk (browser mode / untitled buffer) — the old `!baseDir`
        // early-return left them as an eternal loading skeleton. Keep `wikilink:`
        // out of this passthrough so `![[https://...]]` cannot smuggle a remote URL.
        if (!isWikilink && (/^https:\/\//i.test(rawPath) || /^data:image\//i.test(rawPath))) {
            // A queued render can miss the toggle before it subscribes. Recheck
            // immediately before supplying a URL, preserving one-picture opt-ins.
            if (remote && approvedSrc !== src && !getRemoteImages()) {
                setRemoteEnabled(false);
                return;
            }
            setImageSrc(src);
            return;
        }

        if (!baseDir) {
            // A relative path with no base directory can never resolve.
            setImageSrc("", "placeholder");
            return;
        }

        // Keep HTTPS and data URLs intact above. Only a local filesystem
        // lookup discards an unescaped query or fragment. Wikilink sizing
        // has already been extracted; the target itself is percent-encoded.
        const path = relativePathPart(rawPath);
        const cleanPath = decodeMarkdownPath(path.startsWith('./') ? path.slice(2) : path);
        // Decode exactly once before rejecting schemes, traversal and
        // control characters, including encoded equivalents.
        if (/[:\u0000-\u001f]/.test(cleanPath) || isUnsafeRelativePath(cleanPath)) {
            setImageSrc("", "placeholder");
            return;
        }

        // PERF-B3: defer local disk IPC until the image is within 600px of the
        // viewport (or bypassed in jsdom / beforeprint).
        if (!inView) return;

        const ext = cleanPath.split('.').pop()?.toLowerCase() || 'png';
        const mimeType = IMAGE_MIME_TYPES[ext] || 'image/png';

        let cancelled = false;
        // baseDir + cleanPath are joined + validated in the Rust read_image_file
        // command; we no longer build an absolute path on the JS side.
        // A late mount or a previously queued focus update still belongs
        // to this export, even when a previous note cached the same path.
        const fresh = forceRead.current ?? activeImageRefresh(imageNode.current);
        forceRead.current = undefined;
        getCachedLocalImageUrl(baseDir, cleanPath, mimeType, fresh)
            .then((url) => {
                if (!cancelled) setImageSrc(url);
            })
            .catch((err) => {
                if (!cancelled) console.warn("Failed to load local image", err instanceof Error ? err.name : "unavailable");
                if (!cancelled) setImageSrc("", "local");
            });

        return () => {
            cancelled = true;
            // Don't revoke the URL — the cache owns it. Cache eviction handles
            // revocation when the entry is pushed out by LRU pressure.
        };
    }, [src, cacheSrc, rawPath, isWikilink, baseDir, blocked, remote, approvedSrc, refreshTick, inView]);

    // Hold a retain reference on cached blob URLs while this <img> displays them,
    // so LRU eviction doesn't revoke a URL that is still mounted.
    useEffect(() => {
        if (!imageSrc.startsWith("blob:")) return;
        getCachedLocalImageUrl.retain(imageSrc);
        return () => getCachedLocalImageUrl.release(imageSrc);
    }, [imageSrc]);

    // IMG-03 (#224): HTTPS is permitted by CSP, with a per-image opt-in when
    // automatic loading is off. Plain HTTP remains blocked in every build.
    if (blocked) return (
        <span className="inline-flex gap-2 items-center p-2 border border-[var(--border)] rounded-lg">
            <span>{t("preview.remoteImage", { alt })}</span>
            <button type="button" onClick={() => setApprovedSrc(src)} className="underline">{t("preview.loadImage")}</button>
        </span>
    );

    // A stale error must not reject a retry, and a stale success must
    // not export old bytes. Only local reads need this extra pending state.
    const checking = shown?.tick !== refreshTick && (error === "local" || imageSrc.startsWith("blob:"));
    if (error) {
        return (
            // Spans, not divs: an image sits inside its paragraph, and a <div>
            // in a <p> is invalid HTML that React warns about on every render.
            <span ref={rememberNode} data-pending={checking ? "" : undefined}
                  data-export-error={!checking && error === "local" ? "local-image" : undefined}
                  className="block my-4 p-4 border border-[var(--border-subtle)] rounded-lg bg-[var(--bg-secondary)] text-[var(--text-secondary)] text-sm">
                {t("preview.imageFailed", {
                    name: /^data:image\//i.test(src) ? alt || "data:image" : isWikilink ? decodeMarkdownPath(rawPath) : src,
                })}
            </span>
        );
    }

    if (!imageSrc) {
        return (
            <span ref={rememberNode} data-pending="" className="block my-4 p-4 border border-[var(--border-subtle)] rounded-lg bg-[var(--bg-secondary)] animate-pulse">
                <span className="block h-32 bg-[var(--bg-tertiary)] rounded"></span>
            </span>
        );
    }

    return (
        <img
            key={imageSrc}
            src={imageSrc}
            alt={alt}
            {...props}
            ref={rememberNode}
            style={{
                ...(props.style ?? {}),
                ...(validEmbedWidth ? { width: `${validEmbedWidth}px` } : {}),
                ...(validEmbedHeight ? { height: `${validEmbedHeight}px` } : {}),
            }}
            data-remote-approved={remote && approvedSrc === src ? "" : undefined}
            referrerPolicy="no-referrer"
            loading="lazy"
            data-pending={checking ? "" : undefined}
            onError={() => setResult((old) => old?.key === cacheSrc && old.url === imageSrc
                ? { ...old, url: "", error: /^(?:blob:|data:image\/)/i.test(imageSrc) ? "local" : "placeholder" }
                : old)}
            className={`max-w-full ${validEmbedHeight ? "" : "h-auto "}rounded-lg my-4 cursor-zoom-in transition-transform hover:scale-[1.01]`}
            {...(!linked && {
                role: "button",
                tabIndex: 0,
                "aria-haspopup": "dialog" as const,
                "aria-label": t("preview.imageDialog", { alt }),
                onKeyDown: (event: React.KeyboardEvent<HTMLImageElement>) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.currentTarget.click();
                },
                onClick: () => window.dispatchEvent(new CustomEvent("paperling:zoom", { detail: { src: imageSrc, alt } })),
            })}
        />
    );
}

/** Pull className + raw text out of a react-markdown <pre><code>...</code></pre> child. */
function extractCodeChild(children: React.ReactNode): { className?: string; text: string } | null {
    // <pre>'s child is the <code> element React node
    if (!children || typeof children !== "object") return null;
    const arr = Array.isArray(children) ? children : [children];
    for (const child of arr) {
        if (child && typeof child === "object" && "props" in child) {
            const props = (child as { props: { className?: string; children?: React.ReactNode } }).props;
            return {
                className: props.className,
                text: nodeText(props.children),
            };
        }
    }
    return null;
}

function previewNotice(message: string, type: "error" | "success" | "info" = "error") {
    window.dispatchEvent(new CustomEvent("paperling:notify", { detail: { message, type } }));
}

/** Code block with a copy-to-clipboard button — also intercepts mermaid blocks. */
function CodeBlock({ children, ...rest }: React.HTMLAttributes<HTMLPreElement> & { "data-source-line"?: unknown; "data-source-end-line"?: unknown }) {
    useContext(LanguageContext);
    const ref = useRef<HTMLPreElement>(null);
    const [copied, setCopied] = useState(false);

    const codeInfo = extractCodeChild(children);
    if (codeInfo && isMermaidLanguage(codeInfo.className)) {
        return (
            <MermaidBlock
                code={codeInfo.text}
                sourceLine={rest["data-source-line"]}
                sourceEndLine={rest["data-source-end-line"]}
            />
        );
    }

    const handleCopy = async () => {
        const text = ref.current?.innerText ?? ref.current?.textContent ?? "";
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
        } catch {
            previewNotice(t("mermaid.copyFailed"));
        }
    };

    return (
        <div className="code-block">
        <div className="code-block-inner relative group">
            <button
                type="button"
                onClick={handleCopy}
                aria-label={copied ? t("common.copied") : t("preview.copyCode")}
                className={`absolute top-2 right-2 z-10 px-2 py-1 text-[11px] rounded bg-[var(--bg-secondary)] border border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-opacity ${
                    // Hover-only = unreachable on touch; keep it visible there.
                    IS_MOBILE ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                }`}
            >
                {copied ? t("common.copied") : t("common.copy")}
            </button>
            <pre ref={ref} {...rest}>{children}</pre>
        </div>
        </div>
    );
}

// These shortcuts go to the window even from a text input. Flush any
// unfinished entry before the session takes its save/close snapshot. FM-08.
function propertyShortcut(e: React.KeyboardEvent<HTMLInputElement>) {
    return (["save", "saveAs", "closeTab", "newFile", "openFile", "toggleMode", "toggleSplit",
        "nextTab", "prevTab", "nextTabAlt", "prevTabAlt", "nextTabPage", "prevTabPage",
        "navBack", "navForward", "reopenClosedTab"] as const).some((id) => matchesBinding(e.nativeEvent, id));
}

function FrontmatterScalarInput({
    name,
    value,
    onCommit,
}: {
    name: string;
    value: string | number;
    onCommit: (expected: FrontmatterValue, next: FrontmatterValue) => boolean;
}) {
    // Commit valid input as it is typed, including before native window close.
    // Split view may still show the previous value for a frame. Compare each
    // keystroke with the last accepted value, never a stale rendered header.
    const expected = useRef(value);
    const [draft, setDraft] = useState(String(value));
    const [error, setError] = useState("");
    useEffect(() => {
        if (error) return;
        expected.current = value;
        setDraft(String(value));
    }, [value]);

    const commit = (raw: string) => {
        const next = typeof value === "number" ? Number(raw) : raw;
        if (typeof next === "number" && (!Number.isFinite(next) || raw.trim() === "" ||
            (Number.isInteger(next) && !Number.isSafeInteger(next)) || String(next) !== raw.trim())) {
            setError(t("preview.propertyInvalid"));
            return false;
        }
        if (next !== expected.current && !onCommit(expected.current, next)) {
            setError(t("preview.propertyConflict"));
            return false;
        }
        expected.current = next;
        setError("");
        return true;
    };
    return (
        <>
            <input
                type="text"
                inputMode={typeof value === "number" ? "decimal" : undefined}
                aria-label={name}
                aria-invalid={!!error}
                value={draft}
                onChange={(e) => {
                    setDraft(e.currentTarget.value);
                    if (!(e.nativeEvent as InputEvent).isComposing) commit(e.currentTarget.value);
                }}
                onCompositionEnd={(e) => commit(e.currentTarget.value)}
                onBlur={(e) => commit(e.currentTarget.value)}
                onKeyDown={(e) => {
                    if (e.key === "Escape" && error && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        e.stopPropagation();
                        expected.current = value;
                        setDraft(String(value));
                        setError("");
                        return;
                    }
                    const done = e.key === "Enter" && !e.nativeEvent.isComposing;
                    if (!done && !propertyShortcut(e)) return;
                    if (e.nativeEvent.isComposing || !commit(e.currentTarget.value)) {
                        e.preventDefault();
                        e.stopPropagation();
                    } else if (done) e.currentTarget.blur();
                }}
                className="w-full min-h-8 px-2 py-0.5 text-sm bg-transparent border-b border-transparent hover:border-[var(--border)] focus:border-[var(--accent)] outline-none text-[var(--text-primary)]"
            />
            {error && <span role="alert" className="block text-xs">{error}</span>}
        </>
    );
}

function FrontmatterArrayInput({
    name,
    value,
    onCommit,
}: {
    name: string;
    value: string[];
    onCommit: (expected: string[], next: string[]) => boolean;
}) {
    const { t } = useI18n();
    // FM-08. Keep the snapshot from the first keystroke. A deferred Split
    // render mustn't silently rebase a draft onto a different set of chips.
    const expected = useRef<string[] | null>(null);
    const [conflict, setConflict] = useState(false);
    const reset = (input: HTMLInputElement) => {
        input.value = "";
        expected.current = null;
        setConflict(false);
    };
    const commit = (input: HTMLInputElement) => {
        const item = input.value.trim();
        const previous = expected.current ?? value;
        if (item && !onCommit(previous, [...previous, item])) {
            setConflict(true);
            return false;
        }
        reset(input);
        return true;
    };
    return (
        <>
            <input
                type="text"
                placeholder={t("preview.addValue")}
                aria-label={t("preview.addValueAria", { key: name })}
                aria-invalid={conflict}
                onChange={(e) => {
                    if (e.currentTarget.value) expected.current ??= value;
                    else reset(e.currentTarget);
                }}
                onBlur={(e) => commit(e.currentTarget)}
                onKeyDown={(e) => {
                    if (e.key === "Escape" && !e.nativeEvent.isComposing && e.currentTarget.value) {
                        e.preventDefault();
                        e.stopPropagation();
                        reset(e.currentTarget);
                        return;
                    }
                    const done = e.key === "Enter" && !e.nativeEvent.isComposing;
                    if (!done && !propertyShortcut(e)) return;
                    if (e.nativeEvent.isComposing || !commit(e.currentTarget)) {
                        e.preventDefault();
                        e.stopPropagation();
                    }
                }}
                className="px-1.5 py-0.5 text-xs bg-transparent border border-dashed border-[var(--border)] rounded-[var(--radius-sm)] text-[var(--text-secondary)] outline-none focus:border-[var(--accent)] min-h-8 w-24 max-w-full"
            />
            {conflict && <span role="alert" className="block text-xs">{t("preview.propertyConflict")}</span>}
        </>
    );
}

/** Render YAML frontmatter as a collapsible, editable metadata card. */
function FrontmatterCard({
    data,
    complexKeys = [],
    editable,
    onChangeKey,
}: {
    data: Record<string, FrontmatterValue>;
    complexKeys?: readonly string[];
    editable: boolean;
    onChangeKey?: (key: string, expected: FrontmatterValue, next: FrontmatterValue) => boolean;
}) {
    const { t } = useI18n();
    const [collapsed, setCollapsed] = useState(false);
    const [conflictKey, setConflictKey] = useState<string | null>(null);
    const complexSet = new Set(complexKeys);
    const entries = Object.entries(data);
    if (entries.length === 0) return null;

    const updateKey = (k: string, v: FrontmatterValue) => {
        const ok = !!onChangeKey?.(k, data[k], v);
        setConflictKey(ok ? null : k);
        return ok;
    };

    const renderValue = (k: string, v: FrontmatterValue) => {
        const keyEditable = editable && !complexSet.has(k);
        if (Array.isArray(v)) {
            return (
                <div className="flex flex-wrap gap-1 items-center">
                    {v.map((item, i) => (
                        <span key={i} className="max-w-full px-2 py-0.5 text-xs bg-[var(--bg-hover)] rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[var(--text-primary)] flex items-center gap-1">
                            <span className="min-w-0 [overflow-wrap:anywhere]">{item}</span>
                            {keyEditable && (
                                <button
                                    type="button"
                                    onClick={() => updateKey(k, v.filter((_, idx) => idx !== i))}
                                    aria-label={t("preview.removeValue", { value: item })}
                                    className="panel-close shrink-0 min-w-7 min-h-7 opacity-75 hover:opacity-100 focus-visible:opacity-100"
                                >
                                    <CloseIcon size={16} />
                                </button>
                            )}
                        </span>
                    ))}
                    {keyEditable && (
                        <FrontmatterArrayInput
                            name={k}
                            value={v}
                            onCommit={(expected, next) => !!onChangeKey?.(k, expected, next)}
                        />
                    )}
                </div>
            );
        }
        if (typeof v === "boolean") {
            if (keyEditable) {
                return (
                    <button
                        type="button"
                        onClick={() => updateKey(k, !v)}
                        className={`frontmatter-switch relative inline-block w-9 h-5 rounded-full transition-colors ${v ? "bg-[var(--accent)]" : "bg-[var(--border)]"}`}
                        role="switch"
                        aria-checked={v}
                        aria-label={k}
                    >
                        <span className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform ${v ? "translate-x-4" : ""}`} />
                    </button>
                );
            }
            return <span className="text-xs font-mono">{v ? "true" : "false"}</span>;
        }
        if (keyEditable) {
            return (
                <FrontmatterScalarInput
                    name={k}
                    value={v}
                    onCommit={(expected, next) => !!onChangeKey?.(k, expected, next)}
                />
            );
        }
        return <span className="text-sm">{String(v)}</span>;
    };

    return (
        <div className="mb-6 border border-[var(--border)] rounded-[var(--radius-md)] overflow-hidden bg-[var(--bg-secondary)]">
            <button
                type="button"
                onClick={(event) => {
                    // Some browsers don't focus clicked buttons. Commit the
                    // focused entry before hiding it and retain refused drafts.
                    event.currentTarget.parentElement?.querySelector<HTMLInputElement>("input:focus")?.blur();
                    setCollapsed((c) => !c);
                }}
                className="w-full flex items-center justify-between px-4 py-2 text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider hover:bg-[var(--bg-hover)] transition-colors"
                aria-expanded={!collapsed}
            >
                <span className="flex items-center gap-2">
                    <span aria-hidden="true" className="material-symbols-outlined text-[16px]">tune</span>
                    {t("preview.properties")}
                </span>
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">
                    {collapsed ? "expand_more" : "expand_less"}
                </span>
            </button>
            <div hidden={collapsed} className="px-4 py-3 border-t border-[var(--border-subtle)]">
                <dl className="grid grid-cols-[fit-content(35%)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm items-center [overflow-wrap:anywhere]">
                    {entries.map(([k, v]) => (
                        <div key={k} className="contents">
                            <dt className="min-w-0 font-mono text-xs text-[var(--text-muted)]">{k}</dt>
                            <dd className="min-w-0 text-[var(--text-primary)]">
                                {renderValue(k, v)}
                                {conflictKey === k && <span role="alert" className="block text-xs">{t("preview.propertyConflict")}</span>}
                            </dd>
                        </div>
                    ))}
                </dl>
            </div>
        </div>
    );
}

/** Source line (body-relative, 1-based) of the enclosing list item. Set by the
 *  custom `li` renderer; lets a task checkbox identify which source line it
 *  represents without render-order counters, which mis-address tasks when
 *  StrictMode/concurrent React re-runs renderers out of lockstep with the
 *  component body (PREVIEW-07). */
const TaskLineContext = createContext<number | null>(null);
/** The task's own words, read out with its checkbox: a bare "checkbox, not
 *  checked" tells a screen-reader user nothing. A11Y-04. */
const TaskNameContext = createContext<string | undefined>(undefined);

/** Ref-backed action bag so module-scope renderers (`MARKDOWN_COMPONENTS`)
 *  invoke the latest callbacks without recreating component maps or triggering
 *  context re-renders (PERF-A2). */
interface PreviewActions {
    /** False when nothing was written; the box then stays as it was. */
    handleTaskToggle: (bodyLine: number, checked: boolean) => boolean;
    onWikilinkClick?: (target: string) => void;
    onNavigateRelative?: (href: string) => void;
    mainRef: React.RefObject<HTMLElement | null>;
}
const PreviewActionsContext = createContext<React.RefObject<PreviewActions> | null>(null);
/** Consumed ONLY by ImgRenderer / LocalImage so switching directories never
 *  re-renders non-image markdown blocks (PERF-A2). */
const BaseDirContext = createContext<string | null>(null);
const InsideLinkContext = createContext(false);
const TasksEditableContext = createContext(false);

/** Interactive task checkbox — local optimistic state, parent writes to source. */
function InteractiveTaskCheckbox({ initialChecked }: { initialChecked: boolean }) {
    const line = useContext(TaskLineContext);
    const name = useContext(TaskNameContext);
    const actionsRef = useContext(PreviewActionsContext);
    const editable = useContext(TasksEditableContext);
    const [checked, setChecked] = useState(initialChecked);
    useEffect(() => setChecked(initialChecked), [initialChecked]);
    return (
        <input
            type="checkbox"
            aria-label={name || t("formatToolbar.taskList")}
            checked={checked}
            // Without a source line we can't write back; stay inert rather than
            // flipping a checkbox the document won't remember.
            disabled={!editable || line == null}
            onChange={(e) => {
                if (line == null) return;
                const next = e.target.checked;
                // The li line is relative to its render block (PERF-02).
                const offset = Number(e.currentTarget.closest("[data-line-offset]")?.getAttribute("data-line-offset")) || 0;
                // Never show a tick the note did not get. TASK-02.
                if (actionsRef?.current.handleTaskToggle(line + offset, next)) setChecked(next);
            }}
            className="me-2 cursor-pointer accent-[var(--accent)]"
        />
    );
}

/** Heading with click-to-copy permalink (GitHub-style). */
function HeadingWithAnchor(
    props: { level: 1 | 2 | 3 | 4 | 5 | 6 } & React.HTMLAttributes<HTMLHeadingElement>
) {
    useContext(LanguageContext);
    const { level, children, className, id: assignedId, ...rest } = props;
    const text = nodeText(children);
    // rehypeHeadingIds assigns a unique, deduped id on the hast node; prefer it
    // so the element id and the copy-link below always agree. Fall back to a raw
    // slug only if the plugin somehow didn't run. NAV-02.
    const id = assignedId ?? slugify(text);
    const [copied, setCopied] = useState(false);
    const handleClick = async (e: React.MouseEvent<HTMLButtonElement>) => {
        // The DOM id, not the prop: dedupeHeadingIds may have suffixed it.
        const el = e.currentTarget.closest<HTMLElement>("h1, h2, h3, h4, h5, h6");
        const domId = el?.id || id;
        el?.scrollIntoView({ behavior: scrollMotion(), block: "start" });
        // Also copy a link to this section. Scrolling a heading to itself is a
        // ~0px move when it's already at the top of the viewport, so without this
        // the click looks like it "does nothing"; the clipboard copy + icon swap
        // give the action visible feedback. Mirrors CodeBlock's copy pattern.
        try {
            await navigator.clipboard.writeText(`#${domId}`);
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
        } catch {
            previewNotice(t("mermaid.copyFailed"));
        }
    };
    const inner = (
        <>
            <span>{children}</span>
            <button
                type="button"
                onClick={handleClick}
                aria-label={copied ? t("preview.headingCopied") : t("preview.copyHeadingAria", { title: text })}
                title={copied ? t("preview.headingCopied") : t("preview.copyHeadingTitle")}
                className={`shrink-0 min-w-7 min-h-7 text-[var(--text-muted)] hover:text-[var(--accent-ink)] focus-visible:opacity-100 transition-opacity ${
                    IS_MOBILE ? "opacity-100" : "opacity-0 group-hover/heading:opacity-60 hover:!opacity-100"
                }`}
            >
                <span className="material-symbols-outlined" style={{ fontSize: "0.7em", verticalAlign: "middle" }} aria-hidden="true">{copied ? "check" : "link"}</span>
            </button>
        </>
    );
    const sharedProps = {
        id,
        "data-heading-id": id,
        ...rest,
        className: `${className ?? ""} group/heading flex items-baseline gap-2`,
    };
    switch (level) {
        case 1: return <h1 {...sharedProps}>{inner}</h1>;
        case 2: return <h2 {...sharedProps}>{inner}</h2>;
        case 3: return <h3 {...sharedProps}>{inner}</h3>;
        case 4: return <h4 {...sharedProps}>{inner}</h4>;
        case 5: return <h5 {...sharedProps}>{inner}</h5>;
        case 6: return <h6 {...sharedProps}>{inner}</h6>;
    }
}

// Stable, stateless renderers hoisted to module scope so their identity never
// changes across renders — react-markdown then won't remount these node types
// when the components map is rebuilt (e.g. on file change). PREVIEW-06.
// `node` (react-markdown's hast node) must not reach the DOM: it rendered as
// node="[object Object]" on every <pre>. EXPORT-06.
const PreRenderer = ({ node, ...props }: React.HTMLAttributes<HTMLPreElement> & { node?: unknown }) => <CodeBlock {...props} />;
// react-markdown passes its hast `node` as a prop; spreading it onto the DOM
// rendered node="[object Object]" on every heading (and into exports), so
// the renderers drop it. EXPORT-06.
type HeadingProps = React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown };
const H1Renderer = ({ node, ...props }: HeadingProps) => <HeadingWithAnchor level={1} {...props} />;
const H2Renderer = ({ node, ...props }: HeadingProps) => <HeadingWithAnchor level={2} {...props} />;
const H3Renderer = ({ node, ...props }: HeadingProps) => <HeadingWithAnchor level={3} {...props} />;
const H4Renderer = ({ node, ...props }: HeadingProps) => <HeadingWithAnchor level={4} {...props} />;
const H5Renderer = ({ node, ...props }: HeadingProps) => <HeadingWithAnchor level={5} {...props} />;
const H6Renderer = ({ node, ...props }: HeadingProps) => <HeadingWithAnchor level={6} {...props} />;
// Wide tables scroll left/right INSIDE their own box (like code blocks do)
// instead of stretching the whole document — a table wider than the column
// used to make the entire preview pannable sideways, so a vertical reading
// scroll kept drifting into empty space. Module-scope for renderer identity
// stability (PREVIEW-06).
const TableRenderer = ({ node: _node, ...props }: React.HTMLAttributes<HTMLTableElement> & { node?: unknown }) => (
    <div className="table-scroll">
        <table {...props} />
    </div>
);

// PERF-A2: module-scope renderers so component identity is globally constant
// across all documents, edits, and directory changes.
function ImgRenderer({ src, alt, node: _node, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { node?: unknown }) {
    const baseDir = useContext(BaseDirContext);
    return <LocalImage src={src || ""} alt={alt ?? ""} baseDir={baseDir} {...props} />;
}

function AnchorRenderer({ href, children: content, node: _node, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) {
    const children = <InsideLinkContext.Provider value={true}>{content}</InsideLinkContext.Provider>;
    const actionsRef = useContext(PreviewActionsContext);
    useContext(LanguageContext);
    // Wikilink: open same-folder file via callback
    if (href && href.startsWith("wikilink:")) {
        const target = decodeMarkdownPath(href.slice("wikilink:".length));
        return (
            <a
                {...rest}
                href="#"
                // Copy and export remove the internal target but keep
                // the label's formatting and pictures.
                data-wikilink={target}
                onClick={(e) => {
                    e.preventDefault();
                    actionsRef?.current.onWikilinkClick?.(target);
                }}
                className="text-[var(--syntax-link)] border-b border-dashed border-[var(--syntax-link)] hover:opacity-80"
                title={t("preview.openNote", { target })}
            >
                {children}
            </a>
        );
    }
    // In-page hash link (#section). The Tauri webview's URL doesn't
    // play well with native hash navigation, so we scroll explicitly.
    // Falls back to a fuzzy heading-text match when the slug doesn't
    // exactly match an existing id (different markdown anchor styles).
    if (href && href.startsWith("#")) {
        return (
            <a
                {...rest}
                href={href}
                onClick={(e) => {
                    e.preventDefault();
                    const id = decodeMarkdownPath(href.slice(1));
                    const container = actionsRef?.current.mainRef.current ?? null;
                    const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
                        ? CSS.escape(id)
                        : id.replace(/([^\w-])/g, "\\$1");
                    const find = (): HTMLElement | null => id
                        ? (container
                            ? container.querySelector<HTMLElement>(`#${escapedId}`)
                            : document.getElementById(id))
                        : null;
                    let el = find();
                    if (!el && id) {
                        // The target may be in the part still to come. PERF-D1.
                        window.dispatchEvent(new CustomEvent(RENDER_ALL_EVENT));
                        el = find();
                    }
                    if (!el && id) {
                        // Fuzzy fallback: find a heading whose textContent
                        // slugifies to a string containing the requested id.
                        const needle = id.toLowerCase().replace(/-/g, " ").trim();
                        const headings = (container ?? document).querySelectorAll<HTMLElement>(
                            ".markdown-body h1, .markdown-body h2, .markdown-body h3, .markdown-body h4, .markdown-body h5, .markdown-body h6"
                        );
                        for (const h of headings) {
                            const text = (h.querySelector(":scope > span")?.textContent ?? h.textContent ?? "").toLowerCase();
                            if (text.includes(needle) || needle.includes(text.trim())) {
                                el = h;
                                break;
                            }
                        }
                    }
                    if (el) window.dispatchEvent(new CustomEvent("paperling:record-nav"));
                    if (!el && id) previewNotice(t("toast.noAnchor", { anchor: id }), "info");
                    el?.scrollIntoView?.({ behavior: scrollMotion(), block: "start" });
                }}
            >
                {children}
            </a>
        );
    }
    // Route the same relative note types in the Reader and source editor.
    if (href && actionsRef?.current.onNavigateRelative && isRelativeNoteHref(href)) {
        const targetHref = href;
        return (
            <a
                {...rest}
                // Keep the real relative href (not "#"): exports capture
                // this DOM verbatim, so the link stays alive in exported
                // HTML while in-app clicks still route through the
                // callback below. EXPORT-04.
                href={targetHref}
                data-relative-md="true"
                onClick={(e) => {
                    e.preventDefault();
                    actionsRef?.current.onNavigateRelative?.(targetHref);
                }}
                // onClick never sees middle-click; with a real href the
                // webview would otherwise get a new-window request for
                // tauri.localhost/<file>.md.
                onAuxClick={(e) => e.preventDefault()}
            >
                {children}
            </a>
        );
    }
    // External http(s) and mailto links — route through the OS default
    // handler so the webview itself doesn't navigate away from the app.
    // Every OTHER relative target (report.pdf, results.csv, img.png…)
    // gets preventDefault unconditionally: leaving its href live let a
    // plain click navigate the whole webview to tauri.localhost/<file>
    // and blank the app. NAV-07.
    const isExternal = !!href && /^(https?:|mailto:)/i.test(href);
    return (
        <a
            href={href}
            {...rest}
            onAuxClick={(event) => event.preventDefault()}
            {...(isExternal
                ? { rel: "noopener noreferrer", target: "_blank" }
                : {})}
            onClick={(e) => {
                e.preventDefault();
                if (!isExternal || !href) { previewNotice(t("toast.notesOnly"), "info"); return; }
                openUrl(href).catch(() => previewNotice(t("toast.notesOnly")));
            }}
        >
            {children}
        </a>
    );
}

function ParagraphRenderer({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLParagraphElement> & { node?: unknown }) {
    return typeof children === "string" && isTocMarker(children) ? <TocBlock {...rest} /> : <p {...rest}>{children}</p>;
}

// Every list item publishes its source line for task checkboxes below it.
// The li node is a real source node and always carries a position; the
// checkbox <input> is SYNTHESIZED by remark-gfm and carries none, so the
// line must come from here (PREVIEW-07).
function ListItemRenderer({ node, children, ...rest }: React.LiHTMLAttributes<HTMLLIElement> & { node?: { position?: { start?: { line?: number } } } }) {
    const content = (
        <TaskLineContext.Provider value={node?.position?.start?.line ?? null}>
            {children}
        </TaskLineContext.Provider>
    );
    // Nested items are read with their own boxes, so only the first line names
    // this one.
    const isTask = rest.className?.includes("task-list-item");
    return (
        <li {...rest}>
            {isTask
                ? <TaskNameContext.Provider value={nodeText(children).trim().split("\n")[0] || undefined}>{content}</TaskNameContext.Provider>
                : content}
        </li>
    );
}

// Interactive task checkbox: remarkGfm renders <input type="checkbox" disabled />.
// Identified by its SOURCE LINE (via TaskLineContext from the enclosing li),
// which is stable no matter how many render passes run (PREVIEW-07).
function InputRenderer({ type, checked, node: _node, ...rest }: React.InputHTMLAttributes<HTMLInputElement> & { node?: unknown }) {
    if (type !== "checkbox") return <input type={type} checked={checked} {...rest} />;
    return <InteractiveTaskCheckbox initialChecked={!!checked} />;
}

function TagRenderer({ node: _node, ...props }: React.HTMLAttributes<HTMLSpanElement> & ExtraProps) {
    const linked = useContext(InsideLinkContext);
    if (!props.className?.split(/\s+/).includes("md-tag") || linked) return <span {...props} />;
    return <span {...props} role="button" tabIndex={0} onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.currentTarget.click();
        }
    }} />;
}

const MARKDOWN_COMPONENTS = {
    span: TagRenderer,
    img: ImgRenderer,
    a: AnchorRenderer,
    pre: PreRenderer,
    ol: OrderedList,
    table: TableRenderer,
    h1: H1Renderer,
    h2: H2Renderer,
    h3: H3Renderer,
    h4: H4Renderer,
    h5: H5Renderer,
    h6: H6Renderer,
    p: ParagraphRenderer,
    li: ListItemRenderer,
    input: InputRenderer,
} as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type FrozenMarkdownProcessor = { parse: (file: VFile) => any; runSync: (tree: any, file: VFile) => any };

/** Build ONE frozen unified processor shared across all blocks in a render
 *  (PERF-A1). Preserves the exact plugin order and `rehypeRaw -> rehypeSanitize`
 *  security boundary byte-for-byte. */
function buildMarkdownProcessor(
    mathPlugins: PluginPair | null,
    textDirection: TextDirection,
    emojiNames: EmojiNames | null,
): FrozenMarkdownProcessor {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p: any = unified()
        .use(remarkParse)
        .use(remarkGfm, GFM_OPTIONS);
    if (mathPlugins) p.use(mathPlugins.remark);
    p.use(remarkFlexibleMarkers)
        .use(remarkSupersub)
        .use(remarkDefinitionList)
        .use(remarkCustomHeadingId)
        .use(remarkNoteSyntax)
        .use(remarkRehype, { ...REMARK_REHYPE_OPTIONS, allowDangerousHtml: true })
        .use(rehypeRaw)
        .use(rehypeSanitize, SANITIZE_SCHEMA);
    if (mathPlugins) p.use(mathPlugins.rehype, { maxSize: 500, maxExpand: 100 });
    p.use(rehypeLazyHighlight)
        .use(rehypeSourceLine)
        .use(rehypeHeadingIds);
    // rehypeEmoji stays behind rehypeHeadingIds: see utils/emoji.ts.
    if (emojiNames) p.use(rehypeEmoji, { names: emojiNames });
    // rehypeBlockDirection (BIDI-01) runs last, after sanitize, and only in
    // "auto": a forced direction is a single `dir` on .markdown-body instead.
    if (textDirection === "auto") p.use(rehypeBlockDirection);
    return p.freeze() as FrozenMarkdownProcessor;
}

/** Lightweight frozen processor for `[TOC]` lists (no rehypeRaw, no line anchors). */
function buildTocProcessor(
    mathPlugins: PluginPair | null,
    emojiNames: EmojiNames | null,
): FrozenMarkdownProcessor {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p: any = unified()
        .use(remarkParse)
        .use(remarkGfm, GFM_OPTIONS);
    if (mathPlugins) p.use(mathPlugins.remark);
    p.use(remarkFlexibleMarkers)
        .use(remarkSupersub)
        .use(remarkDefinitionList)
        .use(remarkCustomHeadingId)
        .use(remarkNoteSyntax)
        .use(remarkRehype, { ...REMARK_REHYPE_OPTIONS, allowDangerousHtml: true });
    if (emojiNames) p.use(rehypeEmoji, { names: emojiNames });
    return p.freeze() as FrozenMarkdownProcessor;
}

/** Run the shared frozen processor, apply `mdUrlTransform` to URL attributes
 *  (matching react-markdown's `post()`), and convert HAST -> React elements. */
function renderMarkdownWithProcessor(processor: FrozenMarkdownProcessor, text: string) {
    const run = (source: string) => {
        const file = new VFile(source);
        return processor.runSync(processor.parse(file), file);
    };
    // PERF-D2: a very long table is parsed in batches, each through the whole
    // pipeline (sanitizer included), then put back together.
    const batches = splitLargeTable(text);
    const tree = (batches && joinTableTrees(batches.parts.map(run), batches.lineCount)) ?? run(text);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    visit(tree, (node: any, index: number | undefined, parent: any) => {
        if (node.type === "raw" && parent && typeof index === "number") {
            parent.children[index] = { type: "text", value: node.value };
            return index;
        }
        if (node.type === "element" && node.properties) {
            for (const key in urlAttributes) {
                if (
                    Object.prototype.hasOwnProperty.call(urlAttributes, key) &&
                    Object.prototype.hasOwnProperty.call(node.properties, key)
                ) {
                    const test = (urlAttributes as Record<string, readonly string[] | null>)[key];
                    if (test === null || test.includes(node.tagName)) {
                        node.properties[key] = mdUrlTransform(String(node.properties[key] || ""));
                    }
                }
            }
        }
    });
    return toJsxRuntime(tree, {
        Fragment,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        components: MARKDOWN_COMPONENTS as any,
        ignoreInvalidStyle: true,
        jsx,
        jsxs,
        passKeys: true,
        passNode: true,
    });
}

/** PERF-A4: reconcile chunk React keys across edits via prefix/suffix matching
 *  so editing 1 chunk preserves its key (reconciling in place instead of
 *  unmounting/remounting LocalImage and MermaidBlock on every keystroke). */
export function reconcileBlockKeys(
    prev: readonly { text: string; stableKey: string }[] | null,
    next: readonly MarkdownChunk[],
    allocKey: () => string,
): { text: string; stableKey: string; lineOffset: number }[] {
    const nLen = next.length;
    if (!prev || prev.length === 0) {
        return next.map((b) => ({ text: b.text, stableKey: allocKey(), lineOffset: b.lineOffset }));
    }
    const keys = new Array<string | undefined>(nLen);
    const pLen = prev.length;
    let p = 0;
    while (p < pLen && p < nLen && prev[p].text === next[p].text) {
        keys[p] = prev[p].stableKey;
        p++;
    }
    let pEnd = pLen;
    let nEnd = nLen;
    while (pEnd > p && nEnd > p && prev[pEnd - 1].text === next[nEnd - 1].text) {
        keys[nEnd - 1] = prev[pEnd - 1].stableKey;
        pEnd--;
        nEnd--;
    }
    // Middle changed region [p..pEnd) vs [p..nEnd): first match identical texts,
    // then pair remaining slots positionally so in-place edits keep their key.
    if (p < nEnd) {
        const byText = new Map<string, number[]>();
        for (let i = p; i < pEnd; i++) {
            const list = byText.get(prev[i].text);
            if (list) list.push(i);
            else byText.set(prev[i].text, [i]);
        }
        const usedPrev = new Uint8Array(pEnd - p);
        for (let j = p; j < nEnd; j++) {
            const matches = byText.get(next[j].text);
            if (matches && matches.length > 0) {
                const pi = matches.shift()!;
                usedPrev[pi - p] = 1;
                keys[j] = prev[pi].stableKey;
            }
        }
        let cursor = p;
        for (let j = p; j < nEnd; j++) {
            if (keys[j] !== undefined) continue;
            while (cursor < pEnd && usedPrev[cursor - p]) cursor++;
            if (cursor < pEnd) {
                usedPrev[cursor - p] = 1;
                keys[j] = prev[cursor].stableKey;
                cursor++;
            } else {
                keys[j] = allocKey();
            }
        }
    }
    return next.map((b, i) => ({
        text: b.text,
        stableKey: keys[i]!,
        lineOffset: b.lineOffset,
    }));
}

/** What a `[TOC]` paragraph renders. Context, so it follows heading edits in
 *  other blocks without re-rendering the marker's whole block. */
const TocContext = createContext<{ markdown: string; processor: FrozenMarkdownProcessor } | null>(null);

/**
 * `[TOC]` swaps at the paragraph, not by rewriting the source text: the block
 * must keep its line count, or data-source-line would point the Reader's
 * in-place editing at the wrong lines. The list carries no line anchors, and
 * <nav> is not a block Reader editing accepts. TOC-05.
 */
function TocBlock(props: React.HTMLAttributes<HTMLElement>) {
    const toc = useContext(TocContext);
    useContext(LanguageContext);
    return (
        <nav {...props} className="md-toc" aria-label={t("toc.ariaLabel")}>
            {toc?.markdown && <MarkdownBlock text={toc.markdown} processor={toc.processor} />}
        </nav>
    );
}

/** One independently rendered markdown block (PERF-02 + PERF-A1). Memoized on
 *  its text and the shared frozen processor, so an edit elsewhere in the
 *  document never re-parses it. */
const MarkdownBlock = memo(function MarkdownBlock({
    text,
    processor,
}: {
    text: string;
    processor: FrozenMarkdownProcessor;
}) {
    return renderMarkdownWithProcessor(processor, text);
});

function MarkdownPreviewImpl({
    content,
    visible = true,
    liveContent,
    allowReaderEditing = true,
    allowPropertyEditing = true,
    onLineChange,
    filePath,
    readableLineLength = true,
    markdownBodyRef,
    textDirection = "auto",
    onContentChange,
    getLiveContent,
    onScrollFraction,
    registerScroller,
    onWikilinkClick,
    onNavigateRelative,
    onRendered,
    docKey = null,
    docSwapId = 0,
    onReaderSelection,
}: MarkdownPreviewProps) {
    const { locale } = useI18n();
    const mainRef = useRef<HTMLElement>(null);
    // Per-tab reading positions (see the SWITCH-01 layout effect below).
    const scrollByKeyRef = useRef(new Map<string, { top: number; line: number }>());
    const lastTopLineRef = useRef(1);
    // How much of a long note is in the DOM. PERF-D1.
    const [renderWindow, setRenderWindow] = useState<RenderWindow>(FIRST_WINDOW);
    // Finishes a jump to a line that was not in the DOM yet.
    const awaitedJumpRef = useRef<{ line: number; land: (list: AnchorList) => void } | null>(null);
    const pendingLineRef = useRef<{ line: number; until: number } | null>(null);
    const cancelPendingJump = useCallback(() => {
        awaitedJumpRef.current = null;
        pendingLineRef.current = null;
    }, []);
    // A pending jump (including the delayed replay of a split handoff)
    // belongs to one committed document, in one visible pane.
    useLayoutEffect(cancelPendingJump, [docKey, docSwapId, visible, cancelPendingJump]);
    // Only ever grows within one note: a background step computed before a
    // jump must not take back what the jump brought in.
    const widenWindow = useCallback((to: RenderWindow) => setRenderWindow((prev) => (
        to.chars <= prev.chars && to.line <= prev.line
            ? prev
            : { chars: Math.max(prev.chars, to.chars), line: Math.max(prev.line, to.line) }
    )), []);
    const shownKeyRef = useRef(docKey);
    const restoredScrollRef = useRef(false);
    const [zoomImage, setZoomImage] = useState<{ src: string; alt: string } | null>(null);
    // READ-06: Reader editing is a session, not a mode. The setting only says
    // whether the double-click gesture is allowed; a session starts on that
    // double-click (or the palette command) and ends on "Stop editing", Escape,
    // a tab switch or leaving Reader. Outside a session the Reader has no
    // editing chrome at all, and a single click never makes text editable.
    const [readerAllowed, setReaderAllowed] = useState(getReaderEditing);
    const [readerSession, setReaderSession] = useState(false);
    const canEditInReader = visible && readerAllowed && !!allowReaderEditing && !!onContentChange;
    const readerEditing = readerSession && canEditInReader;
    const [readerLink, setReaderLink] = useState<string | null>(null);
    const [readerLinkError, setReaderLinkError] = useState("");

    // Latest content via ref so handleTaskToggle (and therefore the components
    // map) stays reference-stable across keystrokes — without this the map is
    // rebuilt every edit, forcing react-markdown to treat every renderer as new
    // and defeating the deferred render below. PREVIEW-06.
    const contentRef = useRef(liveContent ?? content);
    const renderedContentRef = useRef(content);
    const renderedRef = useRef({ content, fmOffset: 0 });
    // TASK-07: a suspended render is not what the user clicked. Publish
    // only after commit, before Reader's layout effect restores its caret.
    // The snapshot below is computed after consulting the editing session.
    useLayoutEffect(() => {
        contentRef.current = liveContent ?? content;
        renderedContentRef.current = rendered.content;
    });
    const reader = useReaderEditor({
        enabled: readerEditing,
        docKey, content: liveContent ?? content, contentRef, renderedContentRef, mainRef,
        getLiveContent, onChange: onContentChange, onRendered,
    });
    const editingBlock = !!reader.active;
    const readerRevision = reader.revision;
    const previewContent = reader.snapshot ?? content;
    const openReaderLink = () => { setReaderLink(reader.linkHref()); setReaderLinkError(""); };
    useEffect(() => { setReaderLink(null); setReaderLinkError(""); }, [docKey, reader.active?.element]);
    const readerFrozenRef = useRef(false);
    useEffect(() => {
        const refresh = () => setReaderAllowed(getReaderEditing());
        const start = () => {
            if (!canEditInReader) return;
            widenWindow(WHOLE_NOTE);
            setReaderSession(true);
        };
        window.addEventListener("paperling:reader-editing-toggle", refresh);
        window.addEventListener("paperling:reader-edit-start", start);
        return () => {
            window.removeEventListener("paperling:reader-editing-toggle", refresh);
            window.removeEventListener("paperling:reader-edit-start", start);
        };
    }, [canEditInReader, widenWindow]);
    // A session belongs to one note in one view.
    useEffect(() => { setReaderSession(false); }, [docKey, canEditInReader]);
    // Notify the shell only after the start handler and reset are in place.
    useEffect(() => {
        if (canEditInReader) window.dispatchEvent(new Event("paperling:reader-ready"));
    }, [canEditInReader, docKey]);
    const stopReaderEditing = () => { reader.finish(); setReaderSession(false); };
    const startReaderEditing = (target: HTMLElement, point: { x: number; y: number }) => {
        if (!canEditInReader || target.closest("a, button, input, [role=button], .mermaid-rendered")) return;
        // The hook reads `enabled` from the latest render, so the session has
        // to be committed before the block under the pointer can activate.
        // It also works on the whole note, never on a half-rendered one.
        if (!readerSession) flushSync(() => { widenWindow(WHOLE_NOTE); setReaderSession(true); });
        reader.begin(target, point);
    };

    // Listen for zoom requests from LocalImage clicks
    useEffect(() => {
        const handler = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail?.src) setZoomImage({ src: detail.src, alt: detail.alt || "" });
        };
        window.addEventListener("paperling:zoom", handler);
        return () => window.removeEventListener("paperling:zoom", handler);
    }, []);

    useEffect(() => { setZoomImage(null); }, [docKey]);
    useEffect(() => {
        if (!zoomImage && !readerEditing) return;
        const back = (event: Event) => {
            if (event.defaultPrevented || (!zoomImage && IS_MOBILE && document.querySelector("[data-panel]"))) return;
            // FIND-24. The phone shell closes Find after higher overlays.
            // A zoomed image is above it, the Reader session is underneath.
            if (!zoomImage && document.querySelector('.find-bar[role="dialog"]')) return;
            event.preventDefault();
            if (zoomImage) setZoomImage(null);
            else if (readerLink !== null) setReaderLink(null);
            else if (reader.active) reader.finish();
            else stopReaderEditing();
        };
        window.addEventListener("paperling:overlay-back", back);
        return () => window.removeEventListener("paperling:overlay-back", back);
    }, [zoomImage, readerEditing, readerLink, reader.active, reader.finish]);

    // EXPORT-14. The export/copy pipeline waits for a fresh render. Finish
    // the current block as Done would (input is already written to source),
    // keeping the session open. Don't dismiss an unsubmitted link form.
    useEffect(() => {
        if (!reader.frozen || readerLink !== null) return;
        const settle = () => reader.finish();
        window.addEventListener("paperling:load-all-images", settle);
        return () => window.removeEventListener("paperling:load-all-images", settle);
    }, [reader.frozen, reader.finish, readerLink]);

    // Esc closes the lightbox. It holds one control, so Tab stays on it, and
    // focus goes back to where it was afterwards. A11Y-04.
    const closeZoomRef = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        if (!zoomImage) return;
        const before = document.activeElement as HTMLElement | null;
        closeZoomRef.current?.focus();
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setZoomImage(null); }
            else if (e.key === "Tab") e.preventDefault();
        };
        window.addEventListener("keydown", onKey, true);
        return () => {
            window.removeEventListener("keydown", onKey, true);
            before?.focus?.({ preventScroll: true });
        };
    }, [zoomImage]);

    // Get the directory containing the markdown file
    const baseDir = useMemo(() => {
        if (!filePath) return null;
        const lastSep = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
        if (lastSep === 0 || (lastSep === 2 && /^[A-Za-z]:/.test(filePath))) return filePath.slice(0, lastSep + 1);
        return lastSep > 0 ? filePath.slice(0, lastSep) : null;
    }, [filePath]);

    // Toggle the task checkbox that starts on the given body-relative source
    // line — write back to the source markdown. Line-addressed via the AST
    // node position rather than a render-order counter: StrictMode/concurrent
    // React re-runs the components map an unpredictable number of times, so a
    // counter shared across render passes mis-addresses tasks (clicking task N
    // toggled task N+1). A line number identifies the task regardless of how
    // many times anything rendered.
    const handleTaskToggle = useCallback((bodyLine: number, checked: boolean) => {
        if (!onContentChange || readerFrozenRef.current) return false;
        // node positions are body-relative (frontmatter is stripped before
        // react-markdown sees the text) and 1-based.
        const { content: shown, fmOffset } = renderedRef.current;
        const next = setShownTask(shown, getLiveContent?.() ?? contentRef.current, bodyLine + fmOffset, checked);
        return next !== null && onContentChange(next) !== false;
    }, [getLiveContent, onContentChange]);

    // Ref-backed action bag for module-scope MARKDOWN_COMPONENTS (PERF-A2).
    const actionsRef = useRef<PreviewActions>({
        handleTaskToggle,
        onWikilinkClick,
        onNavigateRelative,
        mainRef,
    });
    useLayoutEffect(() => {
        readerFrozenRef.current = reader.frozen;
        actionsRef.current = { handleTaskToggle, onWikilinkClick, onNavigateRelative, mainRef };
    });

    // Parse YAML frontmatter once per content change. We render it as a
    // metadata card and pass the *body* (without the --- block) to the markdown
    // pipeline so the raw YAML doesn't appear as a thematic break + heading.
    // Frontmatter is stripped from the rendered body, so data-source-line values
    // are body-relative. Add the stripped line count back so the line we report
    // is CONTENT-relative — matching the editor caret line and the TOC's heading
    // lines (both computed from the full document). Without this the active TOC
    // entry is off by the number of frontmatter lines.
    const fmOffsetRef = useRef(0);

    const { body: parsedBody, data: frontmatter, complexKeys, hasFrontmatter, fmOffset } = useMemo(() => {
        const res = parseFrontmatter(previewContent);
        const offset = res.hasFrontmatter
            ? Math.max(0, countNewlines(previewContent) - countNewlines(res.body))
            : 0;
        return { ...res, fmOffset: offset };
    }, [previewContent]);

    // Pre-process wikilinks: [[Foo]] and [[Foo|alias]] → [alias](wikilink:Foo).
    // We use a custom href scheme so the link click handler can detect them
    // and load the target file, while keeping the source markdown portable
    // (the source still has [[Foo]] — only the rendered output uses the scheme).
    //
    // The rewrite is fence/code/math-aware: a single regex over the raw
    // document used to visibly corrupt code blocks and inline code that merely
    // CONTAIN "[[x]]" (preview and the Copy button both shipped the rewritten
    // text). Fenced blocks are skipped by line scanning; inline code spans and
    // math are protected by splitting the line on those spans first. NAV-08.
    const renderBody = useMemo(
        () => rewriteWikilinksOutsideCode(stripNoteComments(parsedBody)),
        [parsedBody],
    );

    // Lazy-load KaTeX only when the document actually contains math.
    // Heavy (~280kb) — keeping it out of the initial bundle is a real win.
    const [mathPlugins, setMathPlugins] = useState<PluginPair | null>(mathPluginsCache);
    useEffect(() => {
        if (mathPlugins) return;
        if (!hasMath(renderBody)) return;
        let cancelled = false;
        loadMathPlugins()
            .then((p) => { if (!cancelled) setMathPlugins(p); })
            .catch(() => { /* leave math literal if dynamic chunk fails to load */ });
        return () => { cancelled = true; };
    }, [renderBody, mathPlugins]);

    // Same for the emoji table, once a document looks like it has a :shortcode:.
    // Seed synchronously from emojiNamesCache so subsequent tabs skip a flash (PERF-C2).
    const [emojiNames, setEmojiNames] = useState<EmojiNames | null>(() => emojiNamesCache);
    useEffect(() => {
        if (emojiNames || !hasEmojiShortcode(renderBody)) return;
        let cancelled = false;
        loadEmojiNames().then((names) => { if (!cancelled) setEmojiNames(names); }).catch(() => { /* shortcodes stay as text */ });
        return () => { cancelled = true; };
    }, [renderBody, emojiNames]);

    // PERF-A1: build ONE shared frozen unified processor for the whole document.
    const processor = useMemo(
        () => buildMarkdownProcessor(mathPlugins, textDirection, emojiNames),
        [mathPlugins, textDirection, emojiNames],
    );
    const tocProcessor = useMemo(
        () => buildTocProcessor(mathPlugins, emojiNames),
        [mathPlugins, emojiNames],
    );

    // Render the heavy markdown tree from a deferred copy of the body, updated
    // inside a transition. A burst of edits (already coalesced by App's debounce)
    // never blocks the commit that paints the latest keystroke, and React can
    // interrupt + restart this reconcile if newer input arrives. PREVIEW-01.
    const [rendered, setRendered] = useState({ body: renderBody, content, fmOffset });
    // Tab switches and showing a frozen preview must commit the new body
    // before the shell measures source lines for its scroll handoff. A
    // transition would leave it measuring the previous (or empty) note.
    const [pane, setPane] = useState({
        docKey, visible, outgoing: null as { key: string; top: number; line: number } | null,
    });
    const switched = docKey !== pane.docKey;
    if (switched || visible !== pane.visible) {
        // The outgoing DOM can still be measured now, including a scroll
        // which hasn't fired an event. After commit a switch to Edit would
        // make clientHeight zero. Save this snapshot only if we commit.
        const outgoing = pane.visible && pane.docKey && mainRef.current
            ? { key: pane.docKey, top: mainRef.current.scrollTop, line: lastTopLineRef.current }
            : null;
        setPane({ docKey, visible, outgoing });
        if (switched || (visible && !reader.frozen)) setRendered({ body: renderBody, content, fmOffset });
    }
    if (switched) {
        // Render down to where this note was last read, not further. PERF-D1.
        const savedLine = (docKey && scrollByKeyRef.current.get(docKey)?.line) || 0;
        setRenderWindow({ ...FIRST_WINDOW, line: Math.max(0, savedLine - fmOffset) });
    }
    const renderedBody = rendered.body;
    useLayoutEffect(() => {
        fmOffsetRef.current = rendered.fmOffset;
        renderedRef.current = rendered;
    }, [rendered]);
    const [shownReaderRevision, setShownReaderRevision] = useState(readerRevision);
    if (!reader.frozen && shownReaderRevision !== readerRevision) {
        // Finishing/undoing replaces a DOM editing session in one commit. A
        // deferred rebuild would briefly show the old source or an empty note.
        setShownReaderRevision(readerRevision);
        setRendered({ body: renderBody, content, fmOffset });
    }
    const [, startBodyTransition] = useTransition();
    useEffect(() => {
        if (reader.frozen) return;
        startBodyTransition(() =>
            setRendered((prev) =>
                prev.body === renderBody && prev.content === content
                    ? prev
                    : { body: renderBody, content, fmOffset },
            ),
        );
        // `content` counts too: a new property changes no visible text but moves
        // every line, and a click then ticked the task below. TASK-06.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [renderBody, content, readerRevision]);
    // After commit: the DOM now shows `rendered.content`. EXPORT-07.
    const onRenderedRef = useRef(onRendered);
    useLayoutEffect(() => { onRenderedRef.current = onRendered; }, [onRendered]);
    // Top-level blocks of the body (null = render it whole, e.g. footnotes).
    // PERF-02 + PERF-A4: stabilize chunk React keys across in-place edits.
    const rawBlocks = useMemo(() => splitMarkdownBlocks(renderedBody), [renderedBody]);
    const prevBlocksRef = useRef<{ docKey: string | null; list: { text: string; stableKey: string }[] } | null>(null);
    const nextKeyIdRef = useRef(0);
    const blocks = useMemo(() => {
        if (!rawBlocks) {
            prevBlocksRef.current = null;
            return null;
        }
        const prev = prevBlocksRef.current?.docKey === docKey ? prevBlocksRef.current.list : null;
        const reconciled = reconcileBlockKeys(prev, rawBlocks, () => `b${++nextKeyIdRef.current}`);
        prevBlocksRef.current = { docKey, list: reconciled };
        return reconciled;
    }, [rawBlocks, docKey]);

    // PERF-D1: a long note goes into the DOM from the top down, the first
    // screens at once and the rest in background steps.
    const visibleCount = useMemo(() => (blocks ? visibleBlockCount(blocks, renderWindow) : 0), [blocks, renderWindow]);
    const wholeNoteShown = !blocks || visibleCount === blocks.length;
    // SYNC-03. Interpolate the last visible block only to the first line
    // still missing. The full document may contain thousands more lines.
    // The body, not the latest keystroke, owns the committed line count.
    const lineCount = useMemo(() => {
        const next = blocks?.[visibleCount];
        return next ? next.lineOffset + rendered.fmOffset : countNewlines(rendered.content) + 1;
    }, [blocks, visibleCount, rendered]);
    const wholeNoteShownRef = useRef(wholeNoteShown);
    const visibleRef = useRef(visible);
    useLayoutEffect(() => {
        wholeNoteShownRef.current = wholeNoteShown;
        visibleRef.current = visible;
    }, [wholeNoteShown, visible]);
    const visibleBlocks = useMemo(() => (blocks && !wholeNoteShown ? blocks.slice(0, visibleCount) : blocks), [blocks, visibleCount, wholeNoteShown]);
    const stepRef = useRef({ chars: FIRST_STEP_CHARS, startedAt: 0 });
    useEffect(() => {
        const step = stepRef.current;
        // PERF-D3: in Edit, the shell can temporarily supply an empty
        // note for a newly selected tab. That placeholder must not make
        // its eventual, potentially huge, preview render in one commit.
        // Explicit export/print requests still render the entire document.
        if (!visible) { step.startedAt = 0; return; }
        if (step.startedAt) step.chars = nextStepChars(step.chars, performance.now() - step.startedAt);
        step.startedAt = 0;
        if (wholeNoteShown || !blocks) {
            // Text typed later must never push the end of the note out again.
            widenWindow(WHOLE_NOTE);
            return;
        }
        let cancelled = false;
        let timer = 0;
        // Math and emoji change how every block renders. Wait for them here
        // rather than render the rest of the note twice.
        void Promise.allSettled([
            hasMath(renderedBody) ? loadMathPlugins() : null,
            hasEmojiShortcode(renderedBody) ? loadEmojiNames() : null,
        ]).then(() => {
            if (cancelled || !visibleRef.current) return;
            // A task of its own: the screen paints and input runs in between.
            timer = window.setTimeout(() => {
                if (cancelled || !visibleRef.current) return;
                step.startedAt = performance.now();
                startBodyTransition(() => widenWindow(widerWindow(blocks, visibleCount, step.chars)));
            }, 0);
        });
        return () => { cancelled = true; window.clearTimeout(timer); };
    }, [visible, blocks, visibleCount, wholeNoteShown, renderedBody, widenWindow]);
    useEffect(() => {
        const renderAll = () => {
            if (!wholeNoteShownRef.current) flushSync(() => widenWindow(WHOLE_NOTE));
        };
        // Capture: images and diagrams listen to the same print and export
        // events, and the ones still to come have to be mounted first.
        const events = [RENDER_ALL_EVENT, "beforeprint", "paperling:load-all-images"];
        // Select all, or a jump to the end, means the whole note.
        const onKey = (e: KeyboardEvent) => {
            if (wholeNoteShownRef.current || !mainRef.current?.clientHeight) return;
            if ((e.target as HTMLElement | null)?.closest?.("input,textarea,select,.cm-editor")) return;
            if (e.key === "End" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a")) renderAll();
        };
        events.forEach((name) => window.addEventListener(name, renderAll, true));
        window.addEventListener("keydown", onKey, true);
        return () => {
            events.forEach((name) => window.removeEventListener(name, renderAll, true));
            window.removeEventListener("keydown", onKey, true);
        };
    }, [widenWindow]);
    // EXPORT-13. A complete block list can still contain literal math and
    // emoji while their chunks load. A failed load leaves readable text in
    // Reader, but does not silently certify the incomplete export as ready.
    const pluginsReady = useMemo(() => (
        (!!mathPlugins || !hasMath(renderedBody)) && (!!emojiNames || !hasEmojiShortcode(renderedBody))
    ), [renderedBody, mathPlugins, emojiNames]);
    const ready = wholeNoteShown && pluginsReady && (reader.frozen || rendered.content === content);
    useEffect(() => {
        if (ready && !reader.frozen) onRenderedRef.current?.(rendered.content);
    }, [rendered, ready, reader.frozen, docKey]);
    // A line that is still to be rendered: extend down to it now and land on
    // it once it is there.
    const blocksRef = useRef(blocks);
    const visibleCountRef = useRef(visibleCount);
    useLayoutEffect(() => {
        blocksRef.current = blocks;
        visibleCountRef.current = visibleCount;
    }, [blocks, visibleCount]);
    /** True while `line` is below what has been rendered so far. */
    const isLineAhead = useCallback((line: number): boolean => {
        const next = blocksRef.current?.[visibleCountRef.current];
        return !!next && line >= next.lineOffset + fmOffsetRef.current + 1;
    }, []);
    const awaitLine = useCallback((line: number, land: (list: AnchorList) => void): boolean => {
        awaitedJumpRef.current = null;
        if (!isLineAhead(line)) return false;
        awaitedJumpRef.current = { line, land };
        widenWindow({ chars: 0, line: Math.ceil(line) - fmOffsetRef.current });
        return true;
    }, [isLineAhead, widenWindow]);

    // PERF-C2: memoize tocMarkdown separately so tocValue identity stays stable
    // when prose edits don't alter headings.
    const tocMd = useMemo(
        () => (/\[toc\]/i.test(renderedBody) ? tocMarkdown(renderedBody) : ""),
        [renderedBody],
    );
    const tocValue = useMemo(
        () => ({ markdown: tocMd, processor: tocProcessor }),
        [tocMd, tocProcessor],
    );

    // PERF-C2: skip the DOM scan when readerEditing stays continuously false.
    const hadTabIndexRef = useRef(false);
    useLayoutEffect(() => {
        if (!readerEditing && !hadTabIndexRef.current) return;
        hadTabIndexRef.current = readerEditing;
        mainRef.current?.querySelectorAll<HTMLElement>("[data-source-line]").forEach((element) => {
            // Some non-editable blocks, such as the diagram viewer, own
            // a programmatic focus target across replacement renders.
            if (element.getAttribute("tabindex") === "-1") return;
            if (readerEditing) element.setAttribute("tabindex", "0");
            else element.removeAttribute("tabindex");
        });
    }, [readerEditing, renderedBody, readerRevision]);

    // Unique heading ids across blocks, before paint so anchors and exports
    // never see duplicates. NAV-02.
    useLayoutEffect(() => {
        if (markdownBodyRef?.current) dedupeHeadingIds(markdownBodyRef.current);
        else if (mainRef.current) dedupeHeadingIds(mainRef.current);
    }, [renderedBody, visibleBlocks, processor, markdownBodyRef, readerRevision]);

    // Cached scroll extent (scrollHeight - clientHeight). Reading scrollHeight in
    // the scroll handler forces a synchronous reflow on every event; instead we
    // refresh it via ResizeObserver + on content change and read the cache in the
    // hot path. PREVIEW-04.
    const scrollMaxRef = useRef(0);
    const anchorCacheRef = useRef<{
        blocks: HTMLElement[];
        lines: number[];
        tops: number[];
        scrollHeight: number;
    } | null>(null);
    const refreshScrollMax = useCallback(() => {
        const el = mainRef.current;
        anchorCacheRef.current = null;
        if (el) scrollMaxRef.current = el.scrollHeight - el.clientHeight;
    }, []);
    // Source-line anchors for scroll sync, active-line reporting, goto-line,
    // and mode handoff (SYNC-01 / MODE-01 / PERF-B2): read wrapper
    // `data-line-offset` ONCE per `.md-block` instead of `closest()` per node.
    const lineCountRef = useRef(lineCount);
    // A new body can have exactly the old height. Discard anchors before
    // the parent measures a handoff, even if ResizeObserver won't fire.
    useLayoutEffect(() => {
        lineCountRef.current = lineCount;
        anchorCacheRef.current = null;
        scrollMaxRef.current = 0;
    }, [lineCount, rendered, visibleBlocks, visible, processor, readerRevision, readerEditing, readableLineLength]);
    const anchorList = useCallback((allowHidden = false): AnchorList | null => {
        const el = mainRef.current;
        if (!el || (!allowHidden && el.clientHeight === 0)) return null; // hidden pane
        const scrollHeight = el.scrollHeight;
        let cached = anchorCacheRef.current;
        if (!cached || cached.scrollHeight !== scrollHeight) {
            const nodes: HTMLElement[] = [];
            const lines: number[] = [];
            const off = fmOffsetRef.current;
            const wrappers = el.querySelectorAll<HTMLElement>(".md-block");
            if (wrappers.length > 0) {
                for (const wrapper of wrappers) {
                    const wrapperOffset = (Number(wrapper.getAttribute("data-line-offset")) || 0) + off;
                    for (const node of wrapper.querySelectorAll<HTMLElement>("[data-source-line]")) {
                        nodes.push(node);
                        lines.push((Number(node.getAttribute("data-source-line")) || 1) + wrapperOffset);
                    }
                }
            } else {
                for (const node of el.querySelectorAll<HTMLElement>("[data-source-line]")) {
                    nodes.push(node);
                    lines.push((Number(node.getAttribute("data-source-line")) || 1) + off);
                }
            }
            cached = {
                blocks: nodes,
                lines,
                tops: new Array<number>(nodes.length).fill(NaN),
                scrollHeight,
            };
            anchorCacheRef.current = cached;
        }
        const entry = cached;
        let base: number | null = null;
        return {
            count: entry.blocks.length,
            lineAt: (i) => entry.lines[i],
            topAt: (i) => {
                let t = entry.tops[i];
                if (Number.isNaN(t)) {
                    if (base === null) base = el.getBoundingClientRect().top - el.scrollTop;
                    t = entry.blocks[i].getBoundingClientRect().top - base;
                    entry.tops[i] = t;
                }
                return t;
            },
            endLine: lineCountRef.current + 1,
            endTop: entry.scrollHeight,
        };
    }, []);

    // Track the current line and split-sync fraction via one passive
    // listener. A suspended render must not redirect the old pane's events.
    const onLineChangeRef = useRef(onLineChange);
    const onScrollFractionRef = useRef(onScrollFraction);
    useLayoutEffect(() => {
        onLineChangeRef.current = onLineChange;
        onScrollFractionRef.current = onScrollFraction;
    }, [onLineChange, onScrollFraction]);
    const scrollRafRef = useRef(0);
    const syncPendingRef = useRef(false);
    useLayoutEffect(() => { syncPendingRef.current = false; }, [docKey, docSwapId, visible]);
    const scheduleFrame = useCallback(() => {
        if (scrollRafRef.current) return;
        scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = 0;
            const notifyScroll = syncPendingRef.current;
            syncPendingRef.current = false;
            const el = mainRef.current;
            if (!el || !visibleRef.current) return;
            const max = scrollMaxRef.current;
            const fraction = max > 0 ? el.scrollTop / max : 0;
            const lineCb = onLineChangeRef.current;
            if (lineCb) {
                // A stationary viewport can move to another source line as
                // images load, the column wraps or a new tab is restored.
                const list = el.scrollTop > 0 ? anchorList() : null;
                const line = list ? Math.floor(offsetToLine(list, el.scrollTop + 14)) : 1;
                const currentLine = Math.max(1, Math.min(lineCountRef.current, line));
                lastTopLineRef.current = currentLine;
                lineCb(currentLine);
            }
            // A layout correction by itself must never move the editor.
            if (notifyScroll) onScrollFractionRef.current?.(fraction);
        });
    }, [anchorList]);
    useEffect(() => {
        const element = mainRef.current;
        if (!element) return;
        const onScroll = () => {
            syncPendingRef.current = true;
            scheduleFrame();
        };
        element.addEventListener("scroll", onScroll, { passive: true });
        return () => {
            element.removeEventListener("scroll", onScroll);
            if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
            scrollRafRef.current = 0;
            syncPendingRef.current = false;
        };
    }, [scheduleFrame]);

    // Refresh the cached scroll extent on pane resize (split-divider drag, window
    // resize, reading-width change #320) and whenever the rendered body changes
    // height. ResizeObserver fires on box-size changes; the renderedBody effect
    // covers content growth (which changes scrollHeight without changing the
    // element's own box). PREVIEW-04.
    // The same observer publishes the pane's usable width, the limit a wide code
    // block may grow to past the reading column (.code-block-inner, RLL-02).
    useEffect(() => {
        const el = mainRef.current;
        if (!el || typeof ResizeObserver === "undefined") return;
        const onResize = () => {
            refreshScrollMax();
            if (visibleRef.current) scheduleFrame();
            // Zero width: the pane is hidden (Code view), nothing to measure.
            if (el.clientWidth > 0) el.style.setProperty("--preview-wide-max", `${el.clientWidth - PREVIEW_GUTTERS_PX}px`);
        };
        onResize();
        const ro = new ResizeObserver(onResize);
        ro.observe(el);
        const col = el.querySelector<HTMLElement>(".preview-column");
        if (col) ro.observe(col);
        return () => ro.disconnect();
    }, [refreshScrollMax, scheduleFrame]);
    useEffect(() => {
        if (!visible) return;
        refreshScrollMax();
        scheduleFrame();
    }, [rendered, visibleBlocks, visible, processor, readerRevision, readerEditing, readableLineLength, refreshScrollMax, scheduleFrame]);
    // The awaited part of a long note just landed: finish the jump before it
    // paints. PERF-D1.
    useLayoutEffect(() => {
        const jump = awaitedJumpRef.current;
        if (!jump || isLineAhead(jump.line)) return;
        awaitedJumpRef.current = null;
        refreshScrollMax();
        const list = anchorList(true);
        if (list) jump.land(list);
    }, [visibleBlocks, anchorList, isLineAhead, refreshScrollMax]);

    // Per-tab reading position restore (SWITCH-01).
    useLayoutEffect(() => {
        const cache = scrollByKeyRef.current;
        const { outgoing } = pane;
        if (outgoing) {
            cache.delete(outgoing.key);
            cache.set(outgoing.key, { top: outgoing.top, line: outgoing.line });
            while (cache.size > 40) cache.delete(cache.keys().next().value as string);
        }
        const el = mainRef.current;
        if (!el || shownKeyRef.current === docKey) return;
        shownKeyRef.current = docKey;
        const saved = docKey ? cache.get(docKey) : undefined;
        restoredScrollRef.current = visible && saved !== undefined;
        const top = restoredScrollRef.current ? saved!.top : 0;
        el.scrollTop = top;
        if (el.scrollTop < top - 1 && !wholeNoteShownRef.current) {
            // Rendered short of the saved place (images above it, say).
            awaitedJumpRef.current = { line: Infinity, land: () => { el.scrollTop = top; } };
            widenWindow(WHOLE_NOTE);
        }
        lastTopLineRef.current = saved?.line ?? 1;
        refreshScrollMax();
    }, [docKey, pane, visible, refreshScrollMax, widenWindow]);

    // Jump-to-line requests from the TOC / command palette (NAV-01). Reuses
    // cached anchorList() binary search (PERF-B2) instead of walking the DOM.
    useEffect(() => {
        const handler = (e: Event) => {
            if (!visibleRef.current || (e as CustomEvent).detail?.pane === "editor") return;
            // The tab switch already restored the exact reading position.
            if ((e as CustomEvent).detail?.source === "tab-restore" && restoredScrollRef.current) return;
            const line = Number((e as CustomEvent).detail?.line);
            const container = mainRef.current;
            if (!container || !Number.isFinite(line) || line < 1) return;
            cancelPendingJump();
            const land = (list: AnchorList) => {
                // Use the very same interpolation as split sync, including
                // metadata before the first block and lines inside long code.
                const top = Math.max(0, lineToOffset(list, line) - 8);
                container.scrollTo({ top, behavior: "auto" });
            };
            if (awaitLine(line, land)) return;
            const list = anchorList(true);
            if (list) land(list);
        };
        window.addEventListener("paperling:goto-line", handler);
        return () => window.removeEventListener("paperling:goto-line", handler);
    }, [anchorList, awaitLine, cancelPendingJump]);

    // Snap to the top when a different file is opened, so you don't land
    // mid-document at the previous file's scroll offset. NAV-04.
    useEffect(() => {
        const toTop = (e: Event) => {
            if (!visibleRef.current || (e as CustomEvent).detail?.pane === "editor") return;
            if ((e as CustomEvent).detail?.source === "tab-restore" && restoredScrollRef.current) return;
            cancelPendingJump();
            if (mainRef.current) mainRef.current.scrollTop = 0;
        };
        window.addEventListener("paperling:scroll-top", toTop);
        return () => window.removeEventListener("paperling:scroll-top", toTop);
    }, [cancelPendingJump]);

    // Navigation must not depend on the optional Reader editing setting.
    // App can replay queued jumps as soon as both listeners are installed.
    useEffect(() => {
        if (visible) window.dispatchEvent(new CustomEvent("paperling:preview-ready", { detail: { docKey, docSwapId } }));
    }, [visible, docKey, docSwapId]);

    // A handoff/sync target set just before the body re-renders (switching
    // out of code mode refreshes the preview) is re-applied once the new
    // body lands, so the reader ends up on the right paragraph, not on where
    // that line sat in the stale render.
    useEffect(() => {
        const pending = pendingLineRef.current;
        const el = mainRef.current;
        if (!pending || !el || Date.now() > pending.until) return;
        const list = anchorList();
        if (list) el.scrollTop = lineToOffset(list, pending.line);
    }, [renderedBody, anchorList]);

    // Track the reader's text selection (MODE-03). A selection collapsed by a
    // click INSIDE the reader clears it; clicks elsewhere (the mode pill,
    // the toolbar) keep the last one, so "double-click a word, then switch
    // to Edit" works with the mouse as well as with Ctrl+E.
    const onReaderSelectionRef = useRef(onReaderSelection);
    useLayoutEffect(() => { onReaderSelectionRef.current = onReaderSelection; }, [onReaderSelection]);
    useEffect(() => {
        const onChange = () => {
            const el = mainRef.current;
            const sel = window.getSelection();
            if (!el || !visibleRef.current || !sel || (!el.contains(sel.anchorNode) && !el.contains(sel.focusNode))) return;
            const text = sel.toString().trim();
            if (!text || !sel.rangeCount || !el.contains(sel.anchorNode) || !el.contains(sel.focusNode)) {
                onReaderSelectionRef.current?.(null);
                return;
            }
            // A backward drag starts at the anchor but selects text from
            // the earlier endpoint. Source lookup only searches forward.
            const range = sel.getRangeAt(0);
            const start = range.startContainer;
            const node = start.nodeType === Node.ELEMENT_NODE ? start.childNodes[range.startOffset] ?? start : start;
            const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
            const block = element?.closest("[data-source-line]") ?? element?.querySelector("[data-source-line]");
            if (!block) {
                onReaderSelectionRef.current?.(null);
                return;
            }
            const line = sourceLineOf(block) + fmOffsetRef.current;
            const span = Number(block.getAttribute("data-source-end-line")) - Number(block.getAttribute("data-source-line"));
            const cue = readerFrozenRef.current ? null : readerCue(range, text, line + Math.max(0, span));
            onReaderSelectionRef.current?.({ line, text, cue, source: renderedContentRef.current });
        };
        document.addEventListener("selectionchange", onChange);
        return () => document.removeEventListener("selectionchange", onChange);
    }, []);

    // "Focus the document" requests (FOCUS-01): in reader mode the preview
    // is the document; in split mode the editor takes it (it listens too).
    useEffect(() => {
        const onFocusDoc = () => {
            const el = mainRef.current;
            if (!el || el.clientHeight === 0) return;
            const editorVisible = !!document.querySelector(".cm-editor")?.getBoundingClientRect().height;
            if (!editorVisible) el.focus({ preventScroll: true });
        };
        window.addEventListener("paperling:focus-document", onFocusDoc);
        return () => window.removeEventListener("paperling:focus-document", onFocusDoc);
    }, []);

    // Register imperative scroller for split-view sync
    useEffect(() => {
        if (!registerScroller) return;
        registerScroller({
            isPartial: () => !wholeNoteShownRef.current,
            cancelPendingScroll: cancelPendingJump,
            setFraction: (f: number) => {
                cancelPendingJump();
                const el = mainRef.current;
                if (!el) return;
                const snap = () => {
                    const max = scrollMaxRef.current || (el.scrollHeight - el.clientHeight);
                    if (max > 0) el.scrollTop = max * f;
                };
                // End in the editor means the real end of this note, not
                // the temporary bottom of a progressive preview.
                if (isBottomFraction(f) && awaitLine(Infinity, snap)) return;
                snap();
            },
            getTopLine: () => {
                const el = mainRef.current;
                const list = anchorList();
                return el && list ? offsetToLine(list, el.scrollTop) : null;
            },
            scrollToLine: (line: number) => {
                const el = mainRef.current;
                const list = anchorList();
                pendingLineRef.current = { line, until: Date.now() + 800 };
                if (el && awaitLine(line, (later) => { el.scrollTop = lineToOffset(later, line); })) return;
                if (el && list) el.scrollTop = lineToOffset(list, line);
            },
        });
        return () => registerScroller(null);
    }, [registerScroller, anchorList, awaitLine, cancelPendingJump]);

    // Block-by-block (PERF-02 + PERF-A4): each wrapper is display:contents (no
    // layout box) and carries the block's line offset; stable keys reconcile
    // edited blocks in place while untouched blocks skip renders. Kept across
    // renders, so one that changes no block (a scroll, the text ahead of its
    // debounce) does not walk thousands of them. PERF-D1.
    const bodyElements = useMemo(
        () => visibleBlocks ? (
            visibleBlocks.map((b) => (
                <div key={`${b.stableKey}-${readerRevision}`} className="md-block" data-line-offset={b.lineOffset}>
                    <MarkdownBlock text={b.text} processor={processor} />
                </div>
            ))
        ) : (
            <div key={readerRevision} className="md-whole">
                <MarkdownBlock text={renderedBody} processor={processor} />
            </div>
        ),
        [visibleBlocks, readerRevision, processor, renderedBody],
    );

    return (
        <>
            <section
                aria-label={t("modeToggle.readerAria")}
                ref={mainRef}
                data-preview-pane=""
                // Focusable (not in the Tab order) so Space / PageDown /
                // arrows scroll the reader after a tab switch. FOCUS-01.
                tabIndex={-1}
                onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                    if (readerLink !== null && event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        setReaderLink(null);
                        reader.active?.element.focus({ preventScroll: true });
                    } else if (reader.active && !(event.target as HTMLElement).closest("input,textarea,select") && matchesBinding(event.nativeEvent, "link")) {
                        event.preventDefault(); openReaderLink();
                    } else if (readerEditing && !reader.active && event.key === "Escape") {
                        // First Escape leaves the block (the hook), the next one the session.
                        event.preventDefault(); event.stopPropagation(); stopReaderEditing();
                    } else reader.keyDown(event);
                }}
                className="flex-1 overflow-y-auto bg-[var(--bg-primary)] transition-colors outline-none"
            >
                {readerEditing && <div role="group" aria-label={t("preview.toolbar")} className="reader-edit-toolbar sticky top-0 z-10 px-4 py-2 bg-[var(--bg-primary)] border-b border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] flex flex-wrap gap-2 items-center">
                    <button onClick={stopReaderEditing} title={`${t("preview.stopEditing")} (Esc)`}>{t("preview.stopEditing")}</button>
                    {!editingBlock && <span>{t("preview.clickToEdit")}</span>}
                    <button disabled={!reader.canUndo} onMouseDown={(event) => event.preventDefault()} onClick={() => reader.undo()}>{t("preview.undo")}</button>
                    <button disabled={!reader.canRedo} onMouseDown={(event) => event.preventDefault()} onClick={() => reader.undo(true)}>{t("preview.redo")}</button>
                    <button onClick={reader.appendParagraph}>{t("preview.addParagraph")}</button>
                    {editingBlock && <>
                        {reader.styleOptions.length > 0 && <select aria-label={t("preview.textStyle")} disabled={reader.styleOptions.length === 1} value={reader.active!.element.tagName} onChange={(event) => reader.style(event.target.value)}>
                            {reader.styleOptions.map((tag) => <option key={tag} value={tag}>{tag === "P" ? t("preview.paragraph") : tag === "UL" ? t("formatToolbar.bulletList") : tag === "OL" ? t("formatToolbar.numberedList") : tag === "BLOCKQUOTE" ? t("preview.quote") : t("preview.heading", { level: tag[1] })}</option>)}
                        </select>}
                        {([["bold", t("preview.bold")], ["italic", t("preview.italic")], ["strikeThrough", t("formatToolbar.strikethrough")]] as const).map(([command, label]) => <button key={command} onMouseDown={(event) => event.preventDefault()} onClick={() => reader.command(command)}>{label}</button>)}
                        <button title={t("preview.codeTitle")} onMouseDown={(event) => event.preventDefault()} onClick={reader.inlineCode}>{t("preview.code")}</button>
                        <button onMouseDown={(event) => event.preventDefault()} onClick={openReaderLink}>{t("preview.link")}</button>
                        <button onClick={reader.finish}>{t("preview.done")}</button>
                        <button onClick={reader.rollback}>{t("preview.undoBlock")}</button>
                    </>}
                    {readerLink !== null && editingBlock && <form className="flex flex-wrap items-center gap-2 w-full" onSubmit={(event) => {
                        event.preventDefault();
                        const url = readerLink.trim();
                        if (url && (!defaultUrlTransform(url) || /[\u0000-\u001f]/.test(url))) { setReaderLinkError(t("preview.linkInvalid")); return; }
                        reader.command(url ? "createLink" : "unlink", url);
                        setReaderLink(null);
                    }}>
                        <input autoFocus aria-label={t("preview.linkUrl")} placeholder={t("preview.linkPlaceholder")} value={readerLink} onChange={(event) => { setReaderLink(event.target.value); setReaderLinkError(""); }} className="min-w-0 flex-1 px-2 py-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-secondary)] text-[var(--text-primary)]" />
                        <button type="submit">{t("preview.applyLink")}</button>
                        <button type="button" onClick={() => setReaderLink(null)}>{t("common.cancel")}</button>
                        {readerLinkError && <span role="alert">{readerLinkError}</span>}
                    </form>}
                    {reader.notice && <span role="status">{reader.notice}</span>}
                </div>}
                {/* The horizontal last-resort clip lives here, at pane width, so a
                    wide code block can leave the reading column. RLL-02. */}
                <div className="preview-clip">
                <div className={`preview-column ${readableLineLength ? "preview-column-bounded" : "w-full"} px-8 pt-12 pb-28`}>
                    {hasFrontmatter && (
                        <FrontmatterCard
                            key={docKey ?? "__no_doc__"}
                            data={frontmatter}
                            complexKeys={complexKeys}
                            editable={allowPropertyEditing && !!onContentChange && !editingBlock}
                            onChangeKey={(key, expected, val) => {
                                if (!onContentChange || !allowPropertyEditing) return false;
                                const live = getLiveContent?.() ?? contentRef.current;
                                const current = parseFrontmatter(live);
                                if (!current.hasFrontmatter || current.complexKeys?.includes(key) ||
                                    JSON.stringify(current.data[key]) !== JSON.stringify(expected)) return false;
                                const next = updateFrontmatterKey(live, key, val);
                                return next !== live && onContentChange(next) !== false;
                            }}
                        />
                    )}
                    <div
                        className="markdown-body"
                        data-pending={ready && !reader.frozen ? undefined : ""}
                        aria-busy={!ready}
                        ref={markdownBodyRef}
                        dir={textDirection === "auto" ? undefined : textDirection}
                        onPointerDown={(event) => reader.begin(event.target as HTMLElement, { x: event.clientX, y: event.clientY })}
                        onDoubleClick={(event) => startReaderEditing(event.target as HTMLElement, { x: event.clientX, y: event.clientY })}
                        onFocus={(event) => reader.begin(event.target as HTMLElement)}
                        onInput={() => reader.write()}
                        // Copy without the icon-font text of heading/code
                        // controls ("Headlinelink"). COPY-01.
                        onCopy={(event) => {
                            if (writeCleanSelection(window.getSelection(), event.currentTarget, event.clipboardData)) event.preventDefault();
                        }}
                        onPaste={(event) => {
                            if (!reader.active) return;
                            event.preventDefault();
                            reader.command("insertText", event.clipboardData.getData("text/plain"));
                        }}
                        onDrop={(event) => { if (reader.active) event.preventDefault(); }}
                        onClickCapture={(event) => {
                            if (!readerEditing) {
                                // A link can force the rest of a long note to render
                                // synchronously, completing an older jump mid-click.
                                if ((event.target as Element).closest("a")) cancelPendingJump();
                                return;
                            }
                            if ((event.target as HTMLElement).closest("a")) { event.preventDefault(); event.stopPropagation(); }
                            if (!reader.active) return;
                            if ((event.target as HTMLElement).closest("a, button, input")) event.preventDefault();
                            event.stopPropagation();
                        }}
                        // #tag pills: search the folder for the tag. SYNTAX-02.
                        onClick={(e) => {
                            if ((e.target as HTMLElement).closest("a")) return;
                            const tag = (e.target as HTMLElement).closest<HTMLElement>(".md-tag")?.dataset.tag;
                            if (tag) window.dispatchEvent(new CustomEvent("paperling:search", { detail: { query: `#${tag}` } }));
                        }}
                    >
                        <LanguageContext.Provider value={`${locale} ${t("preview.copyCode")}`}>
                        <PreviewActionsContext.Provider value={actionsRef}>
                        <BaseDirContext.Provider value={baseDir}>
                        <TasksEditableContext.Provider value={!!onContentChange && allowPropertyEditing && !readerEditing}>
                        <TocContext.Provider value={tocValue}>
                        {bodyElements}
                        </TocContext.Provider>
                        </TasksEditableContext.Provider>
                        </BaseDirContext.Provider>
                        </PreviewActionsContext.Provider>
                        </LanguageContext.Provider>
                    </div>
                </div>
                </div>
            </section>

            {zoomImage && (
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-label={t("preview.imageDialog", { alt: zoomImage.alt })}
                    className="fixed inset-0 z-[100] flex items-center justify-center bg-black/90 backdrop-blur-sm cursor-zoom-out animate-fade-in"
                    onClick={() => setZoomImage(null)}
                >
                    <img
                        src={zoomImage.src}
                        alt={zoomImage.alt}
                        className="max-w-[95vw] max-h-[95vh] object-contain rounded-lg shadow-2xl"
                        onClick={(e) => e.stopPropagation()}
                    />
                    <button
                        type="button"
                        onClick={() => setZoomImage(null)}
                        ref={closeZoomRef}
                        aria-label={t("preview.closeImage")}
                        className="absolute top-4 right-4 w-10 h-10 rounded-full bg-white/10 hover:bg-white/30 active:bg-white/45 active:ring-2 active:ring-white text-white flex items-center justify-center backdrop-blur"
                    >
                        <CloseIcon size={20} />
                    </button>
                </div>
            )}
        </>
    );
}

function arePreviewPropsEqual(prev: MarkdownPreviewProps, next: MarkdownPreviewProps): boolean {
    return (
        prev.content === next.content &&
        prev.visible === next.visible &&
        prev.liveContent === next.liveContent &&
        prev.allowReaderEditing === next.allowReaderEditing &&
        prev.allowPropertyEditing === next.allowPropertyEditing &&
        prev.getLiveContent === next.getLiveContent &&
        prev.readableLineLength === next.readableLineLength &&
        prev.onLineChange === next.onLineChange &&
        prev.filePath === next.filePath &&
        prev.markdownBodyRef === next.markdownBodyRef &&
        prev.textDirection === next.textDirection &&
        prev.onContentChange === next.onContentChange &&
        prev.onScrollFraction === next.onScrollFraction &&
        prev.registerScroller === next.registerScroller &&
        prev.onWikilinkClick === next.onWikilinkClick &&
        prev.onNavigateRelative === next.onNavigateRelative &&
        prev.onRendered === next.onRendered &&
        prev.docKey === next.docKey &&
        prev.docSwapId === next.docSwapId &&
        prev.onReaderSelection === next.onReaderSelection
    );
}

export const MarkdownPreview = memo(MarkdownPreviewImpl, arePreviewPropsEqual);
