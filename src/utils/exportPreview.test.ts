import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeImageRefresh, exportPreview } from "./exportPreview";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("exporting a single committed preview", () => {
  it("waits for a lazy mount and the last asset even when text is ready", async () => {
    const body = document.createElement("div");
    body.innerHTML = '<input type="checkbox"><div data-pending></div>';
    body.querySelector("input")!.checked = true;
    let root: HTMLElement | null = null;
    const result = exportPreview(() => root, () => true, () => true);
    window.setTimeout(() => { root = body; }, 80);
    window.setTimeout(() => {
      body.querySelector("div")!.outerHTML = "<strong>last</strong>";
    }, 400);
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toEqual({ html: '<input type="checkbox" checked=""><strong>last</strong>' });
    expect(body.querySelector("input")!.hasAttribute("checked")).toBe(false);
  });

  it("wakes off-screen assets whose listeners attach after the last block", async () => {
    const body = document.createElement("div");
    body.innerHTML = "<figure data-pending></figure>";
    const result = exportPreview(() => body, () => true, () => true, 1000);
    const ready = () => { body.innerHTML = "<figure>ready</figure>"; };
    window.setTimeout(() => window.addEventListener("paperling:load-all-images", ready, { once: true }), 10);
    await vi.advanceTimersByTimeAsync(1100);
    window.removeEventListener("paperling:load-all-images", ready);
    expect(await result).toEqual({ html: "<figure>ready</figure>" });
  });

  it.each(["", "<figure data-pending></figure>"])("stops promptly on a failed local image with sibling %s", async (sibling) => {
    const body = document.createElement("div");
    body.innerHTML = sibling + "<span data-pending></span>";
    const result = exportPreview(() => body, () => true, () => true, 1000);
    window.setTimeout(() => {
      body.querySelector("span")!.outerHTML = '<span data-export-error="local-image">Missing</span>';
    }, 60);
    await vi.advanceTimersByTimeAsync(120);
    expect(await Promise.race([result, Promise.resolve("still waiting")])).toEqual({ error: "image" });
  });

  it("ignores a failure belonging to the previous render", async () => {
    const body = document.createElement("div");
    body.innerHTML = '<span data-export-error="local-image">Old</span>';
    let rendered = false;
    const result = exportPreview(() => body, () => rendered, () => true);
    window.setTimeout(() => {
      body.innerHTML = "<p>New</p>";
      rendered = true;
    }, 90);
    await vi.advanceTimersByTimeAsync(200);
    expect(await result).toEqual({ html: "<p>New</p>" });
  });

  it.each(["missing", "text", "page", "image"])("rejects %s on timeout", async (reason) => {
    const body = document.createElement("div");
    if (reason === "page") body.dataset.pending = "";
    if (reason === "image") body.innerHTML = "<span data-pending></span>";
    const result = exportPreview(() => reason === "missing" ? null : body, () => reason !== "text", () => true, 200);
    await vi.advanceTimersByTimeAsync(300);
    expect(await result).toEqual({ error: "timeout" });
  });

  it("requests one fresh local check, even if the result needs several wake-ups", async () => {
    const body = document.createElement("div");
    body.innerHTML = '<span data-export-error="local-image">Old failure</span>';
    let rechecks = 0;
    let wakeups = 0;
    const wake = (event: Event) => {
      if (!(event instanceof CustomEvent && event.detail?.recheckLocal)) { wakeups++; return; }
      rechecks++;
      body.innerHTML = '<span data-pending></span>';
      window.setTimeout(() => { body.innerHTML = "<p>Current</p>"; }, 520);
    };
    window.addEventListener("paperling:load-all-images", wake);
    try {
      const result = exportPreview(() => body, () => true, () => true, 1000);
      await vi.advanceTimersByTimeAsync(1100);
      expect(await result).toEqual({ html: "<p>Current</p>" });
      expect(rechecks).toBe(1);
      expect(wakeups).toBeGreaterThan(1);
    } finally { window.removeEventListener("paperling:load-all-images", wake); }
  });

  it.each(["complete", "timeout", "changed", "image"])("scopes late image refresh to the exported body until %s", async (outcome) => {
    const body = document.createElement("div");
    const placeholder = document.createElement("span");
    const other = document.createElement("span");
    placeholder.dataset.pending = "";
    let current = true;
    let token: symbol | undefined;
    const remember = (event: Event) => {
      if (event instanceof CustomEvent && event.detail?.recheckLocal) token = event.detail.refresh;
    };
    window.addEventListener("paperling:load-all-images", remember);
    try {
      const result = exportPreview(() => body, () => true, () => current, 500);
      await vi.advanceTimersByTimeAsync(10);
      body.append(placeholder);
      expect(typeof token).toBe("symbol");
      expect(activeImageRefresh(placeholder)).toBe(token);
      expect(activeImageRefresh(other)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(300);
      expect(activeImageRefresh(placeholder)).toBe(token);
      if (outcome === "complete") placeholder.removeAttribute("data-pending");
      if (outcome === "changed") current = false;
      if (outcome === "image") placeholder.dataset.exportError = "local-image";
      await vi.advanceTimersByTimeAsync(300);
      expect(await result).toEqual(outcome === "complete" ? { html: "<span></span>" } : { error: outcome });
      current = true;
      expect(activeImageRefresh(placeholder)).toBeUndefined();
    } finally { window.removeEventListener("paperling:load-all-images", remember); }
  });

  it.each(["blob:broken", "data:image/png;base64,AAAA", "DATA:IMAGE/PNG;base64,AAAA"])("catches broken %s before React commits the error placeholder", async (src) => {
    const body = document.createElement("div");
    body.innerHTML = `<img src="${src}">`;
    const image = body.querySelector("img")!;
    Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 0 } });
    const result = exportPreview(() => body, () => true, () => true);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual({ error: "image" });
  });

  it("does not mix a previous preview with a different buffer", async () => {
    let current = true;
    const body = document.createElement("div");
    const result = exportPreview(() => body, () => true, () => current);
    window.setTimeout(() => { current = false; }, 10);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual({ error: "changed" });
  });
});
