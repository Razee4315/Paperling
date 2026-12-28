// Regression test for footnote navigation (CodenameFlux report): remark-rehype
// already prefixes footnote ids and hrefs with `user-content-`, and
// rehype-sanitize's default clobber pass used to prefix the id a SECOND time,
// so footnote refs and back-arrows pointed at ids that don't exist. The
// invariant asserted here — every in-page link's href resolves to a real id in
// the rendered document — is what keeps clicks working in the app and links
// working in exported HTML, regardless of prefix policy.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, waitFor, fireEvent, screen, act } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { setRemoteImages } from "../utils/persistence";
import config from "../../src-tauri/tauri.conf.json";
import { MarkdownPreview, reconcileBlockKeys, sourceLineOf } from "./MarkdownPreview";
import { startTransition, Suspense, useLayoutEffect, useRef, useState } from "react";
import { changeLocale, ensureAllLocalesLoaded } from "../i18n";

vi.mock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async () => null),
    convertFileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

afterEach(() => { cleanup(); localStorage.clear(); });

/** Start a Reader editing session the way the palette command does. */
const startReaderSession = () => act(() => { window.dispatchEvent(new CustomEvent("paperling:reader-edit-start")); });

describe("wide code blocks (RLL-02, #294)", () => {
    it("wraps a code block so it can grow past the reading column with its Copy button", async () => {
        const { container } = renderPreview("```\nsome code\n```");
        await screen.findByText("some code");
        const inner = container.querySelector(".code-block > .code-block-inner")!;
        expect(inner.querySelector("pre")).not.toBeNull();
        expect(inner.querySelector('button[aria-label="Copy code"]')).not.toBeNull();
    });

    it("clips at pane width, outside the reading column", async () => {
        const { container } = renderPreview("text");
        await screen.findByText("text");
        expect(container.querySelector(".preview-clip > .preview-column .markdown-body")).not.toBeNull();
    });
});

describe("[TOC] marker (TOC-05)", () => {
    it("renders the document's headings as links", async () => {
        const { container } = renderPreview("# Title\n\n[TOC]\n\n## Alpha\n\ntext\n\n## Beta\n");
        await screen.findByRole("link", { name: "Alpha" });
        expect(container.querySelector('a[href="#beta"]')?.textContent).toBe("Beta");
        expect(container.textContent).not.toContain("[TOC]");
    });

    it("leaves a marker in a code block alone", async () => {
        const { container } = renderPreview("## A\n\n```\n[TOC]\n```\n");
        await screen.findByText("A");
        expect(container.querySelector("pre")?.textContent).toContain("[TOC]");
    });

    it("still works when the document renders whole (it has footnotes)", async () => {
        const { container } = renderPreview("# T\n\n[TOC]\n\n## Alpha\n\nText[^1]\n\n[^1]: note\n");
        await screen.findByRole("link", { name: "Alpha" });
        expect(container.textContent).not.toContain("[TOC]");
    });
});

describe("ordered-list marker gutters (PREVIEW-08, #270)", () => {
    it("keeps native numbering and accounts for crossing 99 to 100", async () => {
        const { container } = renderPreview("98. First\n99. Second\n100. Third");
        await screen.findByText("Third");
        const list = container.querySelector("ol")!;
        expect(list.start).toBe(98);
        expect(list.children).toHaveLength(3);
        expect(list.style.getPropertyValue("--ordered-list-marker-characters")).toBe("3");
    });

    it("sizes nested lists independently and preserves HTML item-value resets", async () => {
        const { container } = renderPreview('1. Parent\n\n   10000. Child\n\n<ol start="9"><li value="999">Reset</li><li>Next</li></ol>');
        await screen.findByText("Next");
        const lists = Array.from(container.querySelectorAll("ol"));
        expect(lists.map((list) => list.style.getPropertyValue("--ordered-list-marker-characters"))).toEqual(["1", "5", "4"]);
        expect(lists[1].start).toBe(10000);
        expect(lists[2].querySelector("li")!.value).toBe(999);
    });

    it("recomputes the gutter when the document changes", async () => {
        const { container, rerender } = renderPreview("9. Before");
        await screen.findByText("Before");
        expect(container.querySelector("ol")!.style.getPropertyValue("--ordered-list-marker-characters")).toBe("1");
        rerender(<MarkdownPreview content="999999999. After" />);
        await screen.findByText("After");
        expect(container.querySelector("ol")!.style.getPropertyValue("--ordered-list-marker-characters")).toBe("9");
    });
});

describe("remote images (#224)", () => {
    it("allows HTTPS images in release and dev CSP while leaving HTTP out", () => {
        for (const policy of [config.app.security.csp, config.app.security.devCsp]) {
            const directive = policy.split(";").find((d) => d.trim().startsWith("img-src"))!;
            expect(directive).toContain("https:");
            expect(directive).not.toMatch(/(?:^|\s)http:/);
        }
    });
    it("shows a placeholder without requesting an image when loading is disabled", async () => {
        setRemoteImages(false);
        const { container } = renderPreview("![Badge](https://example.com/badge.svg)");
        const load = await screen.findByRole("button", { name: "Load image" });
        expect(container.querySelector('img[src="https://example.com/badge.svg"]')).toBeNull();
        fireEvent.click(load);
        await waitFor(() => expect(container.querySelector('img[src="https://example.com/badge.svg"]')).toBeTruthy());
        expect(container.querySelector("img")).toHaveAttribute("data-remote-approved");
        act(() => {
            setRemoteImages(false);
            window.dispatchEvent(new CustomEvent("paperling:remote-images-toggle"));
        });
        expect(container.querySelector('img[src="https://example.com/badge.svg"]')).toBeNull();
    });
    it("loads HTTPS by default and rejects plain HTTP", async () => {
        const { container } = renderPreview("![Badge](https://example.com/badge.svg)\n\n![Unsafe](http://example.com/pixel.gif)");
        await waitFor(() => expect(container.querySelector('img[src="https://example.com/badge.svg"]')).toBeTruthy());
        expect(container.querySelector("img")).not.toHaveAttribute("data-remote-approved");
        expect(container.querySelector('img[src^="http:"]')).toBeNull();
    });
});

function renderPreview(content: string, extraProps: Record<string, unknown> = {}) {
    return render(
        <MarkdownPreview
            content={content}
            {...extraProps}
        />,
    );
}

