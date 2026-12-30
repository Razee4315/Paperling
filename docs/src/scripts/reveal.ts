const ease = "cubic-bezier(0.37, 0, 0.63, 1)";

// Match both faces to the same moving box. The code face turns edge-on
// just as the printed face opens, with a short stagger across the line.
export function turnFrames(dx: number, widthRatio: number, size: number, index: number) {
  const left = `translateX(${dx}px)`;
  const turn = Math.min(0.28 + index * 0.09, 0.7);
  return {
    raw: [
      { transform: `${left} scale(${size})`, rotate: "x 0deg" },
      { offset: turn - 0.22, rotate: "x 0deg", easing: "cubic-bezier(0.42, 0, 1, 1)" },
      { offset: turn, rotate: "x 90deg" },
      { transform: `translateX(0) scale(${size / widthRatio}, 1)`, rotate: "x 90deg" },
    ],
    clean: [
      { transform: `${left} scale(${widthRatio}, ${size})`, rotate: "x -90deg" },
      { offset: turn, rotate: "x -90deg", easing: "cubic-bezier(0, 0, 0.58, 1)" },
      { offset: turn + 0.22, rotate: "x 0deg" },
      { transform: "none", rotate: "x 0deg" },
    ],
  };
}

// Start at the last compressed pose, before the heading changes size.
// The lift peaks at 420 ms and settles over the next half second.
function lift(el: HTMLElement, index: number) {
  const start = el.classList.contains("phrase")
    ? "none"
    : `translateY(${el.clientHeight * 0.04}px) scaleY(0.92)`;
  const frames = [
    { transform: start, opacity: el.classList.contains("label") ? 0.9 : 0.8, easing: ease },
    { transform: "translateY(-2%) scaleY(1.035)", opacity: 1, offset: 420 / 920, easing: ease },
    { transform: "none", opacity: 1 },
  ];
  const effect = new KeyframeEffect(el, frames, {
    duration: 920,
    delay: index * 26,
    fill: "backwards",
  });
  return new Animation(effect, document.timeline);
}

// WEB-60. Changing font axes every frame reshapes every letter during
// flight. Measure the two layouts once, then move only the painted type.
// The real heading stays selectable and appears once in the reading order.
export function prepareReveal(copy: HTMLElement, words: HTMLElement[]) {
  const parts = [...copy.querySelectorAll<HTMLElement>(".word > span, .phrase span")];
  const boxes = () => parts.map((part) => part.getBoundingClientRect());
  const tracks = words.map(lift);
  const initial = boxes();
  copy.style.setProperty("--raw", "0");
  const final = boxes();
  copy.style.removeProperty("--raw");

  const layers: [HTMLElement, HTMLElement][] = [];
  function add(el: HTMLElement, frames: Keyframe[]) {
    const effect = new KeyframeEffect(el, frames, { duration: 940, easing: ease });
    const motion = new Animation(effect, document.timeline);
    tracks.push(motion);
    return motion;
  }
  const canTurn = CSS.supports("rotate", "x 90deg");
  parts.forEach((part, i) => {
    const a = initial[i];
    const b = final[i];
    if (!a.width || !b.width || !b.height) return;
    const word = part.closest<HTMLElement>(".word");
    const dx = a.x - b.x;
    if (!word) {
      add(part, [{ transform: `translate(${dx}px, ${a.y - b.y}px)` }, { transform: "none" }]);
      return;
    }
    const { raw, clean } = turnFrames(dx, a.width / b.width, a.height / b.height, layers.length);
    if (!canTurn) {
      add(part, [{ transform: clean[0].transform }, { transform: "none" }]);
      return;
    }
    add(part, clean);
    const layer = part.cloneNode(false) as HTMLElement;
    layer.setAttribute("aria-hidden", "true");
    layer.dataset.ink = part.textContent ?? "";
    layers.push([word, layer]);
    const out = add(layer, raw);
    out.onfinish = out.oncancel = () => layer.remove();
  });

  return () => {
    for (const el of words) {
      el.style.removeProperty("transform");
      el.style.removeProperty("opacity");
    }
    for (const [word, layer] of layers) word.append(layer);
    for (const track of tracks) track.play();
  };
}
