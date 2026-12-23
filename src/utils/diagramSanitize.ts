import DOMPurify from "dompurify";

/**
 * Second-pass sanitizer for mermaid output (MMV-08).
 *
 * mermaid renders with `securityLevel: "strict"`, which already strips scripts
 * and event handlers from diagram labels — but the display path injects the
 * SVG straight into the DOM (dangerouslySetInnerHTML) and the export paths
 * copy/write it, so a future mermaid strict-mode escape would be immediately
 * exploitable in all of them. This pass re-sanitizes with DOMPurify (already
 * in the bundle for mermaid) as defense in depth.
 *
 * The config mirrors what mermaid itself does to its output (foreignObject is
 * an HTML integration point carrying the XHTML labels, plus its
 * dominant-baseline attribute), so the pass is a no-op on legitimate renders:
 * the scoped `<style>`, `<defs>`/markers/gradients and HTML labels all
 * survive, while script-capable content never does.
 *
 * `allowRemoteImages: false` (the "Load remote images" consent gate, AI-10's
 * document-wide setting) additionally drops `<image>` elements pointing at
 * http(s) resources, so a diagram can't beacon on render when the user turned
 * remote images off. Exports pass no flag: the file only beacons when it is
 * later opened elsewhere, which is the same policy markdown exports follow
 * for external links.
 */
// A 1x1 transparent GIF. The reference has to stay loadable: mermaid's image
// shape awaits decode(), so a removed or broken one fails the whole diagram.
const BLANK_IMAGE = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const QUOTE = `["']|#quot;|#34;|&quot;|&#34;`;
const REMOTE_IMAGE_REF = new RegExp(
    `(\\bimg\\s*:\\s*|\\b(?:src|(?:xlink:)?href)\\s*=\\s*|url\\(\\s*)(${QUOTE})?(?:https?:)?[\\\\/]{2}(?:(?!${QUOTE})[^\\s<>)])+`,
    "gi",
);
// After the replacement above, whatever still loads something is spelled in a way
// that hides the address: `srcset`, a backslash, an entity inside the scheme.
// Only inline pictures are let through. MMV-10.
const IMAGE_TAG = /<\s*(?:img|image|source|picture|video|audio|input|object|embed|iframe)\b[^>]*>?/gi;
const IMAGE_ADDRESS = new RegExp(`\\b(?:src|srcset|poster|(?:xlink:)?href)\\s*=\\s*(?:${QUOTE})?(.{0,11})`, "gi");
/** An `<img>` or `<image>` whose every address is an inline picture. */
function isInlineImage(tag: string): boolean {
    const addresses = [...tag.matchAll(IMAGE_ADDRESS)].map((match) => match[1].toLowerCase());
    return /^<\s*(?:img|image)\b/i.test(tag) && addresses.length > 0 && addresses.every((address) => address === "data:image/");
}
const IMAGE_SHAPE = new RegExp(`(\\bimg\\s*:\\s*)(["'])(?!data:image/)[^"'\\n]*\\2`, "gi");
const REMOTE_CSS_IMPORT = new RegExp(
    `@import\\s+(?:url\\(\\s*)?(?:${QUOTE})?(?:https?:)?//[^;}\\n]+;?`,
    "gi",
);
const REMOTE_CSS_URL = /url\(\s*(["']?)\s*(?:https?:)?\/\/[^)]+\)/gi;

/**
 * Blanks remote image references in diagram SOURCE. sanitizeDiagramSvg can't
 * stop these on its own: mermaid loads an image shape's picture while it draws,
 * and an HTML label's <img> as soon as it reaches the render container, so the
 * request has left before there is any output to clean. With remote images off
 * the source must not carry the URL at all. MMV-09.
 */
export function stripRemoteDiagramImages(code: string): string {
    return code
        .replace(REMOTE_CSS_IMPORT, "")
        .replace(REMOTE_IMAGE_REF, (_match, prefix: string, quote = "") => `${prefix}${quote}${BLANK_IMAGE}`)
        .replace(IMAGE_SHAPE, (_match, prefix: string, quote: string) => `${prefix}${quote}${BLANK_IMAGE}${quote}`)
        .replace(IMAGE_TAG, (tag) => (isInlineImage(tag) ? tag : ""));
}

export function sanitizeDiagramSvg(svg: string, opts: { allowRemoteImages?: boolean } = {}): string {
    const allowRemoteImages = opts.allowRemoteImages !== false;
    if (!allowRemoteImages) {
        const dropRemoteImage = (node: Node) => {
            const el = node as Element;
            if (el.nodeType !== 1) return;
            const style = el.getAttribute?.("style");
            if (style && REMOTE_CSS_URL.test(style)) {
                REMOTE_CSS_URL.lastIndex = 0;
                el.setAttribute("style", style.replace(REMOTE_CSS_URL, `url("${BLANK_IMAGE}")`));
            }
            const tag = el.tagName?.toLowerCase();
            if (tag !== "image" && tag !== "img") return;
            const refs = ["src", "href", "xlink:href"].map((name) => el.getAttribute(name));
            if (refs.some((ref) => ref && !/^(#|data:image\/)/i.test(ref))) el.remove();
        };
        DOMPurify.addHook("afterSanitizeAttributes", dropRemoteImage);
        try {
            return sanitize(svg);
        } finally {
            DOMPurify.removeHook("afterSanitizeAttributes", dropRemoteImage);
        }
    }
    return sanitize(svg);
}

function sanitize(svg: string): string {
    return DOMPurify.sanitize(svg, {
        ADD_TAGS: ["foreignobject"],
        ADD_ATTR: ["dominant-baseline"],
        // They pick an image of their own, past the checks on `src`.
        FORBID_TAGS: ["picture", "source"],
        FORBID_ATTR: ["srcset"],
        HTML_INTEGRATION_POINTS: { foreignobject: true },
    });
}
