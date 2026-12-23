import { gsap } from "gsap";

// WEB-41: every letter of the headline sits on its own small spring. Whatever
// passes by, the pointer, a thrown mark or the plane, sets them bouncing.
const STEP = 1000 / 60;

export function springy(letters: HTMLElement[]) {
  const springs = letters.map((el) => ({
    el,
    x: 0,
    y: 0,
    lift: 0,
    rise: 0,
    tilt: 0,
    turn: 0,
  }));
  let size = 0;
  let measured = 0;
  let running = false;
  let spare = 0;

  function measure() {
    // Not on every frame: asking for eleven boxes forces a layout.
    if (performance.now() - measured < 400) return;
    measured = performance.now();
    size = parseFloat(getComputedStyle(letters[0]).fontSize);
    for (const spring of springs) {
      const box = spring.el.getBoundingClientRect();
      spring.x = box.left + box.width / 2;
      spring.y = box.top + box.height / 2;
    }
  }
  function tick(_: number, delta: number) {
    spare = Math.min(spare + delta, STEP * 3);
    let moving = false;
    while (spare >= STEP) {
      spare -= STEP;
      for (const s of springs) {
        s.rise = (s.rise - s.lift * 0.15) * 0.87;
        s.turn = (s.turn - s.tilt * 0.15) * 0.87;
        s.lift += s.rise;
        s.tilt += s.turn;
      }
    }
    for (const s of springs) {
      moving ||= Math.abs(s.lift) + Math.abs(s.rise) + Math.abs(s.tilt) > 0.1;
      const stretch = gsap.utils.clamp(-0.14, 0.14, -s.lift / size / 2);
      s.el.style.transform = `translateY(${s.lift}px) rotate(${s.tilt}deg) scale(${1 - stretch / 2}, ${1 + stretch})`;
    }
    if (moving) return;
    for (const s of springs) {
      s.lift = s.rise = s.tilt = s.turn = 0;
      s.el.style.transform = "";
    }
    running = false;
    gsap.ticker.remove(tick);
  }

  return {
    /** Something at x, y on screen is moving by dx, dy pixels a frame. `reach`
        is how far its breeze carries, in ems. */
    brush(x: number, y: number, dx: number, dy: number, reach = 0.85) {
      // Their places are only known while they are standing still.
      if (!running) measure();
      const speed = Math.min(Math.hypot(dx, dy), 40);
      let touched = false;
      for (const s of springs) {
        const near = 1 - Math.hypot(s.x - x, s.y - y) / (size * reach);
        if (near <= 0) continue;
        touched = true;
        const force = near * near * speed;
        s.rise -= force * size * 0.0026;
        s.turn += force * Math.sign(dx) * 0.09;
        s.rise = gsap.utils.clamp(-size * 0.09, size * 0.09, s.rise);
        s.turn = gsap.utils.clamp(-5, 5, s.turn);
      }
      if (!touched || running) return;
      running = true;
      spare = 0;
      gsap.ticker.add(tick);
    },
  };
}
