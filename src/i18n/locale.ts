/**
 * Which language the UI is drawn in (I18N-01).
 *
 * Three moving parts, deliberately separate:
 *  - the stored PREFERENCE (`"system" | Locale`), in localStorage;
 *  - the RESOLVED locale (`Locale`) the dictionaries are looked up in;
 *  - the subscribers (React components + non-React callers of `t`).
 *
 * A listener set rather than a React context: `t()` is called from hooks,
 * utilities and event handlers (toasts, export labels, dialog buttons) that
 * have no component to hang a context off, and a context would also re-render
 * the whole tree on every switch. Components that render text subscribe with
 * `useLocale()`, so only they re-render.
 *
 * The preference is changeable from two directions — `setLocalePreference`
 * directly, or the `paperling:locale-change` window event that follows this
 * repo's settings convention (SettingsModal dispatches it, same as every other
 * toggle) — so both paths land on the same store.
 */
import { useEffect, useSyncExternalStore } from "react";
import {
    getLocalePreference as storedPreference,
    setLocalePreference as storePreference,
} from "../utils/persistence";

export type Locale = "en" | "zh-CN" | "zh-TW" | "es" | "fr" | "de" | "ja" | "ko" | "pt-BR";
export type LocalePreference = "system" | Locale;

/** Every language the app can render. Order = the order in the settings list. */
export const LOCALES: readonly Locale[] = ["en", "zh-CN", "zh-TW", "es", "fr", "de", "ja", "ko", "pt-BR"];

/** Endonyms — a language is always listed in its own language, so someone who
 *  can't read the current UI language can still find theirs. */
export const LOCALE_NAMES: Record<Locale, string> = {
    en: "English",
    "zh-CN": "简体中文",
    "zh-TW": "繁體中文",
    es: "Español",
    fr: "Français",
    de: "Deutsch",
    ja: "日本語",
    ko: "한국어",
    "pt-BR": "Português",
};

const SUBTAG_TO_LOCALE: Record<string, Locale> = {
    en: "en",
    es: "es",
    fr: "fr",
    de: "de",
    ja: "ja",
    ko: "ko",
    pt: "pt-BR",
};

/** Honor an explicit Chinese script before a region. An extension such as
 *  zh-CN-u-rg-twzzzz never changes the script. I18N-03. */
function localeForTag(tag: string): Locale | undefined {
    const subtags = tag.trim().toLowerCase().split(/[-_]/).filter(Boolean);
    const primary = subtags[0];
    if (primary === "zh") {
        if (subtags[1] === "hans") return "zh-CN";
        if (subtags[1] === "hant") return "zh-TW";
        const region = subtags[subtags[1]?.length === 4 ? 2 : 1];
        return ["tw", "hk", "mo"].includes(region) ? "zh-TW" : "zh-CN";
    }
    return Object.prototype.hasOwnProperty.call(SUBTAG_TO_LOCALE, primary) ? SUBTAG_TO_LOCALE[primary] : undefined;
}

/**
 * Best guess at the user's language before they have chosen one. Only the
 * languages we actually ship are consulted; anything else falls back to
 * English, which is also the dictionary every other locale falls back to.
 */
export function detectSystemLocale(): Locale {
    if (typeof navigator === "undefined") return "en";
    const candidates = [navigator.language, ...(navigator.languages ?? [])];
    for (const tag of candidates) {
        if (!tag) continue;
        const match = localeForTag(tag);
        if (match) return match;
    }
    return "en";
}

export function resolveLocale(preference: LocalePreference): Locale {
    return preference === "system" ? detectSystemLocale() : preference;
}

let preference: LocalePreference = storedPreference();
let current: Locale = resolveLocale(preference);
// Incremented when a lazily-loaded dictionary finishes loading so `useI18n()`
// subscribers re-render even though `current` (the locale string) already updated.
let dictRevision = 0;
const listeners = new Set<() => void>();

/** `<html lang>` drives hyphenation, font fallback and screen-reader
 *  pronunciation; `data-locale` is there for CSS that wants to know. */
function applyDocumentLocale(locale: Locale): void {
    if (typeof document === "undefined") return;
    document.documentElement.lang = locale;
    document.documentElement.dataset.locale = locale;
}
applyDocumentLocale(current);

function emit(): void {
    for (const listener of listeners) listener();
}

export const getLocale = (): Locale => current;
export const getLocalePreference = (): LocalePreference => preference;
export const getDictRevision = (): number => dictRevision;

/** Only an active request can change the language. A late response from a
 * previous selection must not replace the user's new choice. I18N-04. */
export function notifyLocaleDictLoaded(locale: Locale): void {
    if (resolveLocale(preference) !== locale) return;
    if (current !== locale) {
        current = locale;
        applyDocumentLocale(current);
    }
    dictRevision += 1;
    emit();
}

/** Use English for pronunciation and formatting too. Preserve the preference
 * so reselecting it can retry, including on the next app launch. */
export function notifyLocaleLoadFailed(locale: Locale): void {
    if (current !== locale || current === "en") return;
    current = "en";
    applyDocumentLocale(current);
    emit();
}

export function subscribeLocale(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/**
 * Change the stored preference. Persists, re-resolves, re-tags `<html>` and
 * notifies subscribers. Idempotent: re-selecting the current value (or the
 * event echo of our own change, or Alt-Tab focus sync with an unchanged OS
 * locale) does nothing — avoiding redundant localStorage writes and DOM churn.
 */
export function changeLocale(next: LocalePreference): void {
    // Window events have no runtime type guarantee. In particular, never
    // use inherited object names as dictionary keys or document languages.
    if (next !== "system" && !LOCALES.includes(next)) return;
    const resolved = resolveLocale(next);
    if (next === preference && resolved === current) return;
    const persist = next !== preference;
    preference = next;
    current = resolved;
    if (persist) storePreference(next);
    applyDocumentLocale(current);
    emit();
}

/** React binding: the locale this component should render in. Re-renders the
 *  component when the language changes. */
export function useLocale(): Locale {
    return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

/** React binding for the stored preference (`"system"` or an explicit locale) so
 *  the Language picker updates immediately even when switching between `"system"`
 *  and the locale the OS already resolves to. */
export function useLocalePreference(): LocalePreference {
    return useSyncExternalStore(subscribeLocale, getLocalePreference, getLocalePreference);
}

// Window-event bridge (repo convention for settings): anything can switch the
// language by dispatching `paperling:locale-change` with `{ preference }`.
if (typeof window !== "undefined") {
    window.addEventListener("paperling:locale-change", (e) => {
        const next = (e as CustomEvent<{ preference?: LocalePreference }>).detail?.preference;
        if (next) changeLocale(next);
    });
    // "Follow the system" has to follow OS locale changes mid-session too (mirrors theme sync).
    const syncSystem = () => {
        if (preference === "system") changeLocale("system");
    };
    window.addEventListener("languagechange", syncSystem);
    window.addEventListener("focus", syncSystem);
}

/** Re-resolve a "system" preference once, after mount: the OS locale is only
 *  readable in a browser environment, and this keeps the first paint and the
 *  resolved value in sync even if the module was imported during SSR/tests. */
export function useSystemLocaleSync(): void {
    useEffect(() => {
        if (preference === "system") changeLocale("system");
    }, []);
}
