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

// WEB-55. A burst has to read at both the headline and link scale. Send
// each mark on its own arc, measured from its actual line of text. Limit
// the rise to its available headroom so it never vanishes behind the nav.
export function burst(source: Source, width: number): Drop[] {
  const { x, y, mark } = source;
  const size = Math.max(source.size, Math.min(56, Math.max(28, width * 0.042)));
  const speed = Math.min(28, width / 64);
  const side = x < width / 2 ? -1 : 1;
  // Keep neighbouring marks from flying in parallel. A launch farther
  // from the centre swings wider and reaches its peak at a different time.
  const edge = Math.min(1, Math.abs((2 * x) / width - 1));

  function shoot(across: number, rise: number, spin: number): Drop {
    const room = Math.max(0, y - size * 0.55);
    return {
      ...source,
      size,
      startScale: source.size / size,
      push: speed * across,
      lift: Math.sqrt(2 * pull * room * rise),
      spin,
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
  const steps = stepsTo(drop, height);
  const span = Math.max(1, width - size);
  const frames = Array.from({ length: 25 }, (_, i) => {
    const t = (steps * i) / 24;
    const distance = Math.abs(x - size / 2 + push * t) % (2 * span);
    const left = size / 2 + Math.min(distance, 2 * span - distance);
    const top = y - lift * t + (pull * t * t) / 2;
    return {
      transform: `translate(${left}px, ${top}px) translate(-50%, -50%) rotate(${spin * t}rad)`,
      opacity: Math.min(1, (24 - i) / 4),
    };
  });
  return { frames, duration: steps * STEP };
}
