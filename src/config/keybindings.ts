/**
 * Central, platform-aware keybinding config — the single source of truth for
 * every app shortcut. The window handler (useGlobalShortcuts), the cheatsheet,
 * and the editor's CodeMirror keymap all derive from this so they can never
 * drift (they used to: the cheatsheet showed ⌘S while the handler listened for
 * Ctrl+S, and it even advertised an impossible ⌘Tab).
 *
 * The key idea is the **primary modifier** (`mod`): Cmd (⌘) on macOS, Ctrl
 * elsewhere. A few bindings deliberately opt out of that — tab cycling stays a
 * literal Ctrl on every platform because ⌘Tab is the macOS app-switcher.
 */

export const isMac =
    typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
export const isWindows =
    typeof navigator !== "undefined" && /Win/.test(navigator.platform);

export interface Binding {
    /** The physical key. Letters/digits are matched case-insensitively (so
     *  CapsLock, which reports an uppercase `key`, doesn't dead-zone them).
     *  Examples: "s", "f", "\\", ",", "/", "?", "F11", "Tab", "ArrowLeft", "1". */
    key: string;
    /** Primary modifier — Cmd on macOS, Ctrl on Windows/Linux. */
    mod?: boolean;
    /** LITERAL Ctrl on every platform (used for tab cycling). */
    ctrl?: boolean;
    alt?: boolean;
    shift?: boolean;
}

/**
 * Every registered binding. Tab jump-by-number (⌘1..9) and the dual AI shortcut
 * (Alt+J / ⌘J) are handled inline in the window handler rather than as single
 * static entries, but their display is derived from helpers below.
 */
export const BINDINGS = {
    // File / tabs
    openFile: { key: "o", mod: true },
    newFile: { key: "n", mod: true },
    closeTab: { key: "w", mod: true },
    save: { key: "s", mod: true },
    saveAs: { key: "s", mod: true, shift: true },
    reopenClosedTab: { key: "t", mod: true, shift: true },
    navBack: { key: "ArrowLeft", mod: true, alt: true },
    navForward: { key: "ArrowRight", mod: true, alt: true },

    // View
    toggleMode: { key: "e", mod: true },
    toggleSplit: { key: "\\", mod: true },
    zenMode: { key: "F9" },
    toggleFileExplorer: { key: "e", mod: true, shift: true },
    toggleTOC: { key: "o", mod: true, shift: true },
    searchInFolder: { key: "f", mod: true, shift: true },
    palette: { key: "p", mod: true },
    gotoLine: { key: "g", mod: true },
    settings: { key: ",", mod: true },
    // F11 everywhere but macOS, which keeps F11 for Show Desktop and uses
    // ⌃⌘F for fullscreen in every app. FULLSCREEN-02 (#262).
    fullscreen: isMac ? { key: "f", mod: true, ctrl: true } : { key: "F11" },
    zoomIn: { key: "=", mod: true },
    zoomOut: { key: "-", mod: true },
    zoomReset: { key: "0", mod: true },
    toggleWordWrap: { key: "z", alt: true },
    cheatsheet: { key: "?" },

    // Tab cycling — literal Ctrl on ALL platforms (⌘Tab is the OS app-switcher).
    nextTab: { key: "Tab", ctrl: true },
    prevTab: { key: "Tab", ctrl: true, shift: true },
    nextTabPage: { key: "PageDown", ctrl: true },
    prevTabPage: { key: "PageUp", ctrl: true },
    prevTabAlt: { key: "ArrowLeft", alt: true },
    nextTabAlt: { key: "ArrowRight", alt: true },

    // Editor (CodeMirror owns these via toCmKey; find/replace also drive the bar)
    bold: { key: "b", mod: true },
    italic: { key: "i", mod: true },
    strikethrough: { key: "x", mod: true, shift: true },
    inlineCode: isMac ? { key: "`", ctrl: true } : { key: "`", mod: true },
    link: { key: "k", mod: true },
    blockquote: { key: "/", mod: true },
    find: { key: "f", mod: true },
    replace: isMac ? { key: "f", mod: true, alt: true } : { key: "h", mod: true },
    selectNextOccurrence: { key: "d", mod: true },
    toggleTask: { key: "Enter", mod: true },
    // Unbound by default; the Windows/Linux Ctrl+Right/Left Shift chord lives
    // behind its own toggle, and users can bind any combo here (BIDI-04 / #293).
    toggleTextDirection: null as Binding | null,
} satisfies Record<string, Binding | null>;

