/**
 * Walks a note line by line and tells which lines belong to a fenced code block
 * (the ``` lines included). A fence ends only at the same character, at least as
 * long as it began: a ```mermaid sample inside a ```` block used to end that
 * block, and its `%% comment` then hid the rest of the note. FENCE-01.
 */
export function createFenceTracker(): (line: string) => boolean {
    let open: { char: string; length: number } | null = null;
    let htmlComment = false;
    return (line) => {
        // TOC-07. A fence *inside* an HTML comment does not start a code
        // example. Do not consume standalone HTML comments here: two of
        // them are the markers used when updating a generated contents list.
        if (!open && (htmlComment || /^ {0,3}<!--/.test(line))) {
            const inside = htmlComment;
            const end = line.indexOf("-->");
            htmlComment = end < 0;
            // Keep trailing text eligible for inline %% comment removal.
            return htmlComment || (inside && !line.slice(end + 3).trim());
        }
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
