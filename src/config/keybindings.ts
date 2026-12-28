import { IS_MOBILE } from "../utils/platform";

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
    /** The shortcut key. Letters/digits are matched case-insensitively (so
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

// SHC-17. These old registry IDs are also used by the reader to decide
// when to commit an inline edit. Keep the IDs, but make them true aliases
// of the two visible shortcuts in Settings, including when disabled.
const tabOwner: Partial<Record<BindingId, "nextTab" | "prevTab">> = {
    nextTabPage: "nextTab", nextTabAlt: "nextTab",
    prevTabPage: "prevTab", prevTabAlt: "prevTab",
};
const tabAliases = Object.keys(tabOwner) as BindingId[];

function unavailable(id: BindingId): boolean {
    return (IS_MOBILE && id === "toggleSplit") ||
        (isMac && (id === "prevTabAlt" || id === "nextTabAlt"));
}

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
const isSymbolKey = (key: string) => key.length === 1 && key !== " " && !isAsciiAlphaNum(key.charCodeAt(0));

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
            if (!Object.prototype.hasOwnProperty.call(BINDINGS, id)) continue;
            if (b === false) out[id as BindingId] = false;
            else if (b && typeof b === "object" && typeof (b as Binding).key === "string" && (b as Binding).key) {
                const candidate = b as Binding;
                if ([candidate.mod, candidate.ctrl, candidate.alt, candidate.shift].some((v) => v !== undefined && typeof v !== "boolean")) continue;
                if (candidate.key.length > 32 || /[\u0000-\u001f]/.test(candidate.key)) continue;
                if (candidate.key.length > 1 && /[\s-]/.test(candidate.key)) continue;
                if (!candidate.mod && !candidate.ctrl && !candidate.alt && !/^F(?:[1-9]|1[0-2])$/.test(candidate.key)) continue;
                if (!isReservedCombo(candidate)) out[id as BindingId] = candidate;
            }
        }
        return out;
    } catch {
        return {};
    }
}

/** The effective binding: the user's override, else the default (null when disabled/unbound). */
export function getBinding(id: BindingId): Binding | null {
    const owner = tabOwner[id];
    if (unavailable(id) || (owner && effectiveOverrides[owner] !== undefined)) return null;
    const over = effectiveOverrides[id];
    if (over === false) return null;
    return over ?? BINDINGS[id];
}

// SHC-21. A legacy alias can have its own saved customization. Surface
// Reset on its visible command without suppressing the other tab keys.
function hasTabOverride(id: BindingId): boolean {
    return (id === "nextTab" || id === "prevTab") &&
        tabAliases.some((alias) => tabOwner[alias] === id && effectiveOverrides[alias] !== undefined);
}

export function isOverridden(id: BindingId): boolean {
    return effectiveOverrides[id] !== undefined || hasTabOverride(id);
}

export function isDisabled(id: BindingId): boolean {
    return getBinding(id) === null;
}

function persistOverrides() {
    // A different command may just have released a previously taken alias.
    normalizeOverrides();
    try {
        localStorage.setItem(OVERRIDES_KEY, JSON.stringify(overrides));
    } catch {
        /* storage unavailable: the override still applies for this session */
    }
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("paperling:keybindings-changed"));
}

/** Recording the primary default also restores its secondary shortcuts. */
export function setBindingOverride(id: BindingId, binding: Binding | null): void {
    if (binding && isReservedCombo(binding)) return;
    const next = { ...overrides };
    if (binding && !isDefaultBinding(id, binding)) next[id] = binding;
    else {
        if (defaultConflict(id)) return;
        delete next[id];
        for (const alias of tabAliases) {
            if (tabOwner[alias] === id) delete next[alias];
        }
    }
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
    normalizeOverrides();
}

