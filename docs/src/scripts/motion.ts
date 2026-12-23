import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";

gsap.registerPlugin(ScrollTrigger);
export { gsap, ScrollTrigger };
export const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
const root = document.documentElement;

/** The header takes the colour of whichever section is behind it. */
export function setField(color: string, dark = false) {
  root.style.setProperty("--field", color);
  root.style.setProperty("--on-field", dark ? "#fffbf2" : "#101722");
  root.dataset.fieldTone = dark ? "dark" : "light";
}

let started = false;
export function startPage() {
  if (started) return;
  started = true;
  root.classList.add("live");
  // Keep to the clock after a stutter. The race in Release.astro is timed.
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
    setField(current.dataset.field!, "dark" in current.dataset);
    for (const el of sections) el.toggleAttribute("data-here", el === current);
  };
  addEventListener("scroll", under, { passive: true });
  under();
  // WEB-33: wheel steps are what make a scrubbed scene look cheap, so smooth them
  // for a mouse only. Touch and trackpad momentum are already right.
  if (calm || !matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  const lenis = new Lenis({ lerp: 0.13, anchors: { offset: -60 } });
  lenis.on("scroll", ScrollTrigger.update);
  gsap.ticker.add((time) => lenis.raf(time * 1000));
}
