/**
 * Translation entry point (I18N-01).
 *
 * `t("settings.language")` — a dot path into the dictionaries, type-checked
 * against the English one, so a typo or a key that only exists in one language
 * is a compile error.
 *
 * Lookup order: current locale → English → the key itself. The last fallback is
 * deliberate: a missing string shows up as `settings.language` in the UI (loud,
 * greppable) instead of rendering nothing at all.
 *
 * React components call `useI18n()`, which subscribes to the locale store and
 * re-renders on a language switch. Non-React callers (toasts, export labels,
 * dialog helpers) call `t` directly.
 */
import { useSyncExternalStore } from "react";
import en, { type Dict } from "./en";
import {
    getDictRevision,
    getLocale,
    LOCALES,
    notifyLocaleDictLoaded,
    notifyLocaleLoadFailed,
    subscribeLocale,
    useLocale,
    useLocalePreference,
    type Locale,
    type LocalePreference,
} from "./locale";

export * from "./locale";

type LazyLocale = Exclude<Locale, "en">;

/** Dynamic chunk loaders for non-English dictionaries (~310 KB off cold-start main bundle). */
const LOADERS: Record<LazyLocale, () => Promise<{ default: Dict }>> = {
    "zh-CN": () => import("./zh-CN"),
    "zh-TW": () => import("./zh-TW"),
    es: () => import("./es"),
    fr: () => import("./fr"),
    de: () => import("./de"),
    ja: () => import("./ja"),
    ko: () => import("./ko"),
    "pt-BR": () => import("./pt-BR"),
};

const LOADED_DICTS: Partial<Record<Locale, Dict>> = { en };
const PENDING_LOADS = new Map<Locale, Promise<Dict>>();

/** Loaded dictionaries keyed by locale. English is always loaded; others populate lazily. */
export const DICTS: Partial<Record<Locale, Dict>> = LOADED_DICTS;

/**
 * Ensure `locale`'s dictionary chunk is loaded into memory.
 * Resolves synchronously (0ms) for English or any already-cached locale;
 * deduplicates concurrent loads and notifies subscribers once a newly loaded
 * dictionary matches the active locale so every `useI18n()` component re-renders.
 */
export function ensureLocaleLoaded(locale: Locale): Promise<Dict> {
    if (!LOCALES.includes(locale)) return Promise.resolve(en);
    const cached = LOADED_DICTS[locale];
    if (cached) return Promise.resolve(cached);
    const pending = PENDING_LOADS.get(locale);
    if (pending) return pending;
    const loader = LOADERS[locale as LazyLocale];
    if (!loader) return Promise.resolve(en);
    const promise = Promise.resolve().then(loader).then((mod) => mod.default)
        .then((dict) => {
            PENDING_LOADS.delete(locale);
            LOADED_DICTS[locale] = dict;
            notifyLocaleDictLoaded(locale);
            return dict;
        }, () => {
            // Release first so even a synchronous retry from a subscriber
            // starts a fresh import. Never cache English under another locale.
            PENDING_LOADS.delete(locale);
            notifyLocaleLoadFailed(locale);
            return en;
        });
    PENDING_LOADS.set(locale, promise);
    return promise;
}

/** Load every shipped locale dictionary (used by i18n test suites). */
export async function ensureAllLocalesLoaded(): Promise<void> {
    await Promise.all(LOCALES.map((loc) => ensureLocaleLoaded(loc)));
}

// Whenever the active locale changes to an unloaded non-English language,
// fetch its dictionary chunk automatically and re-render subscribers on arrival.
subscribeLocale(() => {
    const loc = getLocale();
    if (!LOADED_DICTS[loc]) void ensureLocaleLoaded(loc);
});

/** Interpolation values: `t("dialog.deleteFile", { name })`. */
export type TParams = Record<string, string | number>;

type Fn = (...args: never[]) => unknown;
type Leaves<T> = {
    [K in keyof T & string]: T[K] extends Fn ? K : T[K] extends object ? `${K}.${Leaves<T[K]>}` : K;
}[keyof T & string];

/** Every valid key, as a dot path ("settings.aiModel"). */
export type TKey = Leaves<Dict>;

type Entry = string | ((params: TParams) => string);

function lookup(dict: Dict, path: string): Entry | undefined {
    let node: unknown = dict;
    for (const part of path.split(".")) {
        if (node == null || typeof node !== "object" || !Object.prototype.hasOwnProperty.call(node, part)) return undefined;
        node = (node as Record<string, unknown>)[part];
    }
    return typeof node === "string" || typeof node === "function" ? (node as Entry) : undefined;
}

function interpolate(template: string, params?: TParams): string {
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
    );
}

export function t(key: TKey, params?: TParams): string {
    const dict = LOADED_DICTS[getLocale()];
    const entry = (dict ? lookup(dict, key) : undefined) ?? lookup(en, key);
    if (typeof entry === "function") return entry(params ?? {});
    if (typeof entry === "string") return interpolate(entry, params);
    return key;
}

/**
 * English regardless of the active locale (I18N-01).
 *
 * The settings search matches a query against BOTH the English keyword list and
 * the translated row label, so "bold" finds 加粗 and vice versa. Rows whose
 * label is a dictionary entry (the shortcut list) need the English side of that
 * pair too; this is the lookup for it.
 */
export function tEn(key: TKey, params?: TParams): string {
    const entry = lookup(en, key);
    if (typeof entry === "function") return entry(params ?? {});
    if (typeof entry === "string") return interpolate(entry, params);
    return key;
}

/**
 * Component binding. Returns `t` (stable, reads the current locale at call
 * time) plus the locale itself, and subscribes the calling component so both
 * a language switch and a lazy dictionary chunk arrival re-render its text.
 */
export function useI18n(): { t: typeof t; locale: Locale; preference: LocalePreference; revision: number } {
    const locale = useLocale();
    const revision = useSyncExternalStore(subscribeLocale, getDictRevision, getDictRevision);
    const preference = useLocalePreference();
    return { t, locale, preference, revision };
}

const numberFormatters = new Map<Locale, Intl.NumberFormat>();

export function formatNumber(value: number): string {
    const locale = getLocale();
    try {
        let formatter = numberFormatters.get(locale);
        if (!formatter) {
            formatter = new Intl.NumberFormat(locale);
            numberFormatters.set(locale, formatter);
        }
        return formatter.format(value);
    } catch {
        return String(value);
    }
}

/** Dates in exported documents and dialogs, in the UI's language. */
export function formatDate(value: Date | number, options?: Intl.DateTimeFormatOptions): string {
    const date = typeof value === "number" ? new Date(value) : value;
    try {
        return date.toLocaleDateString(getLocale(), options ?? { year: "numeric", month: "long", day: "numeric" });
    } catch {
        return date.toLocaleDateString();
    }
}