describe("optional Reader editing (#213)", () => {
    const original = "---\ntitle: Keep\n---\n\n# Heading\n\nPlain **text**.\n\n```diagram\ngraph TD; A-->B\n```\n";
    function EditablePreview() {
        const [content, setContent] = useState(original);
        return <><output aria-label="Source Markdown">{content}</output><MarkdownPreview content={content} liveContent={content} onContentChange={setContent} docKey="a" /></>;
    }
    it("writes each input into the note, supports undoing the whole block and preserves other syntax", async () => {
        render(<EditablePreview />);
        startReaderSession();
        fireEvent.doubleClick(screen.getByText("Plain", { exact: false, selector: "p" }));
        const block = await screen.findByRole("textbox", { name: "Reader text block" });
        block.innerHTML = "Updated <strong>text</strong>.";
        fireEvent.input(block);
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(original.replace("Plain **text**.", "Updated **text**."));
        expect(screen.getByRole("textbox", { name: "Reader text block" })).toBe(block);
        block.innerHTML = "Updated again <strong>text</strong>.";
        fireEvent.input(block);
        expect(screen.getByLabelText("Source Markdown").textContent).toContain("Updated again **text**.");
        fireEvent.click(screen.getByRole("button", { name: "Undo block changes" }));
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(original);
        await waitFor(() => expect(screen.queryByRole("textbox", { name: "Reader text block" })).toBeNull());
        expect(screen.getByText("Plain", { exact: false, selector: "p" })).toBeInTheDocument();
    });
    it("finishes the editing block at export and renders the latest text without editing controls", async () => {
        const { container } = render(<EditablePreview />);
        fireEvent.doubleClick(screen.getByText("Plain", { exact: false, selector: "p" }));
        const block = await screen.findByRole("textbox", { name: "Reader text block" });
        block.innerHTML = "Last <strong>change</strong>.";
        fireEvent.input(block);
        act(() => { window.dispatchEvent(new Event("paperling:load-all-images")); });
        const body = container.querySelector(".markdown-body")!;
        await waitFor(() => expect(body).not.toHaveAttribute("data-pending"));
        expect(body.querySelector("[contenteditable=true]")).toBeNull();
        expect(body.querySelector("strong")?.textContent).toBe("change");
        expect(screen.getByRole("button", { name: "Stop editing" })).toBeTruthy();
    });
    it("ends an edit on a tab switch and refuses specialized blocks", async () => {
        const onChange = vi.fn();
        const { rerender } = renderPreview("Plain text\n\nSome <b>Other</b> html", { onContentChange: onChange, docKey: "a" });
        startReaderSession();
        fireEvent.doubleClick(await screen.findByText("Other", { exact: true }));
        expect(screen.queryByRole("textbox", { name: "Reader text block" })).toBeNull();
        expect(screen.getByText(/special Markdown/)).toBeInTheDocument();
        fireEvent.doubleClick(screen.getByText("Plain text", { exact: true }));
        await screen.findByRole("textbox", { name: "Reader text block" });
        rerender(<MarkdownPreview content="Another note" onContentChange={onChange} docKey="b" />);
        expect(screen.queryByRole("textbox", { name: "Reader text block" })).toBeNull();
        expect(onChange).not.toHaveBeenCalled();
    });
    it("shows no editing chrome until a double-click starts a session, and Escape leaves it (READ-06)", async () => {
        render(<EditablePreview />);
        const paragraph = () => screen.getByText("Plain", { exact: false, selector: "p" });
        expect(document.querySelector(".reader-edit-toolbar")).toBeNull();
        // Reading gestures stay reading gestures.
        fireEvent.pointerDown(paragraph());
        fireEvent.click(paragraph());
        expect(screen.queryByRole("textbox", { name: "Reader text block" })).toBeNull();
        fireEvent.doubleClick(paragraph());
        const block = await screen.findByRole("textbox", { name: "Reader text block" });
        expect(block.tagName).toBe("P");
        expect(screen.getByRole("button", { name: "Stop editing" })).toBeInTheDocument();
        fireEvent.keyDown(block, { key: "Escape" });
        expect(screen.queryByRole("textbox", { name: "Reader text block" })).toBeNull();
        expect(document.querySelector(".reader-edit-toolbar")).not.toBeNull();
        fireEvent.keyDown(document.querySelector<HTMLElement>("[data-preview-pane]")!, { key: "Escape" });
        expect(document.querySelector(".reader-edit-toolbar")).toBeNull();
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(original);
    });
    it("ignores the double-click when the setting is off (READ-06)", () => {
        localStorage.setItem("paperling:readerEditing", "false");
        render(<EditablePreview />);
        fireEvent.doubleClick(screen.getByText("Plain", { exact: false, selector: "p" }));
        expect(screen.queryByRole("textbox", { name: "Reader text block" })).toBeNull();
        expect(document.querySelector(".reader-edit-toolbar")).toBeNull();
    });
    it("edits text around wikilinks, tags, highlights and task boxes without changing their source (READ-05)", () => {
        const note = "See [[Other|the other]] and #idea today.\n\n- [X] ship ==fast==\n- [ ] rest\n";
        function Editable() {
            const [content, setContent] = useState(note);
            return <><output aria-label="Source Markdown">{content}</output><MarkdownPreview content={content} liveContent={content} onContentChange={setContent} docKey="a" /></>;
        }
        render(<Editable />);
        startReaderSession();
        fireEvent.pointerDown(screen.getByText("See", { exact: false, selector: "p" }));
        let block = screen.getByRole("textbox", { name: "Reader text block" });
        expect(block.querySelector("a")).toHaveAttribute("contenteditable", "false");
        block.firstChild!.textContent = "Look at ";
        fireEvent.input(block);
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(note.replace("See ", "Look at "));
        fireEvent.pointerDown(screen.getByText("rest", { exact: false, selector: "li" }));
        block = screen.getByRole("textbox", { name: "Reader text block" });
        expect(block.tagName).toBe("UL");
        block.lastElementChild!.lastChild!.textContent = " rest later";
        fireEvent.input(block);
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(note.replace("See ", "Look at ").replace("[ ] rest", "[ ] rest later"));
        // Enter in a task item: the browser clones the <li> without its checkbox.
        const added = block.lastElementChild!.cloneNode(false) as HTMLElement;
        added.textContent = "added";
        block.append(added);
        fireEvent.input(block);
        expect(screen.getByLabelText("Source Markdown").textContent).toContain("- [ ] rest later\n- [ ] added\n");
        const box = screen.getByRole("checkbox", { name: "added" });
        expect(box).toBeDisabled();
        expect(box).not.toBeChecked();
        added.lastChild!.textContent = "renamed";
        fireEvent.input(block);
        expect(box).toHaveAccessibleName("renamed");
        expect(screen.getByLabelText("Source Markdown").textContent).toContain("- [ ] renamed\n");
        fireEvent.click(screen.getByRole("button", { name: "Done", exact: true }));
        expect(document.querySelector("[data-md-src]")).toBeNull();
    });
    it("keeps heading controls outside editable text and preserves a typed suffix", async () => {
        render(<EditablePreview />);
        startReaderSession();
        const heading = await screen.findByRole("heading", { name: /^Heading\b/ });
        fireEvent.pointerDown(heading);
        const block = await screen.findByRole("textbox", { name: "Reader text block" });
        expect(block.tagName).toBe("H1");
        expect(block.querySelector("button")).toBeNull();
        block.textContent = "Heading suffix that must survive";
        fireEvent.input(block);
        fireEvent.click(screen.getByRole("button", { name: "Done", exact: true }));
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(original.replace("# Heading", "# Heading suffix that must survive"));
        await screen.findByRole("heading", { name: /^Heading suffix that must survive\b/ });
    });
    it("switches blocks without Done and undoes across finishing", async () => {
        render(<EditablePreview />);
        startReaderSession();
        fireEvent.pointerDown(await screen.findByRole("heading", { name: /^Heading\b/ }));
        let block = await screen.findByRole("textbox", { name: "Reader text block" });
        block.textContent = "Changed heading";
        fireEvent.input(block);
        fireEvent.pointerDown(screen.getByText("Plain", { exact: false, selector: "p" }));
        block = await screen.findByRole("textbox", { name: "Reader text block" });
        expect(block.tagName).toBe("P");
        block.innerHTML = "Updated <strong>text</strong>.";
        fireEvent.input(block);
        fireEvent.click(screen.getByRole("button", { name: "Done", exact: true }));
        fireEvent.click(screen.getByRole("button", { name: "Undo", exact: true }));
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(original.replace("# Heading", "# Changed heading"));
        fireEvent.click(screen.getByRole("button", { name: "Undo", exact: true }));
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(original);
        fireEvent.click(screen.getByRole("button", { name: "Redo", exact: true }));
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(original.replace("# Heading", "# Changed heading"));
    });
    it("splits a heading with Enter without losing its text or the remainder", async () => {
        render(<EditablePreview />);
        startReaderSession();
        fireEvent.pointerDown(await screen.findByRole("heading", { name: /^Heading\b/ }));
        const heading = await screen.findByRole("textbox", { name: "Reader text block" });
        const node = heading.firstChild!;
        window.getSelection()!.setBaseAndExtent(node, node.textContent!.length, node, node.textContent!.length);
        fireEvent.keyDown(heading, { key: "Enter" });
        const paragraph = screen.getByRole("textbox", { name: "Reader text block" });
        expect(paragraph.tagName).toBe("P");
        paragraph.textContent = "A new paragraph";
        fireEvent.input(paragraph);
        fireEvent.click(screen.getByRole("button", { name: "Done", exact: true }));
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(original.replace("# Heading", "# Heading\n\nA new paragraph"));
        await waitFor(() => expect(screen.getAllByText("A new paragraph", { exact: true, selector: "p" })).toHaveLength(1));
    });

    it.each(["historyUndo", "historyRedo"])("leaves %s to the IME during composition", (inputType) => {
        render(<EditablePreview />);
        fireEvent.doubleClick(screen.getByText("Plain", { exact: false, selector: "p" }));
        const block = screen.getByRole("textbox", { name: "Reader text block" });
        block.textContent = "Updated";
        fireEvent.input(block);
        const event = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType, isComposing: true });
        fireEvent(block, event);
        expect(event.defaultPrevented).toBe(false);
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(original.replace("Plain **text**.", "Updated"));
        expect(screen.getByRole("button", { name: "Undo", exact: true })).toBeEnabled();
    });

    it("lands before a leading protected highlight when editing by keyboard", () => {
        const change = vi.fn();
        renderPreview("==First== sentence", { onContentChange: change });
        startReaderSession();
        const paragraph = screen.getByText("First").closest("p")!;
        fireEvent.focus(paragraph);
        expect(paragraph.querySelector("mark")).toHaveAttribute("contenteditable", "false");
        const selection = window.getSelection()!;
        expect(selection.focusNode).toBe(paragraph);
        expect(selection.focusOffset).toBe(0);
        fireEvent.keyDown(paragraph, { key: "Enter" });
        expect(change).toHaveBeenCalledWith("\n\n==First== sentence");
    });

    it("does not append after the shell rejected leaving an empty list item", () => {
        const change = vi.fn().mockReturnValueOnce(false);
        renderPreview("- First\n- Second\n\nAfter", { onContentChange: change });
        fireEvent.doubleClick(screen.getByText("Second"));
        const list = screen.getByRole("textbox", { name: "Reader text block" });
        const last = list.lastElementChild!;
        last.textContent = "";
        window.getSelection()!.collapse(last, 0);
        fireEvent.keyDown(list, { key: "Enter" });
        expect(change).toHaveBeenCalledTimes(1);
        expect(screen.getByText("Second")).toBeInTheDocument();
        expect(screen.queryByRole("textbox", { name: "Reader text block" })).toBeNull();
        expect(screen.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
    });

    it("rejects same-tick edits elsewhere in the note, even outside the selected block (READ-11)", () => {
        const onContentChange = vi.fn();
        let live = "Paragraph\n\nEnding";
        const { rerender } = renderPreview(live, { getLiveContent: () => live, onContentChange, docKey: "one" });
        fireEvent.doubleClick(screen.getByText("Paragraph"));
        const block = screen.getByRole("textbox", { name: "Reader text block" });
        live += " changed outside Reader";
        block.textContent = "New paragraph";
        fireEvent.input(block);
        expect(onContentChange).not.toHaveBeenCalled();
        expect(screen.getByRole("status")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
        rerender(<MarkdownPreview content="Other note" onContentChange={onContentChange} docKey="two" />);
        startReaderSession();
        expect(screen.queryByRole("status")).toBeNull();
    });
});

