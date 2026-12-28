import { gsap, preference } from "./motion";

// WEB-31: brings one <Paperling /> rig to life. Everything it does is decorative,
// so callers simply never call it when the visitor prefers reduced motion.
export function wake(svg: SVGSVGElement) {
  const $ = gsap.utils.selector(svg);
  const face = $(".face")[0];
  const eyes = $(".eye");
  const torso = $(".torso")[0];
  // GSAP keeps its own origin for SVG nodes, so the joints are set here.
  gsap.set(eyes, { transformOrigin: "50% 50%" });
  gsap.set(torso, { svgOrigin: "320 700" });
  gsap.set($(".arm-left"), { svgOrigin: "124 470" });
  gsap.set($(".arm-right"), { svgOrigin: "520 440" });
  const x = gsap.quickTo(face, "x", { duration: 0.6, ease: "power3.out" });
  const y = gsap.quickTo(face, "y", { duration: 0.6, ease: "power3.out" });
  const lean = gsap.quickTo(torso, "rotation", {
    duration: 0.9,
    ease: "power3.out",
  });
  let seen = false;
  let busy = false;

  function blink() {
    if (seen && !busy)
      gsap.to(eyes, {
        scaleY: 0.08,
        duration: 0.07,
        repeat: 1,
        yoyo: true,
        ease: "power1.inOut",
      });
    gsap.delayedCall(gsap.utils.random(2.2, 5), blink);
  }
  gsap.delayedCall(1.4, blink);
  new IntersectionObserver(([entry]) => (seen = entry.isIntersecting)).observe(
    svg,
  );

  function look(clientX: number, clientY: number) {
    if (!seen || busy || preference.matches) return;
    const box = svg.getBoundingClientRect();
    const dx = (clientX - box.left - box.width / 2) / innerWidth;
    const dy = (clientY - box.top - box.height / 3) / innerHeight;
    x(gsap.utils.clamp(-34, 34, dx * 90));
    y(gsap.utils.clamp(-46, 34, dy * 80));
    lean(gsap.utils.clamp(-2, 2, dx * 4));
  }
  addEventListener("pointermove", (e) => look(e.clientX, e.clientY), {
    passive: true,
  });

  return {
    look,
    /** Something landed on its head. */
    bonk() {
      if (busy) return;
      busy = true;
      gsap
        .timeline({ onComplete: () => (busy = false) })
        .to(torso, { scaleY: 0.9, scaleX: 1.06, duration: 0.07 })
        .to(eyes, { scaleY: 0.12, duration: 0.06 }, 0)
        .to(torso, {
          scaleY: 1,
          scaleX: 1,
          duration: 0.5,
          ease: "back.out(2.2)",
        })
        .to(eyes, { scaleY: 1, duration: 0.16 }, 0.22);
    },
    wave() {
      gsap.fromTo(
        $(".arm-left"),
        { rotation: 0 },
        {
          rotation: 14,
          duration: 0.17,
          repeat: 7,
          yoyo: true,
          ease: "sine.inOut",
        },
      );
    },
    nod(yes: boolean) {
      gsap.fromTo(
        face,
        { x: 0, y: 0 },
        {
          [yes ? "y" : "x"]: 26,
          duration: 0.11,
          repeat: 5,
          yoyo: true,
          ease: "sine.inOut",
        },
      );
    },
  };
}
