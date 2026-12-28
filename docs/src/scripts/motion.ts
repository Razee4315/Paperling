import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";

gsap.registerPlugin(ScrollTrigger);
export { gsap, ScrollTrigger };
export const preference = matchMedia("(prefers-reduced-motion: reduce)");
export let calm = preference.matches;
preference.addEventListener("change", () => {
  calm = preference.matches;
});
const root = document.documentElement;

/** The header takes the colour of whichever section is behind it. */
export function setField(color: string) {
  root.style.setProperty("--field", color);
}

let started = false;
export function startPage() {
  if (started) return;
  started = true;
  root.classList.add("live");
  // After a stutter, catch up with the clock. Slow devices still see the ending.
  gsap.ticker.lagSmoothing(0);
  const header = document.querySelector<HTMLElement>(".site-header")!;
  const sections = gsap.utils.toArray<HTMLElement>("[data-field]");
  const under = () => {
    const line = header.offsetHeight + 1;
    const current = sections.find((el) => {
      const box = el.getBoundingClientRect();
      return box.top <= line && box.bottom > line;
    });
    if (!current) return;
    setField(current.dataset.field!);
    for (const el of sections) el.toggleAttribute("data-here", el === current);
  };
  addEventListener("scroll", under, { passive: true });
  addEventListener("resize", under);
  under();
  // WEB-33: wheel steps are what make a scrubbed scene look cheap, so smooth them
  // for a mouse only. Touch and trackpad momentum are already right.
  const pointer = matchMedia("(hover: hover) and (pointer: fine)");
  let lenis: Lenis | undefined;
  const tick = (time: number) => lenis?.raf(time * 1000);
  const setScrolling = () => {
    if (calm || !pointer.matches || !root.classList.contains("motion")) {
      gsap.ticker.remove(tick);
      lenis?.destroy();
      lenis = undefined;
      return;
    }
    if (lenis) return;
    lenis = new Lenis({
      lerp: 0.13,
      anchors: { offset: -header.offsetHeight },
      prevent: (node) =>
        node instanceof Element && !!node.closest(".mobile-menu, #demo, .table-scroll, pre"),
    });
    lenis.on("scroll", ScrollTrigger.update);
    gsap.ticker.add(tick);
  };
  // The inline script may have run before an OS preference change. Only
  // restore a scene if the page actually started with animation enabled.
  const hasScene = !calm && root.classList.contains("motion");
  if (calm) root.classList.remove("motion");
  preference.addEventListener("change", () => {
    // Pause decorative timelines when the OS switches to reduced
    // motion. Do not reload the page and lose an edited demo.
    if (calm) {
      root.classList.remove("motion");
      gsap.globalTimeline.pause();
    } else {
      if (hasScene) root.classList.add("motion");
      gsap.globalTimeline.resume();
    }
    setScrolling();
    // The comparison switches between sticky and static layouts in the
    // same event cycle. Measure the final positions after both changes.
    requestAnimationFrame(() => {
      if (!calm) ScrollTrigger.refresh();
      under();
    });
  });
  pointer.addEventListener("change", setScrolling);
  setScrolling();
}