describe("footnote links", () => {
    it("gives every footnote ref and back-arrow an href that resolves to a real id", async () => {
        const { container } = renderPreview(
            "Some text[^1] and more[^2].\n\n[^1]: First note.\n[^2]: Second note.",
        );
        // The body renders through useTransition, so wait for the links.
        const links = await waitFor(() => {
            const ls = Array.from(container.querySelectorAll<HTMLAnchorElement>("a[href^='#']"));
            expect(ls.length).toBeGreaterThanOrEqual(4); // 2 refs + 2 back-arrows
            return ls;
        });
        for (const link of links) {
            const id = decodeURIComponent(link.getAttribute("href")!.slice(1));
            expect(
                container.querySelector(`[id="${id}"]`),
                `no element with id "${id}" for href "${link.getAttribute("href")}"`,
            ).toBeTruthy();
        }
    });
});

// Extended markdown syntaxes (SYNTAX-01, CodenameFlux review): ==highlight==,
// ^sup^/~sub~, definition lists and {#custom-id} heading ids. Exports capture
// the preview DOM, so asserting the rendered elements covers exports too.
describe("extended markdown syntax", () => {
    it("renders mark, sup, sub, definition lists and a custom heading id", async () => {
        const md = [
            "# My Title {#custom-id}",
            "",
            "Water is H~2~O and E = mc^2^, said the ==highlighted== part.",
            "",
            "Term one",
            ": The first definition",
        ].join("\n");
        const { container } = renderPreview(md);
        await waitFor(() => expect(container.querySelector("mark")).toBeTruthy());
        expect(container.querySelector("mark")!.textContent).toBe("highlighted");
        expect(container.querySelector("sub")!.textContent).toBe("2");
        expect(container.querySelector("sup")!.textContent).toBe("2");
        expect(container.querySelector("dl")).toBeTruthy();
        expect(container.querySelector("dt")!.textContent).toBe("Term one");
        expect(container.querySelector("dd")!.textContent).toContain("The first definition");
        const h1 = container.querySelector("h1")!;
        expect(h1.id).toBe("custom-id");
        // The {#custom-id} marker itself must not leak into the rendered text.
        expect(h1.textContent).not.toContain("{#custom-id}");
    });

    it("keeps GFM strikethrough (~~) working next to mark (==) and sub (~)", async () => {
        const { container } = renderPreview("==x== then ~~y~~ then ~z~");
        await waitFor(() => expect(container.querySelector("mark")).toBeTruthy());
        expect(container.querySelector("mark")!.textContent).toBe("x");
        expect(container.querySelector("del")!.textContent).toBe("y");
        expect(container.querySelector("sub")!.textContent).toBe("z");
    });

    it("still gives headings without {#id} their slug id (fallback intact)", async () => {
        const { container } = renderPreview("## Regular Heading\n\n## Regular Heading");
        const headings = await waitFor(() => {
            const hs = Array.from(container.querySelectorAll<HTMLHeadingElement>("h2"));
            expect(hs.length).toBe(2);
            return hs;
        });
        expect(headings[0].id).toBe("regular-heading");
        // Dedup suffixing must survive the custom-id change too.
        expect(headings[1].id).toBe("regular-heading-1");
    });

    it("keeps GFM task lists working alongside the new plugins", async () => {
        const { container } = renderPreview("- [ ] open item\n- [x] done item");
        await waitFor(() => {
            const boxes = container.querySelectorAll<HTMLInputElement>("input[type='checkbox']");
            expect(boxes.length).toBe(2);
            expect(boxes[1].checked).toBe(true);
        });
    });

    // The npm remark-supersub plugin split text on ANY even marker count,
    // corrupting ordinary prose. The local plugin requires Pandoc's rule:
    // non-empty content with no whitespace between the markers.
    it("leaves prose with unpaired or spaced markers untouched", async () => {
        const md = [
            "x^2 + y^2 stays literal",
            "",
            "edit ~/.config and ~/.bashrc now",
            "",
            "see [^a] and [^b] here",
        ].join("\n");
        const { container } = renderPreview(md);
        await waitFor(() => expect(container.textContent).toContain("x^2 + y^2 stays literal"));
        expect(container.querySelector("sup")).toBeFalsy();
        expect(container.querySelector("sub")).toBeFalsy();
        expect(container.textContent).toContain("edit ~/.config and ~/.bashrc now");
        expect(container.textContent).toContain("see [^a] and [^b] here");
    });

    it("rejects {#ids} that are not valid anchors and dedupes repeated custom ids", async () => {
        const md = [
            "# Bad One {#My Id}",
            "",
            "# Twin {#dup}",
            "",
            "# Other Twin {#dup}",
        ].join("\n");
        const { container } = renderPreview(md);
        const headings = await waitFor(() => {
            const hs = Array.from(container.querySelectorAll<HTMLHeadingElement>("h1"));
            expect(hs.length).toBe(3);
            return hs;
        });
        // Invalid id (space) stays literal text and falls back to the slug.
        expect(headings[0].textContent).toContain("{#My Id}");
        expect(headings[0].id).not.toBe("My Id");
        // Duplicate custom ids must not produce duplicate DOM ids.
        expect(headings[1].id).toBe("dup");
        expect(headings[2].id).toBe("dup-1");
    });

    it("renders the chemistry extension on the same KaTeX instance as the document", async () => {
        const { container } = renderPreview("Water is $\\ce{H2O}$.");
        await waitFor(() => expect(container.querySelector(".katex .katex-html")).toBeTruthy(), { timeout: 10000 });
        // KaTeX includes an invisible spacing glyph and zero-width markers
        // in textContent. Verify the subscript and the surrounding elements
        // independently so raw TeX or an ordinary baseline 2 cannot pass.
        const formula = container.querySelector(".katex-html")!;
        expect(formula.textContent).toMatch(/H.*2.*O/u);
        expect(formula.querySelector(".msupsub")?.textContent).toContain("2");
        expect(formula.textContent).not.toContain("\\ce");
        expect(container.querySelector(".katex-error")).toBeNull();
    }, 15000);

    it("does not mangle tildes inside inline math when KaTeX is active", async () => {
        // hasMath() triggers the lazy math chain; remark-math extracts $a~b$
        // into an inlineMath node at parse time, so remark-supersub must only
        // see the ~z~ outside the math span.
        const { container } = renderPreview("$a~b$ stays math but ~z~ is sub");
        await waitFor(() => expect(container.querySelector(".katex")).toBeTruthy(), { timeout: 10000 });
        const sub = container.querySelector("sub");
        expect(sub).toBeTruthy();
        expect(sub!.textContent).toBe("z");
        // The math span must not contain a <sub> injected by supersub.
        expect(container.querySelector(".katex sub")).toBeFalsy();
    }, 15000);
});

// Relative .md links used to render as href="#" with the target held only in
// the onClick closure — exports captured dead anchors. The real href must be
// in the DOM, with in-app navigation still going through the callback.
describe("relative markdown links", () => {
    it("renders the real href and navigates in-app on click", async () => {
        const onNavigateRelative = vi.fn();
        const { container } = renderPreview("[other](notes/other.md)", { onNavigateRelative });
        const link = await waitFor(() => {
            const a = container.querySelector<HTMLAnchorElement>("a[data-relative-md]");
            expect(a).toBeTruthy();
            return a!;
        });
        expect(link.getAttribute("href")).toBe("notes/other.md");

        const click = new MouseEvent("click", { bubbles: true, cancelable: true });
        link.dispatchEvent(click);
        expect(onNavigateRelative).toHaveBeenCalledWith("notes/other.md");
        // preventDefault must fire or the webview would navigate to the .md URL.
        expect(click.defaultPrevented).toBe(true);
    });

    it("retains query, encoded filename and heading for in-app navigation and export", async () => {
        const onNavigateRelative = vi.fn();
        const href = "notes/a%23b%3Fc.md?v=2#Installation%20notes";
        renderPreview(`[guide](${href})`, { onNavigateRelative });
        const link = await screen.findByRole("link", { name: "guide" });
        expect(link).toHaveAttribute("href", href);
        expect(link).toHaveAttribute("data-relative-md", "true");
        fireEvent.click(link);
        expect(onNavigateRelative).toHaveBeenCalledExactlyOnceWith(href);
    });
});