export type BindingId = keyof typeof BINDINGS;

/**
 * Secondary combos that fire the same action as their primary binding, for
 * muscle memory carried in from other apps (#147). Ctrl+F4 is the long-standing
 * Windows "close document" combo, and F1 is VS Code's command-palette alias
 * alongside Ctrl+P.
 *
 * These are matched but NOT displayed: the cheatsheet and menus stay on the
 * primary so they don't turn into a list of synonyms. Alt+F4 (close window) is
 * unaffected — it never reaches this config, the Tauri close-requested handler
 * owns it.
 */
export const ALIASES: Partial<Record<BindingId, Binding[]>> = {
    closeTab: [{ key: "F4", mod: true }],
    palette: [{ key: "F1" }],
    // Ctrl with the "+" on the same key (Shift+=) or on the numpad.
    zoomIn: [{ key: "+", mod: true }],
};

/** Is the primary modifier (Cmd on Mac, Ctrl elsewhere) the one pressed here? */
export function isModPressed(e: KeyboardEvent): boolean {
    return isMac ? e.metaKey : e.ctrlKey;
}

/** Primary modifier down, with no other modifier — used for the ⌘1..9 loop. */
export function isPlainModCombo(e: KeyboardEvent): boolean {
    const secondary = isMac ? e.ctrlKey : e.metaKey;
    return isModPressed(e) && !secondary && !e.altKey && !e.shiftKey;
}

// Single-char symbol keys (?, ,, \, /) carry their shift state inside `e.key`,
// so we must NOT additionally require shiftKey to be a particular value for them.
const isAsciiAlphaNum = (c: number) =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSymbolKey = (key: string) => key.length === 1 && !isAsciiAlphaNum(key.charCodeAt(0));

// ── User overrides (SHC-10) ──────────────────────────────────────────────────
//
// Settings → Shortcuts lets the user rebind any command. Overrides are a small
// persisted map layered over BINDINGS; everything (window handler, editor
// keymap, cheatsheet, menus, palette hints) reads through getBinding(), so a
// rebind shows up everywhere at once. Changes broadcast
// `paperling:keybindings-changed` so the editor can rebuild its keymap live.

const OVERRIDES_KEY = "paperling:keybindings";

/** `false` explicitly disables a command's shortcut (SHC-12 / #293). */
type BindingOverride = Binding | false;

function loadOverrides(): Partial<Record<BindingId, BindingOverride>> {
    try {
        const raw = typeof localStorage !== "undefined" ? localStorage.getItem(OVERRIDES_KEY) : null;
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const out: Partial<Record<BindingId, BindingOverride>> = {};
        for (const [id, b] of Object.entries(parsed)) {
            if (!(id in BINDINGS)) continue;
            if (b === false) out[id as BindingId] = false;
            else if (b && typeof b === "object" && typeof (b as Binding).key === "string" && (b as Binding).key) {
                out[id as BindingId] = b as Binding;
            }
        }
        return out;
    } catch {
        return {};
    }
}

let overrides: Partial<Record<BindingId, BindingOverride>> = loadOverrides();

/** The effective binding: the user's override, else the default (null when disabled/unbound). */
export function getBinding(id: BindingId): Binding | null {
    const over = overrides[id];
    if (over === false) return null;
    return over ?? BINDINGS[id];
}

export function isOverridden(id: BindingId): boolean {
    return overrides[id] !== undefined;
}

export function isDisabled(id: BindingId): boolean {
    return getBinding(id) === null;
}

function persistOverrides() {
    try {
        localStorage.setItem(OVERRIDES_KEY, JSON.stringify(overrides));
    } catch {
        /* storage unavailable: the override still applies for this session */
    }
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("paperling:keybindings-changed"));
}

/** Rebind a command; null restores its default. */
export function setBindingOverride(id: BindingId, binding: Binding | null): void {
    const next = { ...overrides };
    if (binding) next[id] = binding;
    else delete next[id];
    overrides = next;
    persistOverrides();
}

/** Disable a command's shortcut so no key press triggers it (SHC-12). */
export function disableBinding(id: BindingId): void {
    const next = { ...overrides };
    if (BINDINGS[id] === null) delete next[id];
    else next[id] = false;
    overrides = next;
    persistOverrides();
}

