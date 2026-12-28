import { useCallback, useEffect, useRef, useState } from "react";
import {
    bindingFromEvent,
    defaultConflict,
    isReservedCombo,
    disableBinding,
    findConflict,
    formatBinding,
    formatShortcut,
    isDefaultBinding,
    isDisabled,
    isMac,
    isOverridden,
    resetAllBindings,
    setBindingOverride,
    type BindingId,
} from "../config/keybindings";
import { getDirectionChordEnabled, setDirectionChordEnabled } from "../utils/persistence";
import { IS_MOBILE } from "../utils/platform";
import { t, tEn, useI18n, type TKey } from "../i18n";

/**
 * Settings → Shortcuts (SHC-10): rebind any app command. Click a shortcut to
 * record a new combo; Escape cancels. A combo already used elsewhere is
 * refused with the name of the command that owns it — silently stealing a
 * binding would leave the other command unreachable.
 *
 * Every visible string comes from the `shortcuts` dictionary (I18N-01): a row's
 * name is `shortcuts.item.<binding id>`, the group heading is
 * `shortcuts.group.*`, and the "?" cheatsheet reads the SAME entries, so an
 * action can never be named one thing here and another there.
 */

/** Groups are keyed by dictionary entry, not by a baked-in English string. */
const GROUPS: Array<{ titleKey: TKey; ids: BindingId[] }> = [
    {
        titleKey: "shortcuts.group.fileTabs",
        ids: ["newFile", "openFile", "save", "saveAs", "closeTab", "reopenClosedTab", "nextTab", "prevTab"],
    },
    {
        titleKey: "shortcuts.group.viewNav",
        ids: [
            "palette", "gotoLine", "toggleMode", "toggleSplit", "zenMode", "fullscreen",
            "zoomIn", "zoomOut", "zoomReset",
            "toggleFileExplorer", "toggleTOC", "searchInFolder", "settings",
        ],
    },
    {
        titleKey: "shortcuts.group.editing",
        ids: [
            "bold", "italic", "strikethrough", "inlineCode",
            "link", "blockquote", "find", "replace",
            "selectNextOccurrence", "toggleTask", "toggleWordWrap",
            "toggleTextDirection",
            "navBack", "navForward",
        ],
    },
];

/** The dictionary key for a command's short name — the binding id. */
const itemKey = (id: BindingId): TKey =>
    `shortcuts.item.${id}` as Extract<TKey, `shortcuts.item.${string}`>;

function shortcutFilter(filter: string) {
    // The settings search matches the translated label AND the English one, so a
    // command stays findable in either language.
    const q = filter.trim().toLowerCase();
    const disabledMatches = t("shortcuts.disabled").toLowerCase().includes(q) ||
        tEn("shortcuts.disabled").toLowerCase().includes(q);
    const matches = (id: BindingId) =>
        !(IS_MOBILE && id === "toggleSplit") && (!q ||
            t(itemKey(id)).toLowerCase().includes(q) ||
            tEn(itemKey(id)).toLowerCase().includes(q) ||
            formatShortcut(id).toLowerCase().includes(q) ||
            (disabledMatches && isDisabled(id)));
    const chordKeywords = `${t("shortcuts.directionChordLabel")} ${tEn("shortcuts.directionChordLabel")} ${t("shortcuts.directionChordDesc")} rtl ltr ctrl+shift`.toLowerCase();
    const showChordToggle = !isMac && !IS_MOBILE && (!q || chordKeywords.includes(q));
    return { matches, showChordToggle };
}

/** Keep Settings search and the rows it reveals in lockstep. */
export function shortcutMatches(query: string): boolean {
    const { matches, showChordToggle } = shortcutFilter(query);
    return showChordToggle || GROUPS.some((group) => group.ids.some(matches));
}

/** A recorded-combo failure, kept as data so it re-renders in the new language
 *  if the user switches mid-recording instead of staying frozen in the old one. */
type RecordingError =
    | { id: BindingId; kind: "needModifier" }
    | { id: BindingId; kind: "reserved" }
    | { id: BindingId; kind: "conflict"; binding: string; conflict: BindingId };

