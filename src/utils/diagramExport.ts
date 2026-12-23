import { save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./platform";
import { t } from "../i18n";

/**
 * Diagram export for rendered Mermaid SVGs (MMV-07): copy as PNG to the
 * clipboard (paste straight into chat/docs/slides) or save as .svg.
 *
 * Mermaid's inline SVG is sized by the page (width="100%", max-width style)
 * and its <style> refers to the app's CSS variables. A standalone copy gets
 * explicit pixel dimensions from its viewBox and a solid background, so it
 * looks the same outside the app.
 */

function notify(message: string, type: "success" | "error" | "info") {
    window.dispatchEvent(new CustomEvent("paperling:notify", { detail: { message, type } }));
}

/** Standalone SVG markup plus its natural size. */
export function standaloneSvg(svg: string, background: string): { markup: string; width: number; height: number } {
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    const root = doc.documentElement;
    const vb = (root.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
    const width = Number.isFinite(vb[2]) && vb[2] > 0 ? vb[2] : 800;
    const height = Number.isFinite(vb[3]) && vb[3] > 0 ? vb[3] : 450;
    root.setAttribute("width", String(width));
    root.setAttribute("height", String(height));
    root.removeAttribute("style");
    if (!root.getAttribute("xmlns")) root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    // Background as the first child so transparent areas aren't black/clear;
    // inserted via DOM API rather than string interpolation for valid escaping.
    const bg = doc.createElementNS("http://www.w3.org/2000/svg", "rect");
    bg.setAttribute("x", String(vb[0] || 0));
    bg.setAttribute("y", String(vb[1] || 0));
    bg.setAttribute("width", "100%");
    bg.setAttribute("height", "100%");
    bg.setAttribute("fill", background);
    root.insertBefore(bg, root.firstChild);
    // Resolve the page font variable the diagram's <style> uses.
    const font = getComputedStyle(document.documentElement).getPropertyValue("--font-body").trim() || "sans-serif";
    const markup = new XMLSerializer()
        .serializeToString(root)
        .replace(/var\(--font-body\)/g, font.replace(/"/g, "'"));
    return { markup, width, height };
}

function pageBackground(): string {
    return getComputedStyle(document.documentElement).getPropertyValue("--bg-primary").trim() || "#ffffff";
}

/** Rasterise the diagram at 2x and put it on the clipboard as PNG. */
export async function copyDiagramAsPng(svg: string): Promise<void> {
    let url: string | null = null;
    try {
        const { markup, width, height } = standaloneSvg(svg, pageBackground());
        const scale = 2;
        const img = new Image();
        url = URL.createObjectURL(new Blob([markup], { type: "image/svg+xml;charset=utf-8" }));
        await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () => reject(new Error(t("mermaid.rasterFailed")));
            img.src = url!;
        });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(width * scale);
        canvas.height = Math.ceil(height * scale);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error(t("mermaid.canvasUnavailable"));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
        if (!blob) throw new Error(t("mermaid.encodeFailed"));
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        notify(t("mermaid.copiedPng"), "success");
    } catch (err) {
        notify(err instanceof Error ? t("mermaid.copyFailedReason", { message: err.message }) : t("mermaid.copyFailed"), "error");
    } finally {
        if (url) URL.revokeObjectURL(url);
    }
}

/** Save the diagram as a standalone .svg file. */
export async function saveDiagramSvg(svg: string, baseName: string): Promise<void> {
    try {
        const { markup } = standaloneSvg(svg, pageBackground());
        const data = new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>\n${markup}`);
        if (!isTauri()) {
            // Browser dev shell: plain download.
            const a = document.createElement("a");
            a.href = URL.createObjectURL(new Blob([data], { type: "image/svg+xml" }));
            a.download = `${baseName}.svg`;
            a.click();
            URL.revokeObjectURL(a.href);
            return;
        }
        const path = await save({ defaultPath: `${baseName}.svg`, filters: [{ name: t("mermaid.svgImage"), extensions: ["svg"] }] });
        if (!path) return;
        await invoke("write_export_file", { path, data: Array.from(data) });
        notify(t("mermaid.savedSvg"), "success");
    } catch (err) {
        notify(err instanceof Error ? t("mermaid.saveFailedReason", { message: err.message }) : t("mermaid.saveFailed"), "error");
    }
}