// IMG-04: a parsed markdown destination is URI-normalized before it reaches the
// `img` component, so `![图](第01章_assets/solid.png)` arrives as
// `%E7%AC%AC01%E7%AB%A0_...`. Passing that to read_image_file asked the
// filesystem for a file literally named `%E7%AC%AC01...` — every image whose
// path contains a CJK character, a space or `#` came back ENOENT and rendered
// as "Failed to load image" (a 477-image corpus: 474 refs broken, 3 missing).
// The path must be decoded before it reaches Rust, and — critically — before
// the traversal guard, or `%2e%2e%2f` walks straight through it.
describe("local images (IMG-04)", () => {
    const originalCreateObjectURL = URL.createObjectURL;

    // The component turns the returned bytes into an object URL; jsdom has no
    // createObjectURL, so without this stub every image would take the error
    // path and the happy case would be untestable.
    beforeEach(() => {
        URL.createObjectURL = (() => "blob:test") as typeof URL.createObjectURL;
    });
    afterEach(() => {
        URL.createObjectURL = originalCreateObjectURL;
    });

    function imageRequests() {
        const invokeMock = vi.mocked(invoke);
        return invokeMock.mock.calls.filter(([cmd]) => cmd === "read_image_file").map(([, args]) => args);
    }

    async function renderAndSettle(container: HTMLElement) {
        // The request is fired from an effect, so wait for the call itself.
        await waitFor(() => expect(imageRequests().length).toBeGreaterThan(0));
        await waitFor(() => expect(container.querySelector("img")).toBeTruthy());
    }

    it("asks for the DECODED path when the file name is Chinese", async () => {
        const { container } = renderPreview("![图示](第01章_化学计量_assets/solid.png)", {
            filePath: "D:\\notes\\chem\\chapter1.md",
        });
        await renderAndSettle(container);

        expect(imageRequests()).toEqual([
            {
                baseDir: "D:\\notes\\chem",
                relPath: "第01章_化学计量_assets/solid.png",
            },
        ]);
        expect(container.querySelector("img")!.getAttribute("src")).toBe("blob:test");
    });

    it("decodes escapes for spaces, `#` and `+` in the file name", async () => {
        const { container } = renderPreview(
            "![a](assets/my%20image.png)\n\n![b](assets/a%23b.png)\n\n![c](assets/1%2B1.png)",
            { filePath: "D:\\notes\\chem\\chapter1.md" },
        );
        await renderAndSettle(container);

        expect(imageRequests()).toEqual([
            { baseDir: "D:\\notes\\chem", relPath: "assets/my image.png" },
            { baseDir: "D:\\notes\\chem", relPath: "assets/a#b.png" },
            { baseDir: "D:\\notes\\chem", relPath: "assets/1+1.png" },
        ]);
    });

    it("drops raw URL suffixes only on local reads, leaving encoded filename characters and embed size", async () => {
        const { container } = renderPreview([
            "![diagram](./diagram.png?v=2#crop)",
            "![symbols](a%23b%3Fc.png#section)",
            "![[file#1.png|120x80]]",
            "![remote](https://example.com/image.png?v=2#crop)",
        ].join("\n\n"), { filePath: "/notes/chapter.md" });
        await waitFor(() => expect(container.querySelectorAll("img")).toHaveLength(4));
        expect(imageRequests()).toEqual([
            { baseDir: "/notes", relPath: "diagram.png" },
            { baseDir: "/notes", relPath: "a#b?c.png" },
            { baseDir: "/notes", relPath: "file#1.png" },
        ]);
        const images = container.querySelectorAll("img");
        expect(images[2].style.width).toBe("120px");
        expect(images[2].style.height).toBe("80px");
        expect(images[3].getAttribute("src")).toBe("https://example.com/image.png?v=2#crop");
    });

    it("still rejects a percent-encoded traversal attempt", async () => {
        const { container } = renderPreview("![pwn](%2e%2e%2f%2e%2e%2fetc%2fpasswd?v=2#photo)", {
            filePath: "D:\\notes\\chem\\chapter1.md",
        });
        await waitFor(() =>
            expect(container.textContent).toContain("Failed to load image"),
        );
        // Not one IPC call: the decoded `../../` must hit the guard, not Rust.
        expect(imageRequests()).toEqual([]);
    });

    it("leaves a literal `%` that is not valid escape syntax alone instead of throwing", async () => {
        const { container } = renderPreview("![odd](assets/100%.png)", {
            filePath: "D:\\notes\\chem\\chapter1.md",
        });
        await renderAndSettle(container);

        expect(imageRequests()).toEqual([{ baseDir: "D:\\notes\\chem", relPath: "assets/100%.png" }]);
    });

    it("still sends remote and data: images straight to the <img>, with no file read", async () => {
        const { container } = renderPreview(
            "![remote](https://example.com/a.png)\n\n![inline](data:image/png;base64,iVBORw0KGgo=)",
            { filePath: "D:\\notes\\chem\\chapter1.md" },
        );
        await waitFor(() => expect(container.querySelectorAll("img").length).toBe(2));

        expect(imageRequests()).toEqual([]);
        const srcs = Array.from(container.querySelectorAll("img")).map((i) => i.getAttribute("src"));
        expect(srcs).toEqual(["https://example.com/a.png", "data:image/png;base64,iVBORw0KGgo="]);
    });

    it("keeps escaped links and embeds literal, preserving even-run links (NAV-19)", () => {
        const { container } = renderPreview(String.raw`\[[Note]] \![[literal.png]] \\[[Active|Open]]`, {
            filePath: "/notes/test.md",
        });
        expect(container.textContent).toContain("[[Note]] ![[literal.png]]");
        expect(container.querySelectorAll("a[data-wikilink]")).toHaveLength(1);
        expect(container.querySelector("a[data-wikilink]")).toHaveTextContent("Open");
        expect(container.querySelector("img, [data-pending]")).toBeNull();
        expect(imageRequests()).toEqual([]);
    });

    it("loads ![[wikilink]] image embeds (including CJK and spaces) through sanitize without leaving a skeleton (IMG-EMBED-01)", async () => {
        const { container } = renderPreview("![[测试 图片.png]]", {
            filePath: "D:\\notes\\chem\\chapter1.md",
        });
        await renderAndSettle(container);

        expect(imageRequests()).toEqual([
            {
                baseDir: "D:\\notes\\chem",
                relPath: "测试 图片.png",
            },
        ]);
        const img = container.querySelector("img")!;
        expect(img.getAttribute("src")).toBe("blob:test");
        expect(img.hasAttribute("node")).toBe(false);
        expect(container.querySelector(".animate-pulse")).toBeNull();
    });

    it("rejects traversal and nested schemes inside ![[wikilink]] image embeds", async () => {
        const { container } = renderPreview(
            "![[../secret.png]]\n\n![[https://evil.example/track.png]]\n\n![[file:///etc/passwd]]",
            { filePath: "D:\\notes\\chem\\chapter1.md" },
        );
        await waitFor(() =>
            expect(container.querySelectorAll("span").length).toBeGreaterThanOrEqual(3),
        );
        expect(container.textContent).toContain("Failed to load image");
        expect(container.querySelector("img")).toBeNull();
        expect(imageRequests()).toEqual([]);
    });
});

// PERF-02: the preview renders block by block. Whatever the splitter does, the
// result must be the same HTML the whole-document render produces. An unused
// footnote definition renders nothing but forces the whole-document path, so
// the two renders can be compared directly.
describe("block-by-block rendering (PERF-02)", () => {
    const FIXTURE = [
        "# Title",
        "",
        "Intro with a [ref link][docs], a [[Wiki Note]] and a #tag.",
        "",
        "## Setup",
        "",
        "- plain item",
        "- [ ] open task",
        "- [x] done task",
        "  - nested",
        "",
        "- loose item after a blank line",
        "",
        "1. one",
        "",
        "2. two",
        "",
        "```js",
        "const a = 1;",
        "",
        "",
        "const b = 2;",
        "```",
        "",
        "<details>",
        "<summary>More</summary>",
        "",
        "Hidden **markdown** inside.",
        "",
        "</details>",
        "",
        "| a | b |",
        "|---|---|",
        "| 1 | 2 |",
        "",
        "> [!tip] Callout",
        "> Body text.",
        "",
        "Term",
        ": Definition",
        "",
        "<!-- a comment",
        "",
        "spanning lines -->",
        "",
        "## Setup",
        "",
        "    indented code",
        "",
        "Final paragraph.",
        "",
        "[docs]: https://example.com",
    ].join("\n");

    const normalized = async (content: string) => {
        const { container, unmount } = renderPreview(content);
        const body = await waitFor(() => {
            const el = container.querySelector(".markdown-body") as HTMLElement;
            expect(el.textContent).toContain("Final paragraph.");
            return el;
        });
        const clone = body.cloneNode(true) as HTMLElement;
        clone.querySelectorAll(".md-block,.md-whole").forEach((w) => w.replaceWith(...Array.from(w.childNodes)));
        clone.querySelectorAll("[data-source-line]").forEach((el) => { el.removeAttribute("data-source-line"); el.removeAttribute("data-source-end-line"); });
        // react-markdown separates top-level elements with newline text
        // nodes; they don't render, and block boundaries naturally drop some.
        const html = clone.innerHTML.replace(/>\n+</g, "><");
        unmount();
        return html;
    };

    it("renders exactly what the whole-document render produces", async () => {
        const blocks = await normalized(FIXTURE);
        const whole = await normalized(`${FIXTURE}\n\n[^unused]: forces the whole-document path`);
        expect(blocks).toBe(whole);
        // Sanity: the fixture really exercised the interesting parts.
        expect(blocks).toContain("<details>");
        expect(blocks).toContain('href="https://example.com"');
        expect(blocks).toContain('id="setup-1"');
    });

    it("reports absolute source lines across blocks (scroll sync, TOC, goto-line)", async () => {
        const { container } = renderPreview("para one\n\npara two\n\n\n## Heading at line 6");
        const h2 = await waitFor(() => {
            const el = container.querySelector("h2");
            expect(el).toBeTruthy();
            return el!;
        });
        expect(sourceLineOf(h2)).toBe(6);
    });

    it("maps tables and code blocks (nested in wrapper divs) to their real lines (SYNC-02)", async () => {
        const md = ["# Title", "", "intro", "", "## Later", "", "| a | b |", "|---|---|", "| 1 | 2 |", "", "```js", "x();", "```"].join("\n");
        const { container } = renderPreview(md);
        const table = await waitFor(() => {
            const el = container.querySelector("table");
            expect(el).toBeTruthy();
            return el!;
        });
        expect(sourceLineOf(table)).toBe(7);
        expect(sourceLineOf(container.querySelector("pre")!)).toBe(11);
    });

    it("toggles the right source line for a task in a later block", async () => {
        const onContentChange = vi.fn();
        const content = ["---", "title: x", "---", "# Head", "", "Intro.", "", "- [ ] first", "- [ ] second"].join("\n");
        const { container } = renderPreview(content, { onContentChange });
        const boxes = await waitFor(() => {
            const bs = container.querySelectorAll<HTMLInputElement>("input[type='checkbox']");
            expect(bs.length).toBe(2);
            return bs;
        });
        boxes[1].click();
        expect(onContentChange).toHaveBeenCalledWith(content.replace("- [ ] second", "- [x] second"));
    });

    it("renders Obsidian ![[image|WxH]] embed dimensions after rehypeSanitize", async () => {
        vi.mocked(invoke).mockImplementation(async (cmd) => {
            if (cmd === "read_image_file") return new Uint8Array([137, 80, 78, 71]);
            return null;
        });
        const origCreateObjectURL = URL.createObjectURL;
        const origRevokeObjectURL = URL.revokeObjectURL;
        URL.createObjectURL = vi.fn(() => "blob:mock-embed");
        URL.revokeObjectURL = vi.fn();
        try {
            const { container } = renderPreview("![[photo.png|300x200]]", { filePath: "C:/notes/doc.md" });
            const img = await waitFor(() => {
                const el = container.querySelector<HTMLImageElement>("img");
                expect(el).toBeTruthy();
                expect(el?.getAttribute("src")).toBe("blob:mock-embed");
                return el!;
            });
            expect(img.style.width).toBe("300px");
            expect(img.style.height).toBe("200px");
            expect(vi.mocked(invoke)).toHaveBeenCalledWith("read_image_file", {
                baseDir: "C:/notes",
                relPath: "photo.png",
            });
        } finally {
            URL.createObjectURL = origCreateObjectURL;
            URL.revokeObjectURL = origRevokeObjectURL;
        }
    });
});

