import { afterEach, describe, it, expect, vi, type Mock } from "vitest";

// exportUtils imports Tauri plugins at module load; stub them so the pure
// HTML-generation helpers can be tested without a Tauri runtime. The functions
// under test (generateHTML, prepareExportHtml) never call these. Exports write
// through the Rust command `write_export_file` via invoke (issue #91, item 1) —
// the fs plugin no longer participates at all.
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn(), ask: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { ask, save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { exportToHTML, exportToDocx, exportToPDF, embedKatexFonts, generateHTML, prepareDocxHtml, prepareExportHtml, printHtmlDocument } from "./exportUtils";
import { exportPreview } from "./exportPreview";
import { describeExportError, ReadyMadeError } from "./fileErrors";
import { setRemoteImages } from "./persistence";
import { t } from "../i18n";

const invokeMock = invoke as Mock;

describe("embedded math fonts (EXPORT-07)", () => {
    const main = '@font-face{font-family:KaTeX_Main;src:url(fonts/KaTeX_Main-Regular.woff2);font-weight:400}';
    const math = '@font-face {font-family:"KaTeX_Math";src: url("./fonts/KaTeX_Math-Italic.woff2") format("woff2"), url(old.ttf);font-style:italic}';
    const css = main + math + ".katex{font-family:KaTeX_Main}.katex .mathnormal{font-family:KaTeX_Math}";
    const fonts = new Map([["KaTeX_Main-Regular.woff2", "data:font/woff2;base64,AAAA"],
        ["KaTeX_Math-Italic.woff2", "data:font/woff2;base64,BBBB"]]);
    const plain = '<span class="katex">x</span>';
    const italic = "<span class='katex'><span class='mathnormal'>E</span></span>";

    it("retains descriptors after src and selects a fresh font subset for each export", () => {
        const full = embedKatexFonts(css, italic, fonts);
        expect(full).toContain("AAAA");
        expect(full).toContain("BBBB");
        expect(full).toContain("font-style:italic");
        expect(full).toContain("font-weight:400");
        expect(full).not.toMatch(/fonts\/|old\.ttf/);
        const subset = embedKatexFonts(css, plain, fonts);
        expect(subset).toContain("AAAA");
        expect(subset).not.toContain("BBBB");
    });

    it("does not silently emit a formula missing an expected face", () => {
        const partial = new Map(fonts);
        partial.delete("KaTeX_Math-Italic.woff2");
        expect(() => embedKatexFonts(css, italic, partial)).toThrow(ReadyMadeError);
        expect(() => embedKatexFonts(css.replace(math, ""), italic, fonts)).toThrow(ReadyMadeError);
        expect(() => embedKatexFonts(css.replace(".woff2", ".otf"), italic, fonts)).toThrow(ReadyMadeError);
    });
});

describe("generateHTML", () => {
    it("wraps the content in a standalone HTML document", () => {
        const out = generateHTML("<p>Hello</p>", "My Doc", "dark", "inter", "medium");
        expect(out).toContain("<!DOCTYPE html>");
        expect(out).toContain("<title>My Doc</title>");
        expect(out).toContain("<p>Hello</p>");
        expect(out).toContain("<article>");
    });

    it("escapes HTML-special characters in the title (XSS-safe)", () => {
        const out = generateHTML("<p>x</p>", '<script>alert(1)</script>&"', "dark", "inter", "medium");
        expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;");
        expect(out).not.toContain("<title><script>");
    });

    it("includes the export footer by default and omits it when disabled", () => {
        expect(generateHTML("<p>x</p>", "t", "dark", "inter", "medium")).toContain("Exported from Paperling");
        expect(generateHTML("<p>x</p>", "t", "dark", "inter", "medium", false)).not.toContain("Exported from Paperling");
    });

    it("applies theme-specific colors", () => {
        expect(generateHTML("<p>x</p>", "t", "dark", "inter", "medium")).toContain("#0a0a0a");
        expect(generateHTML("<p>x</p>", "t", "paper", "inter", "medium")).toContain("#f5f0e6");
    });

    it("applies the selected font family and size", () => {
        const out = generateHTML("<p>x</p>", "t", "dark", "inter", "large");
        expect(out).toContain("'Inter'");
        expect(out).toContain("18px"); // large base size
    });

    it("applies a sanitized custom font with Inter as its final fallback", () => {
        const out = generateHTML(
            "<p>x</p>", "t", "dark", "custom", "medium", true,
            'Atkinson Hyperlegible"; color: red'
        );
        expect(out).toContain('font-family: "Atkinson Hyperlegible color red", \'Inter\'');
        expect(out).not.toContain("color: red");
    });

    // ==highlight== and definition lists render in the preview DOM that exports
    // capture, so the export stylesheet must ship matching rules (SYNTAX-01).
    it("ships mark and definition-list styling in the export CSS", () => {
        const out = generateHTML("<p>x</p>", "t", "dark", "inter", "medium");
        expect(out).toMatch(/mark \{[^}]*background: rgba\(255, 196, 0, 0\.35\)/);
        expect(out).toMatch(/dt \{[^}]*font-weight: 600/);
        expect(out).toMatch(/dd \{[^}]*margin-inline-start: 1\.5rem/); // the side the text starts on
        // Each theme picks its own amber-ish highlight.
        expect(generateHTML("<p>x</p>", "t", "light", "inter", "medium")).toContain("#ffe28a");
        expect(generateHTML("<p>x</p>", "t", "paper", "inter", "medium")).toContain("#efd489");
    });

    // Mermaid SVGs carry an inline natural-size max-width from the preview;
    // export CSS must scale them to the column or they render tiny.
    it("ships column-scaling CSS for rendered mermaid diagrams", () => {
        const out = generateHTML("<p>x</p>", "t", "dark", "inter", "medium");
        expect(out).toContain(".mermaid-rendered > svg");
        expect(out).toContain("max-width: none !important");
        // Diagrams must not be sliced mid-box when printing to PDF.
        expect(out).toMatch(/pre, blockquote, table, img, tr, \.mermaid-rendered \{/);
    });
});

// jsdom does not load pixels. Simulate the browser's decoder explicitly
// so a fixture can declare success, rejection or a delayed answer.
const pixel = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
function stubImageDecoding(probe: () => Promise<void>, detach = vi.fn()) {
    const probes: string[] = [];
    vi.stubGlobal("Image", class {
        complete = true;
        naturalWidth = 10;
        set src(value: string) { probes.push(value); }
        decode = probe;
        removeAttribute = detach;
    });
    return probes;
}

describe("prepareExportHtml", () => {
    it("strips leaked UI chrome (buttons and icon ligatures)", async () => {
        const html = '<p>Body</p><button>Copy</button><span class="material-symbols-outlined">link</span>';
        const out = await prepareExportHtml(html);
        expect(out).toContain("<p>Body</p>");
        expect(out).not.toContain("<button");
        expect(out).not.toContain("material-symbols-outlined");
    });

    it("neutralizes app-internal wikilink anchors into plain text", async () => {
        const out = await prepareExportHtml('<a href="wikilink:Foo">Foo</a>');
        expect(out).toContain("Foo");
        expect(out).not.toContain("wikilink:");
        expect(out).not.toContain("<a");
    });

    it("keeps ordinary links and decodable inline images intact", async () => {
        const probes = stubImageDecoding(async () => {});
        try {
            const html = `<a href="https://example.com">site</a><img src="${pixel}">`;
            const out = await prepareExportHtml(html);
            expect(out).toContain('href="https://example.com"');
            expect(out).toContain(`src="${pixel}"`);
            expect(probes).toEqual([pixel]);
        } finally { vi.unstubAllGlobals(); }
    });

    // Relative .md links keep their real href in exports (sibling-file
    // convention); they used to be captured as dead href="#" anchors. EXPORT-04.
    it("preserves relative markdown link hrefs", async () => {
        const out = await prepareExportHtml('<a href="notes/other.md" data-relative-md="true">other</a>');
        expect(out).toContain('href="notes/other.md"');
        expect(out).not.toContain('href="#"');
    });

    it("strips data-mermaid-source and re-renders light diagrams when requested", async () => {
        const renderMermaid = vi.fn(async () => "<svg><text>light</text></svg>");
        const out = await prepareExportHtml(
            '<div class="mermaid-rendered" data-mermaid-source="graph TD; A-->B" data-source-end-line="4"><svg>dark</svg></div>',
            { lightDiagrams: true, renderMermaid },
        );
        expect(renderMermaid).toHaveBeenCalledWith("graph TD; A-->B");
        expect(out).toContain("<text>light</text>");
        expect(out).not.toContain("data-mermaid-source");
        expect(out).not.toContain("data-source-end-line");
    });
});

describe("prepareDocxHtml & print contrast", () => {
    it("flattens KaTeX annotation markup and task checkboxes for DOCX", () => {
        const out = prepareDocxHtml(
            '<p><span class="katex"><span class="katex-mathml"><math><annotation encoding="application/x-tex">E=mc^2</annotation></math></span><span class="katex-html">visual</span></span></p>' +
            '<ul><li><input type="checkbox" checked="">Done</li><li><input type="checkbox">Todo</li></ul>',
        );
        expect(out).toContain("<code>E=mc^2</code>");
        expect(out).not.toContain("visual");
        expect(out).toContain("☑ Done");
        expect(out).toContain("☐ Todo");
    });

    it("prints headings and bold text in dark ink on white paper", () => {
        const html = generateHTML("<p>x</p>", "t", "dark", "inter", "medium");
        const print = html.slice(html.lastIndexOf("@media print"));
        expect(print).toMatch(/h1, h2, h3, h4, h5, h6, strong, b\s*\{[^}]*\scolor:\s*#111111;/);
    });

    it("applies DOCX transforms and includes supplied KaTeX CSS only for math", async () => {
        const raw =
            '<button>Copy</button><p><span class="katex"><annotation encoding="application/x-tex">a^2+b^2</annotation></span></p>' +
            '<ul><li><input type="checkbox" checked="">Done</li></ul>';
        const docxReady = await prepareExportHtml(raw, { forDocx: true });
        expect(docxReady).not.toContain("<button");
        expect(docxReady).toContain("<code>a^2+b^2</code>");
        expect(docxReady).toContain("☑ Done");

        // Non-math HTML omits KaTeX CSS; math HTML includes the loaded KaTeX stylesheet.
        const plainHtml = generateHTML("<p>plain</p>", "t", "light", "inter", "medium", true, "", ".katex{font:normal 1em KaTeX_Main}");
        expect(plainHtml).not.toContain(".katex{font:normal 1em KaTeX_Main}");
        const mathCleaned = await prepareExportHtml('<span class="katex">x</span>');
        const mathHtml = generateHTML(mathCleaned, "t", "light", "inter", "medium", true, "", ".katex{font:normal 1em KaTeX_Main}");
        expect(mathHtml).toContain(".katex{font:normal 1em KaTeX_Main}");
    });
});

describe("export destination checks", () => {
    const path = "C:/tmp/out.html";
    const run = () => exportToHTML("<p>hi</p>", "out.md", "light", "inter", "medium");

    it("publishes a new HTML file only for a definite missing path", async () => {
        (save as Mock).mockResolvedValueOnce(path);
        invokeMock.mockReset().mockRejectedValueOnce("File not found: out.html");
        expect(await run()).toBe(true);
        expect(invokeMock).toHaveBeenLastCalledWith("write_export_file", {
            path, data: expect.any(Array), expectedRevision: undefined,
        });
    });

    it("does not convert a failed stat or a denied replacement into permission", async () => {
        (save as Mock).mockResolvedValueOnce(path).mockResolvedValueOnce(path);
        invokeMock.mockReset().mockRejectedValueOnce("Failed to read file: denied")
            .mockResolvedValueOnce({ revision: "one" });
        (ask as Mock).mockResolvedValueOnce(false);
        await expect(run()).rejects.toBe("Failed to read file: denied");
        await expect(run()).resolves.toBe(false);
        expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(["get_file_info", "get_file_info"]);
    });
});

describe("exportToDocx", () => {
    it("returns false and writes nothing when the save dialog is cancelled", async () => {
        (save as Mock).mockResolvedValueOnce(null);
        invokeMock.mockClear();
        const ok = await exportToDocx("<h1>Hi</h1>", "doc.md", "dark", "inter", "medium");
        expect(ok).toBe(false);
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("writes a ZIP containing the Word document and content types to the chosen path", async () => {
        (save as Mock).mockResolvedValueOnce("C:/tmp/out.docx");
        (ask as Mock).mockResolvedValueOnce(true);
        invokeMock.mockReset().mockResolvedValueOnce({ revision: "one" });
        const ok = await exportToDocx(
            "<h1>Title</h1><p>Hello <strong>world</strong></p><ul><li>a</li><li>b</li></ul>",
            "doc.md",
            "dark", "inter", "medium"
        );
        expect(ok).toBe(true);
        expect(invokeMock).toHaveBeenCalledTimes(2);
        expect(invokeMock).toHaveBeenNthCalledWith(1, "get_file_info", {
            path: "C:/tmp/out.docx", withRevision: true, forExport: true,
        });
        expect(invokeMock.mock.calls[1][0]).toBe("write_export_file");
        const { path, data, expectedRevision } = invokeMock.mock.calls[1][1];
        expect(expectedRevision).toBe("one");
        expect(path).toBe("C:/tmp/out.docx");
        expect(data).toBeInstanceOf(Array);
        expect(data.slice(0, 4)).toEqual([0x50, 0x4b, 0x03, 0x04]);
        // ZIP filenames remain visible even for compressed entries. The browser
        // smoke test also opens the archive and checks the document XML.
        const archive = new TextDecoder().decode(Uint8Array.from(data));
        for (const part of ["[Content_Types].xml", "word/document.xml"]) {
            expect(archive.includes(part), part).toBe(true);
        }
    }, 20000);

    // NOTE (EXPORT-05): the webview provides no Node globals, and the
    // converter's browser build reaches for global/Buffer/process anyway —
    // exportToDocx shims them via ensureDocxRuntime before loading the chunk.
    // That scenario is untestable under vitest (removing Node's own globals
    // takes the runner down); it was verified against the built bundle in a
    // real browser, where conversion fails without the shims and succeeds
    // with them.
});

describe("export readiness and portability (EXPORT-13)", () => {
    it("fails if the capture still has placeholders or a stale local image", async () => {
        await expect(prepareExportHtml('<span data-pending="">Loading</span>')).rejects.toThrow();
        await expect(prepareExportHtml('<span data-export-error="local-image">Missing</span>'))
            .rejects.toThrow(t("toast.exportIncomplete"));
        vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("expired"); }));
        try {
            await expect(prepareExportHtml('<img src="blob:expired">')).rejects.toThrow();
        } finally { vi.unstubAllGlobals(); }
    });

    it("removes Reader interaction and diagrams' viewport UI but keeps the drawing", async () => {
        const html = '<div class="md-whole"><p role="textbox" tabindex="0" contenteditable="true" data-placeholder="Type" aria-multiline="true">Text</p>' +
            `<img role="button" alt="Photo" src="${pixel}" tabindex="0" aria-haspopup="dialog">` +
            '<div data-diagram-view=""><div data-copy-exclude="">100%</div><div style="width:4000px"><div class="mermaid-rendered"><svg><text>Plot</text></svg></div></div></div></div>';
        stubImageDecoding(async () => {});
        const out = await prepareExportHtml(html).finally(() => vi.unstubAllGlobals());
        expect(out).toContain("Plot");
        expect(out).toContain('alt="Photo"');
        expect(out).not.toMatch(/md-whole|data-placeholder|textbox|tabindex|contenteditable|aria-multiline|aria-haspopup|role="button"|100%|4000px/);
    });

    it("places print rules after dark code colors and wraps lines on paper", () => {
        const html = generateHTML("<p>text</p>", "Doc", "dark", "inter", "medium");
        const keywords = html.lastIndexOf(".hljs-keyword");
        const print = html.lastIndexOf("@media print");
        expect(keywords).toBeGreaterThanOrEqual(0);
        expect(print).toBeGreaterThan(keywords);
        expect(html.slice(print)).toMatch(/pre, pre code\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/);
    });

    it("rejects a print frame that never becomes ready and cleans it up", async () => {
        vi.useFakeTimers();
        try {
            const rejection = expect(printHtmlDocument("<html><body></body></html>")).rejects.toThrow();
            await vi.advanceTimersByTimeAsync(15001);
            await rejection;
            expect(document.getElementById("__paperling_print_frame")).toBeNull();
        } finally { vi.useRealTimers(); }
    });
});

describe("export hand-off (EXPORT-15)", () => {
    const drawing = '<div class="mermaid-rendered" data-mermaid-source="graph TD; A-->B"><svg>screen</svg></div>';
    const inline = pixel;
    const remote = '<img src="https://example.test/photo.png">';
    const pdf = (html: string) => exportToPDF(html, "out.md", "dark", "inter", "medium");

    afterEach(() => {
        localStorage.removeItem("paperling:remoteImages");
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it.each(["fetch", "body"])("aborts a stalled asset %s before offering to save, then permits retry", async (stage) => {
        vi.useFakeTimers();
        let request: AbortSignal | undefined;
        vi.stubGlobal("fetch", vi.fn((_url: string, { signal }: { signal: AbortSignal }) => {
            request = signal;
            const stall = () => new Promise<never>(() => {});
            return stage === "fetch" ? stall() : Promise.resolve({ ok: true, blob: stall });
        }));
        const run = (html: string) => exportToHTML(html, "out.md", "light", "inter", "medium");
        const pending = expect(run('<img src="blob:slow"><img src="blob:slow">')).rejects.toThrow(t("toast.exportIncomplete"));
        await vi.advanceTimersByTimeAsync(15_000);
        await pending;
        expect(request?.aborted).toBe(true);
        expect(fetch).toHaveBeenCalledOnce();
        expect(save).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
        (save as Mock).mockResolvedValueOnce(null);
        await expect(run("<p>retry</p>")).resolves.toBe(false);
        expect(save).toHaveBeenCalledOnce();
    });

    function localBlob(probe: () => Promise<void>) {
        vi.stubGlobal("fetch", vi.fn(async () => ({
            ok: true, blob: async () => new window.Blob(["abc"], { type: "image/png" }),
        })));
        return stubImageDecoding(probe);
    }

    it.each(["html", "docx", "copy", "print"])("rejects corrupt lazy inline data before %s", async (format) => {
        const invalid = "data:image/png;base64,AAAA";
        const probes = stubImageDecoding(async () => { throw new Error("broken"); });
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Linux");
        (save as Mock).mockReset();
        invokeMock.mockReset();
        const raw = `<a data-wikilink="Hidden" href="#"><img loading="lazy" src="${invalid}"></a>`;
        const run = format === "docx" ? exportToDocx : exportToHTML;
        const result = format === "copy" ? prepareExportHtml(raw)
            : format === "print" ? pdf(raw) : run(raw, "note.md", "light", "inter", "medium");
        await expect(result).rejects.toThrow(t("toast.exportIncomplete"));
        expect(probes).toEqual([invalid]);
        expect(fetch).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
        expect(document.getElementById("__paperling_print_frame")).toBeNull();
    });

    it.each([false, true])("keeps formatted wikilink labels and validates their pictures without leaking the target (DOCX=%s)", async (forDocx) => {
        const probes = localBlob(async () => {});
        const raw = '<a data-wikilink="Private" href="#" title="Open Private"><strong>Map</strong>' +
            '<img alt="Area" src="blob:map"></a>' +
            `<a href="wikilink:Private"><img alt="Key" src="${pixel}"></a>` +
            `<svg><image href="${pixel}"/></svg>`;
        const result = await prepareExportHtml(raw, { forDocx });
        expect(result).toContain("<strong>Map</strong>");
        expect(result).toContain('<img alt="Area" src="data:image/png;base64,YWJj">');
        expect(result).toContain(`<img alt="Key" src="${pixel}">`);
        expect(result).not.toMatch(/Private|wikilink|<a\b|blob:/);
        expect(probes).toEqual(["data:image/png;base64,YWJj", pixel]);
    });

    it.each(["html", "docx", "copy"])("rejects a readable but undecodable local blob before %s", async (format) => {
        const probes = localBlob(async () => { throw new Error("bad pixels"); });
        (save as Mock).mockReset();
        invokeMock.mockReset();
        const raw = '<img loading="lazy" src="blob:still-loading">';
        const run = format === "docx" ? exportToDocx : exportToHTML;
        const result = format === "copy" ? prepareExportHtml(raw) : run(raw, "note.md", "light", "inter", "medium");
        await expect(result).rejects.toThrow(t("toast.exportIncomplete"));
        expect(probes).toEqual(["data:image/png;base64,YWJj"]);
        expect(save).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it.each(["valid", "corrupt"])("checks %s bytes after capture even if a lazy image never fires load or error", async (state) => {
        const body = document.createElement("div");
        body.innerHTML = '<img loading="lazy" src="blob:offscreen">';
        const image = body.querySelector("img")!;
        Object.defineProperties(image, { complete: { value: false }, naturalWidth: { value: 0 } });
        const capture = await exportPreview(() => body, () => true, () => true, 1_000);
        if ("error" in capture) throw new Error(capture.error);
        let finish!: () => void;
        const probes = localBlob(() => new Promise<void>((resolve, reject) => {
            finish = state === "valid" ? resolve : () => reject(new Error("corrupt"));
        }));
        const publish = vi.fn((html: string) => html);
        const result = prepareExportHtml(capture.html).then(publish);
        await vi.waitFor(() => expect(probes).toHaveLength(1));
        expect(publish).not.toHaveBeenCalled();
        finish();
        if (state === "valid") {
            await expect(result).resolves.toContain("data:image/png;base64,YWJj");
            expect(publish).toHaveBeenCalledOnce();
        } else {
            await expect(result).rejects.toThrow(t("toast.exportIncomplete"));
            expect(publish).not.toHaveBeenCalled();
        }
        expect(image).toHaveAttribute("loading", "lazy");
        expect(image).toHaveAttribute("src", "blob:offscreen");
    });

    it("fetches and converts a repeated blob once per export while preserving every occurrence", async () => {
        const probes = localBlob(async () => {});
        const convert = vi.spyOn(FileReader.prototype, "readAsDataURL");
        // More copies than worker slots, each with a distinct label.
        const raw = Array.from({ length: 8 }, (_, i) => `<img alt="Chart ${i}" src="blob:chart">`).join("");
        const expected = raw.replace(/blob:chart/g, "data:image/png;base64,YWJj");
        for (const count of [1, 2]) {
            await expect(prepareExportHtml(raw)).resolves.toBe(expected);
            expect(fetch).toHaveBeenCalledTimes(count);
            expect(convert).toHaveBeenCalledTimes(count);
            expect(probes).toHaveLength(count);
        }
    });

    it("shares one local blob across HTML and both SVG image attributes without loading alternatives", async () => {
        setRemoteImages(false);
        const probes = localBlob(async () => {});
        const raw = '<picture><source srcset="https://example.test/other"><img src="  BLOB:Chart  "></picture>' +
            '<svg><image href="blob:Chart"/><image xlink:href=" blob:Chart "/>' +
            '<image href="blob:Chart" xlink:href="https://example.test/other"/></svg>';
        const html = await prepareExportHtml(raw);
        expect(fetch).toHaveBeenCalledExactlyOnceWith("blob:Chart", expect.anything());
        const embedded = "data:image/png;base64,YWJj";
        expect(probes).toEqual([embedded]);
        expect(html).not.toMatch(/blob:|example\.test|srcset/i);
        const template = document.createElement("template");
        template.innerHTML = html;
        expect(template.content.querySelector("img")?.getAttribute("src")).toBe(embedded);
        const [modern, legacy, both] = template.content.querySelectorAll("image");
        const xlink = "http://www.w3.org/1999/xlink";
        expect(modern.getAttribute("href")).toBe(embedded);
        expect(legacy.getAttributeNS(xlink, "href")).toBe(embedded);
        expect(both.getAttribute("href")).toBe(embedded);
        expect(both.getAttributeNS(xlink, "href")).toBe(embedded);
    });

    it("ignores an expired SVG fallback and still checks the active image against remote permissions", async () => {
        setRemoteImages(false);
        const probes = stubImageDecoding(async () => {});
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const svg = (href: string, fallback = "blob:expired") =>
            '<svg><image href="' + href + '" xlink:href="' + fallback + '"/></svg>';
        const html = await prepareExportHtml(svg(pixel) + svg(pixel, "https://example.test/other"));
        expect(html).toContain('href="' + pixel + '"');
        expect(html).not.toMatch(/blob:|example\.test/);
        expect(probes).toEqual([pixel]);
        await expect(prepareExportHtml(svg("https://example.test/other"))).rejects.toThrow(t("toast.exportIncomplete"));
        expect(fetch).not.toHaveBeenCalled();
    });

    it("rejects a stale SVG blob from a light diagram before it reaches the document", async () => {
        const fetch = vi.fn().mockRejectedValue(new Error("revoked"));
        vi.stubGlobal("fetch", fetch);
        const renderMermaid = async () => '<svg><image xlink:href="blob:missing"/></svg>';
        await expect(prepareExportHtml(drawing, { lightDiagrams: true, renderMermaid }))
            .rejects.toThrow(t("toast.exportIncomplete"));
        expect(fetch).toHaveBeenCalledExactlyOnceWith("blob:missing", expect.anything());
    });

    it("aborts sibling blob reads, clears their deadlines and leaves queued images alone on failure", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const timers = vi.getTimerCount();
        const signals: AbortSignal[] = [];
        let finish!: () => void;
        const late = new Promise<void>((resolve) => { finish = resolve; });
        const body = vi.fn(async () => new window.Blob(["abc"], { type: "image/png" }));
        const fetch = vi.fn(async (url: string, { signal }: { signal: AbortSignal }) => {
            signals.push(signal);
            if (url === "blob:0") throw new Error("revoked");
            await late; // Even a response that ignores abort must not start reading its body.
            return { ok: true, blob: body };
        });
        vi.stubGlobal("fetch", fetch);
        const raw = Array.from({ length: 9 }, (_, i) => '<img src="blob:' + i + '">').join("");
        const pending = exportToHTML(raw, "out.md", "light", "inter", "medium");
        await expect(pending).rejects.toThrow(t("toast.exportIncomplete"));
        expect(signals).toHaveLength(6);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(vi.getTimerCount()).toBe(timers);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(body).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(6);
        expect(save).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects the whole export on a shared blob failure and reads it again on retry", async () => {
        const probes = localBlob(async () => {});
        vi.mocked(fetch).mockRejectedValueOnce(new Error("unavailable"));
        const raw = '<img src="blob:map"><img src="blob:map">';
        await expect(prepareExportHtml(raw)).rejects.toThrow(t("toast.exportIncomplete"));
        expect(fetch).toHaveBeenCalledOnce();
        expect(probes).toHaveLength(0);
        await expect(prepareExportHtml(raw)).resolves.toBe('<img src="data:image/png;base64,YWJj">'.repeat(2));
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(probes).toHaveLength(1);
    });

    it("decodes shared local pixels once without probing a remote image", async () => {
        setRemoteImages(true);
        const probes = localBlob(async () => {});
        const raw = '<img src="blob:one"><img src="blob:two">' + remote;
        const result = await prepareExportHtml(raw);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenCalledWith("blob:one", expect.anything());
        expect(fetch).toHaveBeenCalledWith("blob:two", expect.anything());
        expect(probes).toEqual(["data:image/png;base64,YWJj"]);
        expect(result).not.toContain("blob:");
        expect(result).toContain(remote);
        expect(result.split(probes[0])).toHaveLength(3);
    });

    it("reports a translated failure instead of saving the screen drawing on a light render error", async () => {
        for (const renderMermaid of [
            async () => { throw new Error("internal renderer detail"); },
            async () => "",
            async () => "<p>not a drawing</p>",
        ]) {
            const error = await prepareExportHtml(drawing, { lightDiagrams: true, renderMermaid }).catch((e) => e);
            expect(error).toBeInstanceOf(ReadyMadeError);
            expect(describeExportError(error, "PDF")).toBe(t("toast.exportIncomplete"));
        }
        expect(await prepareExportHtml(drawing)).toContain("<svg>screen</svg>");
    });

    it("stops between renderers when automatic loading is revoked", async () => {
        setRemoteImages(true);
        const renderMermaid = vi.fn(async () => {
            setRemoteImages(false);
            return "<svg>stale</svg>";
        });
        await expect(prepareExportHtml(drawing + drawing, { lightDiagrams: true, renderMermaid }))
            .rejects.toThrow(t("toast.exportIncomplete"));
        expect(renderMermaid).toHaveBeenCalledOnce();
        await expect(prepareExportHtml(remote)).rejects.toThrow(t("toast.exportIncomplete"));
        await expect(prepareExportHtml(remote.replace("<img", '<img data-remote-approved=""'))).resolves.toBe(remote);
    });

    it.each(["html", "docx"])("does not convert or write a stale %s snapshot after consent changes in the save dialog", async (format) => {
        setRemoteImages(true);
        (save as Mock).mockImplementationOnce(async () => {
            setRemoteImages(false);
            return "C:/tmp/out." + format;
        });
        invokeMock.mockReset().mockRejectedValueOnce("File not found: out." + format);
        const run = format === "docx" ? exportToDocx : exportToHTML;
        await expect(run(remote, "out.md", "light", "inter", "medium")).rejects.toThrow(t("toast.exportIncomplete"));
        expect(invokeMock.mock.calls.map(([cmd]) => cmd)).not.toContain("write_export_file");
    });

    function nativePdf(decodeProbe: () => Promise<void>, detach = vi.fn()) {
        vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows");
        (save as Mock).mockResolvedValueOnce("C:/tmp/out.pdf");
        invokeMock.mockReset().mockRejectedValueOnce("File not found: out.pdf");
        return stubImageDecoding(decodeProbe, detach);
    }

    it("checks inline fallback pixels once without probing remote or responsive candidates", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const decode = vi.fn(async () => {
            expect(invokeMock.mock.calls.map(([cmd]) => cmd)).not.toContain("export_pdf");
        });
        const probes = nativePdf(decode);
        const html = '<picture><source srcset="https://example.test/alternate"><img src="' + inline +
            '" srcset="https://example.test/alternate2"></picture>' + remote + '<svg><image href="' + inline + '"/></svg>';
        await expect(pdf(html)).resolves.toBe("saved");
        expect(probes).toEqual([inline]);
        expect(decode).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
        const [command, payload] = invokeMock.mock.calls[1];
        expect(command).toBe("export_pdf");
        expect(payload.html).toContain(inline);
        expect(payload.html).toContain("https://example.test/photo.png");
        expect(payload.html).not.toMatch(/srcset|example\.test\/alternate/);
    });

    it.each(["failed", "revoked"])("blocks native PDF on %s image decode", async (reason) => {
        setRemoteImages(true);
        nativePdf(async () => {
            if (reason === "failed") throw new Error("decode failed");
            setRemoteImages(false);
        });
        await expect(pdf('<img src="' + inline + '">' + remote)).rejects.toThrow(t("toast.exportIncomplete"));
        expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(["get_file_info"]);
    });

    it("times out an unresponsive decode without any late native hand-off", async () => {
        vi.useFakeTimers();
        let finish!: () => void;
        const detach = vi.fn();
        nativePdf(() => new Promise<void>((resolve) => { finish = resolve; }), detach);
        const rejection = expect(pdf('<img src="' + inline + '">')).rejects.toThrow(t("toast.exportIncomplete"));
        await vi.advanceTimersByTimeAsync(15001);
        await rejection;
        expect(detach).toHaveBeenCalledExactlyOnceWith("src");
        finish();
        await vi.advanceTimersByTimeAsync(1);
        expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(["get_file_info"]);
    });

    it("removes both fallback listeners and the pending source after a decode timeout", async () => {
        vi.useFakeTimers();
        nativePdf(async () => {});
        const detach = vi.fn();
        class Probe extends EventTarget {
            complete = false;
            naturalWidth = 0;
            src = "";
            removeAttribute = detach;
        }
        const off = vi.spyOn(Probe.prototype, "removeEventListener");
        vi.stubGlobal("Image", Probe);
        const rejection = expect(pdf('<img src="' + inline + '">')).rejects.toThrow(t("toast.exportIncomplete"));
        await vi.advanceTimersByTimeAsync(15_001);
        await rejection;
        expect(off.mock.calls.map(([name]) => name)).toEqual(["load", "error"]);
        expect(detach).toHaveBeenCalledExactlyOnceWith("src");
        expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(["get_file_info"]);
    });

    it("does not print even a complete image if the browser cannot decode it", async () => {
        const rejection = expect(printHtmlDocument("<body>Photo</body>")).rejects.toThrow(t("toast.exportIncomplete"));
        const frame = document.getElementById("__paperling_print_frame") as HTMLIFrameElement;
        const win = frame.contentWindow!;
        const image = win.document.createElement("img");
        const decode = vi.fn(async () => { throw new Error("decode failed"); });
        Object.defineProperties(image, {
            naturalWidth: { value: 10 }, complete: { value: true }, decode: { value: decode },
        });
        win.document.body.appendChild(image);
        const print = vi.fn();
        win.print = print;
        frame.dispatchEvent(new Event("load"));
        await rejection;
        expect(decode).toHaveBeenCalledOnce();
        expect(print).not.toHaveBeenCalled();
        expect(frame.isConnected).toBe(false);
    });
});
