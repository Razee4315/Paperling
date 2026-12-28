/**
 * Smart-paste rules — examined in order. The first one that returns a
 * non-null EditorResult wins; otherwise default paste behavior runs.
 */

import type { EditorResult, EditorState } from "./editorActions";
import { HTTP_URL_RE as PASTE_URL_RE, markdownLink } from "./editorLinks";
import { insertTableBlock, tableCells, tableHeaderWidth } from "./tableModel";
import { renderedPlainText } from "./richClipboard";
import { createFenceTracker } from "./codeFence";

export { PASTE_URL_RE };

/** If user pastes a URL on a non-empty selection, wrap it as `[selection](url)`. */
export function pasteUrlOnSelection(state: EditorState, pasted: string): EditorResult | null {
    if (state.selStart === state.selEnd || pasted.includes("\t")) return null;
    const trimmed = pasted.trim();
    if (!PASTE_URL_RE.test(trimmed)) return null;
    const selected = state.text.slice(state.selStart, state.selEnd);
    const inserted = markdownLink(selected, trimmed);
    return {
        text: state.text.slice(0, state.selStart) + inserted + state.text.slice(state.selEnd),
        selStart: state.selStart + inserted.length,
        selEnd: state.selStart + inserted.length,
    };
}

/** Paste plain URL on empty selection → autolink `<url>`. */
export function pasteUrlAutolink(state: EditorState, pasted: string): EditorResult | null {
    if (state.selStart !== state.selEnd || pasted.includes("\t")) return null;
    const trimmed = pasted.trim();
    if (!PASTE_URL_RE.test(trimmed)) return null;
    const inserted = `<${trimmed}>`;
    return {
        text: state.text.slice(0, state.selStart) + inserted + state.text.slice(state.selEnd),
        selStart: state.selStart + inserted.length,
        selEnd: state.selStart + inserted.length,
    };
}

// Spreadsheet quoting lets tabs and newlines appear inside one cell.
// Even rows that look rectangular can therefore be a single multiline
// field. Decline those grids rather than silently moving their contents.
function quotedAcrossBoundary(cell: string): boolean {
    if (!cell.trimStart().startsWith('"')) return false;
    let quoted = false;
    for (const char of cell) if (char === '"') quoted = !quoted;
    return quoted;
}

const MAX_GRID_INPUT = 2 * 1024 * 1024;

/** TSV (or 2+ tab-separated rows) → GFM markdown table. */
export function pasteTsvAsTable(state: EditorState, pasted: string): EditorResult | null {
    // Preserve meaningful empty lines and decline very large grids before
    // splitting them into cells. A spread into Math.max could throw on paste.
    if (pasted.length > MAX_GRID_INPUT || !pasted.includes("\t")) return null;
    const rows = pasted.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
    if (rows.length < 2 || rows.length > 100_000 || rows.some((r) => !r)) return null;
    const cols = rows[0].split("\t").length;
    if (rows.length * cols > 500_000) return null;
    const cells = rows.map((r) => r.split("\t"));
    if (cols < 2) return null;
    // Leading-tab code indentation puts an empty cell in column 0 of every line.
    if (cells.every((r) => r[0] === "")) return null;
    // A spreadsheet puts the same number of tabs in every row. Code doesn't: a
    // function with an indented body came out as a broken table. PASTE-06.
    if (cells.some((r) => r.length !== cols || r.some(quotedAcrossBoundary))) return null;

    // A tab in every row can also be part of a Markdown table or example.
    // Keep the original text when the clipboard is already structured.
    const fenced = createFenceTracker();
    if (rows.some((row, i) => fenced(row) || (i > 0 && tableHeaderWidth(rows[i - 1], row) > 0))) return null;

    const headers = cells[0];
    const body = cells.slice(1);
    const sep = headers.map(() => "---");
    const lines = [
        `| ${headers.map(escapeCell).join(" | ")} |`,
        `| ${sep.join(" | ")} |`,
        ...body.map((r) => `| ${r.map(escapeCell).join(" | ")} |`),
    ];
    return insertTableBlock(state, lines.join("\n"));
}

const escapeCell = (s: string) => s.replace(/[\\|]/g, "\\$&");