describe("shared frozen processor & security equivalence (PERF-A1)", () => {
    it("strips dangerous raw HTML and javascript: URLs while preserving safe markup", async () => {
        const md = [
            '<script>window.__pwned = true</script>',
            '<iframe src="https://evil.example"></iframe>',
            '<img src="x" onerror="alert(1)" />',
            '[bad](javascript:alert(1))',
            '<svg onload="alert(1)"></svg>',
            '<details><summary>Safe</summary>\n\n==kept== and <kbd>Ctrl</kbd>\n\n</details>',
        ].join("\n\n");
        const { container } = renderPreview(md);
        await waitFor(() => expect(container.querySelector("details")).toBeTruthy());
        expect(container.querySelector("script")).toBeNull();
        expect(container.querySelector("iframe")).toBeNull();
        expect(container.querySelector("[onerror]")).toBeNull();
        expect(container.querySelector("[onload]")).toBeNull();
        const links = Array.from(container.querySelectorAll("a"));
        for (const a of links) {
            expect(a.getAttribute("href") ?? "").not.toMatch(/^\s*javascript:/i);
        }
        expect(container.querySelector("mark")?.textContent).toBe("kept");
        expect(container.querySelector("kbd")?.textContent).toBe("Ctrl");
    });

    it("highlights tagged fenced code blocks lazily, leaves untagged blocks plain, and ignores unknown languages", async () => {
        const md = [
            "```js",
            "const answer = 42;",
            "```",
            "",
            "```",
            "plain untagged code",
            "```",
            "",
            "```nonexistentlangxyz",
            "unknown lang body",
            "```",
        ].join("\n");
        const { container } = renderPreview(md);
        const codes = await waitFor(() => {
            const list = Array.from(container.querySelectorAll("pre > code"));
            expect(list).toHaveLength(3);
            return list;
        });
        expect(codes[0].className).toContain("hljs");
        expect(codes[0].className).toContain("language-js");
        expect(codes[0].querySelector(".hljs-keyword")).toBeTruthy();
        // detect: false -> untagged block stays plain without hljs spans.
        expect(codes[1].className).not.toContain("hljs");
        expect(codes[1].querySelector("span")).toBeNull();
        // Unknown language does not throw and keeps its text intact.
        expect(codes[2].textContent).toContain("unknown lang body");
    });
});

describe("stable block keys across in-place edits (PERF-A4)", () => {
    it("reconcileBlockKeys preserves keys for prefix, suffix, and in-place edited chunk", () => {
        let id = 0;
        const alloc = () => `k${++id}`;
        const initial = reconcileBlockKeys(
            null,
            [
                { key: "a:0", text: "# One", lineOffset: 0 },
                { key: "b:0", text: "Middle v1", lineOffset: 2 },
                { key: "c:0", text: "# Two", lineOffset: 4 },
            ],
            alloc,
        );
        expect(initial.map((b) => b.stableKey)).toEqual(["k1", "k2", "k3"]);

        // Editing only the middle chunk preserves all 3 keys in place.
        const edited = reconcileBlockKeys(
            initial,
            [
                { key: "a:0", text: "# One", lineOffset: 0 },
                { key: "b2:0", text: "Middle v2", lineOffset: 2 },
                { key: "c:0", text: "# Two", lineOffset: 4 },
            ],
            alloc,
        );
        expect(edited.map((b) => b.stableKey)).toEqual(["k1", "k2", "k3"]);

        // Inserting a new chunk allocates a fresh key only for the inserted one.
        const inserted = reconcileBlockKeys(
            edited,
            [
                { key: "a:0", text: "# One", lineOffset: 0 },
                { key: "b2:0", text: "Middle v2", lineOffset: 2 },
                { key: "new:0", text: "Brand new", lineOffset: 4 },
                { key: "c:0", text: "# Two", lineOffset: 6 },
            ],
            alloc,
        );
        expect(inserted.map((b) => b.stableKey)).toEqual(["k1", "k2", "k4", "k3"]);
    });

    it("reconciles an edited chunk in place without remounting its LocalImage", async () => {
        const imgMd = "![inline](data:image/png;base64,iVBORw0KGgo=)";
        const { container, rerender } = renderPreview(`Intro v1\n\n${imgMd}`, { docKey: "doc-1" });
        const imgBefore = await waitFor(() => {
            const img = container.querySelector("img");
            expect(img).toBeTruthy();
            return img!;
        });
        rerender(
            <MarkdownPreview
                content={`Intro v2 edited\n\n${imgMd}`}
                docKey="doc-1"
            />,
        );
        await screen.findByText("Intro v2 edited");
        const imgAfter = container.querySelector("img");
        expect(imgAfter).toBe(imgBefore);
    });
});

describe("lazy Reader editing resolution (PERF-A3)", () => {
    it("resolves later blocks accurately after an earlier block changes length", async () => {
        const note = "# First\n\nSecond paragraph.\n\nThird paragraph.\n";
        function Editable() {
            const [content, setContent] = useState(note);
            return (
                <>
                    <output aria-label="Source Markdown">{content}</output>
                    <MarkdownPreview
                        content={content}
                        liveContent={content}
                        onContentChange={setContent}
                        docKey="lazy-1"
                    />
                </>
            );
        }
        render(<Editable />);
        startReaderSession();
        // Edit the first paragraph (grows its byte length).
        fireEvent.pointerDown(screen.getByText("Second paragraph.", { selector: "p" }));
        let block = screen.getByRole("textbox", { name: "Reader text block" });
        block.textContent = "Second paragraph with many extra characters added.";
        fireEvent.input(block);
        // Now click the third paragraph, which was never resolved upfront.
        fireEvent.pointerDown(screen.getByText("Third paragraph.", { selector: "p" }));
        block = screen.getByRole("textbox", { name: "Reader text block" });
        block.textContent = "Third updated.";
        fireEvent.input(block);
        expect(screen.getByLabelText("Source Markdown").textContent).toBe(
            "# First\n\nSecond paragraph with many extra characters added.\n\nThird updated.\n",
        );
    });
});