export function resetAllBindings(): void {
    overrides = {};
    persistOverrides();
}

/** Test-only: re-read overrides from storage. */
export function __reloadBindingOverrides(): void {
    overrides = loadOverrides();
}

const sameCombo = (a: Binding, b: Binding) =>
    a.key.toLowerCase() === b.key.toLowerCase() &&
    !!a.mod === !!b.mod &&
    !!a.ctrl === !!b.ctrl &&
    !!a.alt === !!b.alt &&
    !!a.shift === !!b.shift;

/** Another command already using this combo (effective bindings + active aliases), if any. */
export function findConflict(id: BindingId, binding: Binding): BindingId | null {
    for (const other of Object.keys(BINDINGS) as BindingId[]) {
        if (other === id) continue;
        const otherBinding = getBinding(other);
        if (otherBinding && sameCombo(otherBinding, binding)) return other;
        if (!isOverridden(other) && (ALIASES[other] ?? []).some((alias) => sameCombo(alias, binding))) {
            return other;
        }
    }
    return null;
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "OS", "AltGraph", "CapsLock"]);

/**
 * The binding a key press describes, for the shortcut recorder. Letters and
 * digits come from `code` so ⌥-combos on macOS (which produce "å", "∑"…) and
 * Shift (uppercase) still record the physical key. Returns null while only
 * modifiers are held, and for combos a text editor can't give up (plain keys
 * without a modifier, other than F1–F12).
 */
export function bindingFromEvent(e: KeyboardEvent): Binding | null {
    if (MODIFIER_KEYS.has(e.key)) return null;
    let key = e.key;
    const letter = /^Key([A-Z])$/.exec(e.code);
    const digit = /^Digit(\d)$/.exec(e.code);
    if (letter) key = letter[1].toLowerCase();
    else if (digit) key = digit[1];
    const isFn = /^F([1-9]|1[0-2])$/.test(key);
    const mod = isModPressed(e);
    const ctrl = isMac && e.ctrlKey;
    if (!mod && !ctrl && !e.altKey && !isFn) return null;
    const b: Binding = { key };
    if (mod) b.mod = true;
    if (ctrl) b.ctrl = true;
    if (e.altKey) b.alt = true;
    // Symbol keys carry shift inside `key` ("?" vs "/"), matching matchesOne.
    if (e.shiftKey && !isSymbolKey(key)) b.shift = true;
    return b;
}

/** Does a keyboard event match the given binding, resolving `mod` per platform? */
export function matchesBinding(e: KeyboardEvent, id: BindingId): boolean {
    const binding = getBinding(id);
    if (!binding) return false;
    if (matchesOne(e, binding)) return true;
    // Aliases are extra muscle-memory combos for the DEFAULT binding; once the
    // user rebinds or disables a command, only their choice triggers it.
    if (isOverridden(id)) return false;
    return (ALIASES[id] ?? []).some((alias) => matchesOne(e, alias));
}

/** Match a single combo. `matchesBinding` layers the aliases on top of this. */
function matchesOne(e: KeyboardEvent, b: Binding): boolean {
    // Check modifiers FIRST so plain typing keydowns reject against Ctrl/Cmd/Alt
    // bindings in a single boolean check before any regex or lowercase work.
    const secondaryDown = isMac ? e.ctrlKey : e.metaKey;
    if (b.mod) {
        if (!isModPressed(e)) return false;
        // On macOS a binding can ask for a literal Ctrl on top of ⌘ (⌃⌘F, and
        // anything the recorder captures with both held): then both must be
        // down. It used to be rejected outright, so such a combo could be
        // recorded and displayed but never fired. Everywhere else `mod` IS
        // Ctrl, and the secondary (the OS key) must stay up. SHC-11.
        if (secondaryDown !== (isMac && !!b.ctrl)) return false;
    } else if (b.ctrl) {
        if (!e.ctrlKey || e.metaKey) return false;
    } else {
        if (e.ctrlKey || e.metaKey) return false;
    }

    if (e.altKey !== !!b.alt) return false;

    // Shift: enforce exactly, except for symbol keys where shift is implicit.
    if (!isSymbolKey(b.key) && e.shiftKey !== !!b.shift) return false;

    if (e.key.toLowerCase() === b.key.toLowerCase()) return true;

    const isLetter = b.key.length === 1 && ((b.key >= "a" && b.key <= "z") || (b.key >= "A" && b.key <= "Z"));
    const isDigit = b.key.length === 1 && b.key >= "0" && b.key <= "9";
    const expectedCode = isLetter
        ? `Key${b.key.toUpperCase()}`
        : isDigit
            ? `Digit${b.key}`
            : null;
    if (expectedCode === null || e.code !== expectedCode) return false;

    // ⌥ on macOS turns a letter into a symbol (⌥Z reports "Ω"), so an Alt combo
    // there matches on the physical key instead.
    if (isMac && !!b.alt && isLetter) return true;

    // Non-Latin / IME layouts report non-ASCII `e.key` ("ы", "س", "Process") for
    // modified shortcuts; match physical `e.code` without breaking logical Latin
    // layouts like Dvorak/Colemak where `e.key` is another ASCII letter/digit. SHC-13.
    return !!(b.mod || b.ctrl || b.alt) && !/^[a-z0-9]$/i.test(e.key);
}