// SHC-14. The recorder emits mod for Ctrl on Windows/Linux. Several
// built-ins deliberately use literal ctrl, the same key on those systems.
const ctrlDown = (b: Binding) => !!b.ctrl || (!isMac && !!b.mod);
const sameCombo = (a: Binding, b: Binding) =>
    a.key.toLowerCase() === b.key.toLowerCase() &&
    (!isMac || !!a.mod === !!b.mod) &&
    ctrlDown(a) === ctrlDown(b) &&
    !!a.alt === !!b.alt &&
    (isSymbolKey(a.key) || !!a.shift === !!b.shift);

export function isDefaultBinding(id: BindingId, binding: Binding): boolean {
    const primary = BINDINGS[id];
    return !!primary && sameCombo(primary, binding);
}

/** Commands outside the configurable registry still own their shortcuts. */
export function isReservedCombo(binding: Binding): boolean {
    const key = binding.key.toLowerCase();
    if (sameCombo(binding, { key: "j", alt: true })) return true;
    if (sameCombo(binding, { key, mod: true }) && /^[1-9acjvxyz]$/.test(key)) return true;
    if (sameCombo(binding, { key, mod: true, shift: true }) && /^[kvz]$/.test(key)) return true;
    if (isMac && sameCombo(binding, { key: "Tab", mod: true })) return true;
    return !isMac && sameCombo(binding, { key: "F4", alt: true });
}

let overrides = loadOverrides();
// SHC-22. A restored default can be unavailable until another command
// releases it. Keep these temporary restrictions out of saved preferences.
let effectiveOverrides = overrides;

/** Another command already using this combo (effective bindings + active aliases), if any. */
export function findConflict(id: BindingId, binding: Binding): BindingId | null {
    for (const other of Object.keys(BINDINGS) as BindingId[]) {
        if (other === id || tabOwner[other] === id || unavailable(other)) continue;
        const otherBinding = getBinding(other);
        if (otherBinding && sameCombo(otherBinding, binding)) return other;
        if (!isOverridden(other) && (ALIASES[other] ?? []).some((alias) => sameCombo(alias, binding))) {
            return other;
        }
    }
    return null;
}

/** A reset also restores aliases such as F1. Warn if one was reassigned. */
export function defaultConflict(id: BindingId): { binding: Binding; conflict: BindingId } | null {
    const defaults: Array<Binding | null> = [BINDINGS[id], ...(ALIASES[id] ?? [])];
    // Restoring the owner clears old per-alias overrides. Check the
    // actual defaults that will become active, including disabled keys.
    for (const alias of tabAliases) {
        if (tabOwner[alias] === id && !unavailable(alias)) defaults.push(BINDINGS[alias]);
    }
    for (const binding of defaults) {
        if (!binding) continue;
        const conflict = findConflict(id, binding);
        if (conflict) return { binding, conflict };
    }
    return null;
}

// Compare against the complete map, independent of storage key order.
// Older recorders saved even the primary default. Keep it if deleting it
// would reclaim another command's shortcut or revive a hidden custom key.
// Reading settings never rewrites storage.
function normalizeOverrides() {
    effectiveOverrides = overrides;
    // A redundant child entry must not hide a redundant parent entry.
    for (const alias of tabAliases) {
        const binding = overrides[alias];
        if (binding && isDefaultBinding(alias, binding)) delete overrides[alias];
    }
    for (const id of Object.keys(overrides) as BindingId[]) {
        const binding = overrides[id];
        if (binding && isDefaultBinding(id, binding) && !hasTabOverride(id) && !defaultConflict(id)) {
            delete overrides[id];
        }
    }

    // Rejecting a reserved or malformed shortcut can revive its primary
    // and aliases underneath a valid assignment. Preserve that assignment,
    // even when the restored command had no surviving entry in storage.
    if (!Object.keys(overrides).length) return;
    effectiveOverrides = { ...overrides };
    const ids = Object.keys(BINDINGS) as BindingId[];
    // SHC-23. Visible assignments outrank legacy tab keys that become
    // active again. Resolve aliases that disable the opposite direction
    // first, so its inactive keys cannot claim an unrelated shortcut.
    // Registry order breaks a reciprocal claim independently of storage.
    const visible = ids.filter((id) => !tabOwner[id]);
    const linked = tabAliases.filter((id) => {
        const binding = overrides[id];
        const other = tabOwner[id] === "nextTab" ? "prevTab" : "nextTab";
        return binding && isDefaultBinding(other, binding);
    });
    for (const source of [...visible, ...linked, ...tabAliases.filter((id) => !linked.includes(id))]) {
        const assigned = getBinding(source);
        if (!assigned || isDefaultBinding(source, assigned)) continue;
        for (const id of ids) {
            if (source === id || tabOwner[source] === id) continue;
            const primary = getBinding(id);
            if (!primary || (!tabOwner[id] && !isDefaultBinding(id, primary))) continue;
            if (sameCombo(primary, assigned)) effectiveOverrides[id] = false;
            else if (ALIASES[id]?.some((alias) => sameCombo(alias, assigned))) effectiveOverrides[id] = primary;
        }
    }
}
normalizeOverrides();

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "OS", "AltGraph", "CapsLock", "Dead", "Process", "Unidentified"]);

