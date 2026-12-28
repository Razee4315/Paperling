import type { Body, Constraint } from "matter-js";
import { gsap, preference } from "./motion";
import { marks, type MarkName } from "../lib/symbols";

export type Tone = "cream" | "cyan" | "ember";
export interface Drop {
  mark: MarkName;
  tone: Tone;
  /** Centre of the mark, in pixels from the host's top-left corner. */
  x: number;
  y: number;
  /** Pixels per em. */
  size: number;
  /** Turning and sideways speed as it lets go. */
  spin?: number;
  push?: number;
  /** Lets go flat and drifts so that it lands at this x, at this y. */
  aim?: { x: number; y: number };
}
interface Piece {
  body: Body;
  el: SVGSVGElement;
}
const STEP = 1000 / 60;
const SVG = "http://www.w3.org/2000/svg";

function draw({ mark, tone, size }: Drop) {
  const { w, h, d } = marks[mark];
  const el = document.createElementNS(SVG, "svg");
  el.setAttribute("class", "mark piece");
  el.dataset.tone = tone;
  el.setAttribute("viewBox", `0 0 ${w} ${h}`);
  el.style.width = `${(w * size) / 1000}px`;
  el.style.height = `${(h * size) / 1000}px`;
  for (const name of ["edge", "face"]) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("class", name);
    path.setAttribute("d", d);
    el.append(path);
  }
  return el;
}

