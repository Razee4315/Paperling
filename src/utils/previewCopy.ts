import { renderedPlainText } from "./richClipboard";

/**
 * Clipboard content for a selection in the preview, without the UI chrome
 * that lives inside the rendered document.
 *
 * Icons are Material Symbols ligatures: the heading permalink button holds the
 * literal text "link", the code block's copy button "content_copy". A plain
 * browser copy takes that text along, so copying a heading pasted as
 * "Headlinelink". COPY-01.
 *
 * The selection is cloned, controls are stripped, and the fragment is wrapped
 * in shallow clones of its ancestors up to (not including) `root`, so a
 * selection inside one heading or list still pastes as a heading or list
 * rather than bare text or orphan <li>s.
 */
const CHROME_SELECTOR = "button, .material-symbols-outlined, [data-copy-exclude]";

export function selectionFragment(range: Range, root: Element): HTMLElement {
    const fragment = range.cloneContents();

    let content: Node = fragment;
    const start = range.commonAncestorContainer;
    let ancestor: Node | null = start.nodeType === Node.ELEMENT_NODE ? start : start.parentNode;
    while (ancestor && ancestor !== root && root.contains(ancestor)) {
        const el = ancestor as HTMLElement;
        if (!el.classList?.contains("md-block") && !el.classList?.contains("md-whole")) {
            const shell = ancestor.cloneNode(false);
            shell.appendChild(content);
            content = shell;
        }
        ancestor = ancestor.parentNode;
    }
    const container = document.createElement("div");
    container.appendChild(content);
    // A selection in the middle of an element brings the attributes of
    // its ancestors too. Remove editing metadata after wrapping, including
    // the original note/diagram source behind the selected visible text.
    container.querySelectorAll(CHROME_SELECTOR).forEach((el) => el.remove());
    // COPY-04. The localized title also contains the private note name. Keep just
    // the selected label and its formatting, even inside a partial link.
    container.querySelectorAll("a[data-wikilink], a[href^='wikilink:']").forEach((a) => {
        a.replaceWith(...a.childNodes);
    });
    container.querySelectorAll("[data-md-src], [data-mermaid-source], [contenteditable], [data-wikilink], [data-reader-block], [data-placeholder], [role=button]").forEach((el) => {
        for (const name of ["data-md-src", "data-mermaid-source", "data-reader-block", "data-placeholder",
            "data-wikilink", "contenteditable", "role", "tabindex", "aria-multiline", "aria-label", "aria-haspopup", "spellcheck"]) {
            el.removeAttribute(name);
        }
    });
    return container;
}

/** Use the same inert conversion as whole-note copy. No duplicate live images. */
export function fragmentText(container: HTMLElement): string {
    return renderedPlainText(container.innerHTML);
}

/**
 * Copy handler body: writes the cleaned selection as HTML and plain text.
 * Returns false (leave the browser's default copy) when the selection is
 * empty or reaches outside `root`.
 */
export function writeCleanSelection(selection: Selection | null, root: Element, data: DataTransfer): boolean {
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
    const range = selection.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return false;
    const container = selectionFragment(range, root);
    const html = container.innerHTML;
    const text = fragmentText(container);
    data.setData("text/html", html);
    data.setData("text/plain", text);
    return true;
}
