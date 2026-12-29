// WEB-59. Measure the marked and clean layouts before the burst. Give
// each word its final space once and move the ink inside it. Changing the
// heading's font size every frame would reflow the hero during flight.
export function prepareReveal(copy: HTMLElement) {
  const parts = [...copy.querySelectorAll<HTMLElement>(".word > span, .phrase span")];
  const title = copy.querySelector("h1")!;
  const boxes = () => parts.map((part) => part.getBoundingClientRect());
  const initial = boxes();
  const small = parseFloat(getComputedStyle(title).fontSize);
  copy.style.setProperty("--raw", "0");
  const final = boxes();
  const large = parseFloat(getComputedStyle(title).fontSize);
  copy.style.removeProperty("--raw");

  const tracks: Animation[] = [];
  parts.forEach((part, i) => {
    const a = initial[i];
    const b = final[i];
    if (!a.height || !b.height) return;
    // The heading is vertically centred. Use its unscaled line heights
    // even if a resize made us measure during the last compressed beat.
    const word = part.closest(".word");
    const dy = word ? (large - small) / 2 : a.y - b.y;
    const start = `translate(${a.x - b.x}px, ${dy}px)`;
    const width = `${b.width}px`;
    // Keep one live text layer. The font's MONO and CASL axes can still
    // morph from code into print without moving any neighbouring words.
    const frames = word
      ? [
          { transform: `${start} scale(${small / large})`, width, "--raw": 1 },
          { transform: "none", width, "--raw": 0 },
        ]
      : [{ transform: start }, { transform: "none" }];
    const effect = new KeyframeEffect(part, frames, {
      duration: 940,
      easing: "cubic-bezier(0.37, 0, 0.63, 1)",
    });
    tracks.push(new Animation(effect, document.timeline));
  });

  return () => {
    for (const track of tracks) track.play();
  };
}