// WEB-32: Markdown marks that fall, come to rest and can be thrown. The marks are DOM
// nodes, so they stay sharp and grabbable. The loop stops once everything rests.
export async function createPile(host: HTMLElement) {
  const { default: Matter } = await import("matter-js");
  const { Engine, Bodies, Body, Composite, Constraint, Sleeping, Events } =
    Matter;
  const engine = Engine.create({ enableSleeping: true });
  engine.gravity.y = 1.5;
  const pieces: Piece[] = [];
  let width = host.clientWidth;
  let height = host.clientHeight;
  let ground: Body[] = [];
  const props: { body: Body; hit: () => void }[] = [];
  let running = false;
  let spare = 0;

  function walls() {
    Composite.remove(engine.world, ground);
    const still = { isStatic: true, friction: 0.9 };
    ground = [
      Bodies.rectangle(-60, height / 2 - 1500, 120, height + 4000, still),
      Bodies.rectangle(
        width + 60,
        height / 2 - 1500,
        120,
        height + 4000,
        still,
      ),
      Bodies.rectangle(width / 2, height + 100, width + 400, 200, still),
    ];
    Composite.add(engine.world, ground);
  }
  walls();

  function paint() {
    for (const { body, el } of pieces) {
      const { x, y } = body.position;
      el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${body.angle}rad)`;
    }
  }
  function tick(_: number, delta: number) {
    spare = Math.min(spare + delta, STEP * 3);
    while (spare >= STEP) {
      Engine.update(engine, STEP);
      spare -= STEP;
    }
    paint();
    if (!held && pieces.every(({ body }) => body.isSleeping)) stop();
  }
  function start() {
    if (running || preference.matches || !pieces.length) return;
    running = true;
    spare = 0;
    gsap.ticker.add(tick);
  }
  function stop() {
    running = false;
    gsap.ticker.remove(tick);
  }
  function rouse() {
    for (const { body } of pieces) Sleeping.set(body, false);
    start();
  }

  Events.on(engine, "collisionStart", ({ pairs }) => {
    for (const { bodyA, bodyB } of pairs)
      for (const { body, hit } of props)
        if (body === bodyA || body === bodyB) {
          const other = body === bodyA ? bodyB : bodyA;
          if (other.speed > 5) hit();
        }
  });

  function add(drop: Drop) {
    const { w, h } = marks[drop.mark];
    const k = drop.size / 1000;
    const body = Bodies.rectangle(
      drop.x,
      drop.y,
      Math.max(w * k, 12) + 6,
      Math.max(h * k, 12) + 6,
      {
        restitution: 0.32,
        friction: 0.55,
        frictionAir: 0.008,
        density: 0.0012,
        chamfer: { radius: Math.min(w, h) * k * 0.18 },
      },
    );
    let push = drop.push ?? 0;
    if (drop.aim) {
      // Matter moves gravity.y * gravity.scale * step² pixels further every step.
      const pull = engine.gravity.y * engine.gravity.scale * STEP * STEP;
      const steps = Math.sqrt((2 * Math.max(drop.aim.y - drop.y, 1)) / pull);
      push = (drop.aim.x - drop.x) / steps;
      body.restitution = 0.12;
      body.friction = 1;
    }
    Body.setAngularVelocity(body, drop.spin ?? 0);
    Body.setVelocity(body, { x: push, y: 0 });
    const piece = { body, el: draw(drop) };
    pieces.push(piece);
    host.append(piece.el);
    Composite.add(engine.world, body);
    grab(piece);
    paint();
    start();
  }

  // Pick up and throw.
  let held: Constraint | undefined;
  const local = (e: PointerEvent) => {
    const box = host.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  function grab({ body, el }: Piece) {
    el.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch") {
        // Leave the gesture to scrolling. A tap still makes the mark hop.
        Sleeping.set(body, false);
        Body.setVelocity(body, { x: gsap.utils.random(-6, 6), y: -13 });
        Body.setAngularVelocity(body, gsap.utils.random(-0.2, 0.2));
        start();
        return;
      }
      e.preventDefault();
      const point = local(e);
      held = Constraint.create({
        pointA: point,
        bodyB: body,
        pointB: {
          x: point.x - body.position.x,
          y: point.y - body.position.y,
        },
        length: 0,
        stiffness: 0.16,
        damping: 0.1,
      });
      Composite.add(engine.world, held);
      host.dataset.held = "";
      rouse();
    });
  }
  addEventListener("pointermove", (e) => {
    if (preference.matches) return;
    if (held) {
      held.pointA = local(e);
      return;
    }
    if (e.pointerType !== "mouse" || !pieces.length) return;
    const { x, y } = local(e);
    if (y < 0 || y > height) return;
    // Brushing past the pile stirs it a little.
    for (const { body } of pieces) {
      const reach = Math.hypot(body.position.x - x, body.position.y - y);
      if (reach > 70) continue;
      Sleeping.set(body, false);
      Body.setVelocity(body, {
        x: body.velocity.x + gsap.utils.clamp(-5, 5, e.movementX * 0.16),
        y: body.velocity.y + gsap.utils.clamp(-5, 1, e.movementY * 0.16),
      });
      start();
    }
  });
  const release = () => {
    if (!held) return;
    Composite.remove(engine.world, held);
    held = undefined;
    delete host.dataset.held;
  };
  addEventListener("pointerup", release);
  addEventListener("pointercancel", release);
  // The physics loop is on the ticker, independent of the paused timeline.
  preference.addEventListener("change", () => {
    if (preference.matches) {
      release();
      stop();
    } else start();
  });

  new ResizeObserver(() => {
    const wide = host.clientWidth;
    const tall = host.clientHeight;
    // Phone toolbars change the height by a few pixels on every scroll.
    if (wide === width && Math.abs(tall - height) < 90) return;
    for (const { body } of pieces)
      Body.setPosition(body, {
        x: (body.position.x / width) * wide,
        y: body.position.y + tall - height,
      });
    for (const { body } of props)
      Body.setPosition(body, {
        x: (body.position.x / width) * wide,
        y: body.position.y + tall - height,
      });
    width = wide;
    height = tall;
    walls();
    rouse();
  }).observe(host);

  return {
    add,
    /** A still thing the marks bounce off, such as the mascot. */
    obstacle(
      box: { x: number; y: number; w: number; h: number },
      hit: () => void,
    ) {
      const body = Bodies.rectangle(
        box.x + box.w / 2,
        box.y + box.h / 2,
        box.w,
        box.h,
        { isStatic: true, restitution: 0.5, chamfer: { radius: 16 } },
      );
      props.push({ body, hit });
      Composite.add(engine.world, body);
    },
  };
}
