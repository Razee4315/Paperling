import type { Body, Constraint } from "matter-js";
import { gsap } from "gsap";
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
export interface Piece {
  body: Body;
  el: SVGSVGElement;
  /** Sitting on somebody's head, and going wherever it goes. */
  worn: boolean;
  /** Let go of by the visitor and not yet at rest. */
  thrown: boolean;
  /** Steps in a row that it has hardly moved. */
  calm: number;
}
interface Watch {
  /** A mark the visitor threw has come to rest. */
  landed?: (piece: Piece) => void;
  /** A mark has settled on the obstacle's head. */
  caught?: (piece: Piece) => void;
  /** A mark is flying at some speed. */
  flying?: (piece: Piece) => void;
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
export async function createPile(host: HTMLElement, on: Watch = {}) {
  const { default: Matter } = await import("matter-js");
  const { Engine, Bodies, Body, Composite, Constraint, Sleeping, Events } =
    Matter;
  const engine = Engine.create({ enableSleeping: true });
  engine.gravity.y = 1.5;
  const pieces: Piece[] = [];
  let width = host.clientWidth;
  let height = host.clientHeight;
  let ground: Body[] = [];
  let head:
    | { body: Body; hit: () => void; seat: () => { x: number; y: number } }
    | undefined;
  let running = false;
  let spare = 0;
  let sitting = 0;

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
      settle();
    }
    for (const piece of pieces) {
      if (piece.worn) ride(piece);
      else if (piece.body.speed > 5) on.flying?.(piece);
    }
    paint();
    if (!held && !awake && pieces.every(still)) stop();
  }
  const still = ({ body, worn }: Piece) => worn || body.isSleeping;
  let awake = false;

  function settle() {
    for (const piece of pieces) {
      const { body } = piece;
      // The engine takes seconds to call something asleep. This is soon enough.
      piece.calm = body.isSleeping || body.speed < 0.3 ? piece.calm + 1 : 0;
      if (piece.thrown && piece.calm > 14) {
        piece.thrown = false;
        on.landed?.(piece);
      }
      if (!head || piece.worn || head.body.collisionFilter.mask === 0) continue;
      const seat = head.body.bounds;
      const onTop =
        body.speed < 1 &&
        !held &&
        Math.abs(body.bounds.max.y - seat.min.y) < 9 &&
        body.position.x > seat.min.x &&
        body.position.x < seat.max.x;
      if (!onTop || pieces.some(({ worn }) => worn)) continue;
      if (++sitting < 8) continue;
      sitting = 0;
      piece.thrown = false;
      piece.worn = true;
      Body.setStatic(body, true);
      on.caught?.(piece);
    }
  }
  function ride({ body }: Piece) {
    const { x, y } = head!.seat();
    const tall = body.bounds.max.y - body.bounds.min.y;
    Body.setPosition(body, { x, y: y - tall / 2 + 3 });
    // Whatever angle it landed at, it slides level.
    const level = Math.round(body.angle / Math.PI) * Math.PI;
    Body.setAngle(body, body.angle + (level - body.angle) * 0.2);
  }
  function doff(piece: Piece, x = 0, y = 0) {
    piece.worn = false;
    Body.setStatic(piece.body, false);
    Sleeping.set(piece.body, false);
    Body.setVelocity(piece.body, { x, y });
  }
  function start() {
    if (running) return;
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
    for (const { bodyA, bodyB } of pairs) {
      if (!head || (bodyA !== head.body && bodyB !== head.body)) continue;
      if ((bodyA === head.body ? bodyB : bodyA).speed > 5) head.hit();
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
    const piece = { body, el: draw(drop), worn: false, thrown: false, calm: 0 };
    pieces.push(piece);
    host.append(piece.el);
    Composite.add(engine.world, body);
    grab(piece);
    paint();
    start();
    return piece;
  }

  // Pick up and throw.
  let held: Constraint | undefined;
  let holding: Piece | undefined;
  const local = (e: PointerEvent) => {
    const box = host.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  function grab(piece: Piece) {
    const { body, el } = piece;
    el.addEventListener("pointerdown", (e) => {
      if (piece.worn) doff(piece);
      if (e.pointerType === "touch") {
        // Leave the gesture to scrolling. A tap still makes the mark hop.
        Sleeping.set(body, false);
        Body.setVelocity(body, { x: gsap.utils.random(-6, 6), y: -13 });
        Body.setAngularVelocity(body, gsap.utils.random(-0.2, 0.2));
        piece.thrown = true;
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
      holding = piece;
      host.dataset.held = "";
      rouse();
    });
  }
  addEventListener("pointermove", (e) => {
    if (held) {
      held.pointA = local(e);
      return;
    }
    if (e.pointerType !== "mouse" || !pieces.length) return;
    const { x, y } = local(e);
    if (y < 0 || y > height) return;
    // Brushing past the pile stirs it a little.
    for (const { body, worn } of pieces) {
      if (worn) continue;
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
    if (holding) holding.thrown = true;
    holding = undefined;
    delete host.dataset.held;
  };
  addEventListener("pointerup", release);
  addEventListener("pointercancel", release);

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
    if (head)
      Body.setPosition(head.body, {
        x: head.body.position.x + (wide - width) / 2,
        y: head.body.position.y + tall - height,
      });
    width = wide;
    height = tall;
    walls();
    rouse();
  }).observe(host);

  return {
    add,
    /** The one thing the marks bounce off. `seat` is the top of its head. */
    obstacle(
      box: { x: number; y: number; w: number; h: number },
      hit: () => void,
      seat: () => { x: number; y: number },
    ) {
      const body = Bodies.rectangle(
        box.x + box.w / 2,
        box.y + box.h / 2,
        box.w,
        box.h,
        { isStatic: true, restitution: 0.5, chamfer: { radius: 16 } },
      );
      head = { body, hit, seat };
      Composite.add(engine.world, body);
      return {
        moveTo(x: number) {
          Body.setPosition(body, { x, y: body.position.y });
        },
        /** Marks pass through while it walks among them or is out flying. */
        solid(yes: boolean) {
          body.collisionFilter.mask = yes ? 0xffffffff : 0;
        },
        /** Marks standing where it stands. Going solid would wedge them. */
        underfoot: () =>
          pieces.filter(
            ({ body: mark, worn }) =>
              !worn &&
              mark.bounds.max.x > body.bounds.min.x - 4 &&
              mark.bounds.min.x < body.bounds.max.x + 4 &&
              mark.bounds.max.y > body.bounds.min.y + 12,
          ),
      };
    },
    /** Keep running even when nothing moves, for a worn mark to follow. */
    stayAwake(yes: boolean) {
      awake = yes;
      if (yes) start();
    },
    /** Send a mark flying so that it comes down at x. */
    lob(piece: Piece, x: number, rise: number) {
      const { body } = piece;
      const pull = engine.gravity.y * engine.gravity.scale * STEP * STEP;
      const up = Math.sqrt(2 * pull * rise);
      const steps = (2 * up) / pull;
      // The air takes this share of its sideways speed on the way.
      const drag = (1 - (1 - body.frictionAir) ** steps) / body.frictionAir;
      const across = (x - body.position.x) / drag;
      Sleeping.set(body, false);
      Body.setVelocity(body, { x: across, y: -up });
      Body.setAngularVelocity(body, Math.sign(across) * 0.16);
      start();
    },
    /** Toss whatever is on its head up in the air. */
    tossHat() {
      const hat = pieces.find(({ worn }) => worn);
      if (hat) doff(hat, gsap.utils.random([-5, 5]), -13);
      start();
    },
  };
}
export type Pile = Awaited<ReturnType<typeof createPile>>;