// ── Display ────────────────────────────────────────────────────────────────

/** The label for the primary modifier on this platform. */
export const modLabel = isMac ? "⌘" : "Ctrl";

const KEY_LABELS: Record<string, string> = {
    "\\": "\\",
    ",": ",",
    "/": "/",
    "?": "?",
    ArrowLeft: "←",
    ArrowRight: "→",
    PageUp: "PgUp",
    PageDown: "PgDn",
    Tab: "Tab",
    F11: "F11",
};

function keyLabel(key: string): string {
    if (KEY_LABELS[key]) return KEY_LABELS[key];
    return key.length === 1 ? key.toUpperCase() : key;
}

/** Render a binding for display: "⌘⇧S" on Mac, "Ctrl+Shift+S" on Win/Linux. */
export function formatBinding(b: Binding): string {
    if (isMac) {
        // macOS convention orders modifiers ⌃⌥⇧⌘, then the key.
        let out = "";
        if (b.ctrl) out += "⌃";
        if (b.alt) out += "⌥";
        if (b.shift) out += "⇧";
        if (b.mod) out += "⌘";
        return out + keyLabel(b.key);
    }
    const parts: string[] = [];
    if (b.mod || b.ctrl) parts.push("Ctrl");
    if (b.alt) parts.push("Alt");
    if (b.shift) parts.push("Shift");
    parts.push(keyLabel(b.key));
    return parts.join("+");
}

/** Display string for a registered binding, e.g. formatShortcut("saveAs"). Empty when disabled. */
export function formatShortcut(id: BindingId): string {
    const b = getBinding(id);
    return b ? formatBinding(b) : "";
}

/** Display strings for a binding's secondary combos, if it has any (#147). */
export function formatAliases(id: BindingId): string[] {
    return isOverridden(id) ? [] : (ALIASES[id] ?? []).map(formatBinding);
}

/** Prefix an arbitrary label with the primary modifier: mod("1–8") → "⌘1–8". */
export function withMod(label: string): string {
    return isMac ? `${modLabel}${label}` : `${modLabel}+${label}`;
}

/** The AI-assist shortcut label. Alt+J on Windows (Ctrl+J is reserved by
 *  WebView2 there); ⌘J on Mac, Ctrl+J on Linux. */
export const aiShortcutLabel = isWindows ? "Alt+J" : withMod("J");

// ── CodeMirror ───────────────────────────────────────────────────────────────

const CM_KEY: Record<string, string> = {
    "\\": "\\",
    "/": "/",
};

/**
 * CodeMirror keymap string for a `mod`-based binding, e.g. toCmKey("find") →
 * "Mod-f". CodeMirror's own `Mod` already resolves to Cmd on macOS, matching
 * our `mod`. Only meaningful for editor bindings (bold/italic/link/blockquote/
 * find/replace), which are all mod-based and shift-free.
 */
export function toCmKey(id: BindingId): string {
    const b = getBinding(id);
    if (!b) return "";
    const parts: string[] = [];
    if (b.mod) parts.push("Mod");
    if (b.ctrl) parts.push("Ctrl");
    if (b.alt) parts.push("Alt");
    if (b.shift) parts.push("Shift");
    parts.push(CM_KEY[b.key] ?? b.key);
    return parts.join("-");
}
