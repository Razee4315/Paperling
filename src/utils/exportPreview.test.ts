import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportPreview } from "./exportPreview";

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

  it.each(["missing", "text", "page", "image"])("rejects %s on timeout", async (reason) => {
    const body = document.createElement("div");
    if (reason === "page") body.dataset.pending = "";
    if (reason === "image") body.innerHTML = "<span data-pending></span>";
    const result = exportPreview(() => reason === "missing" ? null : body, () => reason !== "text", () => true, 200);
    await vi.advanceTimersByTimeAsync(300);
    expect(await result).toEqual({ error: "timeout" });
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
