import { describe, expect, it } from "vitest";
import { sanitizeDiagramSvg, stripRemoteDiagramImages } from "./diagramSanitize";

// The shape of a real mermaid 12 strict-mode render: root svg with id/viewBox,
// a scoped <style>, defs with a marker + gradient, plain paths, and an
// htmlLabels <foreignObject> carrying XHTML labels.
const MERMAID_LIKE_SVG = `<svg id="mmd1z" xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200">
<style>#mmd1z { font-family: var(--font-body); } #mmd1z .label { fill: #333; }</style>
<defs>
  <marker id="mmd1z_flowpoint" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" class="marker"/></marker>
  <linearGradient id="mmd1z_grad" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#eee"/><stop offset="100%" stop-color="#ccc"/></linearGradient>
</defs>
<g transform="translate(10 10)" dominant-baseline="central">
  <rect class="node" width="100" height="40" fill="url(#mmd1z_grad)" stroke="#999"/>
  <path d="M 0 40 C 20 60, 40 60, 60 40" marker-end="url(#mmd1z_flowpoint)"/>
  <foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml" style="display:table-cell"><span class="nodeLabel"><p>Hello</p></span></div></foreignObject>
</g>
</svg>`;

describe("sanitizeDiagramSvg", () => {
    it("keeps mermaid's structural output intact", () => {
        const out = sanitizeDiagramSvg(MERMAID_LIKE_SVG);
        expect(out).toContain('<svg id="mmd1z"');
        expect(out).toContain("#mmd1z .label"); // scoped <style> survives
        expect(out).toContain("mmd1z_flowpoint"); // marker refs survive
        expect(out).toContain("linearGradient");
        expect(out).toContain("<foreignObject"); // HTML integration point intact
        expect(out).toContain("Hello"); // XHTML labels survive
        expect(out).toContain("dominant-baseline");
        expect(out).toContain('d="M 0 40'); // geometry survives
    });

    it("removes script-capable content from a compromised render", () => {
        const hostile = MERMAID_LIKE_SVG
            .replace("</defs>", '</defs><script>alert("xss")</script>')
            .replace("<g transform=", '<g onclick="alert(1)" onload="alert(2)" transform=')
            .replace("<p>Hello</p>", '<p onclick="alert(3)">Hello</p><iframe src="https://evil.com"></iframe>');
        const out = sanitizeDiagramSvg(hostile);
        expect(out).not.toContain("<script");
        expect(out).not.toContain("alert(");
        expect(out).not.toContain("onclick");
        expect(out).not.toContain("<iframe");
        // The diagram itself still renders.
        expect(out).toContain("<foreignObject");
        expect(out).toContain("Hello");
    });

    it("keeps remote <image> embeds by default (a mermaid feature) and drops them behind the consent gate", () => {
        const withImage = MERMAID_LIKE_SVG.replace(
            "</defs>",
            '</defs><image href="https://example.com/photo.png" width="40" height="40"/>',
        );
        expect(sanitizeDiagramSvg(withImage)).toContain("photo.png");

        const gated = sanitizeDiagramSvg(withImage, { allowRemoteImages: false });
        expect(gated).not.toContain("photo.png");
        // Everything else about the diagram survives the gate.
        expect(gated).toContain("<foreignObject");
        expect(gated).toContain("Hello");
    });

    it("keeps data: and fragment <image> references even behind the consent gate", () => {
        const inline = MERMAID_LIKE_SVG.replace(
            "</defs>",
            '</defs><image href="data:image/png;base64,iVBOR" width="40" height="40"/><image href="#localRef" width="10" height="10"/>',
        );
        const out = sanitizeDiagramSvg(inline, { allowRemoteImages: false });
        expect(out).toContain("data:image/png;base64");
        expect(out).toContain("#localRef");
    });
});

describe("stripRemoteDiagramImages (MMV-09)", () => {
    const remote = "https://evil.example/beacon.png?id=1";

    it.each([
        ["an image shape", `A@{ img: "${remote}", label: "Pic", pos: "t" }`],
        ["an unquoted image shape", `A@{ img: ${remote}, label: "Pic" }`],
        ["an <img> in a label", `A["<img src='${remote}'/>"]`],
        ["an <img> with mermaid's entity quotes", `A["<img src=#quot;${remote}#quot;/>"]`],
        ["an <img> with HTML entity quotes", `A["<img src=&quot;${remote}&quot;/>"]`],
        ["a CSS url()", `%%{init: {"themeCSS": ".node { fill: url(${remote}); }"}}%%`],
        ["a CSS @import", `%%{init: {"themeCSS": "@import '${remote}'; .node { color: red; }"}}%%`],
        ["an xlink:href", `A["<image xlink:href='${remote}'/>"]`],
        ["a protocol-relative url", `A@{ img: "//evil.example/beacon.png" }`],
        ["upper case", `A["<IMG SRC='HTTPS://EVIL.EXAMPLE/B.PNG'/>"]`],
    ])("removes the url from %s", (_name, code) => {
        const out = stripRemoteDiagramImages(code);
        expect(out.toLowerCase()).not.toContain("evil.example");
        if (!code.includes("@import")) expect(out).toContain("data:image/gif");
    });

    it("strips remote <img> inside <foreignObject> and remote url() in style when remote images are off", () => {
        const out = sanitizeDiagramSvg(
            `<svg><foreignObject><div style="background-image:url(https://evil.example/a.png)"><img src="https://evil.example/b.png"/></div></foreignObject></svg>`,
            { allowRemoteImages: false },
        );
        expect(out.toLowerCase()).not.toContain("evil.example");
        expect(out.toLowerCase()).not.toContain("<img");
    });

    it("keeps the quotes balanced so the diagram still parses", () => {
        expect(stripRemoteDiagramImages(`A@{ img: "${remote}", h: 60 }`)).toMatch(/img: "data:image\/gif[^"]*", h: 60 }/);
        expect(stripRemoteDiagramImages(`A["<img src=#quot;${remote}#quot;/>"]`)).toMatch(/src=#quot;data:image\/gif[^#]*#quot;\/>/);
    });

    it("leaves everything that doesn't load an image alone", () => {
        const code = [
            "graph TD",
            '  A["See https://example.com/docs for details"] --> B',
            '  click A "https://example.com/open" "Open"',
            '  C@{ img: "data:image/png;base64,iVBOR", label: "Inline" }',
            "  style A fill:#f9f,stroke:#333",
        ].join("\n");
        expect(stripRemoteDiagramImages(code)).toBe(code);
    });
});

describe("addresses in disguise (MMV-10)", () => {
    it.each([
        ["srcset", `A["<img srcset='https://evil.example/b.png'/>"]`],
        ["backslashes", String.raw`A["<img src='\\evil.example\b.png'/>"]`],
        ["an entity in the scheme", `A["<img src='#104;ttps://evil.example/b.png'/>"]`],
        ["a second address beside an inline picture", `A["<video src='data:image/png;base64,AA' poster='#104;ttps://evil.example/b.png'/>"]`],
        ["an entity in an image shape", `A@{ img: "#104;ttps://evil.example/b.png" }`],
    ])("removes %s from the source", (_name, code) => {
        expect(stripRemoteDiagramImages(code)).not.toContain("evil.example");
    });

    it("never keeps srcset in the output, whatever the setting", () => {
        const svg = `<svg><foreignObject><div><img src="data:image/png;base64,AA" srcset="https://evil.example/b.png"/></div></foreignObject></svg>`;
        expect(sanitizeDiagramSvg(svg)).not.toContain("evil.example");
    });
});
