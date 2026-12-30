import type Matter from "matter-js";
import type { Body, Constraint } from "matter-js";
import { gsap, preference } from "./motion";
import { marks } from "../lib/symbols";
import { advanceFlight, flight, flightTime, GRAVITY, pose, STEP, stepsTo, type Drop } from "../lib/burst";

interface Piece {
  body: Body;
  el: SVGSVGElement;
  startScale: number;
  previous: { x: number; y: number; angle: number };
}
const SVG = "http://www.w3.org/2000/svg";

function draw({ mark, tone, size, x, y, startScale }: Drop) {
  const { w, h, d } = marks[mark];
  const el = document.createElementNS(SVG, "svg");
  el.setAttribute("class", "mark");
  el.dataset.mark = mark;
  el.dataset.tone = tone;
  el.setAttribute("viewBox", `0 0 ${w} ${h}`);
  el.style.width = `${(w * size) / 1000}px`;
  el.style.height = `${(h * size) / 1000}px`;
  el.style.transform = pose(x, y, 0, startScale, 0);
  for (const name of ["edge", "face"]) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("class", name);
    path.setAttribute("d", d);
    el.append(path);
  }
  return el;
}

// WEB-60. Give the browser time to lay out all fourteen SVGs before
// release. A font swap or resize replaces the pending set in one pass.
function stageMarks(host: HTMLElement, pieces: { el: SVGSVGElement }[]) {
  host.replaceChildren(...pieces.map(({ el }) => el));
  return () => {
    for (const { el } of pieces) el.classList.add("piece");
  };
}

// WEB-55. On touch, let the marks fall once without loading Matter or
// adding drag handlers. Every animation owns its own cleanup.
export function prepareScatter(host: HTMLElement, drops: Drop[]) {
  const { clientWidth, clientHeight } = host;
  // WEB-59. Parsing a whole set of keyframes on the release frame can
  // stall a phone. Build them offscreen and start all tracks together.
  const pieces = drops.map((drop) => {
    const { frames, duration } = flight(drop, clientWidth, clientHeight);
    const el = draw(drop);
    const effect = new KeyframeEffect(el, frames, { duration, fill: "both" });
    const animation = new Animation(effect, document.timeline);
    animation.onfinish = animation.oncancel = () => el.remove();
    return { el, animation };
  });
  const show = stageMarks(host, pieces);
  return () => {
    show();
    for (const { animation } of pieces) animation.play();
  };
}

