/**
 * Lightweight YAML-frontmatter parser.
 *
 * Handles the subset of YAML that's actually used in markdown frontmatter:
 *   - scalar values (strings, numbers, booleans)
 *   - inline arrays: tags: [a, b, c]
 *   - block arrays: tags:\n  - a\n  - b
 *
 * Anything more exotic is preserved as a raw string so we don't lose data.
 */

export type FrontmatterValue = string | number | boolean | string[];

export interface FrontmatterResult {
    /** Body markdown with the frontmatter block stripped. */
    body: string;
    /** Parsed key-value map. Empty object if no frontmatter present. */
    data: Record<string, FrontmatterValue>;
    /** Keys whose YAML structure is nested/multiline and read-only in the card. */
    complexKeys?: string[];
    /** True if the source started with a valid `---\n...\n---\n` block. */
    hasFrontmatter: boolean;
}

const FM_REGEX = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)/;
// Upper bound on how far to scan for a closing frontmatter fence so a large
// document beginning with a horizontal rule `---` never scans megabytes.
const MAX_FRONTMATTER_SCAN = 65_536;

function matchFrontmatter(source: string): RegExpMatchArray | null {
    if (!source.startsWith("---")) return null;
    const c3 = source.charCodeAt(3);
    if (c3 !== 10 && !(c3 === 13 && source.charCodeAt(4) === 10)) return null;
    const truncated = source.length > MAX_FRONTMATTER_SCAN;
    const head = truncated ? source.slice(0, MAX_FRONTMATTER_SCAN) : source;
    const match = head.match(FM_REGEX);
    if (!match || (truncated && match[0].length === head.length && !match[0].endsWith("\n"))) {
        return null;
    }
    return match;
}

// FM-07. Only expose fields that survive a round trip through this small
// editor. Unsupported syntax stays visible in the card and editable in Source.
const KEY = /^([A-Za-z0-9_.-]+)[ \t]*:(.*)$/;
const TYPED = /^(?:null|~|yes|no|on|off|true|false|[-+]?\.?(?:inf|nan)|[-+]?(?:\d|\.\d)[\d_.eE:+-]*|0[xob][a-f\d_]+|\d{4}-\d\d?-\d\d?(?:[tT ]|$).*)$/i;

