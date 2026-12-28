/**
 * Copy the whole rendered document for pasting into Word, Gmail, Google Docs or
 * a CMS. COPY-02. Selecting everything in the Reader only copied what was
 * rendered at the time, and only in Reader mode.
 *
 * Both flavours go on the clipboard: rich apps take the HTML, plain-text fields
 * get the readable text of exactly that rendered fragment.
 */

import { t } from "../i18n";

/**
 * The alternate flavour must never expose YAML, hidden note comments, or
 * the source of a different tab. A template keeps the fragment inert: no
 * network requests, focus changes or layout of another copy of a large note.
 */
export function renderedPlainText(html: string): string {
    const template = document.createElement("template");
    template.innerHTML = html;
    const root = template.content;
    root.querySelectorAll("script, style, noscript, template, button, [hidden], [data-copy-exclude], .material-symbols-outlined").forEach((node) => node.remove());
    // KaTeX carries the same formula as MathML, a TeX annotation, and spans.
    root.querySelectorAll(".katex").forEach((node) => {
        const formula = node.querySelector('annotation[encoding="application/x-tex"]') ?? node.querySelector(".katex-html");
        if (formula) node.replaceWith(formula.textContent ?? "");
    });
    root.querySelectorAll('[aria-hidden="true"]').forEach((node) => node.remove());
    root.querySelectorAll("img").forEach((node) => node.replaceWith(node.alt));
    root.querySelectorAll('input[type="checkbox"]').forEach((node) => node.replaceWith(node.hasAttribute("checked") ? "[x] " : "[ ] "));
    root.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
    // Whitespace between cells is HTML formatting. Tabs *between* our
    // rendered cells carry information, including an empty first/last cell.
    root.querySelectorAll("table, thead, tbody, tfoot, tr").forEach((part) => {
        for (const child of Array.from(part.childNodes)) {
            if (child.nodeType === Node.TEXT_NODE && !child.textContent?.trim()) child.remove();
        }
    });
    const separators = new WeakSet<Node>();
    root.querySelectorAll("td, th").forEach((node) => {
        if (!node.nextElementSibling) return;
        const tab = document.createTextNode("\t");
        separators.add(tab);
        node.after(tab);
    });
    root.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, dt, dd, tr, pre, blockquote, hr, div, section, summary").forEach((node) => {
        if (node.parentElement?.closest("pre")) return;
        const cell = node.parentElement;
        if (cell?.matches("td, th") && cell.childElementCount === 1 &&
            Array.from(cell.childNodes).every((n) => n === node || !n.textContent?.trim())) {
            // A paragraph wrapping the whole cell isn't a second row.
            if (node.matches("p, div")) {
                for (const n of Array.from(cell.childNodes)) if (n !== node) n.remove();
                return;
            }
        }
        node.before("\n");
        node.after("\n");
    });
    // Do not collapse indentation or blank lines in fenced code.
    const chunks: string[] = [];
    let outside = "";
    const flush = (last = false) => {
        if (outside) {
            const lines = outside.split("\n");
            let value = lines.map((line, i) => {
                if (i > 0) line = line.trimStart();
                return i < lines.length - 1 ? line.trimEnd() : line;
            }).join("\n").replace(/\n+/g, "\n");
            if (chunks.length === 0) value = value.replace(/^\n+/, "");
            if (last) value = value.replace(/\n+$/, "");
            if (value) chunks.push(value);
        }
        outside = "";
    };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const text = walker.currentNode.textContent ?? "";
        if (separators.has(walker.currentNode) || walker.currentNode.parentElement?.closest("pre")) {
            flush();
            chunks.push(text);
        } else outside += text;
    }
    flush(true);
    return chunks.join("");
}

export async function writeRichClipboard(html: string, text: string): Promise<void> {
    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        try {
            await navigator.clipboard.write([
                new ClipboardItem({
                    "text/html": new Blob([html], { type: "text/html" }),
                    "text/plain": new Blob([text], { type: "text/plain" }),
                }),
            ]);
            return;
        } catch {
            // Some webviews refuse rich writes: fall through to the copy event.
        }
    }
    let written = false;
    const onCopy = (event: ClipboardEvent) => {
        // The focused editor may also own a copy handler. Do not let it
        // substitute its selection for the requested document. COPY-03.
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.clipboardData) return;
        try {
            event.clipboardData.setData("text/html", html);
            event.clipboardData.setData("text/plain", text);
            written = true;
        } catch { /* checked by the caller below */ }
    };
    document.addEventListener("copy", onCopy, true);
    try {
        if (!document.execCommand?.("copy") || !written) throw new Error(t("exportMenu.copyUnavailable"));
    } finally {
        document.removeEventListener("copy", onCopy, true);
    }
}
