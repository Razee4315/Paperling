import { describe, expect, it, vi } from "vitest";
import { buildHtmlDocument, htmlViewCsp, localAssetPath, type HtmlAssetReader } from "./htmlDocument";

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");
const build = (html: string, allowRemoteImages = true) => buildHtmlDocument(html, { baseDir: null, allowRemoteImages });

describe("buildHtmlDocument (#295)", () => {
    it("removes scripts, refresh redirects and base tags", async () => {
        const out = await build(`<html><head><script src="x.js"></script><meta http-equiv="refresh" content="0;url=https://evil.test"><base href="https://evil.test/"></head><body><script>alert(1)</script><p>hi</p></body></html>`);
        const doc = parse(out);
        expect(doc.querySelector("script")).toBeNull();
        expect(doc.querySelector("base")).toBeNull();
        expect(doc.querySelector('meta[http-equiv="refresh"]')).toBeNull();
        expect(doc.querySelector("p")?.textContent).toBe("hi");
    });

    it("keeps the page's own styles and layout", async () => {
        const out = await build(`<!doctype html><html><head><style>h1{color:red}</style></head><body><div class="grid" style="display:grid"><h1>Title</h1></div></body></html>`);
        expect(out.startsWith("<!DOCTYPE html>")).toBe(true);
        const doc = parse(out);
        expect(doc.querySelector("style")?.textContent).toContain("color:red");
        expect(doc.querySelector(".grid")?.getAttribute("style")).toBe("display:grid");
    });

    it("puts the CSP first in the real head, even when a comment mentions <head>", async () => {
        const out = await build(`<!-- <head> --><html><head><title>t</title></head><body>x</body></html>`);
        const first = parse(out).head.firstElementChild;
        expect(first?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    });

    it("adds a head to a bare fragment", async () => {
        const out = await build("<p>only a fragment</p>");
        expect(parse(out).head.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull();
    });

    it("keeps in-page anchors live and stops links leaving the frame", async () => {
        const out = await build(`<a id="a" href="#top">up</a><a id="b" href="https://example.com">out</a><a id="c" href="other.html">rel</a>`);
        const doc = parse(out);
        expect(doc.getElementById("a")?.getAttribute("target")).toBe("_self");
        expect(doc.getElementById("b")?.getAttribute("target")).toBe("_blank");
        expect(doc.getElementById("c")?.getAttribute("target")).toBe("_blank");
    });

    it("follows the remote images setting", async () => {
        expect(htmlViewCsp(true)).toContain("img-src data: https:");
        expect(htmlViewCsp(false)).toContain("img-src data:;");
        expect(htmlViewCsp(false)).not.toContain("https:");
        expect(htmlViewCsp(true)).not.toContain("script-src");
        expect(htmlViewCsp(true)).toContain("default-src 'none'");
        const out = await build("<p>x</p>", false);
        expect(out).not.toContain("https:");
    });

    it("inlines images and stylesheets from the document's folder", async () => {
        const assets: HtmlAssetReader = {
            readImage: vi.fn(async () => new TextEncoder().encode("abc").buffer as ArrayBuffer),
            readText: vi.fn(async () => "body{margin:0}"),
        };
        const out = await buildHtmlDocument(
            `<html><head><link rel="stylesheet" href="./css/site.css?v=2"></head><body><img src="img/a%20b.png"><img src="https://example.com/x.png"></body></html>`,
            { baseDir: "C:/site", allowRemoteImages: true, assets },
        );
        const doc = parse(out);
        expect(assets.readText).toHaveBeenCalledWith("C:/site", "css/site.css");
        expect(assets.readImage).toHaveBeenCalledWith("C:/site", "img/a b.png");
        expect(assets.readImage).toHaveBeenCalledTimes(1);
        expect(doc.querySelector("link")).toBeNull();
        expect(doc.querySelector("style")?.textContent).toBe("body{margin:0}");
        const [local, remote] = [...doc.querySelectorAll("img")];
        expect(local.getAttribute("src")).toBe(`data:image/png;base64,${btoa("abc")}`);
        expect(remote.getAttribute("src")).toBe("https://example.com/x.png");
    });

    it("never reads outside the document's folder", async () => {
        const assets: HtmlAssetReader = { readImage: vi.fn(), readText: vi.fn() };
        await buildHtmlDocument(
            `<link rel="stylesheet" href="../secret.css"><img src="../../etc/passwd.png"><img src="C:/Windows/x.png"><img src="/etc/x.png"><img src="%2e%2e/x.png">`,
            { baseDir: "/site", allowRemoteImages: true, assets },
        );
        expect(assets.readImage).not.toHaveBeenCalled();
        expect(assets.readText).not.toHaveBeenCalled();
    });

    it("survives a missing asset", async () => {
        const assets: HtmlAssetReader = {
            readImage: vi.fn(async () => { throw new Error("nope"); }),
            readText: vi.fn(async () => { throw new Error("nope"); }),
        };
        const out = await buildHtmlDocument(`<link rel="stylesheet" href="a.css"><img src="a.png">`, { baseDir: "/site", allowRemoteImages: true, assets });
        expect(parse(out).querySelector("img")?.getAttribute("src")).toBe("a.png");
    });

    it("ignores non-css stylesheets and escapes </style breakout attempts (SEC-05)", async () => {
        const assets: HtmlAssetReader = {
            readImage: vi.fn(),
            readText: vi.fn(async () => `body { content: "</style><img src=x>"; }`),
        };
        const out = await buildHtmlDocument(
            `<link rel="stylesheet" href="secret.txt"><link rel="stylesheet" href="theme.css">`,
            { baseDir: "/site", allowRemoteImages: true, assets },
        );
        expect(assets.readText).toHaveBeenCalledTimes(1);
        expect(assets.readText).toHaveBeenCalledWith("/site", "theme.css");
        expect(out.toLowerCase()).not.toContain("</style><img");
    });

    it("deduplicates concurrent readText and readImage calls for repeated relative paths", async () => {
        const assets: HtmlAssetReader = {
            readImage: vi.fn(async () => new TextEncoder().encode("png").buffer as ArrayBuffer),
            readText: vi.fn(async () => "body{color:black}"),
        };
        const out = await buildHtmlDocument(
            `<html><head><link rel="stylesheet" href="app.css"><link rel="stylesheet" href="./app.css"></head><body><img src="logo.png"><img src="./logo.png"><img src="logo.png"></body></html>`,
            { baseDir: "/site", allowRemoteImages: true, assets },
        );
        expect(assets.readText).toHaveBeenCalledTimes(1);
        expect(assets.readImage).toHaveBeenCalledTimes(1);
        const doc = parse(out);
        expect(doc.querySelectorAll("style")).toHaveLength(2);
        const imgs = [...doc.querySelectorAll("img")];
        expect(imgs).toHaveLength(3);
        for (const img of imgs) {
            expect(img.getAttribute("src")).toBe(`data:image/png;base64,${btoa("png")}`);
        }
    });
});

it("stops reading pictures that don't fit any more, and reads one file once (HTML-07)", async () => {
    // One shared oversized result exercises the page limit without base64-encoding a full page.
    const huge = new ArrayBuffer(32 * 1024 * 1024 + 1);
    const readImage = vi.fn(async (_dir: string, path: string) => (path === "a/b.png" ? new ArrayBuffer(3) : huge));
    const pages = Array.from({ length: 60 }, (_, i) => `<img src="p${i}.png">`).join("");
    const out = await buildHtmlDocument(`<img src="a//./b.png"><img src="a/b.png">${pages}`, {
        baseDir: "/site", allowRemoteImages: true, assets: { readImage, readText: vi.fn(async () => "") },
    });
    expect(out.match(/data:image/g)).toHaveLength(2);
    expect(readImage.mock.calls.filter(([, path]) => path === "a/b.png")).toHaveLength(1);
    // Stop after six over-budget pictures. At most five other workers can already be reading.
    const oversized = readImage.mock.calls.filter(([, path]) => path !== "a/b.png");
    expect(oversized.length).toBeGreaterThanOrEqual(6);
    expect(oversized.length).toBeLessThanOrEqual(11);
});

describe("localAssetPath", () => {
    it("accepts plain relative paths", () => {
        expect(localAssetPath("./a/b.png")).toBe("a/b.png");
        expect(localAssetPath("b.css?x=1#y")).toBe("b.css");
        expect(localAssetPath("img/a%23b%3Fc.png?v=2#crop")).toBe("img/a#b?c.png");
        expect(localAssetPath("%2e%2e/hidden.png?v=2")).toBeNull();
    });
    it("refuses URLs, fragments and escapes", () => {
        for (const ref of ["https://x.test/a.png", "data:image/png;base64,AA", "//x.test/a.png", "#a", "", null, "../a.png", "a/../../b.png"]) {
            expect(localAssetPath(ref)).toBeNull();
        }
    });
});

it("keeps conditional styles conditional and ignores disabled/alternate sheets", async () => {
    const readText = vi.fn(async () => "p{color:red}");
    const page = await buildHtmlDocument('<link rel="stylesheet" href="print.css" media="print"><link rel="stylesheet" href="off.css" disabled><link rel="alternate stylesheet" href="alternate.css">', {
        baseDir: "/site", allowRemoteImages: false, assets: { readText, readImage: vi.fn() },
    });
    expect(readText).toHaveBeenCalledTimes(1);
    expect(parse(page).querySelector("style")?.getAttribute("media")).toBe("print");
});

it("skips stylesheets larger than one MiB in UTF-8 without suppressing smaller sheets", async () => {
    const readText = vi.fn(async (_base: string, path: string) => path === "big.css" ? "é".repeat(524289) : "p{color:blue}");
    const page = await buildHtmlDocument('<link rel="stylesheet" href="big.css"><link rel="stylesheet" href="small.css">', {
        baseDir: "/site", allowRemoteImages: false, assets: { readText, readImage: vi.fn() },
    });
    expect(parse(page).querySelectorAll("style")).toHaveLength(1);
    expect(parse(page).querySelector("style")?.textContent).toBe("p{color:blue}");
});

it("avoids sending a referrer and strips competing sources for a local image", async () => {
    const doc = parse(await build('<meta name="referrer" content="unsafe-url"><img src="local.png" srcset="https://example.com/a.png 2x">'));
    expect(doc.querySelector('meta[name="referrer"]')?.getAttribute("content")).toBe("no-referrer");
    expect(doc.querySelector("img")?.hasAttribute("srcset")).toBe(false);
    expect(localAssetPath("nested%5Cimage.png")).toBe("nested/image.png");
    expect(localAssetPath("relative/%3Astylesheet.css")).toBeNull();
});

it.each([true, false])("keeps an embedded fallback usable with unresolved picture sources (remote images: %s)", async (allowRemoteImages) => {
    const readImage = vi.fn(async () => new TextEncoder().encode("abc").buffer as ArrayBuffer);
    const page = await buildHtmlDocument(
        '<picture><source type="image/webp" srcset="image.webp 1x, image@2x.webp 2x"><img src="fallback.png"></picture>',
        { baseDir: "/site", allowRemoteImages, assets: { readImage, readText: vi.fn() } },
    );
    const doc = parse(page);
    expect(doc.querySelector("picture source")).toBeNull();
    expect(doc.querySelector("picture img")?.getAttribute("src")).toBe("data:image/png;base64,YWJj");
    expect(readImage).toHaveBeenCalledExactlyOnceWith("/site", "fallback.png");
});

it("filters mixed responsive candidates while preserving complete data URLs and permitted HTTPS sources", async () => {
    const content = '<picture><source media="(min-width: 600px)" srcset="missing.png 1x, https://example.com/a.png 2x">' +
        '<img src="https://example.com/b.png" srcset="data:image/png;base64,YWJj, ../bad.png 2x, https://example.com/c.png 3x"></picture>';
    const enabled = parse(await build(content));
    expect(enabled.querySelector("source")?.getAttribute("srcset")).toBe("https://example.com/a.png 2x");
    expect(enabled.querySelector("source")?.getAttribute("media")).toBe("(min-width: 600px)");
    expect(enabled.querySelector("img")?.getAttribute("srcset")).toBe("data:image/png;base64,YWJj, https://example.com/c.png 3x");
    expect(parse(await build(content, false)).querySelector("source, [srcset]")).toBeNull();
});