function simpleScalar(raw: string, inArray = false): string | number | boolean | undefined {
    const text = raw.trim();
    if (text.startsWith('"')) {
        try {
            const decoded: unknown = JSON.parse(text);
            if (typeof decoded === "string" && !/[\r\n]/.test(decoded)) return decoded;
        } catch { /* YAML-specific escapes require the source editor. */ }
        return undefined;
    }
    if (text.startsWith("'")) {
        return /^'(?:[^']|'')*'$/.test(text) ? text.slice(1, -1).replace(/''/g, "'") : undefined;
    }
    if (!inArray) {
        if (text === "true" || text === "false") return text === "true";
        if (/^-?\d+(?:\.\d+)?$/.test(text)) {
            const value = Number(text);
            if (String(value) === text && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
        }
    }
    if (!text || TYPED.test(text) || /^(?:[-?:](?:\s|$)|[!&*|>%@`,#{}\[\]])|(?:\s#|:(?:\s|$))/.test(text)) return undefined;
    if (inArray && /[{}\[\]]/.test(text)) return undefined;
    return text;
}

function parseInlineArray(raw: string): string[] | undefined {
    if (!raw.endsWith("]")) return undefined;
    const inner = raw.slice(1, -1);
    if (!inner.trim()) return [];
    const items: string[] = [];
    let start = 0;
    let quote = "";
    for (let i = 0; i <= inner.length; i++) {
        const ch = inner[i];
        if (quote) {
            if (ch === "\\" && quote === '"') i++;
            else if (ch === "'" && quote === "'" && inner[i + 1] === "'") i++;
            else if (ch === quote) quote = "";
        } else if (i === start && (ch === " " || ch === "\t")) {
            start++;
        } else if (i === start && (ch === '"' || ch === "'")) {
            // FM-08. Apostrophes in plain names like O'Brien don't start
            // quoted items. Consuming the next comma would merge two tags.
            quote = ch;
        } else if (ch === "," || i === inner.length) {
            const value = simpleScalar(inner.slice(start, i), true);
            if (typeof value !== "string") return undefined;
            items.push(value);
            start = i + 1;
        }
    }
    return start === inner.length + 1 ? items : undefined;
}

function looksLikeYamlFrontmatter(yaml: string): boolean {
    let sawKey = false;
    for (const line of yaml.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (/^[A-Za-z0-9_.-]+\s*:/.test(line)) { sawKey = true; continue; }
        if (/^\s+/.test(line) || trimmed.startsWith("- ")) continue;
        return false;
    }
    return sawKey;
}

export function parseFrontmatter(source: string): FrontmatterResult {
    const match = matchFrontmatter(source);
    if (!match || !looksLikeYamlFrontmatter(match[1])) {
        return { body: source, data: {}, hasFrontmatter: false };
    }

    const yaml = match[1];
    const body = source.slice(match[0].length);
    const data: Record<string, FrontmatterValue> = Object.create(null);
    const complexKeys = new Set<string>();
    const lines = yaml.split(/\r?\n/);
    for (let i = 0; i < lines.length;) {
        const field = KEY.exec(lines[i++]);
        if (!field) continue;
        const [, key, raw] = field;
        const value = raw.trim();
        if (Object.prototype.hasOwnProperty.call(data, key) || (raw && !/^[ \t]/.test(raw))) complexKeys.add(key);

        // Account for every continuation, even after a blank line or comment.
        // An indentless sequence is legal here, but "-name:" is a new key.
        const items: string[] = [];
        const continuation: string[] = [];
        let indent: number | undefined;
        let comment = false;
        while (i < lines.length && !KEY.test(lines[i])) {
            const next = lines[i++];
            if (!next.trim()) continue;
            if (next.trimStart().startsWith("#")) { comment = true; continue; }
            continuation.push(next.trim());
            const item = /^( *)- +(.+)$/.exec(next);
            const text = item && simpleScalar(item[2], true);
            if (value || comment || !item || typeof text !== "string" || (indent !== undefined && indent !== item[1].length)) {
                complexKeys.add(key);
                continue;
            }
            indent = item[1].length;
            items.push(text);
        }
        const parsed = continuation.length > 0
            ? (!complexKeys.has(key) && items.length ? items : undefined)
            : value.startsWith("[") ? parseInlineArray(value) : simpleScalar(value);
        if (parsed === undefined) complexKeys.add(key);
        data[key] = parsed ?? [value, ...continuation].filter(Boolean).join(" ");
    }

    return { body, data, complexKeys: [...complexKeys], hasFrontmatter: true };
}

const formatScalar = (v: string | number | boolean, inArray = false): string => {
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") return Number.isFinite(v) ? String(v) : "0";
    if (simpleScalar(v, inArray) !== v || /[:#&*!|>'"\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v) || (inArray && v.includes(","))) {
        // JSON escapes C0 controls. Escape the remaining controls and line
        // separators too so a chip edit can't introduce invalid YAML.
        return JSON.stringify(v).replace(/[\u007f-\u009f\u2028\u2029]/g,
            (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
    }
    return v;
};

const formatValue = (v: FrontmatterValue): string => {
    if (Array.isArray(v)) {
        return `[${v.map((s) => formatScalar(s, true)).join(", ")}]`;
    }
    return formatScalar(v);
};

/**
 * Lossless update of a single frontmatter key inside `source`, preserving all
 * comments, formatting, nested maps, and multiline values elsewhere in the YAML
 * block. Falls back to appending cleanly or serializing if absent.
 */
export function updateFrontmatterKey(source: string, key: string, value: FrontmatterValue): string {
    const match = matchFrontmatter(source);
    if (!match) return serializeFrontmatter({ [key]: value }, source);
    const parsed = parseFrontmatter(source);
    if (!parsed.hasFrontmatter || parsed.complexKeys?.includes(key)) return source;
    const yaml = match[1];
    const start = source.indexOf("\n") + 1;
    const replacement = `${key}: ${formatValue(value)}`;
    // Splice only the known field. Never normalise unrelated line endings,
    // strip an indented comment or consume a neighbouring mapping.
    const lines = yaml.split("\n");
    let offset = start;
    for (let i = 0; i < lines.length; i++) {
        const row = lines[i].replace(/\r$/, "");
        if (KEY.exec(row)?.[1] === key) {
            let end = offset + row.length;
            let next = offset + lines[i].length + 1;
            for (let j = i + 1; j < lines.length; j++) {
                const line = lines[j].replace(/\r$/, "");
                if (/^ *- +/.test(line)) end = next + line.length;
                else if (line.trim()) break;
                next += lines[j].length + 1;
            }
            return source.slice(0, offset) + replacement + source.slice(end);
        }
        offset += lines[i].length + 1;
    }
    const end = start + yaml.length;
    return source.slice(0, end) + source.slice(3, start) + replacement + source.slice(end);
}

/** Serialize a parsed frontmatter map back into a `---` block + the body. */
export function serializeFrontmatter(data: Record<string, FrontmatterValue>, body: string): string {
    const lines = Object.entries(data).map(([k, v]) => `${k}: ${formatValue(v)}`);
    if (lines.length === 0) return body;
    return `---\n${lines.join("\n")}\n---\n${body.startsWith("\n") ? "" : "\n"}${body}`;
}
