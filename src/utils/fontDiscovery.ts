/**
 * Local font-family discovery for the custom-font inputs (SET-03).
 *
 * Two strategies, tried in order:
 *  1. Local Font Access API (`queryLocalFonts`) — exact, near-instant. Needs
 *     a user gesture + permission; unavailable on Android/WebKitGTK, and the
 *     prompt can be denied anywhere.
 *  2. Width-probe fallback — the classic measurement technique: a font family
 *     is installed when a test string rendered in `"Family", <base>` measures
 *     differently from `<base>` alone. Permission-free, works everywhere the
 *     app runs.
 *
 * Efficiency contract (owner request): NOTHING runs at app startup. The list
 * is computed lazily on the first focus/typing in a font input, cached in a
 * module promise (one probe pass per session, ~50ms), and handed to a native
 * `<datalist>` — so filtering as the user types is the browser's job, not JS.
 */

/** Common families across Windows / macOS / Linux / Android, plus fonts the
 *  bundled markdown previews realistically encounter. Probing an absent name
 *  costs one width comparison, so generosity here is cheap. */
const CANDIDATE_FAMILIES: readonly string[] = [...new Set([
    // Windows core
    "Arial", "Arial Black", "Bahnschrift", "Calibri", "Cambria", "Candara",
    "Comic Sans MS", "Consolas", "Constantia", "Corbel", "Courier New",
    "Ebrima", "Franklin Gothic Medium", "Gabriola", "Gadugi", "Georgia",
    "Impact", "Ink Free", "Javanese Text", "Leelawadee UI", "Lucida Console",
    "Lucida Sans Unicode", "Malgun Gothic", "Marlett", "Microsoft Himalaya",
    "Microsoft JhengHei", "Microsoft New Tai Lue", "Microsoft PhagsPa",
    "Microsoft Sans Serif", "Microsoft Tai Le", "Microsoft YaHei",
    "Mongolian Baiti", "MS Gothic", "MV Boli", "Myanmar Text", "Nirmala UI",
    "Palatino Linotype", "Segoe Print", "Segoe Script", "Segoe UI",
    "Segoe UI Emoji", "Segoe UI Historic", "Segoe UI Symbol", "SimSun",
    "Sylfaen", "Symbol", "Tahoma", "Times New Roman", "Trebuchet MS",
    "Verdana", "Webdings", "Wingdings", "Yu Gothic",
    // macOS core
    "American Typewriter", "Andale Mono", "Apple Chancery", "Apple Color Emoji",
    "Apple SD Gothic Neo", "Avenir", "Avenir Next", "Baskerville", "Big Caslon",
    "Chalkboard", "Chalkduster", "Charter", "Cochin", "Copperplate", "Didot",
    "Futura", "Geneva", "Gill Sans", "Helvetica", "Helvetica Neue", "Herculanum",
    "Hoefler Text", "Lucida Grande", "Luminari", "Marker Felt", "Menlo",
    "Monaco", "Noteworthy", "Optima", "Palatino", "Papyrus", "Phinster",
    "Rockwell", "San Francisco", "Savoye LET", "SignPainter", "Skia",
    "Snell Roundhand", "Trattatello", "Zapfino",
    // Linux / cross-platform classics
    "Cantarell", "DejaVu Sans", "DejaVu Sans Mono", "DejaVu Serif",
    "FreeMono", "FreeSans", "FreeSerif", "Fira Code", "Fira Sans", "Hack",
    "IBM Plex Mono", "IBM Plex Sans", "IBM Plex Serif", "JetBrains Mono",
    "Liberation Mono", "Liberation Sans", "Liberation Serif", "Noto Mono",
    "Noto Sans", "Noto Serif", "Open Sans", "Roboto", "Roboto Mono",
    "Source Code Pro", "Source Sans Pro", "Source Serif Pro", "Ubuntu",
    "Ubuntu Mono",
    // Bundled with Paperling (always available)
    "Inter", "Merriweather", "Lora", "Source Serif 4",
])];

interface WideWindow { queryLocalFonts?: () => Promise<Array<{ family: string }>> }

/** The API can show a permission PROMPT that never resolves (Chrome-family
 *  without a saved grant). A hung promise must not leave the input empty, so
 *  the call races this timeout and the probe covers the fallback. */
