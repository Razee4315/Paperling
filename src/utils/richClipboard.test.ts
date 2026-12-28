import { afterEach, describe, expect, it, vi } from "vitest";
import { renderedPlainText, writeRichClipboard } from "./richClipboard";

afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "clipboard");
    Reflect.deleteProperty(document, "execCommand");
});

class FakeItem {
    constructor(public items: Record<string, Blob>) {}
}

describe("writeRichClipboard (COPY-02)", () => {
    it("writes HTML and text flavours together", async () => {
        const write = vi.fn(async () => {});
        Object.defineProperty(navigator, "clipboard", { value: { write }, configurable: true });
        vi.stubGlobal("ClipboardItem", FakeItem);
        await writeRichClipboard("<b>hi</b>", "**hi**");
        const [[item]] = write.mock.calls[0] as unknown as [[FakeItem]];
        expect(Object.keys(item.items).sort()).toEqual(["text/html", "text/plain"]);
    });

    function stubCopyEvent(succeeds: boolean) {
        const setData = vi.fn();
        const execCommand = vi.fn(() => {
            if (!succeeds) return false;
            const event = new Event("copy", { cancelable: true });
            Object.defineProperty(event, "clipboardData", { value: { setData } });
            document.dispatchEvent(event);
            return true;
        });
        Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
        return setData;
    }

    it("falls back to the copy event when a rich write is refused", async () => {
        Object.defineProperty(navigator, "clipboard", { value: { write: vi.fn(async () => { throw new Error("denied"); }) }, configurable: true });
        vi.stubGlobal("ClipboardItem", FakeItem);
        const setData = stubCopyEvent(true);
        await writeRichClipboard("<b>hi</b>", "**hi**");
        expect(setData).toHaveBeenCalledWith("text/html", "<b>hi</b>");
        expect(setData).toHaveBeenCalledWith("text/plain", "**hi**");
    });

    it("reports failure instead of pretending it copied", async () => {
        stubCopyEvent(false);
        await expect(writeRichClipboard("<b>hi</b>", "**hi**")).rejects.toThrow();
    });

    it("rejects successful commands that never provided a writable copy event", async () => {
        Object.defineProperty(document, "execCommand", { value: () => true, configurable: true });
        await expect(writeRichClipboard("<p>safe</p>", "safe")).rejects.toThrow();
    });
});

describe("renderedPlainText (COPY-03)", () => {
    it("copies only the visible fragment and respects line, cell and code boundaries", () => {
        const html = '<style>.hidden{}</style><h2>Title<button>link</button></h2><!-- private -->' +
            '<p>Hello <em>world</em><br>next<img alt="!"></p><span hidden>private</span>' +
            '<table><tr><td>A</td><td>B</td></tr></table><pre><code>  alpha\n\n  beta</code></pre>';
        expect(renderedPlainText(html)).toBe("Title\nHello world\nnext!\nA\tB\n  alpha\n\n  beta");
    });
    it("preserves edge cells without copying indentation between HTML cells", () => {
        const html = "<table>\n  <tr>\n    <th></th>\n    <th>A|B</th>\n    <th></th>\n  </tr>\n" +
            "  <tr><td>1</td><td></td><td>3</td></tr>\n</table>";
        expect(renderedPlainText(html)).toBe("\tA|B\t\n1\t\t3");
        expect(renderedPlainText("<table><tr><td></td><td></td></tr></table>")).toBe("\t");
    });

    it("discards formatting tabs while keeping cell separators outside paragraph wrappers", () => {
        expect(renderedPlainText("<div>\n\t<p>A</p>\n\t<p>B</p>\n</div>")).toBe("A\nB");
        const row = "<tr><td>\n\t<p>A</p>\n</td><td><div>B</div></td><td>C</td></tr>";
        expect(renderedPlainText("<table>" + row + "</table>")).toBe("A\tB\tC");
    });

    it("strips synthetic block boundaries but keeps code edge newlines", () => {
        const html = "<pre><code>\n  <span>alpha</span>\n\n</code></pre>";
        expect(renderedPlainText(html)).toBe("\n  alpha\n\n");
        expect(renderedPlainText("<p>before</p>" + html)).toBe("before\n\n  alpha\n\n");
    });

    it("copies task states and one readable copy of a formula", () => {
        expect(renderedPlainText('<li><input type="checkbox" checked>done</li><li><input type="checkbox">open</li>')).toBe("[x] done\n[ ] open");
        expect(renderedPlainText('<span class="katex"><span>x<annotation encoding="application/x-tex">x^2</annotation></span><span aria-hidden="true">x2</span></span>')).toBe("x^2");
    });
});
