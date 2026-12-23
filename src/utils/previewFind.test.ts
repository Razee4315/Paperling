import { afterEach, describe, expect, it, vi } from "vitest";
import { createPreviewFindController } from "./previewFind";
import { RENDER_ALL_EVENT } from "./progressiveBlocks";

const OPTS = { caseSensitive: false, regex: false };

/** A pane showing y 1000 to 1500 of ten paragraphs, 200px apart. */
function pane() {
    document.body.innerHTML = `<main>${Array.from({ length: 10 }, (_, i) => `<p>word ${i}</p>`).join("")}</main>`;
    const main = document.querySelector("main")!;
    main.getBoundingClientRect = () => ({ top: 0, bottom: 500 }) as DOMRect;
    document.querySelectorAll("p").forEach((p, i) => {
        p.getBoundingClientRect = () => ({ top: i * 200 - 1000, bottom: i * 200 - 980 }) as DOMRect;
        p.scrollIntoView = vi.fn();
    });
    return createPreviewFindController({ current: main });
}

afterEach(() => { document.body.innerHTML = ""; });

describe("Reader find (FIND-12)", () => {
    it("starts at the first match from the place being read", () => {
        expect(pane().search("word", OPTS)).toEqual({ count: 10, activeIndex: 5 });
    });

    it("stays on the current match while the query grows", () => {
        const find = pane();
        find.search("w", OPTS);
        find.setActive(7);
        find.clear();
        expect(find.search("wo", OPTS).activeIndex).toBe(7);
    });

    it("wraps to the first match when none follow", () => {
        expect(pane().search("word 1", OPTS)).toEqual({ count: 1, activeIndex: 0 });
    });

    it("does not scroll when the note changed under an open bar", () => {
        const find = pane();
        find.search("word", OPTS);
        find.setActive(5, false);
        expect(document.querySelectorAll("p")[5].scrollIntoView).not.toHaveBeenCalled();
        find.setActive(5, true);
        expect(document.querySelectorAll("p")[5].scrollIntoView).toHaveBeenCalled();
    });

    it("asks for the rest of a long note before searching", () => {
        const onAll = vi.fn();
        window.addEventListener(RENDER_ALL_EVENT, onAll);
        pane().search("word", OPTS);
        window.removeEventListener(RENDER_ALL_EVENT, onAll);
        expect(onAll).toHaveBeenCalledTimes(1);
    });
});