const API_TIMEOUT_MS = 2500;

/** Strategy 1: exact enumeration where the API exists and is permitted. */
async function viaLocalFontsApi(): Promise<string[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const fonts = (window as WideWindow).queryLocalFonts;
        if (typeof fonts !== "function") return [];
        const list = await Promise.race([
            fonts.call(window),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("font api timeout")), API_TIMEOUT_MS);
            }),
        ]);
        return [...new Set(list.map((f) => f.family))].sort((a, b) => a.localeCompare(b));
    } catch {
        // Denied / unsupported / no gesture / hung prompt — fall through to
        // probing.
        return [];
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

const TEST_STRING = "mmmwwwiiilll1iltyLI@%";
/** Base families every platform resolves. A candidate is "installed" when
 *  rendering through it changes ANY base measurement. */
const BASE_FAMILIES = ["monospace", "serif", "sans-serif"] as const;

/** Offscreen Canvas 2D text measurement — zero DOM mutation or layout reflows. */
function viaCanvasProbing(): string[] | null {
    if (typeof document === "undefined") return null;
    try {
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        if (!ctx || typeof ctx.measureText !== "function") return null;
        const measure = (family: string, base: string): number => {
            ctx.font = family ? `72px "${family}", ${base}` : `72px ${base}`;
            return ctx.measureText(TEST_STRING).width;
        };
        const baseWidths = BASE_FAMILIES.map((b) => measure("", b));
        const found: string[] = [];
        for (const family of CANDIDATE_FAMILIES) {
            for (let i = 0; i < BASE_FAMILIES.length; i++) {
                // >0.5px at 72px font size = genuinely different glyphs, not rounding.
                if (Math.abs(measure(family, BASE_FAMILIES[i]) - baseWidths[i]) > 0.5) {
                    found.push(family);
                    break;
                }
            }
        }
        return found.sort((a, b) => a.localeCompare(b));
    } catch {
        return null;
    }
}

/** Single-pass DOM fallback when Canvas 2D context is unavailable (e.g. jsdom).
 *  Appends all spans in one offscreen container so layout runs at most once. */
function viaBatchedDomProbing(): string[] {
    if (typeof document === "undefined" || !document.body) return [];
    const container = document.createElement("div");
    container.style.cssText =
        "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;font-size:72px;";
    const makeSpan = (fontFamily: string) => {
        const span = document.createElement("span");
        span.style.fontFamily = fontFamily;
        span.textContent = TEST_STRING;
        container.appendChild(span);
        return span;
    };
    const baseSpans = BASE_FAMILIES.map((b) => makeSpan(b));
    const candidateSpans = CANDIDATE_FAMILIES.map((family) => ({
        family,
        spans: BASE_FAMILIES.map((base) => makeSpan(`"${family}", ${base}`)),
    }));
    document.body.appendChild(container);
    try {
        const baseWidths = baseSpans.map((s) => s.getBoundingClientRect().width);
        const found: string[] = [];
        for (const { family, spans } of candidateSpans) {
            for (let i = 0; i < spans.length; i++) {
                if (Math.abs(spans[i].getBoundingClientRect().width - baseWidths[i]) > 0.5) {
                    found.push(family);
                    break;
                }
            }
        }
        return found.sort((a, b) => a.localeCompare(b));
    } finally {
        container.remove();
    }
}

/** Strategy 2: permission-free width probing against the candidate list. */
function viaProbing(): string[] {
    return viaCanvasProbing() ?? viaBatchedDomProbing();
}

let cache: string[] | null = null;
let inFlight: Promise<string[]> | null = null;

/** Lazily compute (once per session) the sorted list of installed families. */
export function getInstalledFontFamilies(): Promise<string[]> {
    if (cache) return Promise.resolve(cache);
    if (!inFlight) {
        inFlight = (async () => {
            const fromApi = await viaLocalFontsApi();
            cache = fromApi.length > 0 ? fromApi : viaProbing();
            return cache;
        })();
    }
    return inFlight;
}

/** Test-only: reset the memoised state. */
export function resetFontDiscoveryCache(): void {
    cache = null;
    inFlight = null;
}

/** Test-only: the candidate list the probe uses. */
export function candidateFontFamilies(): readonly string[] {
    return CANDIDATE_FAMILIES;
}
