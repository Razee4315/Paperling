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

    it("retains descriptors after src, including when two exports finish out of order", () => {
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

    it("leaves ordinary links and non-blob images intact", async () => {
        const html = '<a href="https://example.com">site</a><img src="data:image/png;base64,AAAA">';
        const out = await prepareExportHtml(html);
        expect(out).toContain('href="https://example.com"');
        expect(out).toContain('src="data:image/png;base64,AAAA"');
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

    it("includes white-paper print ink overrides and exports printHtmlDocument", () => {
        const html = generateHTML("<p>x</p>", "t", "dark", "inter", "medium");
        expect(html).toContain("h1, h2, h3, h4, h5, h6, strong, b {");
        expect(html).toContain("color: #111111;");
        expect(typeof printHtmlDocument).toBe("function");
    });

    it("folds DOCX transforms into prepareExportHtml in a single pass and loads KaTeX CSS on demand", async () => {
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

    it("converts the HTML and writes a valid OOXML .docx to the chosen path", async () => {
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
        // A .docx is a ZIP archive — it must start with the local-file-header
        // magic bytes "PK\x03\x04". This proves we wrote a real Office document,
        // not an HTML blob with a .docx extension.
        expect(data.slice(0, 4)).toEqual([0x50, 0x4b, 0x03, 0x04]);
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
        vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("expired"); }));
        try {
            await expect(prepareExportHtml('<img src="blob:expired">')).rejects.toThrow();
        } finally { vi.unstubAllGlobals(); }
    });

    it("removes Reader interaction and diagrams' viewport UI but keeps the drawing", async () => {
        const html = '<div class="md-whole"><p role="textbox" tabindex="0" contenteditable="true" data-placeholder="Type" aria-multiline="true">Text</p>' +
            '<img role="button" alt="Photo" src="data:image/png,abc" tabindex="0" aria-haspopup="dialog">' +
            '<div data-diagram-view=""><div data-copy-exclude="">100%</div><div style="width:4000px"><div class="mermaid-rendered"><svg><text>Plot</text></svg></div></div></div></div>';
        const out = await prepareExportHtml(html);
        expect(out).toContain("Plot");
        expect(out).toContain('alt="Photo"');
        expect(out).not.toMatch(/md-whole|data-placeholder|textbox|tabindex|contenteditable|aria-multiline|aria-haspopup|role="button"|100%|4000px/);
    });

    it("places print rules after dark code colors and wraps lines on paper", () => {
        const html = generateHTML("<p>text</p>", "Doc", "dark", "inter", "medium");
        expect(html.lastIndexOf("@media print")).toBeGreaterThan(html.lastIndexOf(".hljs-keyword"));
        expect(html).toContain("white-space: pre-wrap");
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
    const inline = "data:image/png;base64,AAAA";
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
        const pending = expect(run('<img src="blob:slow">')).rejects.toThrow(t("toast.exportIncomplete"));
        await vi.advanceTimersByTimeAsync(15_000);
        await pending;
        expect(request?.aborted).toBe(true);
        expect(save).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
        (save as Mock).mockResolvedValueOnce(null);
        await expect(run("<p>retry</p>")).resolves.toBe(false);
        expect(save).toHaveBeenCalledOnce();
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

    function nativePdf(decodeProbe: () => Promise<void>) {
        vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows");
        (save as Mock).mockResolvedValueOnce("C:/tmp/out.pdf");
        invokeMock.mockReset().mockRejectedValueOnce("File not found: out.pdf");
        const probes: string[] = [];
        vi.stubGlobal("Image", class {
            complete = true;
            naturalWidth = 10;
            set src(value: string) { probes.push(value); }
            decode = decodeProbe;
        });
        return probes;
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
        nativePdf(() => new Promise<void>((resolve) => { finish = resolve; }));
        const rejection = expect(pdf('<img src="' + inline + '">')).rejects.toThrow(t("toast.exportIncomplete"));
        await vi.advanceTimersByTimeAsync(15001);
        await rejection;
        finish();
        await vi.advanceTimersByTimeAsync(1);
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