/** SHC-18. Resolve one key for matching, recording and the tab/AI shortcuts.
 * Dvorak's comma on KeyW is Settings, and German Shift+0 is "=". Falling
 * back to a physical letter or number as well can trigger a second action. */
export function shortcutKey(e: KeyboardEvent): string | null {
    const key = e.key;
    if (!key || MODIFIER_KEYS.has(key) || e.isComposing || e.keyCode === 229 ||
        e.getModifierState?.("AltGraph") || (!isMac && e.metaKey)) return null;

    // Option is a text modifier on the Mac. Let the focused field receive
    // its character, including shifted symbols and non-Latin input.
    if (isMac && e.altKey && !e.ctrlKey && !e.metaKey && /^.$/u.test(key) && isTextTarget(e.target)) return null;
    if (/^[a-z0-9]$/i.test(key)) return key.toLowerCase();

    // A modifier + a non-Latin character still has a usable physical
    // shortcut (e.g. Ctrl+ы on KeyS). Never treat named keys as letters.
    if (/^[^\x00-\x7f]$/u.test(key) && (e.ctrlKey || e.metaKey || e.altKey)) {
        const letter = /^Key([A-Z])$/.exec(e.code);
        if (letter) return letter[1].toLowerCase();
        const digit = /^Digit(\d)$/.exec(e.code);
        if (digit) return digit[1];
    }

    // On AZERTY the unshifted number row produces symbols like "&".
    // Preserve tab selection unless a logical shortcut owns the symbol.
    if (isPlainModCombo(e) && isSymbolKey(key) && /^Digit\d$/.test(e.code)) {
        const combo = { key, mod: true };
        const assigned = (Object.keys(BINDINGS) as BindingId[]).some((id) => {
            const current = getBinding(id);
            return current && (sameCombo(current, combo) ||
                (!isOverridden(id) && ALIASES[id]?.some((alias) => sameCombo(alias, combo))));
        });
        if (!assigned) return e.code.slice(-1);
    }
    return key;
}

export function isTextTarget(target: EventTarget | null): boolean {
    return typeof HTMLElement !== "undefined" && target instanceof HTMLElement && (
        target.isContentEditable ||
        !!target.closest('input, textarea, select, .cm-editor, .cm-content, [contenteditable]:not([contenteditable="false"])')
    );
}

/** Record the same logical keys used for matching. SHC-15. */
export function bindingFromEvent(e: KeyboardEvent): Binding | null {
    const key = shortcutKey(e);
    if (!key) return null;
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

    return shortcutKey(e)?.toLowerCase() === b.key.toLowerCase();
}

// ── Display ────────────────────────────────────────────────────────────────

/** The label for the primary modifier on this platform. */
export const modLabel = isMac ? "⌘" : "Ctrl";

const KEY_LABELS: Record<string, string> = {
    " ": "Space",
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
    " ": "Space",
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
