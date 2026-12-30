import type { MarkName } from "./symbols";

export type Tone = "cream" | "cyan" | "ember";
export interface Source {
  mark: MarkName;
  tone: Tone;
  /** Centre relative to the hero, in CSS pixels. */
  x: number;
  y: number;
  /** Font size at the point of release. */
  size: number;
  hat?: boolean;
}
export interface Drop extends Source {
  push: number;
  lift: number;
  spin: number;
  startScale: number;
}

export const STEP = 1000 / 60;
// Matter applies gravity once per fixed step. Use the same acceleration
// for the light, non-interactive version on touch screens.
export const GRAVITY = 1.5;
const pull = GRAVITY * 0.001 * STEP * STEP;

function smoothstep(t: number) {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

// WEB-58. Six continuous oscillations accelerate from 1.25 to 5.4 Hz.
// The last half-beat eases back to centre with no leftover sideways speed.
export const WINDUP = 1.8;
export function vibration(t: number, phase = 0) {
  const amplitude = smoothstep(t) * (1 - smoothstep((t - 0.91) / 0.09));
  return amplitude * Math.sin(2 * Math.PI * t * (2.25 + 3.75 * t) + phase);
}

export function markerFrames(direction: -1 | 1) {
  const steps = Math.round(WINDUP * 60);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const wave = vibration(i / steps, Math.PI / 2);
    return { transform: `rotate(${direction * 15 * wave}deg) scale(${1 + 0.07 * wave})` };
  });
}

// Ease into the existing trajectories on both desktop and touch. Integrating
// a smoothstep speed ramp gives zero initial speed and a seamless handoff
// to normal gravity, without changing the arc or the mascot's landing spot.
const LAUNCH_MS = 180;

// WEB-60. A late first paint must not eat the acceleration ramp. Limit
// elapsed time before easing, otherwise a single stall can advance a
// mark three full-speed steps while it still looks attached to the word.
export function advanceFlight(age: number, delta: number) {
  return age + Math.min(Math.max(0, delta), STEP * (age < LAUNCH_MS ? 2 : 3));
}

export function flightTime(ms: number) {
  if (ms <= 0) return 0;
  if (ms >= LAUNCH_MS) return ms - LAUNCH_MS / 2;
  const t = ms / LAUNCH_MS;
  return LAUNCH_MS * t * t * t * (1 - t / 2);
}

// WEB-60. Scaling the whole SVG lets the compositor reuse its pixels.
// Translate first so a growing bracket stays on its flight path.
export function pose(x: number, y: number, angle: number, startScale: number, ms: number) {
  const transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${angle}rad)`;
  if (startScale === 1 || ms >= 310) return transform;
  const scale = startScale + (1 - startScale) * smoothstep(ms / 310);
  return `${transform} scale(${scale})`;
}

// WEB-55. A burst has to read at both the headline and link scale. Send
// each mark on its own arc, measured from its actual line of text. Limit
// the rise to its available headroom so it never vanishes behind the nav.
export function burst(source: Source, width: number, random = Math.random): Drop[] {
  const { x, y, mark } = source;
  const size = Math.max(source.size, Math.min(56, Math.max(28, width * 0.042)));
  const speed = Math.min(28, width / 64);
  const side = x < width / 2 ? -1 : 1;
  // Keep neighbouring marks from flying in parallel. A launch farther
  // from the centre swings wider and reaches its peak at a different time.
  const edge = Math.min(1, Math.abs((2 * x) / width - 1));

  function shoot(across: number, rise: number, spin: number): Drop {
    // WEB-59. Roll each trajectory once, never per frame. Keep the original
    // direction and cap the height so even the highest roll clears the nav.
    const vary = (range: number) => 1 + (2 * random() - 1) * range;
    const room = Math.max(0, y - size * 0.55);
    return {
      ...source,
      size,
      startScale: source.size / size,
      push: speed * across * vary(0.24),
      lift: Math.sqrt(2 * pull * room * Math.min(1, rise * vary(0.18))),
      spin: spin * vary(0.32),
    };
  }

  if (mark === "hash") return [shoot(-0.58, 1, -0.13)];
  if (mark === "bold") {
    // Keep the mascot's signature pair of stars. The other pairs split
    // on the gap between the two asterisks in the original outline.
    if (source.hat) return [shoot(0, 0.85, 0)];
    return [-1, 1].map((sign) => ({
      ...shoot(
        side * edge * 0.74 + sign * 0.54,
        sign === side ? 0.43 + edge * 0.53 : 1 - edge * 0.77,
        sign * (0.14 + edge * 0.07),
      ),
      mark: "star",
      x: x + sign * source.size * 0.28,
    }));
  }
  if (mark === "star")
    return [
      shoot(
        side * Math.min(1, 0.39 + edge * 2),
        0.2 + edge * 0.78,
        side * 0.21,
      ),
    ];

  // Brackets peel away from both ends of each link, even when the
  // actions wrap onto separate lines.
  const direction = mark === "openBracket" ? -1 : 1;
  const outward = side === direction;
  return [
    shoot(
      direction * (outward ? 0.84 : 0.43),
      (outward ? 0.2 : 0.09) + edge * 0.3,
      direction * 0.13,
    ),
  ];
}

export function stepsTo(drop: Drop, floor: number) {
  const fall = Math.max(0, floor - drop.y);
  return (drop.lift + Math.sqrt(drop.lift ** 2 + 2 * pull * fall)) / pull;
}

// The smaller screen version needs no engine, listeners or perpetual loop.
// Sample the same parabola up to the floor, reflecting at the side walls.
export function flight(drop: Drop, width: number, height: number) {
  const { x, y, size, push, lift, spin } = drop;
  const duration = stepsTo(drop, height) * STEP + LAUNCH_MS / 2;
  const span = Math.max(1, width - size);
  function frame(ms: number) {
    const t = flightTime(ms) / STEP;
    const distance = Math.abs(x - size / 2 + push * t) % (2 * span);
    const left = size / 2 + Math.min(distance, 2 * span - distance);
    const top = y - lift * t + (pull * t * t) / 2;
    return {
      offset: ms / duration,
      transform: pose(left, top, spin * t, drop.startScale, ms),
      opacity: smoothstep((duration - ms) / 250),
    };
  }
  // Sample the acceleration more closely. The browser can interpolate
  // the long, gentle parabola with far fewer keyframes.
  const times = new Set<number>([duration]);
  for (let ms = 0; ms < duration; ms += ms < LAUNCH_MS ? STEP / 2 : STEP * 2)
    times.add(ms);
  // A wall can fall between two samples at almost the same x. Give the
  // turn its own frame so the piece doesn't appear to pause at the edge.
  if (push) {
    const speed = Math.abs(push) / STEP;
    const gap = push < 0 ? x - size / 2 : width - size / 2 - x;
    for (let ms = gap / speed + LAUNCH_MS / 2; ms < duration; ms += span / speed)
      if (ms >= LAUNCH_MS) times.add(ms);
  }
  const frames = [...times].sort((a, b) => a - b).map(frame);
  return { frames, duration };
}
