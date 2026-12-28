/** EXPORT-14. Capture one complete Markdown render. A preview may be lazy,
 * showing a previous document, or still rendering math or off-screen assets.
 * Never serialize an incomplete view, even when the deadline expires. */
export async function exportPreview(
  body: () => HTMLElement | null,
  rendered: () => boolean,
  current: () => boolean,
  timeout = 30_000,
): Promise<{ html: string } | { error: "changed" | "timeout" }> {
  const deadline = Date.now() + timeout;
  let nextLoad = Infinity;
  const loadAssets = () => {
    nextLoad = Date.now() + 240;
    window.dispatchEvent(new Event("paperling:load-all-images"));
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
  loadAssets(); // include images and diagrams mounted with the last blocks
  // Let effects mark their pending work. A timer also fires in a hidden
  // webview, where waiting for animation frames alone can stall indefinitely.
  await new Promise<void>((resolve) => window.setTimeout(resolve, 32));
  const complete = () => {
    const root = body();
    return !!root && rendered() && !root.hasAttribute("data-pending") && !root.querySelector("[data-pending]");
  };
  if (!await wait(complete)) return unavailable();
  const root = body();
  if (!current() || !root || !complete()) return unavailable();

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
