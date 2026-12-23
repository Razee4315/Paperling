export interface Point {
  x: number;
  y: number;
}
export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** A smooth SVG path that passes through every point (Catmull-Rom as Béziers). */
export function smooth(points: Point[]): string {
  const at = (i: number) => points[Math.min(Math.max(i, 0), points.length - 1)];
  const n = (value: number) => Math.round(value * 10) / 10;
  let d = `M${n(points[0].x)} ${n(points[0].y)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const [before, from, to, after] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    d +=
      `C${n(from.x + (to.x - before.x) / 6)} ${n(from.y + (to.y - before.y) / 6)}` +
      ` ${n(to.x - (after.x - from.x) / 6)} ${n(to.y - (after.y - from.y) / 6)}` +
      ` ${n(to.x)} ${n(to.y)}`;
  }
  return d;
}

/** A stroke-dasharray that shows a dashed trail only between two distances along a
    path. The dashes stay where they are drawn while the window moves over them. */
export function dashes(from: number, to: number, dash = 11, gap = 15): string {
  const beat = dash + gap;
  const first = Math.max(0, Math.ceil(from / beat));
  const count = Math.max(0, Math.floor((to - dash) / beat) - first + 1);
  if (!count) return "0 99999";
  return `0 ${first * beat} ${`${dash} ${gap} `.repeat(count)}0 99999`;
}

/** Once around the headline, then a loop-the-loop on the way home. The loop stays
    under `below`, so that it never runs across text on a phone. */
export function route(
  width: number,
  height: number,
  title: Box,
  below: number,
  start: Point,
  home: Point,
): Point[] {
  const edge = Math.min(width * 0.09, 90);
  const right = Math.min(title.right + 70, width - edge);
  const left = Math.max(title.left - 70, edge);
  const middle = (title.top + title.bottom) / 2;
  const above = Math.max(title.top - 34, 34);
  const radius = Math.min(Math.max(width * 0.09, 44), height * 0.1, 92);
  const loop = {
    x: left + radius * 1.5,
    y: Math.min(below + radius * 1.4, height - radius * 1.6),
  };
  const around = (angle: number) => ({
    x: loop.x + radius * Math.cos(angle),
    y: loop.y - radius * Math.sin(angle),
  });
  const turn = Math.PI / 2;
  return [
    start,
    { x: (start.x + right) / 2, y: start.y - height * 0.06 },
    { x: right, y: title.bottom + 20 },
    { x: right - 20, y: middle - (middle - above) * 0.7 },
    { x: (left + right) / 2, y: above },
    { x: left + 10, y: middle - (middle - above) * 0.5 },
    { x: left, y: title.bottom + 20 },
    around(3 * turn),
    around(0),
    around(turn),
    around(2 * turn),
    around(3 * turn),
    { x: (loop.x + home.x) / 2, y: (loop.y + radius + home.y) / 2 + 24 },
    home,
  ];
}