export function ShortcutSettings({ filter, onMatchLost }: { filter: string; onMatchLost?: () => void }) {
    const { t } = useI18n();
    const recordButtons = useRef<Partial<Record<BindingId, HTMLButtonElement | null>>>({});
    const [changed, setChanged] = useState<{ id: BindingId; all: boolean } | null>(null);
    const [recording, setRecording] = useState<BindingId | null>(null);
    const [error, setError] = useState<RecordingError | null>(null);
    const [directionChord, setDirectionChordLocal] = useState(getDirectionChordEnabled);
    // Re-render after any change (overrides live in the config module).
    const [, setVersion] = useState(0);

    useEffect(() => {
        const bump = () => setVersion((v) => v + 1);
        const onChord = (e: Event) => setDirectionChordLocal(!!(e as CustomEvent).detail?.enabled);
        window.addEventListener("paperling:keybindings-changed", bump);
        window.addEventListener("paperling:direction-chord-toggle", onChord);
        return () => {
            window.removeEventListener("paperling:keybindings-changed", bump);
            window.removeEventListener("paperling:direction-chord-toggle", onChord);
        };
    }, []);

    // SHC-16: Disable and Reset can both remove their own button. Move to
    // the permanent control and announce the new value. A search for the
    // old combo must not then remove that row from under the user.
    const afterChange = useCallback((id: BindingId, all = false) => {
        if (filter && !shortcutFilter(filter).matches(id)) onMatchLost?.();
        setChanged({ id, all });
        setError(null);
        recordButtons.current[id]?.focus();
    }, [filter, onMatchLost]);

    const restoreDefault = useCallback((id: BindingId) => {
        const conflict = defaultConflict(id);
        if (conflict) {
            setError({ id, kind: "conflict", binding: formatBinding(conflict.binding), conflict: conflict.conflict });
            return false;
        }
        setBindingOverride(id, null);
        afterChange(id);
        return true;
    }, [afterChange]);

    // Capture phase + stopPropagation: while recording, the pressed combo must
    // not ALSO run its current command (or close the dialog).
    useEffect(() => {
        if (!recording) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.isComposing || e.keyCode === 229) return;
            // Unmodified Tab still moves through Settings. Recording must
            // not trap keyboard users on the button awaiting a shortcut.
            if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
                setRecording(null);
                setError(null);
                return;
            }
            e.preventDefault();
            e.stopImmediatePropagation();
            if (e.repeat) return;
            if (e.key === "Escape") {
                setError(null);
                setRecording(null);
                return;
            }
            const binding = bindingFromEvent(e);
            if (!binding) {
                if (!["Control", "Shift", "Alt", "Meta"].includes(e.key)) {
                    setError({ id: recording, kind: "needModifier" });
                }
                return;
            }
            if (isReservedCombo(binding)) {
                setError({ id: recording, kind: "reserved" });
                return;
            }
            // Recording the default is a reset. Report the actual conflicting
            // alias (F1, Ctrl+PgDn, etc.) and keep listening for another key.
            if (isDefaultBinding(recording, binding)) {
                if (restoreDefault(recording)) setRecording(null);
                return;
            }
            const conflict = findConflict(recording, binding);
            if (conflict) {
                setError({ id: recording, kind: "conflict", binding: formatBinding(binding), conflict });
                return;
            }
            setBindingOverride(recording, binding);
            afterChange(recording);
            setRecording(null);
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [recording, afterChange, restoreDefault]);

    const { matches, showChordToggle } = shortcutFilter(filter);

    const overridden = GROUPS.flatMap((group) => group.ids).filter(isOverridden);
    const anyOverride = overridden.length > 0;

    return (
        <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-[var(--text-secondary)]">{t("shortcuts.hint")}</p>
                <button
                    type="button"
                    onClick={(event) => {
                        if (!anyOverride) return;
                        const visible = overridden.find(matches);
                        resetAllBindings();
                        setRecording(null);
                        setError(null);
                        if (visible) afterChange(visible, true);
                        else {
                            // The filter hid every changed row. Keep the filter
                            // and focus, and still announce a restored value.
                            setChanged({ id: overridden[0], all: true });
                            event.currentTarget.focus();
                        }
                    }}
                    aria-disabled={!anyOverride}
                    className={`max-w-full px-2.5 py-1 text-xs rounded-[var(--radius-sm)] border border-[var(--border)] text-[var(--text-secondary)] ${anyOverride ? "hover:bg-[var(--bg-hover)]" : "cursor-default opacity-40"}`}
                >
                    {t("shortcuts.resetAll")}
                </button>
                <span role="status" className="sr-only">
                    {changed?.all && `${t("shortcuts.resetAll")} — `}
                    {changed && `${t(itemKey(changed.id))} — ${formatShortcut(changed.id) || t("shortcuts.disabled")}`}
                </span>
            </div>
            {GROUPS.map((group) => {
                const ids = group.ids.filter(matches);
                if (ids.length === 0) return null;
                return (
                    <section key={group.titleKey}>
                        <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)] mb-2">{t(group.titleKey)}</h3>
                        <ul className="divide-y divide-[var(--border-subtle)] border border-[var(--border)] rounded-[var(--radius-md)]">
                            {ids.map((id) => {
                                const label = t(itemKey(id));
                                const isRecording = recording === id;
                                const disabled = isDisabled(id);
                                const binding = isRecording ? t("shortcuts.pressKeys")
                                    : disabled ? t("shortcuts.disabled") : formatShortcut(id);
                                const rowError = error?.id === id ? error : null;
                                return (
                                    <li key={id} className="px-3 py-2">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="flex-1 text-sm text-[var(--text-primary)]">{label}</span>
                                            {isOverridden(id) && !isRecording && (
                                                <button
                                                    type="button"
                                                    onClick={() => restoreDefault(id)}
                                                    aria-label={`${t("shortcuts.reset")} — ${label}`}
                                                    title={t("shortcuts.restoreDefault")}
                                                    className="min-h-6 px-1 text-xs text-[var(--text-secondary)] hover:text-[var(--accent-ink)]"
                                                >
                                                    {t("shortcuts.reset")}
                                                </button>
                                            )}
                                            {!disabled && !isRecording && (
                                                <button
                                                    type="button"
                                                    onClick={() => { disableBinding(id); afterChange(id); }}
                                                    aria-label={t("shortcuts.disableFor", { name: label })}
                                                    title={t("shortcuts.disableTitle")}
                                                    className="min-h-6 px-1 text-xs text-[var(--text-secondary)] hover:text-[var(--danger)]"
                                                >
                                                    {t("shortcuts.disable")}
                                                </button>
                                            )}
                                            <button
                                                ref={(button) => { recordButtons.current[id] = button; }}
                                                type="button"
                                                onClick={() => {
                                                    setError(null);
                                                    setChanged(null);
                                                    setRecording(isRecording ? null : id);
                                                }}
                                                aria-label={`${binding} — ${t("shortcuts.changeFor", { name: label })}`}
                                                aria-pressed={isRecording}
                                                onBlur={() => {
                                                    if (isRecording) {
                                                        setRecording(null);
                                                        setError(null);
                                                    }
                                                }}
                                                className={`min-h-7 min-w-[min(110px,100%)] max-w-full px-2 py-1 rounded-[var(--radius-sm)] border text-xs font-mono text-center transition-colors ${
                                                    isRecording
                                                        ? "border-[var(--accent)] text-[var(--accent-ink)] animate-pulse"
                                                        : disabled
                                                            ? "border-dashed border-[var(--border)] text-[var(--text-muted)] italic hover:border-[var(--accent)]"
                                                            : "border-[var(--border)] text-[var(--text-primary)] hover:border-[var(--accent)]"
                                                }`}
                                            >
                                                {binding}
                                            </button>
                                        </div>
                                        {rowError && (
                                            <p role="alert" className="mt-1 text-[11px] text-[var(--danger)]">
                                                {rowError.kind === "needModifier"
                                                    ? t("shortcuts.needModifier")
                                                    : rowError.kind === "reserved"
                                                        ? t("shortcuts.reserved")
                                                        : t("shortcuts.conflict", {
                                                            binding: rowError.binding,
                                                            name: t(itemKey(
                                                                rowError.conflict === "nextTabPage" || rowError.conflict === "nextTabAlt" ? "nextTab" :
                                                                rowError.conflict === "prevTabPage" || rowError.conflict === "prevTabAlt" ? "prevTab" : rowError.conflict,
                                                            )),
                                                        })}
                                            </p>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    </section>
                );
            })}
            {showChordToggle && (
                <section>
                    <div className="rounded-[var(--radius-md)] border border-[var(--border)] overflow-hidden">
                        <button
                            type="button"
                            role="switch"
                            aria-checked={directionChord}
                            onClick={() => {
                                const next = !directionChord;
                                setDirectionChordLocal(next);
                                setDirectionChordEnabled(next);
                                window.dispatchEvent(new CustomEvent("paperling:direction-chord-toggle", { detail: { enabled: next } }));
                            }}
                            className="group w-full flex items-center justify-between gap-4 px-3 py-2.5 hover:bg-[var(--bg-hover)] transition-colors text-left"
                        >
                            <div className="flex flex-col items-start min-w-0">
                                <span className="text-sm text-[var(--text-primary)]">{t("shortcuts.directionChordLabel")}</span>
                                <span className="text-[11px] text-[var(--text-muted)] mt-0.5">{t("shortcuts.directionChordDesc")}</span>
                            </div>
                            <span
                                className={`relative inline-block w-[42px] h-[24px] rounded-full shrink-0 transition-colors duration-200 ${directionChord ? "bg-[var(--accent)]" : "bg-[var(--text-muted)]/45 group-hover:bg-[var(--text-muted)]/60"}`}
                            >
                                <span
                                    className={`absolute top-[3px] left-[3px] w-[18px] h-[18px] rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.3)] transition-transform duration-200 ease-out ${directionChord ? "translate-x-[18px]" : "translate-x-0"}`}
                                />
                            </span>
                        </button>
                    </div>
                </section>
            )}
        </div>
    );
}
