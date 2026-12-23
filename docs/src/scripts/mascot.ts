import { gsap } from "gsap";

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
  const legs = $(".leg");
  gsap.set(legs[0], { svgOrigin: "236 690" });
  gsap.set(legs[1], { svgOrigin: "410 690" });
  const tall = () => svg.getBoundingClientRect().height;
  const x = gsap.quickTo(face, "x", { duration: 0.6, ease: "power3.out" });
  const y = gsap.quickTo(face, "y", { duration: 0.6, ease: "power3.out" });
  const lean = gsap.quickTo(torso, "rotation", {
    duration: 0.9,
    ease: "power3.out",
  });
  let seen = false;
  let busy = false;
  let acting = false;
  let steps: gsap.core.Timeline | undefined;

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
    if (!seen || busy) return;
    const box = svg.getBoundingClientRect();
    const dx = (clientX - box.left - box.width / 2) / innerWidth;
    const dy = (clientY - box.top - box.height / 3) / innerHeight;
    x(gsap.utils.clamp(-34, 34, dx * 90));
    y(gsap.utils.clamp(-46, 34, dy * 80));
    lean(gsap.utils.clamp(-2, 2, dx * 4));
  }
  addEventListener(
    "pointermove",
    (e) => {
      if (!acting) look(e.clientX, e.clientY);
    },
    { passive: true },
  );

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
    /** While it has something to do it stops following the pointer. */
    act(on: boolean) {
      acting = on;
    },
    wave() {
      gsap.fromTo(
        $(".arm-left"),
        { rotation: 0 },
        {
          rotation: 14,
          duration: 0.16,
          repeat: 5,
          yoyo: true,
          ease: "sine.inOut",
        },
      );
    },
    walk() {
      steps?.kill();
      steps = gsap
        .timeline({
          repeat: -1,
          yoyo: true,
          defaults: { duration: 0.17, ease: "sine.inOut" },
        })
        .fromTo(legs[0], { rotation: -24 }, { rotation: 24 }, 0)
        .fromTo(legs[1], { rotation: 24 }, { rotation: -24 }, 0)
        .to(torso, { keyframes: { y: [0, -18, 0] } }, 0);
    },
    stand() {
      steps?.kill();
      steps = undefined;
      gsap.to(legs, { rotation: 0, duration: 0.14 });
      gsap.to(torso, { y: 0, duration: 0.14 });
    },
    /** Swing at something on its right (1) or left (-1). */
    kick(side: 1 | -1, contact: () => void) {
      const leg = legs[side > 0 ? 1 : 0];
      gsap.set(svg, { transformOrigin: "50% 100%" });
      return gsap
        .timeline()
        .to(leg, { rotation: 40 * side, duration: 0.24, ease: "power2.out" })
        .to(svg, { rotation: -8 * side, duration: 0.24, ease: "power2.out" }, 0)
        .to(leg, { rotation: -74 * side, duration: 0.09, ease: "power2.in" })
        .add(contact)
        .to(svg, { rotation: 6 * side, duration: 0.12 }, "<")
        .to([leg, svg], { rotation: 0, duration: 0.4, ease: "back.out(2)" });
    },
    hop() {
      if (acting || busy) return;
      gsap
        .timeline()
        .to(torso, { scaleY: 0.93, scaleX: 1.04, duration: 0.09 })
        .to(torso, { scaleY: 1, scaleX: 1, duration: 0.12 })
        .to(svg, { y: -tall() * 0.07, duration: 0.15, ease: "power2.out" }, "<")
        .to(svg, { y: 0, duration: 0.15, ease: "power2.in" });
    },
    /** Jump, spin and shrink to nothing. What comes out is somebody else's job. */
    fold() {
      gsap.set(svg, { transformOrigin: "50% 50%" });
      return gsap
        .timeline()
        .to(torso, { scaleY: 0.84, scaleX: 1.08, duration: 0.15 })
        .to(torso, { scaleY: 1, scaleX: 1, duration: 0.1 })
        .to(
          svg,
          {
            y: -tall() * 0.3,
            rotation: 300,
            scale: 0.25,
            duration: 0.36,
            ease: "power2.in",
          },
          "<",
        )
        .set(svg, { autoAlpha: 0 });
    },
    unfold() {
      return gsap
        .timeline()
        .set(svg, { autoAlpha: 1, rotation: -220 })
        .to(svg, {
          y: 0,
          rotation: 0,
          scale: 1,
          duration: 0.42,
          ease: "back.out(1.3)",
        })
        .to(torso, { scaleY: 0.88, scaleX: 1.06, duration: 0.08 }, "-=0.14")
        .to(torso, {
          scaleY: 1,
          scaleX: 1,
          duration: 0.4,
          ease: "back.out(2.4)",
        });
    },
  };
}
export type Mascot = ReturnType<typeof wake>;
