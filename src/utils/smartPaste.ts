/**
 * Smart-paste rules — examined in order. The first one that returns a
 * non-null EditorResult wins; otherwise default paste behavior runs.
 */

import type { EditorResult, EditorState } from "./editorActions";
import { HTTP_URL_RE as PASTE_URL_RE, markdownLink } from "./editorLinks";
import { insertTableBlock, tableHeaderWidth } from "./tableModel";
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

/** TSV (or 2+ tab-separated rows) → GFM markdown table. */
export function pasteTsvAsTable(state: EditorState, pasted: string): EditorResult | null {
    // Preserve meaningful empty lines and decline very large grids before
    // splitting them into cells. A spread into Math.max could throw on paste.
    if (!pasted.includes("\t") || pasted.length > 2 * 1024 * 1024) return null;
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

export async function htmlToMarkdown(html: string): Promise<string> {
    const { turndownService } = await loadTurndown();
    return turndownService.turndown(html);
}
