/**
 * Turn an `.html` file into the document the HTML view shows. #295.
 *
 * An HTML file is a whole page, not Markdown: the preview's sanitizer would
 * strip its styles and layout, so it renders in a sandboxed iframe instead
 * (HtmlPreview). The file is untrusted content and the app window holds file
 * access and AI keys, so it never runs there. The layers, outermost first:
 *
 * 1. `sandbox=""` on the iframe: no scripts, forms, popups or same-origin
 *    access. This alone keeps the page away from the app.
 * 2. A CSP in the document's own head, allowing only inline styles and
 *    data:/permitted images. A srcdoc frame also inherits the app's CSP.
 * 3. This builder, which drops what the sandbox would let through: a
 *    `<meta refresh>` navigates a sandboxed frame, and a `<base>` would change
 *    what relative links mean.
 *
 * Parsing goes through DOMParser, so nothing in the file loads or runs while
 * this happens, and the CSP lands in the real <head> however the file is
 * written (a regex can be fooled by `<head>` inside a comment).
 */

import { isUnsafeRelativePath } from "./documentPaths";

/** Limits on what one page pulls in from its folder, so a page pointing at
 *  thousands of assets can't stall the app or balloon the srcdoc string. */
const MAX_LOCAL_IMAGES = 200;
const MAX_LOCAL_STYLESHEETS = 20;
const MAX_STYLESHEET_BYTES = 1024 * 1024; // Mirrors the scoped native read_file limit.
const MAX_LOCAL_ASSET_BYTES = 32 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    ico: "image/x-icon",
    avif: "image/avif",
    svg: "image/svg+xml",
};

export interface HtmlAssetReader {
    /** Bytes of an image, through the validated read_image_file command. */
    readImage: (baseDir: string, relPath: string) => Promise<ArrayBuffer>;
    /** Text of a stylesheet next to the document. */
    readText: (baseDir: string, relPath: string) => Promise<string>;
}

export interface HtmlDocumentOptions {
    /** Folder of the file on disk; null for an untitled buffer. */
    baseDir: string | null;
    /** Settings → Remote images. Off keeps https images out, as in Markdown. */
    allowRemoteImages: boolean;
    assets?: HtmlAssetReader;
}

/** The policy written into the page's head. */
export function htmlViewCsp(allowRemoteImages: boolean): string {
    const images = allowRemoteImages ? "data: https:" : "data:";
    return `default-src 'none'; img-src ${images}; style-src 'unsafe-inline'; font-src data:; media-src data:; base-uri 'none'; form-action 'none'`;
}

/** A relative reference that may be read from the document's folder, cleaned
 *  of `./`, query and fragment; null for URLs and anything escaping the folder. */