// PASTE-09. A copied Reader selection includes tabs for its cells, even
// with prose on either side. "plain" delegates to CodeMirror without
// trimming the original clipboard data. Ordinary sheets keep using TSV.
export function tabbedPasteSource(html: string, text: string): "plain" | "tsv" | HTMLElement[] {
    // Beyond the parsing budget we cannot prove this is just one
    // spreadsheet. Leave the original clipboard text intact.
    if (html.length > MAX_GRID_INPUT || text.length > MAX_GRID_INPUT || /<pre(?:\s|>)/i.test(html)) return "plain";
    if (!/<table(?:\s|>)/i.test(html)) {
        return /<code(?:\s|>)|white-space\s*:\s*pre\b/i.test(html) ? "plain" : "tsv";
    }
    const template = document.createElement("template");
    template.innerHTML = html;
    const root = template.content;
    const tables = Array.from(root.querySelectorAll("table"));
    if (!tables.length || root.querySelector(
        'table table, table[role="presentation"], table[role="none"], ' +
        'table [colspan]:not([colspan="1"]), table [rowspan]:not([rowspan="1"])',
    )) return "plain";
    const blocks = Array.from(root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,p,table"))
        .filter((node) => node.tagName === "TABLE" || (!node.closest("table") && node.textContent?.trim()));
    if (blocks.length > 512) return "plain";
    const singleGrid = tables.length === 1 && blocks.length === 1;
    let cells = 0, separators = 0;
    for (const table of tables) {
        const rows = Array.from(table.rows);
        const width = rows[0]?.cells.length ?? 0;
        if (width < 2 || rows.length < 2 || rows.some((row) => row.cells.length !== width)) return "plain";
        if (singleGrid) {
            // Spreadsheet HTML often supplies role="grid", rich cell text
            // or inline <code>. The TSV carries the original cell values.
            // A span, div or bare text alongside it may have been folded
            // into a TSV header. Inspect what remains in the inert fragment.
            table.remove();
            root.querySelectorAll("title, script, style, template, noscript").forEach((node) => node.remove());
            return root.textContent?.trim() || root.querySelector("code, img, input, svg, math, textarea, hr") ? "plain" : "tsv";
        }
        cells += rows.length * width;
        separators += rows.length * (width - 1);
        if (cells > 10_000 || (table.tHead && table.tHead.rows.length !== 1) ||
            rows.some((row, i) => Array.from(row.cells).some((cell) => cell.tagName !== (i ? "TD" : "TH")))) return "plain";
    }
    if (root.querySelector(
        'table[role="grid"], caption, tfoot, script, style, template, noscript, [hidden], [aria-hidden="true"], ' +
        '[data-copy-exclude], .material-symbols-outlined, img, input, svg, math, ' +
        'button, textarea, iframe, object, ul, ol, blockquote, table br',
    )) return "plain";

    // Turndown escapes prose backslashes but keeps code literal. An
    // existing backslash before a code pipe has ambiguous GFM escaping.
    if (Array.from(root.querySelectorAll("table code")).some((node) => node.textContent?.includes("\\|"))) return "plain";

    // Clipboard producers vary in the number of line breaks between
    // blocks. Inside a table even one extra blank row is significant.
    if (text.length - text.replace(/\t/g, "").length !== separators) return "plain";
    const normalize = (value: string) => value.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
    const source = normalize(text);
    let offset = 0;
    for (const node of blocks) {
        while (source[offset] === "\n") offset++;
        const expected = normalize(renderedPlainText(node.outerHTML));
        if (!expected || !source.startsWith(expected, offset)) return "plain";
        offset += expected.length;
        if (offset < source.length && source[offset] !== "\n") return "plain";
    }
    return /^\n*$/.test(source.slice(offset)) ? blocks : "plain";
}

function markdownTable(table: HTMLTableElement, service: import("turndown")): string | null {
    const lines: string[] = [];
    for (const row of Array.from(table.rows)) {
        const cells = Array.from(row.cells);
        const values: string[] = [];
        for (const cell of cells) {
            const value = service.turndown(cell).trim();
            if (/[\t\r\n]/.test(value) || (!value && cell.textContent?.trim())) return null;
            // Turndown already escaped literal backslashes in prose. Protect
            // only the table delimiter and verify the resulting cell count.
            values.push(value.replace(/\|/g, "\\|"));
        }
        const line = "| " + values.join(" | ") + " |";
        if (tableCells(line).length !== cells.length) return null;
        lines.push(line);
        if (lines.length === 1) {
            const delimiters = cells.map((cell) => {
                const align = (cell.getAttribute("align") || cell.style.textAlign || "").toLowerCase();
                return align === "center" ? ":---:" : align === "left" ? ":---" : align === "right" ? "---:" : "---";
            });
            lines.push("| " + delimiters.join(" | ") + " |");
        }
    }
    return lines.join("\n");
}

/**
 * HTML → markdown via turndown. Loaded lazily so the bundle stays small for
 * users who never paste rich content.
 */
let turndownPromise: Promise<{ turndownService: import("turndown") }> | null = null;
const loadTurndown = () => {
    if (turndownPromise) return turndownPromise;
    turndownPromise = import("turndown").then((mod) => {
        const TurndownService = mod.default;
        const ts = new TurndownService({
            headingStyle: "atx",
            codeBlockStyle: "fenced",
            bulletListMarker: "-",
            emDelimiter: "*",
        });
        // Spreadsheet tables use the TSV path above. Turndown needs an
        // explicit rule for GFM strikethrough.
        ts.addRule("strikethrough", {
            filter: ["del", "s"] as Array<keyof HTMLElementTagNameMap>,
            replacement: (content: string) => `~~${content}~~`,
        });
        return { turndownService: ts };
    }).catch((err) => {
        // A transient chunk-load failure must not disable rich paste until restart.
        turndownPromise = null;
        throw err;
    });
    return turndownPromise;
};

export async function htmlToMarkdown(html: string | readonly HTMLElement[]): Promise<string> {
    const { turndownService } = await loadTurndown();
    if (typeof html === "string") return turndownService.turndown(html);
    const blocks: string[] = [];
    for (const block of html) {
        const rendered = block.tagName === "TABLE"
            ? markdownTable(block as HTMLTableElement, turndownService)
            : turndownService.turndown(block.outerHTML).trim();
        // A multiline cell or failed block vetoes the entire conversion.
        if (!rendered) return "";
        blocks.push(rendered);
    }
    return blocks.join("\n\n");
}
