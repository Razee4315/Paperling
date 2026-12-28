// EXPORT-17. A late image may mount after the forced event and settle from
// the preview cache before the next poll. Share the export token immediately,
// including when there were no image listeners at dispatch.
const activeImageExports = new Map<symbol, () => HTMLElement | null>();

export function activeImageRefresh(placeholder: Element | null): symbol | undefined {
  if (!placeholder) return;
  let latest: symbol | undefined;
  for (const [token, body] of activeImageExports) {
    if (body()?.contains(placeholder)) latest = token;
  }
  return latest;
}

/** EXPORT-14. Capture one complete Markdown render. A preview may be lazy,
 * showing a previous document, or still rendering math or off-screen assets.
 * Never serialize an incomplete view, even when the deadline expires. */
export async function exportPreview(
  body: () => HTMLElement | null,
  rendered: () => boolean,
  current: () => boolean,
  timeout = 30_000,
): Promise<{ html: string } | { error: "changed" | "timeout" | "image" }> {
  const deadline = Date.now() + timeout;
  let nextLoad = Infinity;
  const loadAssets = (refresh?: symbol) => {
    nextLoad = Date.now() + 240;
    window.dispatchEvent(new CustomEvent("paperling:load-all-images", { detail: { recheckLocal: !!refresh, refresh } }));
  };
  const wait = async (ready: () => boolean) => {
    while (current() && Date.now() < deadline) {
      if (ready()) return true;
      // Lazy diagrams and images may attach after the last render event.
      if (Date.now() >= nextLoad) loadAssets();
      await new Promise<void>((resolve) => window.setTimeout(resolve, 30));
    }
    return false;
  };
  const unavailable = () => ({ error: current() ? "timeout" as const : "changed" as const });
  if (!await wait(() => !!body())) return unavailable();
  loadAssets(); // force progressive rendering
  if (!await wait(() => rendered() && !!body() && !body()?.hasAttribute("data-pending"))) return unavailable();
  if (!current()) return unavailable();
  // EXPORT-17. A failed local read has already settled. Do not wait for other lazy
  // assets or serialize the error message in place of the picture.
  const failed = (root: HTMLElement) => !!root.querySelector('[data-export-error="local-image"]');
  const complete = () => {
    const root = body();
    return !!root && rendered() && !root.hasAttribute("data-pending") &&
      (failed(root) || !root.querySelector("[data-pending]"));
  };
  const refresh = Symbol();
  activeImageExports.set(refresh, () => current() ? body() : null);
  try {
    // One fresh read per distinct local image. Subsequent polls wake
    // off-screen listeners, which can also obtain this token on mount.
    loadAssets(refresh);
    // A timer also fires in a hidden webview where animation frames may stall.
    await new Promise<void>((resolve) => window.setTimeout(resolve, 32));
    if (!await wait(complete)) return unavailable();
  } finally {
    activeImageExports.delete(refresh);
  }
  const root = body();
  if (!current() || !root || !complete()) return unavailable();
  // A failed <img> can settle just before React commits the error span.
  // Hidden, lazy images may never load here. The export step also decodes
  // the actual bytes it inlines, independently of preview visibility.
  if (failed(root) || Array.from(root.querySelectorAll<HTMLImageElement>("img[src]"))
    .some((img) => img.complete && !img.naturalWidth &&
      /^(?:blob:|data:image\/)/i.test(img.getAttribute("src")?.trim() ?? ""))) return { error: "image" };

  // The current checkbox property is not necessarily in the HTML attribute.
  // Update the attributes only while serializing and restore them even on error.
  const boxes = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  const saved = boxes.map((box) => box.getAttribute("checked"));
  try {
    for (const box of boxes) box.toggleAttribute("checked", box.checked);
    return { html: root.innerHTML };
  } finally {
    boxes.forEach((box, index) => {
      if (saved[index] === null) box.removeAttribute("checked");
      else box.setAttribute("checked", saved[index]);
    });
  }
}