export function localAssetPath(ref: string | null): string | null {
    const value = ref?.trim();
    if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//") || value.startsWith("#")) return null;
    const path = value.replace(/[?#].*$/, "").replace(/^(\.\/)+/, "");
    let decoded = path;
    try { decoded = decodeURIComponent(path); } catch { /* keep the raw path */ }
    // One spelling per file: `a/./b.png` and `a//b.png` are the same picture.
    if (isUnsafeRelativePath(decoded) || /[:\u0000-\u001f]/.test(decoded)) return null;
    return decoded.split(/[\\/]/).filter((part) => part !== "" && part !== ".").join("/") || null;
}

function bytesToDataUrl(bytes: ArrayBuffer, mime: string): string {
    const view = new Uint8Array(bytes);
    let binary = "";
    // Chunked: String.fromCharCode(...hugeArray) overflows the call stack.
    for (let i = 0; i < view.length; i += 0x8000) {
        binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
    }
    return `data:${mime};base64,${btoa(binary)}`;
}

async function inlineLocalAssets(doc: Document, baseDir: string, assets: HtmlAssetReader) {
    let budget = MAX_LOCAL_ASSET_BYTES;

    // Deduplicate concurrent reads per relative path so repeated <link> or <img>
    // references hit IPC and base64 encoding only once.
    const textPromises = new Map<string, Promise<string>>();
    const readTextOnce = (rel: string): Promise<string> => {
        let p = textPromises.get(rel);
        if (!p) {
            p = assets.readText(baseDir, rel);
            textPromises.set(rel, p);
        }
        return p;
    };

    const sheets = [...doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]')].slice(0, MAX_LOCAL_STYLESHEETS);
    await Promise.all(sheets.map(async (link) => {
        const rel = localAssetPath(link.getAttribute("href"));
        if (!rel || !/\.css$/i.test(rel) || link.hasAttribute("disabled") || link.relList.contains("alternate")) return;
        try {
            const css = await readTextOnce(rel);
            if (css.length > MAX_STYLESHEET_BYTES) return;
            const size = new TextEncoder().encode(css).byteLength;
            if (size > MAX_STYLESHEET_BYTES || size > budget) return;
            budget -= size;
            const style = doc.createElement("style");
            const media = link.getAttribute("media");
            if (media) style.setAttribute("media", media);
            // Neutralize any literal `</style` sequence so HTML serialization of the
            // srcdoc document cannot break out of the <style> element. SEC-05.
            style.textContent = css.replace(/(<\/)(style)/gi, "\\3c /$2");
            link.replaceWith(style);
        } catch { /* a missing stylesheet leaves the page unstyled, as in a browser */ }
    }));

    const imagePromises = new Map<string, Promise<{ byteLength: number; dataUrl: string } | null>>();
    let tooLarge = 0;
    /** Null when it doesn't fit any more; then nothing of it is kept. */
    const readImageOnce = (rel: string, mime: string): Promise<{ byteLength: number; dataUrl: string } | null> => {
        let p = imagePromises.get(rel);
        if (!p) {
            p = assets.readImage(baseDir, rel).then((bytes) => {
                if (bytes.byteLength > budget) { tooLarge++; return null; }
                return { byteLength: bytes.byteLength, dataUrl: bytesToDataUrl(bytes, mime) };
            });
            imagePromises.set(rel, p);
        }
        return p;
    };

    const images = [...doc.querySelectorAll<HTMLImageElement>("img[src]")].slice(0, MAX_LOCAL_IMAGES);
    // A few at a time, and none once the budget is gone: a photo page read every
    // file into memory before the limit was looked at. HTML-06.
    const queue = images.values();
    await Promise.all(Array.from({ length: 6 }, async () => { for (const img of queue) await inlineImage(img); }));

    async function inlineImage(img: HTMLImageElement): Promise<void> {
        // Nearly full: stop reading files only to put them away again. HTML-07.
        if (budget <= 0 || tooLarge >= 6) return;
        const rel = localAssetPath(img.getAttribute("src"));
        if (!rel) return;
        const mime = IMAGE_MIME[rel.split(".").pop()?.toLowerCase() ?? ""];
        if (typeof mime !== "string") return;
        try {
            const image = await readImageOnce(rel, mime);
            if (!image || image.byteLength > budget) return;
            budget -= image.byteLength;
            img.setAttribute("src", image.dataUrl);
        } catch { /* the broken-image icon is the honest result */ }
    }
}

/**
 * A srcdoc has no URL for files beside the page. A matching <source> or
 * srcset containing one of those references can hide a working <img src>
 * even after we embed it. Keep only resolved candidates. URL tokens can
 * contain commas (notably data:image/...), so plain split(",") loses data.
 */
function resolvedImageCandidates(srcset: string): string {
    const candidates: string[] = [];
    const url = /[^,\t\n\f\r ][^\t\n\f\r ]*/g;
    let token: RegExpExecArray | null;
    while ((token = url.exec(srcset))) {
        let end = url.lastIndex;
        if (token[0].endsWith(",")) {
            while (srcset[end - 1] === ",") end--;
        } else {
            const comma = srcset.indexOf(",", end);
            end = comma < 0 ? srcset.length : comma;
            url.lastIndex = end;
        }
        if (/^(?:https:\/\/|data:image\/)/i.test(token[0])) {
            candidates.push(srcset.slice(token.index, end).trimEnd());
        }
    }
    return candidates.join(", ");
}

function doctypeOf(doc: Document): string {
    const dt = doc.doctype;
    if (!dt) return "";
    const ids = dt.publicId
        ? ` PUBLIC "${dt.publicId}"${dt.systemId ? ` "${dt.systemId}"` : ""}`
        : dt.systemId ? ` SYSTEM "${dt.systemId}"` : "";
    return `<!DOCTYPE ${dt.name}${ids}>\n`;
}

/** The `srcdoc` for `html`. Keeps a page's doctype, so it stays in the same
 *  rendering mode a browser would use. */
export async function buildHtmlDocument(html: string, options: HtmlDocumentOptions): Promise<string> {
    const doc = new DOMParser().parseFromString(html, "text/html");

    doc.querySelectorAll('script, base, meta[http-equiv], meta[name="referrer"], iframe, object, embed').forEach((el) => el.remove());
    const policy = doc.createElement("meta");
    policy.name = "referrer";
    policy.content = "no-referrer";
    doc.head.prepend(policy);
    doc.querySelectorAll("img").forEach((img) => {
        img.setAttribute("referrerpolicy", "no-referrer");
        if (localAssetPath(img.getAttribute("src"))) img.removeAttribute("srcset");
    });
    doc.querySelectorAll("img[srcset], picture source").forEach((el) => {
        const candidates = options.allowRemoteImages ? resolvedImageCandidates(el.getAttribute("srcset") ?? "") : "";
        if (candidates) el.setAttribute("srcset", candidates);
        else if (el.localName === "source") el.remove();
        else el.removeAttribute("srcset");
    });

    if (options.baseDir && options.assets) {
        await inlineLocalAssets(doc, options.baseDir, options.assets);
    }
    // What is left can load nothing here, but `preconnect` still calls its host.
    doc.querySelectorAll("link").forEach((el) => el.remove());

    // Without a popup grant, a `_blank` link does nothing: following a link
    // would otherwise replace the page with an error, since the frame can't
    // leave the app. In-page anchors stay live.
    doc.querySelectorAll<HTMLAnchorElement>("a[href], area[href]").forEach((a) => {
        a.setAttribute("target", a.getAttribute("href")?.startsWith("#") ? "_self" : "_blank");
    });

    const csp = doc.createElement("meta");
    csp.setAttribute("http-equiv", "Content-Security-Policy");
    csp.setAttribute("content", htmlViewCsp(options.allowRemoteImages));
    doc.head.prepend(csp);

    return doctypeOf(doc) + doc.documentElement.outerHTML;
}
