import { describe, expect, it, vi } from "vitest";
import { save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { diagramRasterScale, saveDiagramSvg, standaloneSvg } from "./diagramExport";
import { setRemoteImages } from "./persistence";

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./fileIO", () => ({ prepareSaveTarget: async () => ({}) }));

describe("standaloneSvg", () => {
    it("adds explicit pixel dimensions, background rect, and substituted font family", () => {
        document.documentElement.style.setProperty("--font-body", '"Inter", sans-serif');
        const svg = `<svg viewBox="4 8 320 180" style="max-width:320px"><style>text{font-family:var(--font-body);}</style><g><rect width="10" height="10"/></g></svg>`;
        const { markup, width, height } = standaloneSvg(svg, '#fff" onclick="evil()');

        expect(width).toBe(320);
        expect(height).toBe(180);

        const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
        const root = doc.documentElement;
        expect(root.getAttribute("width")).toBe("320");
        expect(root.getAttribute("height")).toBe("180");
        expect(root.getAttribute("style")).toBeNull();
        expect(root.getAttribute("xmlns")).toBe("http://www.w3.org/2000/svg");

        const firstRect = root.firstElementChild;
        expect(firstRect?.tagName.toLowerCase()).toBe("rect");
        expect(firstRect?.getAttribute("x")).toBe("4");
        expect(firstRect?.getAttribute("y")).toBe("8");
        expect(firstRect?.getAttribute("fill")).toBe('#fff" onclick="evil()');
        expect(root.getAttribute("onclick")).toBeNull();
        expect(markup).not.toContain("var(--font-body)");
        document.documentElement.style.removeProperty("--font-body");
    });

    it("substitutes only font declarations, preserving literal labels and valid XML (MMV-13)", () => {
        const font = '"A & B", sans-serif';
        document.documentElement.style.setProperty("--font-body", font);
        try {
            const svg = '<svg xmlns="http://www.w3.org/2000/svg" style="max-width:1px;font-family:var(--font-body)">' +
                '<style>text{font:14px var(--font-body);content:"var(--font-body)"}</style>' +
                '<title>var(--font-body)</title><text aria-label="var(--font-body)" font-family="var(--font-body)" ' +
                'style="fill:red;font-family:var( --font-body )">var(--font-body)</text></svg>';
            const { markup } = standaloneSvg(svg, "#fff");
            const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
            const text = doc.querySelector("text")!;
            expect(doc.documentElement.getAttribute("font-family")).toBe(font);
            expect(doc.querySelector("style")?.textContent).toBe('text{font:14px ' + font + ';content:"var(--font-body)"}');
            expect(text.getAttribute("style")).toBe("fill:red;font-family:" + font);
            expect(text.getAttribute("font-family")).toBe(font);
            expect(text.textContent).toBe("var(--font-body)");
            expect(text.getAttribute("aria-label")).toBe("var(--font-body)");
            expect(doc.querySelector("title")?.textContent).toBe("var(--font-body)");
        } finally { document.documentElement.style.removeProperty("--font-body"); }
    });
});

it("does not present malformed XML as a saved drawing", () => {
    expect(() => standaloneSvg("<svg><broken>", "#fff")).toThrow();
    expect(() => standaloneSvg("<div/>", "#fff")).toThrow();
});

it("keeps small diagrams crisp while bounding large canvas allocations", () => {
    expect(diagramRasterScale(300, 200)).toBe(2);
    expect(diagramRasterScale(10000, 10000)).toBeCloseTo(0.4);
    expect(diagramRasterScale(25000, 300) * 25000).toBeLessThanOrEqual(8192);
});

it("rechecks permission after the standalone diagram save dialog", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    setRemoteImages(true);
    vi.mocked(save).mockImplementationOnce(async () => {
        setRemoteImages(false);
        return "C:/diagram.svg";
    });
    const notify = vi.fn();
    window.addEventListener("paperling:notify", notify);
    try {
        await saveDiagramSvg('<svg xmlns="http://www.w3.org/2000/svg"><text>Chart</text></svg>', "diagram");
        expect(save).toHaveBeenCalledOnce();
        expect(invoke).not.toHaveBeenCalled();
        expect(notify.mock.calls[0][0].detail.type).toBe("error");
    } finally {
        window.removeEventListener("paperling:notify", notify);
        localStorage.removeItem("paperling:remoteImages");
        vi.unstubAllGlobals();
    }
});
