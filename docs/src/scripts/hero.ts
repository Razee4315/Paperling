import { gsap } from "./motion";
import { createPile, type Piece, type Tone } from "./pile";
import { springy } from "./letters";
import { wake } from "./mascot";
import { dashes, route, smooth } from "../lib/curve";
import type { MarkName } from "../lib/symbols";

// WEB-40: the hero is a toy with very few parts. Marks fall out of the headline and
// can be thrown, the mascot goes and kicks them back, and pressed, it folds into a
// plane. Nothing here repeats by itself: after the opening it only ever answers.
export async function playHero(hero: HTMLElement) {
  const find = <T extends Element>(selector: string) =>
    hero.querySelector<T>(selector)!;
  const root = document.documentElement;
  const h1 = find<HTMLElement>("h1");
  const host = find<HTMLElement>(".floor");
  const stand = find<HTMLElement>(".stand");
  const buddy = find<SVGSVGElement>(".paperling");
  const poke = find<HTMLButtonElement>(".poke");
  const plane = find<SVGSVGElement>(".plane");
  const trail = find<SVGPathElement>(".trail");

  const pal = wake(buddy);
  gsap.set(buddy, { yPercent: 104 });
  const letters = springy([...h1.querySelectorAll<HTMLElement>(".ch")]);
  let settled = false;
  let played = false;

  const [pile] = await Promise.all([
    createPile(host, {
      landed: (piece) => void fetch(piece),
      caught: () => settled && !acting() && pal.hop(),
      flying({ body }) {
        if (!settled) return;
        const box = host.getBoundingClientRect();
        letters.brush(
          body.position.x + box.left,
          body.position.y + box.top,
          body.velocity.x,
          body.velocity.y,
        );
      },
    }),
    Promise.race([
      document.fonts.ready,
      new Promise((done) => setTimeout(done, 1500)),
    ]),
  ]);

  // Where things are, in pixels from the host's corner.
  const size = () => ({
    width: host.clientWidth,
    height: host.clientHeight,
    w: stand.clientWidth,
    h: stand.clientHeight,
  });
  const centre = () =>
    host.clientWidth / 2 + Number(gsap.getProperty(stand, "x"));
  const sheet = find<SVGPathElement>(".sheet");
  const first = size();
  const head = {
    x: first.width / 2 - first.w * 0.35,
    y: first.height - first.h * 0.935,
    w: first.w * 0.7,
    h: first.h,
  };
  const body = pile.obstacle(head, pal.bonk, () => {
    const box = sheet.getBoundingClientRect();
    const origin = host.getBoundingClientRect();
    return {
      x: box.left + box.width / 2 - origin.left,
      y: box.top - origin.top,
    };
  });

  // One thing at a time. Starting something new makes the old one give up.
  let turn = 0;
  let mode: "idle" | "walk" | "fly" = "idle";
  const acting = () => mode !== "idle";
  function begin(next: typeof mode) {
    mode = next;
    pal.act(true);
    pile.stayAwake(true);
    body.solid(false);
    gsap.killTweensOf(stand);
    return ++turn;
  }
  function end() {
    mode = "idle";
    pal.act(false);
    pile.stayAwake(false);
    clearFeet();
  }
  /** Shoo marks off its spot before it turns solid again. */
  function clearFeet(tries = 4) {
    if (acting()) return;
    const { width, w } = size();
    const marks = tries ? body.underfoot() : [];
    if (!marks.length) return body.solid(true);
    for (const mark of marks) {
      const side = mark.body.position.x < centre() ? -1 : 1;
      const gap = (width / 2 - w * 0.35) / 2;
      pile.lob(mark, width / 2 + side * (w * 0.35 + gap), 60);
    }
    gsap.delayedCall(0.75, clearFeet, [tries - 1]);
  }
  function gaze(piece: Piece) {
    const box = host.getBoundingClientRect();
    const { x, y } = piece.body.position;
    pal.look(x + box.left, y + box.top);
  }

  async function walkTo(x: number) {
    const from = centre();
    const { width, w } = size();
    if (Math.abs(x - from) < 4) return;
    pal.walk();
    await gsap.to(stand, {
      x: x - width / 2,
      duration: Math.max(0.3, Math.abs(x - from) / (w * 2.7)),
      ease: "sine.inOut",
      onUpdate: () => body.moveTo(centre()),
    });
    pal.stand();
  }

  /** Walk over to a mark and kick it across to the other side. */
  async function fetch(piece: Piece) {
    if (acting() || piece.worn || !settled) return;
    const run = begin("walk");
    const { width, height, w } = size();
    const { x } = piece.body.position;
    // Kick towards the roomier side, so stand on the other one if it fits.
    const side = x < width / 2 ? 1 : -1;
    const spot = gsap.utils.clamp(
      w * 0.42,
      width - w * 0.42,
      x - side * w * 0.62,
    );
    gaze(piece);
    await walkTo(spot);
    if (run !== turn) return;
    // Snatched away while it was walking.
    const there = Math.abs(piece.body.position.x - x) < 40;
    if (there && !piece.thrown) {
      await pal.kick(side, () =>
        pile.lob(
          piece,
          width / 2 + side * width * gsap.utils.random(0.24, 0.36),
          Math.min(height * 0.52, 440),
        ),
      );
      const follow = () => gaze(piece);
      gsap.ticker.add(follow);
      await gsap.delayedCall(0.35, () => {});
      gsap.ticker.remove(follow);
      if (run !== turn) return;
    }
    // Measured again: the window may have changed size on the way.
    await walkTo(size().width / 2);
    if (run === turn) end();
  }

  /** Fold into a plane, go round the headline and come home. */
  async function fly() {
    if (mode === "fly" || !settled) return;
    const run = begin("fly");
    pal.stand();
    pile.tossHat();
    const { width, height, h } = size();
    const origin = host.getBoundingClientRect();
    const title = h1.querySelector(".words")!.getBoundingClientRect();
    const cta = find(".button").getBoundingClientRect();
    const air = height - h * 0.78;
    const start = { x: centre(), y: air };
    const wing = gsap.utils.clamp(84, 150, width * 0.1);
    const d = smooth(
      route(
        width,
        height,
        {
          left: title.left - origin.left,
          right: title.right - origin.left,
          top: title.top - origin.top,
          bottom: title.bottom - origin.top,
        },
        // Beside the button where there is room, otherwise under it.
        width < 900 ? cta.bottom - origin.top : title.bottom - origin.top + 60,
        start,
        { x: width / 2, y: air },
      ),
    );
    trail.setAttribute("d", d);
    const long = trail.getTotalLength();
    const wake = Math.min(long * 0.32, 760);
    const draw = (tip: number) =>
      (trail.style.strokeDasharray = dashes(tip - wake, Math.min(tip, long)));
    draw(0);
    await pal.fold();
    if (run !== turn) return;

    // Heading left it rolls over instead of flying upside down.
    const roll = { y: 1 };
    let up = 1;
    let last = start;
    const trip = { at: 0 };
    gsap.set(plane, { width: wing, autoAlpha: 1 });
    await gsap.to(trip, {
      at: 1,
      duration: gsap.utils.clamp(2.8, 4, long / 1050),
      ease: "sine.inOut",
      onUpdate() {
        const along = trip.at * long;
        const { x, y } = trail.getPointAtLength(along);
        const back = trail.getPointAtLength(Math.max(along - 3, 0));
        const ahead = trail.getPointAtLength(Math.min(along + 3, long));
        const angle = Math.atan2(ahead.y - back.y, ahead.x - back.x);
        const next = Math.cos(angle) < -0.25 ? -1 : 1;
        if (next !== up) {
          up = next;
          gsap.to(roll, { y: up, duration: 0.28, overwrite: true });
        }
        const grown = Math.min(
          1,
          0.25 + trip.at * 14,
          0.25 + (1 - trip.at) * 16,
        );
        plane.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${angle}rad) scale(${grown}, ${grown * roll.y})`;
        draw(along);
        letters.brush(
          x + origin.left,
          y + origin.top,
          x - last.x,
          y - last.y,
          1.5,
        );
        last = { x, y };
      },
    });
    gsap.set(plane, { autoAlpha: 0 });
    gsap.set(stand, { x: 0 });
    body.moveTo(width / 2);
    // The last of the trail catches up.
    const tail = { tip: long };
    gsap.to(tail, {
      tip: long + wake,
      duration: 0.5,
      ease: "none",
      onUpdate: () => draw(tail.tip),
    });
    await pal.unfold();
    pal.wave();
    end();
  }

  poke.hidden = false;
  poke.addEventListener("click", () => {
    played = true;
    void fly();
  });
  poke.addEventListener("pointerenter", () => settled && pal.hop());
  host.addEventListener("pointerdown", () => (played = true));
  h1.addEventListener("pointermove", (e) => {
    if (settled && e.pointerType === "mouse")
      letters.brush(e.clientX, e.clientY, e.movementX, e.movementY);
  });

  const inline = [...h1.querySelectorAll<SVGSVGElement>(".mark")];
  const dropped: Piece[] = [];
  // Give the raw line long enough to be read as Markdown.
  const wait = Math.max(0, 1.1 - performance.now() / 1000);
  gsap
    .timeline({ delay: wait })
    .to(buddy, { yPercent: 0, duration: 0.8, ease: "back.out(1.2)" }, 0)
    .to(
      inline,
      {
        rotation: (i) => (i % 2 ? -10 : 10),
        duration: 0.07,
        repeat: 5,
        yoyo: true,
        ease: "sine.inOut",
      },
      0.25,
    )
    .add(() => {
      const origin = host.getBoundingClientRect();
      const em = parseFloat(getComputedStyle(h1).fontSize);
      inline.forEach((el, i) => {
        const box = el.getBoundingClientRect();
        dropped.push(
          pile.add({
            mark: el.dataset.mark as MarkName,
            tone: el.dataset.tone as Tone,
            size: em,
            x: box.left - origin.left + box.width / 2,
            y: box.top - origin.top + box.height / 2,
            spin: [-0.05, 0, 0.06][i],
            push: [-0.9, 0, 0.7][i],
            // The middle one always ends up on its head.
            aim:
              i === 1
                ? { x: head.x + head.w / 2, y: head.y - box.height / 2 }
                : undefined,
          }),
        );
        el.style.visibility = "hidden";
      });
      root.classList.add("clean");
    }, 0.7)
    .to(h1, { "--raw": 0, duration: 1.2, ease: "expo.out" }, 0.74)
    .add(pal.wave, 1.9)
    .add(() => (settled = true), 2)
    // Show once that the marks are there to be played with, then leave it alone.
    .add(() => {
      if (!played && scrollY < innerHeight * 0.2) void fetch(dropped[0]);
    }, 2.7);

  addEventListener("resize", () => {
    if (acting()) return;
    gsap.set(stand, { x: 0 });
    body.moveTo(centre());
  });
  gsap.to(find(".say"), {
    yPercent: -22,
    autoAlpha: 0,
    ease: "none",
    scrollTrigger: {
      trigger: hero,
      start: "top top",
      end: "70% top",
      scrub: true,
    },
  });
}