describe("task boxes in every kind of list (TASK-02)", () => {
    const content = "1. [ ] numbered\n\n> - [ ] quoted\n\n> [!NOTE]\n> - [ ] in a callout\n";
    it.each([["numbered", 0], ["quoted", 1], ["in a callout", 2]])("saves a tick on a %s task", async (name, index) => {
        const onContentChange = vi.fn();
        const { container } = renderPreview(content, { onContentChange });
        await waitFor(() => expect(container.querySelectorAll("input[type='checkbox']")).toHaveLength(3));
        const box = container.querySelectorAll<HTMLInputElement>("input[type='checkbox']")[index];
        fireEvent.click(box);
        expect(onContentChange).toHaveBeenCalledWith(content.replace(`[ ] ${name}`, `[x] ${name}`));
        expect(box.checked).toBe(true);
    });

    it("uses the committed source and callback during an interrupted transition (TASK-07)", async () => {
        const committed = vi.fn();
        const pending = vi.fn();
        const waiting = new Promise<void>(() => {});
        const suspended = vi.fn();
        function Block({ next }: { next: boolean }) {
            if (next) { suspended(); throw waiting; }
            return null;
        }
        function Preview() {
            const [next, setNext] = useState(false);
            return <>
                <button onClick={() => startTransition(() => setNext(true))}>Render next</button>
                <Suspense fallback={null}>
                    <MarkdownPreview content={next ? "- [ ] Later" : "- [ ] First"} onContentChange={next ? pending : committed} />
                    <Block next={next} />
                </Suspense>
            </>;
        }
        render(<Preview />);
        await act(async () => { fireEvent.click(screen.getByText("Render next")); });
        expect(suspended).toHaveBeenCalled();
        await act(async () => { fireEvent.click(screen.getByRole("checkbox", { name: "First" })); });
        expect(committed).toHaveBeenCalledWith("- [x] First");
        expect(pending).not.toHaveBeenCalled();
    });

    it("ticks the task that was clicked after a property was added above (TASK-06)", async () => {
        const text = (extra: string) => `---\ntitle: Test\n${extra}---\n- [ ] A\n- [ ] B\n`;
        const onContentChange = vi.fn();
        const { container, rerender } = render(<MarkdownPreview content={text("")} onContentChange={onContentChange} />);
        await waitFor(() => expect(container.querySelectorAll("input[type='checkbox']")).toHaveLength(2));
        rerender(<MarkdownPreview content={text("author: Me\n")} onContentChange={onContentChange} />);
        await screen.findByDisplayValue("Me");
        fireEvent.click(container.querySelectorAll<HTMLInputElement>("input[type='checkbox']")[0]);
        expect(onContentChange).toHaveBeenCalledWith(text("author: Me\n").replace("[ ] A", "[x] A"));
    });

    it("an image without an address is not waited for (EXPORT-12)", async () => {
        const { container } = renderPreview("text ![]() end");
        await waitFor(() => expect(container.textContent).toContain("text"));
        await waitFor(() => expect(container.querySelector("[data-pending]")).toBeNull());
    });

    it("never shows a tick that was not written", async () => {
        const { container } = renderPreview("- [ ] read only");
        const box = await waitFor(() => container.querySelector<HTMLInputElement>("input[type='checkbox']")!);
        fireEvent.click(box);
        expect(box.checked).toBe(false);
    });
});

describe("very long tables (PERF-D2)", () => {
    it("come out as one complete table, still sanitized", async () => {
        const rows = Array.from({ length: 220 }, (_, i) => `| ${i} | **b${i}** | [x][ref] | <img src=x onerror=alert(1)> |`);
        const { container } = renderPreview(["intro", "", "| A | B | C | D |", "|---|---|---|---|", ...rows, "", "[ref]: https://example.com", "", "after"].join("\n"));
        await screen.findByText("after");
        expect(container.querySelectorAll("table")).toHaveLength(1);
        expect(container.querySelectorAll("tbody")).toHaveLength(1);
        const cells = Array.from(container.querySelectorAll("tbody tr"), (tr) => tr.children[0].textContent);
        expect(cells).toEqual(rows.map((_, i) => String(i)));
        expect(container.querySelectorAll('tbody a[href="https://example.com"]')).toHaveLength(220);
        expect(container.innerHTML).not.toContain("onerror");
        const table = container.querySelector("table")!;
        expect([sourceLineOf(table), table.getAttribute("data-source-end-line")]).toEqual([3, "222"]);
    }, 30_000);
});

it.each(["", "Previously visible"])("commits the live note before the first scroll handoff after Edit (frozen: %s)", (frozen) => {
    const handoff = vi.fn();
    function Pane({ visible, content }: { visible: boolean; content: string }) {
        const ref = useRef<HTMLDivElement>(null);
        // The parent measures the preview here, before a transition can land.
        useLayoutEffect(() => {
            if (visible) handoff(ref.current?.querySelector("p")?.textContent, ref.current?.hasAttribute("data-pending"));
        }, [visible, content]);
        return <MarkdownPreview docKey="same" content={content} visible={visible} markdownBodyRef={ref} />;
    }
    const { rerender } = render(<Pane visible content={frozen} />);
    // Hiding alone must invalidate memoization even when the text is unchanged.
    rerender(<Pane visible={false} content={frozen} />);
    handoff.mockClear();
    rerender(<Pane visible content={"---\ntitle: Updated\n---\n\nFresh paragraph"} />);
    expect(handoff).toHaveBeenNthCalledWith(1, "Fresh paragraph", false);
});

it.each([false, true])("remembers the prior Reader position across a hidden tab (hide Reader first: %s)", (hideFirst) => {
    function Pane({ id, visible }: { id: string; visible: boolean }) {
        return <div data-visible={visible}>
            <MarkdownPreview docKey={id} content={visible ? id : ""} visible={visible} />
        </div>;
    }
    const { container, rerender } = render(<Pane id="a" visible />);
    const main = container.querySelector<HTMLElement>("[data-preview-pane]")!;
    Object.defineProperty(main, "clientHeight", {
        get: () => main.parentElement?.dataset.visible === "true" ? 600 : 0,
    });
    main.scrollTop = 632; // The scroll event has not fired yet.
    if (hideFirst) {
        rerender(<Pane id="a" visible={false} />);
        main.scrollTop = 0;
    }
    rerender(<Pane id="b" visible={false} />);
    expect(main.clientHeight).toBe(0);
    rerender(<Pane id="a" visible />);
    expect(main.scrollTop).toBe(632);
    act(() => { window.dispatchEvent(new CustomEvent("paperling:scroll-top", { detail: { source: "tab-restore" } })); });
    expect(main.scrollTop).toBe(632);
});

it("uses the first selected source line for a backward drag and clears a whitespace-only selection", () => {
    const onReaderSelection = vi.fn();
    const { container } = renderPreview("---\ntitle: Test\n---\nAlpha beta\n\nGamma", { onReaderSelection });
    const paragraphs = container.querySelectorAll(".markdown-body p");
    const first = paragraphs[0].firstChild!, last = paragraphs[1].firstChild!;
    const selection = window.getSelection()!;
    try {
        selection.setBaseAndExtent(last, 3, first, 0);
        fireEvent(document, new Event("selectionchange"));
        expect(onReaderSelection).toHaveBeenLastCalledWith({ line: 4, text: expect.stringContaining("Alpha") });
        selection.setBaseAndExtent(first, 5, first, 6);
        fireEvent(document, new Event("selectionchange"));
        expect(onReaderSelection).toHaveBeenLastCalledWith(null);
    } finally {
        selection.removeAllRanges();
    }
});

it("does not replay a split handoff after a newer top request or tab switch", () => {
    const registerScroller = vi.fn();
    const { container, rerender } = renderPreview("One\n\nTwo", { docKey: "a", registerScroller });
    const main = container.querySelector<HTMLElement>("[data-preview-pane]")!;
    Object.defineProperty(main, "clientHeight", { value: 600 });
    main.getBoundingClientRect = () => ({ top: -120 }) as DOMRect;
    const scroller = registerScroller.mock.calls[0][0];
    act(() => scroller.scrollToLine(3));
    expect(main.scrollTop).toBe(120);
    act(() => { window.dispatchEvent(new Event("paperling:scroll-top")); });
    rerender(<MarkdownPreview content={"One\n\nTwo updated"} docKey="a" registerScroller={registerScroller} />);
    expect(main.scrollTop).toBe(0);
    act(() => scroller.scrollToLine(3));
    rerender(<MarkdownPreview content="New file" docKey="b" registerScroller={registerScroller} />);
    expect(main.scrollTop).toBe(0);
});

it("replays preview navigation after its listeners mount and ignores editor-only events", () => {
    const ready = vi.fn((event: Event) => {
        const { docSwapId } = (event as CustomEvent).detail;
        window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { pane: "preview", line: docSwapId } }));
    });
    window.addEventListener("paperling:preview-ready", ready);
    try {
        const props = { content: "# One\n\n# Two", docKey: "tab", allowReaderEditing: false };
        const { container, rerender } = render(<MarkdownPreview {...props} docSwapId={3} visible={false} />);
        const main = container.querySelector<HTMLElement>("[data-preview-pane]")!;
        main.scrollTo = vi.fn() as unknown as typeof main.scrollTo;
        expect(ready).not.toHaveBeenCalled();
        rerender(<MarkdownPreview {...props} docSwapId={3} visible />);
        expect((ready.mock.calls[0][0] as CustomEvent).detail).toEqual({ docKey: "tab", docSwapId: 3 });
        expect(main.scrollTo).toHaveBeenCalledTimes(1);
        main.scrollTop = 42;
        act(() => {
            window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { pane: "editor", line: 1 } }));
            window.dispatchEvent(new CustomEvent("paperling:scroll-top", { detail: { pane: "editor" } }));
        });
        expect(main.scrollTo).toHaveBeenCalledTimes(1);
        expect(main.scrollTop).toBe(42);
        rerender(<MarkdownPreview {...props} docSwapId={4} visible />);
        expect(main.scrollTo).toHaveBeenCalledTimes(2);
        act(() => { window.dispatchEvent(new CustomEvent("paperling:scroll-top", { detail: { pane: "preview" } })); });
        expect(main.scrollTop).toBe(0);
    } finally {
        window.removeEventListener("paperling:preview-ready", ready);
    }
});

