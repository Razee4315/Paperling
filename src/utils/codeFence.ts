/**
 * Walks a note line by line and tells which lines belong to a fenced code block
 * (the ``` lines included). A fence ends only at the same character, at least as
 * long as it began: a ```mermaid sample inside a ```` block used to end that
 * block, and its `%% comment` then hid the rest of the note. FENCE-01.
 */
export function createFenceTracker(): (line: string) => boolean {
    let open: { char: string; length: number } | null = null;
    return (line) => {
        const marker = /^\s*(`{3,}|~{3,})(.*)\r?$/.exec(line);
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