// WEB-32: Markdown marks that fall, come to rest and can be thrown. The marks are DOM
// nodes, so they stay sharp and grabbable. The loop stops once everything rests.
export function createPile(
  matter: typeof Matter,
  host: HTMLElement,
  stage: HTMLElement,
  buddy: SVGSVGElement,
  bonk: () => void,
) {
  const { Engine, Bodies, Body, Composite, Constraint, Sleeping, Events } =
    matter;
  const engine = Engine.create({ enableSleeping: true });
  engine.gravity.y = GRAVITY;
  const pieces: Piece[] = [];
  let width = host.clientWidth;
  let height = host.clientHeight;
  let grabTop = stage.offsetTop;
  let ground: Body[] = [];
  let head: Body;
  let running = false;
  let previousFrame = 0;
  let age = 0;
  let ahead = 0;

  function walls() {
    Composite.remove(engine.world, ground);
    const still = { isStatic: true, friction: 0.9 };
    // Measure the untransformed mascot, including when it's still rising.
    // Its actual head starts 6.5% below the top edge of the SVG.
    head = Bodies.rectangle(
      width / 2,
      height - buddy.clientHeight * 0.435,
      buddy.clientWidth * 0.7,
      buddy.clientHeight,
      { isStatic: true, restitution: 0.5, chamfer: { radius: 16 } },
    );
    ground = [
      head,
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

  function paint(blend = 1) {
    for (const { body, el, previous, startScale } of pieces) {
      const x = previous.x + (body.position.x - previous.x) * blend;
      const y = previous.y + (body.position.y - previous.y) * blend;
      const angle = previous.angle + (body.angle - previous.angle) * blend;
      el.style.transform = pose(x, y, angle, startScale, age);
      // WEB-55. Paint in front of the links, but never steal a click or a
      // text selection. Only a mark entirely below the copy can be picked up.
      const belowCopy = body.bounds.min.y + y - body.position.y >= grabTop;
      el.toggleAttribute("data-grab", belowCopy);
      // Let overlapping fragments clear the text on their original arcs
      // before they can knock each other off course or pile up together.
      if (belowCopy) body.collisionFilter.group = 0;
    }
  }
  // WEB-58. Advance from the actual release instant, not the previous page
  // frame. Keep Matter's fixed step and draw between its two nearest poses
  // so a slow launch or a 120 Hz screen doesn't repeat whole frames.
  function tick(time: number) {
    const next = advanceFlight(age, (time - previousFrame) * 1000);
    previousFrame = time;
    ahead -= flightTime(next) - flightTime(age);
    age = next;
    while (ahead < 0) {
      for (const { body, previous } of pieces) {
        previous.x = body.position.x;
        previous.y = body.position.y;
        previous.angle = body.angle;
      }
      Engine.update(engine, STEP);
      ahead += STEP;
    }
    paint(1 - ahead / STEP);
    if (!held && pieces.every(({ body }) => body.isSleeping)) stop();
  }
  function start() {
    if (running || preference.matches || !pieces.length) return;
    running = true;
    previousFrame = gsap.ticker.time;
    ahead = 0;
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
      if (head !== bodyA && head !== bodyB) continue;
      const other = head === bodyA ? bodyB : bodyA;
      if (other.speed > 5) bonk();
    }
  });

  function preparePiece(drop: Drop) {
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
        collisionFilter: { group: -1 },
        chamfer: { radius: Math.min(w, h) * k * 0.18 },
      },
    );
    let push = drop.push;
    if (drop.hat) {
      const steps = stepsTo(drop, head.bounds.min.y - (h * k) / 2);
      push = (head.position.x - drop.x) / Math.max(1, steps);
      body.frictionAir = 0;
      body.restitution = 0.12;
      body.friction = 1;
    }
    Body.setAngularVelocity(body, drop.spin);
    Body.setVelocity(body, { x: push, y: -drop.lift });
    const piece = {
      body, el: draw(drop), startScale: drop.startScale,
      previous: { x: drop.x, y: drop.y, angle: 0 },
    };
    grab(piece);
    return piece;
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
    if (y < grabTop || y > height) return;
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
  addEventListener("blur", release);
  // The physics loop is on the ticker, independent of the paused timeline.
  preference.addEventListener("change", () => {
    if (preference.matches) {
      release();
      stop();
    } else start();
  });

  const resize = new ResizeObserver(() => {
    const wide = host.clientWidth;
    const tall = host.clientHeight;
    grabTop = stage.offsetTop;
    if (!wide || !tall) return;
    // Keep a resting pile on the floor, but preserve the relative height
    // of a flying piece when a shorter window would push it above the hero.
    for (const { body } of pieces)
      Body.setPosition(body, {
        x: (body.position.x / width) * wide,
        y: body.isSleeping
          ? body.position.y + tall - height
          : (body.position.y / height) * tall,
      });
    width = wide;
    height = tall;
    walls();
    ahead = 0;
    paint();
    rouse();
  });
  resize.observe(host);
  resize.observe(stage);
  resize.observe(buddy);

  return {
    prepare(drops: Drop[]) {
      const ready = drops.map(preparePiece);
      const show = stageMarks(host, ready);
      return () => {
        pieces.push(...ready);
        Composite.add(engine.world, ready.map(({ body }) => body));
        show();
        start();
      };
    },
  };
}