it("jumps proportionally inside metadata and long blocks before the next heading (SYNC-03)", () => {
    const { container } = renderPreview("---\ntitle: Demo\nauthor: Name\n---\n```\nA\nB\n```\n\nEnd");
    const main = container.querySelector<HTMLElement>("[data-preview-pane]")!;
    main.scrollTo = vi.fn() as unknown as typeof main.scrollTo;
    const anchors = container.querySelectorAll<HTMLElement>(".markdown-body [data-source-line]");
    expect(anchors).toHaveLength(2);
    anchors[0].getBoundingClientRect = () => ({ top: 200 }) as DOMRect;
    anchors[1].getBoundingClientRect = () => ({ top: 500 }) as DOMRect;
    for (const [line, top] of [[1, 0], [3, 92], [5, 192], [7, 312], [10, 492]]) {
        act(() => { window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line } })); });
        expect(main.scrollTo).toHaveBeenLastCalledWith({ top, behavior: "auto" });
    }
});

it("updates the active line after a reflow without sending a synthetic scroll to the editor", () => {
    const frames: FrameRequestCallback[] = [];
    const frame = () => act(() => { for (const cb of frames.splice(0)) cb(16); });
    let resize!: () => void;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("ResizeObserver", class {
        constructor(callback: () => void) { resize = callback; }
        observe() {}
        disconnect() {}
    });
    try {
        const onLineChange = vi.fn(), onScrollFraction = vi.fn();
        const { container } = renderPreview("One\n\nTwo", { onLineChange, onScrollFraction });
        const main = container.querySelector<HTMLElement>("[data-preview-pane]")!;
        Object.defineProperties(main, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
        const [first, second] = container.querySelectorAll<HTMLElement>(".markdown-body p");
        let secondTop = 100;
        first.getBoundingClientRect = () => ({ top: -main.scrollTop }) as DOMRect;
        second.getBoundingClientRect = () => ({ top: secondTop - main.scrollTop }) as DOMRect;
        main.scrollTop = 104;
        resize();
        frame();
        expect(onLineChange).toHaveBeenLastCalledWith(3);
        secondTop = 300;
        resize();
        frame();
        expect(onLineChange).toHaveBeenLastCalledWith(1);
        expect(onScrollFraction).not.toHaveBeenCalled();
        fireEvent.scroll(main);
        resize(); // A concurrent resize must not eat the user's scroll event.
        frame();
        expect(onScrollFraction).toHaveBeenCalledExactlyOnceWith(104 / 400);
    } finally { vi.unstubAllGlobals(); }
});


describe("long notes render from the top down (PERF-D1)", { timeout: 30_000 }, () => {
    const long = Array.from({ length: 100 }, (_, i) => `## Part ${i}\n\n${"words ".repeat(250)}\n`).join("\n");
    const parts = (container: HTMLElement) => container.querySelectorAll("h2").length;

    it("maps the rendered tail only to visible lines, but an editor End reaches the real bottom", () => {
        const registerScroller = vi.fn();
        const { container } = renderPreview("---\ntitle: Test\n---\n" + long, { registerScroller });
        const main = container.querySelector<HTMLElement>("[data-preview-pane]")!;
        Object.defineProperties(main, {
            clientHeight: { value: 100 }, scrollHeight: { get: () => parts(container) * 100 },
        });
        main.scrollTop = main.scrollHeight - main.clientHeight;
        for (const el of container.querySelectorAll<HTMLElement>("[data-source-line]")) {
            el.getBoundingClientRect = () => ({ top: -main.scrollTop }) as DOMRect;
        }
        const scroller = registerScroller.mock.calls[0][0];
        expect(scroller.isPartial()).toBe(true);
        const firstHiddenLine = 4 * parts(container) + 4; // Four lines per section, plus the metadata.
        expect(scroller.getTopLine()).toBeGreaterThan(firstHiddenLine - 2);
        expect(scroller.getTopLine()).toBeLessThan(firstHiddenLine);
        act(() => scroller.setFraction(1));
        expect(parts(container)).toBe(100);
        expect(scroller.isPartial()).toBe(false);
        expect(main.scrollTop).toBe(main.scrollHeight - main.clientHeight);
    });

    it("shows the first screens at once, reports only the finished note", async () => {
        const onRendered = vi.fn();
        const { container } = renderPreview(long, { onRendered });
        expect(parts(container)).toBeGreaterThan(10);
        expect(parts(container)).toBeLessThan(50);
        expect(onRendered).not.toHaveBeenCalled();
        await waitFor(() => expect(parts(container)).toBe(100), { timeout: 25_000 });
        await waitFor(() => expect(onRendered).toHaveBeenCalledWith(long));
    });

    it("does not let a hidden empty placeholder disable progressive rendering (PERF-D3)", () => {
        const { container, rerender } = renderPreview("Short", { docKey: "a" });
        rerender(<MarkdownPreview content="" docKey="b" visible={false} />);
        rerender(<MarkdownPreview content={long} docKey="b" visible />);
        expect(parts(container)).toBeGreaterThan(10);
        expect(parts(container)).toBeLessThan(50);
    });

    it("pauses background steps when hidden but still honors an explicit export", async () => {
        vi.useFakeTimers();
        try {
            const { container, rerender } = renderPreview(long);
            const first = parts(container);
            await act(async () => { await Promise.resolve(); });
            rerender(<MarkdownPreview content={long} visible={false} />);
            await act(async () => { await vi.advanceTimersByTimeAsync(50); });
            expect(parts(container)).toBe(first);
            expect(first).toBeLessThan(50);
            act(() => { window.dispatchEvent(new Event("paperling:load-all-images")); });
            expect(parts(container)).toBe(100);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each(["paperling:preview-render-all", "beforeprint", "paperling:load-all-images", "paperling:reader-edit-start"])("%s completes it immediately", (event) => {
        const { container } = renderPreview(long, { onContentChange: () => {} });
        expect(parts(container)).toBeLessThan(50);
        act(() => { window.dispatchEvent(new CustomEvent(event)); });
        expect(parts(container)).toBe(100);
    });

    it("Ctrl+A selects the whole note, not the part shown so far", () => {
        const { container } = renderPreview(long);
        Object.defineProperty(container.querySelector<HTMLElement>("[data-preview-pane]")!, "clientHeight", { value: 600 });
        act(() => { fireEvent.keyDown(document.body, { key: "a", ctrlKey: true }); });
        expect(parts(container)).toBe(100);
    });

    it("renders down to a line someone jumps to", () => {
        const { container } = renderPreview(long);
        const main = container.querySelector<HTMLElement>("[data-preview-pane]")!;
        main.scrollTo = vi.fn() as unknown as typeof main.scrollTo;
        const line = long.split("\n").indexOf("## Part 35") + 1;
        act(() => { window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line } })); });
        expect(container.querySelector("#part-35")).not.toBeNull();
        expect(parts(container)).toBeLessThan(100);
        expect(main.scrollTo).toHaveBeenCalledTimes(1);
    });

    it("a new Ctrl+click anchor wins over a line jump still waiting for its blocks", () => {
        const { container } = renderPreview("[Earlier](#part-2)\n\n" + long);
        const main = container.querySelector<HTMLElement>("[data-preview-pane]")!;
        main.scrollTo = vi.fn() as unknown as typeof main.scrollTo;
        const target = container.querySelector<HTMLElement>("#part-2")!;
        target.scrollIntoView = vi.fn();
        const link = container.querySelector<HTMLAnchorElement>('a[href="#part-2"]')!;
        act(() => {
            window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line: 180 } }));
            fireEvent.click(link, { ctrlKey: true });
        });
        expect(target.scrollIntoView).toHaveBeenCalledOnce();
        expect(main.scrollTo).not.toHaveBeenCalled();
    });

    it("a split-view snap cancels a pending jump to a later section", () => {
        const registerScroller = vi.fn();
        const { container } = renderPreview(long, { registerScroller });
        const main = container.querySelector<HTMLElement>("[data-preview-pane]")!;
        main.scrollTo = vi.fn() as unknown as typeof main.scrollTo;
        act(() => {
            window.dispatchEvent(new CustomEvent("paperling:goto-line", { detail: { line: 180 } }));
            registerScroller.mock.calls[0][0].setFraction(0);
        });
        expect(main.scrollTo).not.toHaveBeenCalled();
    });

    it("starts over for the next note", async () => {
        const { container, rerender } = renderPreview("# Short", { docKey: "a" });
        rerender(<MarkdownPreview content={long} docKey="b" />);
        expect(parts(container)).toBeGreaterThan(10);
        expect(parts(container)).toBeLessThan(50);
        rerender(<MarkdownPreview content="# Short" docKey="a" />);
        expect(container.querySelector("h1")?.id).toBe("short");
        expect(parts(container)).toBe(0);
    });
});

