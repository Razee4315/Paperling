import { describe, it, expect } from "vitest";
import { collectDomMatches, collectStaticDomMatches } from "./domTextMatches";

const root = (html: string): HTMLElement => {
    const el = document.createElement("div");
    el.innerHTML = html;
    return el;
};

describe("collectDomMatches", () => {
    it("finds every occurrence in document order", () => {
        const el = root("<p>milk</p><p>eggs</p><p>milk</p>");
        const ranges = collectDomMatches(el, "milk", false);
        expect(ranges).toHaveLength(2);
        expect(ranges.map((r) => r.toString())).toEqual(["milk", "milk"]);
    });

    it("finds repeats inside one text node without overlapping", () => {
        const ranges = collectDomMatches(root("<p>aaaa</p>"), "aa", false);
        expect(ranges).toHaveLength(2);
    });

    it("is case-insensitive by default and exact when asked", () => {
        expect(collectDomMatches(root("<p>Milk</p>"), "milk", false)).toHaveLength(1);
        expect(collectDomMatches(root("<p>Milk</p>"), "milk", true)).toHaveLength(0);
    });

    it("keeps live DOM offsets on the original text when case conversion expands a character", () => {
        const hits = collectDomMatches(root("<p>İfoo</p>"), "FOO", false);
        expect(hits.map((hit) => [hit.startOffset, hit.endOffset, hit.toString()])).toEqual([[1, 4, "foo"]]);
    });

    it("returns nothing for an empty query", () => {
        expect(collectDomMatches(root("<p>anything</p>"), "", false)).toEqual([]);
    });

    // A review chunk wraps its removed lines next to Accept/Reject buttons.
    // Matching button labels would both inflate the count and highlight chrome.
    it("skips subtrees matching the skip selectors", () => {
        const el = root(
            '<div class="cm-chunkButtons"><button>Accept item</button></div>' +
            '<div class="cm-deletedLine"><del>keep item</del></div>'
        );

        expect(collectDomMatches(el, "item", false)).toHaveLength(2);

        const scoped = collectDomMatches(el, "item", false, [".cm-chunkButtons"]);
        expect(scoped).toHaveLength(1);
        expect(scoped[0].startContainer.parentElement?.tagName).toBe("DEL");
    });

    it("skips a subtree even when the text node is nested deeper than the match", () => {
        const el = root('<div class="cm-chunkButtons"><span><b>Reject</b></span></div><p>Reject</p>');
        expect(collectDomMatches(el, "Reject", false, [".cm-chunkButtons"])).toHaveLength(1);
    });

    it("does not match across element boundaries (documented limit)", () => {
        // "bold" + "text" are separate nodes, so "boldtext" is not a hit.
        expect(collectDomMatches(root("<p><b>bold</b>text</p>"), "boldtext", false)).toEqual([]);
    });

    it("walks sibling nodes of one line independently", () => {
        // A review line split at a change boundary: two text nodes, one hit each.
        const el = root('<div class="cm-deletedLine"><del>buy <span>milk</span> and milk</del></div>');
        expect(collectDomMatches(el, "milk", false)).toHaveLength(2);
    });

    it("prunes multiple comma-joined skip selectors and ancestors of root", () => {
        const el = root(
            '<div role="toolbar"><span>target</span></div>' +
            '<span class="katex-mathml"><math><mi>target</mi></math></span>' +
            '<button><b>target</b></button>' +
            '<p>keep target here</p>',
        );
        const skip = ["button", "[role='toolbar']", ".katex-mathml"];
        const matches = collectDomMatches(el, "target", false, skip);
        expect(matches).toHaveLength(1);
        expect(matches[0].startContainer.parentElement?.tagName).toBe("P");

        // When root itself sits inside a skipped subtree, return no matches.
        const inner = el.querySelector<HTMLElement>("[role='toolbar'] span")!;
        expect(collectDomMatches(inner, "target", false, skip)).toEqual([]);
    });

    it("collectStaticDomMatches returns StaticRange instances with identical offsets", () => {
        const el = root("<p>alpha beta alpha</p><button>alpha</button>");
        const live = collectDomMatches(el, "alpha", false, ["button"]);
        const stat = collectStaticDomMatches(el, "alpha", false, ["button"]);
        expect(stat).toHaveLength(live.length);
        for (let i = 0; i < live.length; i++) {
            expect(stat[i].startContainer).toBe(live[i].startContainer);
            expect(stat[i].startOffset).toBe(live[i].startOffset);
            expect(stat[i].endContainer).toBe(live[i].endContainer);
            expect(stat[i].endOffset).toBe(live[i].endOffset);
        }
    });
});

describe("collectStaticDomMatches across formatting (FIND-11)", () => {
    const text = (r: AbstractRange) => {
        const live = document.createRange();
        live.setStart(r.startContainer, r.startOffset);
        live.setEnd(r.endContainer, r.endOffset);
        return live.toString();
    };
    const found = (html: string, query: string, exact = false) => collectStaticDomMatches(root(html), query, exact, ["button"]).map(text);

    it("finds words split by bold, links and code", () => {
        expect(found("<p>fold <strong>paper</strong> planes and <a>paper <code>planes</code></a></p>", "Paper planes")).toEqual(["paper planes", "paper planes"]);
    });

    it("treats a line break in the source as the space it is shown as", () => {
        expect(found("<p>paper\nplanes, paper\u00a0planes</p>", "paper planes")).toHaveLength(2);
    });

    it("preserves whitespace offsets and stops at the nearest nested block", () => {
        const html = "<section><div><b>paper</b> \t<i>planes</i></div><div>fly</div></section>";
        expect(found(html, "paper\u2009 planes")).toEqual(["paper \tplanes"]);
        expect(found(html, "planesfly")).toEqual([]);
        expect(found("<table><tr><td><b>paper</b></td><td>planes</td></tr></table>", "paperplanes")).toEqual([]);
    });

    it("uses native block matching on foreign elements", () => {
        const el = root("paper");
        const foreign = document.createElementNS("http://www.w3.org/2000/svg", "DIV");
        foreign.textContent = "planes";
        el.append(foreign);
        expect(collectStaticDomMatches(el, "paperplanes", false)).toHaveLength(foreign.matches("div") ? 0 : 1);
    });

    it("never joins two blocks, or text around skipped controls' labels", () => {
        expect(found("<p>paper</p><p>planes</p><ul><li>paper<ul><li>planes</li></ul></li></ul>", "paperplanes")).toEqual([]);
        expect(found("<h2><span>Title</span><button>link</button></h2>", "titlelink")).toEqual([]);
        expect(found("<p>foo<button>skip</button>bar</p>", "foobar")).toEqual([]);
        expect(found("<p>foo<br>bar</p>", "foobar")).toEqual([]);
        expect(collectStaticDomMatches(root("<p>foo<br>bar</p>"), "foobar", true)).toHaveLength(0);
    });

    it("keeps offsets right after a letter that grows in lower case", () => {
        expect(found("<p>İstanbul <b>pa</b>per</p>", "paper")).toEqual(["paper"]);
        expect(found("<p>İ𞤀</p>", "𞤢")).toEqual(["𞤀"]);
    });

    it("respects case when asked", () => {
        expect(found("<p>Pa<b>per</b></p>", "paper", true)).toEqual([]);
    });
});
