/**
 * Walks a note line by line and tells which lines belong to a fenced code block
 * (the ``` lines included). A fence ends only at the same character, at least as
 * long as it began: a ```mermaid sample inside a ```` block used to end that
 * block, and its `%% comment` then hid the rest of the note. FENCE-01.
 */
export function createFenceTracker(): (line: string) => boolean {
    let open: { char: string; length: number } | null = null;
    return (line) => {
        const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
        if (open) {
            if (marker && marker[1][0] === open.char && marker[1].length >= open.length && !marker[2].trim()) open = null;
            return true;
        }
        // ```code``` on one line is inline code: no backticks in an info string.
        if (!marker || (marker[1][0] === "`" && marker[2].includes("`"))) return false;
        open = { char: marker[1][0], length: marker[1].length };
        return true;
    };
}

/** The line-based preview passes run before remark. Skip complete display
 * equations, including blank lines and lone "=" signs, but let Markdown
 * resume normally after an unmatched TeX opener (#353). */
export function displayMathEnd(lines: readonly string[], start: number): number {
    const line = lines[start].trim();
    if (/^\${2,}[^$]*$/.test(line)) {
        for (let i = start + 1; i < lines.length; i++) {
            if (lines[i].includes("$$")) return i;
        }
        // An unclosed dollar fence extends to the end, like remark-math.
        return lines.length - 1;
    }
    if (!line.startsWith("\\[")) return -1;
    for (let i = start; i < lines.length; i++) {
        const rest = i === start ? line.slice(2) : lines[i];
        if (/^\s*(?:`{3,}|~{3,})/.test(rest)) return -1;
        for (const match of rest.matchAll(/\\[\\[\]]/g)) {
            if (match[0] === "\\[") return -1;
            if (match[0] === "\\]") return rest.slice(match.index + 2).trim() ? -1 : i;
        }
    }
    return -1;
}