describe("names and languages (A11Y-04)", () => {
    it("names each task box after its own task", async () => {
        renderPreview("- [ ] Buy **milk**\n  - [ ] Two bottles\n", { onContentChange: () => {} });
        await screen.findByRole("checkbox", { name: "Buy milk" });
        expect(screen.getByRole("checkbox", { name: "Two bottles" })).toBeTruthy();
    });

    it("follows a language switch inside blocks that did not change", async () => {
        await ensureAllLocalesLoaded();
        renderPreview("---\ntags: [a]\n---\n\n## Title\n\n```\ncode\n```\n", { onContentChange: () => {} });
        await screen.findByRole("button", { name: "Copy code" });
        act(() => { changeLocale("es"); });
        try {
            expect(screen.getByRole("button", { name: "Copiar código" })).toBeTruthy();
            expect(screen.getByRole("button", { name: 'Copiar enlace a "Title"' })).toBeTruthy();
            expect(screen.getByRole("textbox", { name: "Añadir un valor a tags" })).toBeTruthy();
        } finally {
            act(() => { changeLocale("system"); });
        }
    });
});

describe("property updates (FM-08)", () => {
    const source = "---\ntitle: Old\ntags: [a]\ncount: 3\n---\nBody";
    it.each(["s", "w"])("commits the whole edit before the window sees Ctrl+%s", (key) => {
        let live = source.replace("Body", "Body edited in Split");
        renderPreview(source, { getLiveContent: () => live, onContentChange: (note: string) => { live = note; } });
        const field = screen.getByRole("textbox", { name: "title" });
        field.focus();
        fireEvent.change(field, { target: { value: "N" } });
        fireEvent.change(field, { target: { value: "New" } });
        const snapshot = vi.fn(() => live);
        window.addEventListener("keydown", snapshot, { once: true });
        fireEvent.keyDown(field, { key, ctrlKey: true });
        expect(snapshot).toHaveReturnedWith(source.replace("Old", "New").replace("Body", "Body edited in Split"));
    });

    it("keeps refused additions and conflicting scalar drafts available for correction", () => {
        const onContentChange = vi.fn(() => false);
        renderPreview(source, { getLiveContent: () => source.replace("Old", "External"), onContentChange });
        const field = screen.getByRole("textbox", { name: "title" }) as HTMLInputElement;
        fireEvent.change(field, { target: { value: "Mine" } });
        expect(onContentChange).not.toHaveBeenCalled();
        expect(field.value).toBe("Mine");
        expect(screen.getByRole("alert").textContent).toBeTruthy();
        const tag = screen.getByRole("textbox", { name: "Add a value to tags" }) as HTMLInputElement;
        fireEvent.change(tag, { target: { value: "new" } });
        fireEvent.keyDown(tag, { key: "Enter" });
        expect(onContentChange).toHaveBeenCalledOnce();
        expect(tag.value).toBe("new");
    });

    it.each(["blur", "collapse", "Enter", "s", "w"])("commits a chip exactly once on %s", (action) => {
        let live = source.replace("Body", "edited in Split");
        const onContentChange = vi.fn((next: string) => { live = next; });
        renderPreview(source, { getLiveContent: () => live, onContentChange });
        const field = screen.getByRole("textbox", { name: "Add a value to tags" });
        field.focus();
        fireEvent.change(field, { target: { value: "  second  " } });
        if (action === "collapse") fireEvent.click(screen.getByRole("button", { name: "Properties" }));
        else if (action === "blur") fireEvent.blur(field);
        else fireEvent.keyDown(field, { key: action, ctrlKey: action !== "Enter" });
        expect(live).toBe(source.replace("[a]", "[a, second]").replace("Body", "edited in Split"));
        fireEvent.blur(field);
        expect(onContentChange).toHaveBeenCalledOnce();
        expect(field).toHaveValue("");
    });

    it("retains a conflicting tag after a Split refresh and collapse until Escape cancels it", () => {
        const onContentChange = vi.fn();
        const { rerender } = renderPreview(source, { onContentChange });
        const field = screen.getByRole("textbox", { name: "Add a value to tags" });
        field.focus();
        fireEvent.change(field, { target: { value: "mine" } });
        rerender(<MarkdownPreview content={source.replace("[a]", "[external]")} onContentChange={onContentChange} />);
        const toggle = screen.getByRole("button", { name: "Properties" });
        fireEvent.click(toggle);
        fireEvent.click(toggle);
        expect(screen.getByRole("alert")).toBeTruthy();
        expect(field).toHaveValue("mine");
        fireEvent.keyDown(field, { key: "Escape" });
        fireEvent.blur(field);
        expect(field).toHaveValue("");
        expect(screen.queryByRole("alert")).toBeNull();
        expect(onContentChange).not.toHaveBeenCalled();
    });

    it("does not present ambiguous YAML or properties under review as editable", () => {
        const { rerender } = renderPreview(source.replace("Old", "|+\n  paragraph"), { onContentChange: vi.fn() });
        expect(screen.queryByRole("textbox", { name: "title" })).toBeNull();
        rerender(<MarkdownPreview content={source} allowPropertyEditing={false} onContentChange={vi.fn()} />);
        expect(screen.queryByRole("textbox")).toBeNull();
    });

    it("keeps imprecise numbers out of the note and lets Escape clear an invalid draft", () => {
        const onContentChange = vi.fn();
        renderPreview(source, { onContentChange });
        const field = screen.getByRole("textbox", { name: "count" }) as HTMLInputElement;
        fireEvent.change(field, { target: { value: "9007199254740993" } });
        expect(screen.getByRole("alert")).toBeTruthy();
        fireEvent.keyDown(field, { key: "Escape" });
        expect(field.value).toBe("3");
        expect(onContentChange).not.toHaveBeenCalled();
    });
});

describe("Reader safeguards and accessible controls", () => {
    const back = () => {
        const event = new Event("paperling:overlay-back", { cancelable: true });
        act(() => { window.dispatchEvent(event); });
        return event.defaultPrevented;
    };

    it("accepts a queued edit at readiness and backs out one level at a time", () => {
        const start = () => window.dispatchEvent(new Event("paperling:reader-edit-start"));
        window.addEventListener("paperling:reader-ready", start, { once: true });
        renderPreview("Paragraph", { onContentChange: () => {} });
        fireEvent.pointerDown(screen.getByText("Paragraph"));
        expect(screen.getByRole("textbox", { name: "Reader text block" })).toBeTruthy();
        expect(back()).toBe(true);
        expect(screen.queryByRole("textbox", { name: "Reader text block" })).toBeNull();
        expect(screen.getByRole("button", { name: "Stop editing" })).toBeTruthy();
        expect(back()).toBe(true);
        expect(screen.queryByRole("button", { name: "Stop editing" })).toBeNull();
        expect(back()).toBe(false);
    });

    it("keeps a frozen Reader block out of exports without marking the editor busy", async () => {
        const { container } = renderPreview("Paragraph", { onContentChange: () => {} });
        const body = container.querySelector(".markdown-body")!;
        await waitFor(() => expect(body).not.toHaveAttribute("data-pending"));
        fireEvent.doubleClick(screen.getByText("Paragraph"));
        expect(screen.getByRole("textbox", { name: "Reader text block" })).toBeTruthy();
        expect(body).toHaveAttribute("data-pending");
        expect(body).toHaveAttribute("aria-busy", "false");
        expect(back()).toBe(true);
        await waitFor(() => expect(body).not.toHaveAttribute("data-pending"));
    });

    it("restores the note when a write is refused and never publishes the rejected render", () => {
        const onRendered = vi.fn();
        renderPreview("Paragraph", { onContentChange: () => false, onRendered });
        fireEvent.doubleClick(screen.getByText("Paragraph"));
        const block = screen.getByRole("textbox", { name: "Reader text block" });
        block.textContent = "refused";
        fireEvent.input(block);
        expect(screen.getByText("Paragraph")).toBeTruthy();
        expect(screen.queryByText("refused")).toBeNull();
        expect(onRendered).not.toHaveBeenCalledWith("refused");
        expect(screen.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
    });

    it("names keyboard zoom, returns focus and consumes Android Back", async () => {
        renderPreview("![Map](data:image/png;base64,iVBORw0KGgo=)");
        const image = await screen.findByRole("button", { name: "Image: Map" });
        image.focus();
        fireEvent.keyDown(image, { key: "Enter" });
        expect(screen.getByRole("dialog")).toBeTruthy();
        expect(back()).toBe(true);
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(document.activeElement).toBe(image);
    });

    it("deduplicates natural and generated suffixes and exposes keyboard actions", () => {
        const { container } = renderPreview("## A\n## A\n## A-1\n\n#work");
        expect(Array.from(container.querySelectorAll("h2"), (heading) => heading.id)).toEqual(["a", "a-1", "a-1-1"]);
        expect(container.querySelector("h2 button")?.getAttribute("tabindex")).not.toBe("-1");
        const search = vi.fn();
        window.addEventListener("paperling:search", search, { once: true });
        const tag = screen.getByRole("button", { name: "#work" });
        fireEvent.keyDown(tag, { key: " " });
        expect(search).toHaveBeenCalledOnce();
    });

    it("signals readiness only once the rendered emoji and math are present", async () => {
        const snapshots: string[] = [];
        const note = "Ship :rocket: and $x^2$";
        const { container } = renderPreview(note, {
            onRendered: () => snapshots.push(document.querySelector(".markdown-body")?.innerHTML ?? ""),
        });
        await waitFor(() => expect(snapshots.length).toBeGreaterThan(0), { timeout: 10000 });
        expect(snapshots.every((html) => html.includes("🚀") && html.includes("katex"))).toBe(true);
        expect(container.querySelector(".markdown-body")!.hasAttribute("data-pending")).toBe(false);
    }, 15000);
});
