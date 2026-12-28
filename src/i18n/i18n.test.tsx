/**
 * i18n core behaviour (I18N-01). The component-level assertions live in
 * SettingsModal.i18n.test.tsx; this file pins the machinery every string
 * depends on: key lookup, fallback, interpolation, locale detection, the
 * persisted preference and the window-event bridge.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { act, render, screen, cleanup, waitFor } from "@testing-library/react";
import en from "./en";
import zhCN from "./zh-CN";
import zhTW from "./zh-TW";
import {
    DICTS,
    LOCALES,
    changeLocale,
    detectSystemLocale,
    ensureAllLocalesLoaded,
    ensureLocaleLoaded,
    formatNumber,
    getLocale,
    getLocalePreference,
    t,
    tEn,
    useI18n,
    type TKey,
    type TParams,
} from "./index";
import { getLocalePreference as storedPreference } from "../utils/persistence";

beforeAll(async () => {
    await ensureAllLocalesLoaded();
});

afterEach(() => {
    cleanup();
    changeLocale("system");
    try { localStorage.clear(); } catch { /* jsdom without storage */ }
});

/** Every leaf key of a dictionary, as dot paths. */
function leafKeys(node: unknown, prefix = ""): string[] {
    if (typeof node === "string" || typeof node === "function") return [prefix];
    if (node && typeof node === "object") {
        return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
            leafKeys(v, prefix ? `${prefix}.${k}` : k),
        );
    }
    return [];
}

describe("dictionaries", () => {
    it("have exactly the same keys in every language", () => {
        // TypeScript already enforces this (every dict is typed as Dict), but the
        // check is cheap and catches a dictionary built through a cast.
        const expectedKeys = leafKeys(en).sort();
        for (const loc of LOCALES) {
            expect(leafKeys(DICTS[loc]).sort(), `key parity for ${loc}`).toEqual(expectedKeys);
        }
    });

    it("keeps translations nonempty and includes each value supplied by the caller", () => {
        // Pass only the arguments each component sends. Distinct totals catch
        // a repeated match count in place of the file count, in either order.
        const samples = (...inputs: TParams[]) => inputs.map(params => ({ params, shown: Object.values(params) }));
        const counts = samples({ count: 0 }, { count: 1 }, { count: 2 }, { count: 65 });
        const hits = samples({ matches: 0, files: 0 }, { matches: 1, files: 1 },
            { matches: 2, files: 1 }, { matches: 65, files: 17 });
        const selection = samples({ selected: 0, total: 1 }, { selected: 1, total: 1 },
            { selected: 2, total: 7 }, { selected: 65, total: 83 });
        const byKey: Partial<Record<TKey, typeof counts>> = {
            "search.matchesIn": hits,
            "search.replacedMatches": hits,
            "statusBar.selectedWords": selection,
            "statusBar.selectedWordsAria": selection,
            "statusBar.selectionTitle": samples({ words: 0, chars: 1 }, { words: 1, chars: 5 },
                { words: 2, chars: 9 }, { words: 65, chars: 278 }),
            "statusBar.encodingAria": samples({ encoding: "Windows-1252" }, { encoding: "UTF-16 LE" }),
            "statusBar.readingTime": [
                { params: { min: 0 }, shown: [1] },
                { params: { min: 0.25 }, shown: [1] }, // less than one minute
                ...samples({ min: 1 }, { min: 2 }),
                { params: { min: 65 }, shown: [1, 5] },
                { params: { min: 120 }, shown: [2] },
            ],
        };
        // Keep a single assertion across all dictionaries on busy CI runners.
        const problems: string[] = [];
        for (const loc of LOCALES) {
            const dict = DICTS[loc];
            const walk = (node: unknown, path: string): void => {
                if (typeof node === "string") {
                    if (node.trim() === "") problems.push(`empty translation at ${loc}.${path}`);
                    return;
                }
                if (typeof node === "function") {
                    const fn = node as (params: TParams) => string;
                    for (const { params, shown } of byKey[path as TKey] ?? counts) {
                        const out = fn(params);
                        if (typeof out !== "string" || !out.trim() || /undefined|NaN|\{[\w.]+\}/.test(out)) {
                            problems.push(`invalid output at ${loc}.${path}(${JSON.stringify(params)})`);
                            continue;
                        }
                        // Consume whole numbers once. Some locales put files
                        // first and some status labels use the host's digits.
                        const digits: string[] = out.match(/\p{Nd}+/gu) ?? [];
                        for (const value of shown) {
                            if (typeof value === "string") {
                                if (out.includes(value)) continue;
                            } else {
                                const index = digits.findIndex(n => n === String(value) || n === value.toLocaleString());
                                if (index !== -1) { digits.splice(index, 1); continue; }
                            }
                            problems.push(`missing ${value} at ${loc}.${path}(${JSON.stringify(params)})`);
                        }
                    }
                    return;
                }
                if (node && typeof node === "object") {
                    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
                        walk(v, path ? `${path}.${k}` : k);
                    }
                }
            };
            walk(dict, "");
        }
        expect(problems).toEqual([]);
    });

    it("keeps folder replacement, Undo and unsaved tab counts in each language", () => {
        // Function translations bypass the string placeholder check below.
        // Word boundaries catch errors such as "1 files" matching "1 file".
        const units = {
            en: [[/1 file\b/, /1 open tab\b/], [/2 files\b/, /2 open tabs\b/]],
            de: [[/1 Datei\b/, /1 Tab\b/], [/2 Dateien\b/, /2 Tabs\b/]],
            es: [[/1 archivo\b/, /1 pestaña\b/], [/2 archivos\b/, /2 pestañas\b/]],
            fr: [[/1 fichier\b/, /1 onglet\b/], [/2 fichiers\b/, /2 onglets\b/]],
            "pt-BR": [[/1 arquivo\b/, /1 aba\b/], [/2 arquivos\b/, /2 abas\b/]],
            ja: [[/1 件のファイル/, /1 個のタブ/], [/2 件のファイル/, /2 個のタブ/]],
            ko: [[/1개 파일/, /탭 1개/], [/2개 파일/, /탭 2개/]],
            "zh-CN": [[/1 个文件/, /1 个标签页/], [/2 个文件/, /2 个标签页/]],
            "zh-TW": [[/1 個檔案/, /1 個分頁/], [/2 個檔案/, /2 個分頁/]],
        } as const;
        for (const loc of LOCALES) {
            changeLocale(loc);
            units[loc].forEach(([file, tab], index) => {
                const count = index + 1;
                for (const key of ["search.stopped", "search.replacedIn", "search.undoAvailable",
                    "search.undoneIn", "search.undoneSkipped"] as const) {
                    expect(t(key, { count }), `${loc} ${key}`).toMatch(file);
                }
                expect(t("search.openInTabs", { count }), loc).toMatch(tab);
            });
        }
    });

    it("keeps placeholders identical across languages", () => {
        // A dropped {name}/{count} in one language silently loses information.
        const mismatches: string[] = [];
        const placeholders = (value: unknown): string[] =>
            typeof value === "string" ? [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort() : [];
        const compare = (a: unknown, b: unknown, loc: string, path = ""): void => {
            if (typeof a === "string" && typeof b === "string") {
                if (placeholders(b).join() !== placeholders(a).join()) mismatches.push(`${loc}.${path}: "${a}" vs "${b}"`);
                return;
            }
            if (a && b && typeof a === "object" && typeof b === "object") {
                for (const key of Object.keys(a as Record<string, unknown>)) {
                    compare(
                        (a as Record<string, unknown>)[key],
                        (b as Record<string, unknown>)[key],
                        loc,
                        path ? `${path}.${key}` : key,
                    );
                }
            }
        };
        for (const loc of LOCALES) {
            if (loc !== "en") compare(en, DICTS[loc], loc);
        }
        expect(mismatches).toEqual([]);
    });
});

describe("t()", () => {
    it("renders English by default (jsdom reports en-US)", () => {
        expect(getLocale()).toBe("en");
        expect(t("settings.language")).toBe("Language");
    });

    it("renders Chinese once the locale changes", () => {
        changeLocale("zh-CN");
        expect(t("settings.language")).toBe("语言");
        expect(t("settings.sectionAppearance")).toBe("外观");
    });

    it("interpolates {placeholders}", () => {
        changeLocale("zh-CN");
        expect(t("settings.noResults", { query: "xyz" })).toContain("xyz");
        expect(t("settings.accentColorAria", { name: "Blue" })).toBe("强调色：Blue");
    });

    it("leaves an unknown placeholder alone rather than printing undefined", () => {
        expect(t("settings.noResults")).toContain("{query}");
    });

    it("falls back to English for a key missing at runtime", () => {
        const zh = zhCN as unknown as Record<string, Record<string, unknown>>;
        const saved = zh.settings.sectionAbout;
        delete zh.settings.sectionAbout;
        try {
            changeLocale("zh-CN");
            expect(t("settings.sectionAbout")).toBe("About");
        } finally {
            zh.settings.sectionAbout = saved;
        }
    });
});

describe("tEn()", () => {
    it("returns the English string whatever the active locale is", () => {
        changeLocale("zh-CN");
        expect(t("shortcuts.item.bold")).toBe("加粗");
        expect(tEn("shortcuts.item.bold")).toBe("Bold");
        // Interpolated entries work the same way.
        expect(tEn("settings.noResults", { query: "xyz" })).toBe("No settings match “xyz”.");
    });
});

describe("system locale detection", () => {
    const withLanguage = (language: string, languages: string[], fn: () => void) => {
        const original = { language: navigator.language, languages: navigator.languages };
        Object.defineProperty(navigator, "language", { value: language, configurable: true });
        Object.defineProperty(navigator, "languages", { value: languages, configurable: true });
        try { fn(); } finally {
            Object.defineProperty(navigator, "language", { value: original.language, configurable: true });
            Object.defineProperty(navigator, "languages", { value: original.languages, configurable: true });
        }
    };

    it("maps each supported language tag and respects navigator.languages priority", () => {
        withLanguage("zh-CN", ["zh-CN", "en-US"], () => expect(detectSystemLocale()).toBe("zh-CN"));
        withLanguage("zh-Hans", ["zh-Hans"], () => expect(detectSystemLocale()).toBe("zh-CN"));
        withLanguage("zh-Hans-TW", [], () => expect(detectSystemLocale()).toBe("zh-CN"));
        withLanguage("zh_Hans_HK", [], () => expect(detectSystemLocale()).toBe("zh-CN"));
        withLanguage("zh-Hant-CN", [], () => expect(detectSystemLocale()).toBe("zh-TW"));
        withLanguage("zh-CN-x-hk", [], () => expect(detectSystemLocale()).toBe("zh-CN"));
        withLanguage("zh", ["zh"], () => expect(detectSystemLocale()).toBe("zh-CN"));
        withLanguage("zh-SG", ["zh-SG"], () => expect(detectSystemLocale()).toBe("zh-CN"));
        withLanguage("zh-TW", ["zh-TW", "en-US"], () => expect(detectSystemLocale()).toBe("zh-TW"));
        withLanguage("zh-Hant", ["zh-Hant"], () => expect(detectSystemLocale()).toBe("zh-TW"));
        withLanguage("zh-Hant-TW", ["zh-Hant-TW"], () => expect(detectSystemLocale()).toBe("zh-TW"));
        withLanguage("zh-HK", ["zh-HK"], () => expect(detectSystemLocale()).toBe("zh-TW"));
        withLanguage("zh-MO", ["zh-MO"], () => expect(detectSystemLocale()).toBe("zh-TW"));
        withLanguage("es-MX", ["es-MX", "en-US"], () => expect(detectSystemLocale()).toBe("es"));
        withLanguage("fr-CA", ["fr-CA"], () => expect(detectSystemLocale()).toBe("fr"));
        withLanguage("de-DE", ["de-DE"], () => expect(detectSystemLocale()).toBe("de"));
        withLanguage("ja-JP", ["ja-JP"], () => expect(detectSystemLocale()).toBe("ja"));
        withLanguage("ko-KR", ["ko-KR"], () => expect(detectSystemLocale()).toBe("ko"));
        withLanguage("pt-BR", ["pt-BR"], () => expect(detectSystemLocale()).toBe("pt-BR"));
        withLanguage("pt-PT", ["pt-PT"], () => expect(detectSystemLocale()).toBe("pt-BR"));
        withLanguage("en-GB", ["en-GB"], () => expect(detectSystemLocale()).toBe("en"));
        withLanguage("it-IT", ["it-IT", "ja-JP", "en-US"], () => expect(detectSystemLocale()).toBe("ja"));
        withLanguage("sv-SE", ["sv-SE"], () => expect(detectSystemLocale()).toBe("en"));
    });

    it("resolves a 'system' preference through the OS language and reacts to languagechange", () => {
        withLanguage("zh-CN", ["zh-CN"], () => {
            changeLocale("system");
            expect(getLocale()).toBe("zh-CN");
        });
        // Simulate OS language changing from Japanese (system) while user has Follow system enabled.
        withLanguage("ja-JP", ["ja-JP"], () => {
            changeLocale("system");
            expect(getLocale()).toBe("ja");
        });
        withLanguage("fr-FR", ["fr-FR"], () => {
            window.dispatchEvent(new Event("languagechange"));
            expect(getLocale()).toBe("fr");
        });
        // An explicit choice stays put when the OS language changes.
        changeLocale("de");
        withLanguage("es-ES", ["es-ES"], () => {
            window.dispatchEvent(new Event("languagechange"));
            expect(getLocale()).toBe("de");
        });
    });
});

describe("persistence and side effects", () => {
    it("stores the preference and tags <html lang>", () => {
        changeLocale("zh-CN");
        expect(storedPreference()).toBe("zh-CN");
        expect(document.documentElement.lang).toBe("zh-CN");
        expect(document.documentElement.dataset.locale).toBe("zh-CN");
    });

    it("ignores a hand-edited garbage value in storage", () => {
        localStorage.setItem("paperling:locale", "klingon");
        expect(storedPreference()).toBe("system");
    });

    it("switches on the paperling:locale-change window event", () => {
        window.dispatchEvent(new CustomEvent("paperling:locale-change", { detail: { preference: "zh-CN" } }));
        expect(getLocale()).toBe("zh-CN");
        expect(getLocalePreference()).toBe("zh-CN");
    });

    it("ignores unsupported event values including inherited dictionary keys", () => {
        changeLocale("fr");
        for (const preference of ["constructor", "toString", "__proto__", "xx", "es-MX", 3, {}, null]) {
            window.dispatchEvent(new CustomEvent("paperling:locale-change", { detail: { preference } }));
        }
        expect(getLocale()).toBe("fr");
        expect(document.documentElement.lang).toBe("fr");
        expect(storedPreference()).toBe("fr");
    });

    it("formats numbers in the active locale", () => {
        expect(formatNumber(1234)).toBe((1234).toLocaleString("en"));
        changeLocale("zh-CN");
        expect(formatNumber(1234)).toBe((1234).toLocaleString("zh-CN"));
    });

    it("skips localStorage writes on window focus when system locale is unchanged", () => {
        // Ensure we are in system preference (en) before spying.
        changeLocale("system");
        const setItem = vi.spyOn(Storage.prototype, "setItem");
        try {
            window.dispatchEvent(new Event("focus"));
            expect(setItem).not.toHaveBeenCalled();
        } finally {
            setItem.mockRestore();
        }
    });

    it("resolves ensureLocaleLoaded for both English and lazy non-English locales", async () => {
        await expect(ensureLocaleLoaded("en")).resolves.toBe(en);
        await expect(ensureLocaleLoaded("zh-CN")).resolves.toBe(zhCN);
        await expect(ensureLocaleLoaded("zh-TW")).resolves.toBe(zhTW);
    });

    it("tags the fallback language correctly and retries the preferred dictionary on reselection", async () => {
        const spanish = DICTS.es;
        delete DICTS.es;
        vi.doMock("./es", () => { throw new Error("offline"); });
        try {
            changeLocale("es");
            const pending = ensureLocaleLoaded("es");
            expect(ensureLocaleLoaded("es")).toBe(pending);
            expect(await pending).toBe(en);
            expect(t("settings.language")).toBe("Language");
            expect(getLocale()).toBe("en");
            expect(document.documentElement.lang).toBe("en");
            expect(storedPreference()).toBe("es");
            expect(DICTS.es).toBeUndefined();
            vi.doUnmock("./es");
            changeLocale("es");
            await ensureLocaleLoaded("es");
            expect(document.documentElement.lang).toBe("es");
            expect(t("settings.language")).toBe("Idioma");
        } finally {
            vi.doUnmock("./es");
            DICTS.es = spanish;
        }
    });

    it("ignores both late failures and late arrivals for a previous selection", async () => {
        const spanish = DICTS.es;
        delete DICTS.es;
        vi.doMock("./es", () => { throw new Error("offline"); });
        try {
            changeLocale("es");
            changeLocale("de");
            expect(await ensureLocaleLoaded("es")).toBe(en);
            expect(getLocale()).toBe("de");
            vi.doUnmock("./es");
            await ensureLocaleLoaded("es");
            expect(DICTS.es).toBeDefined();
            expect(document.documentElement.lang).toBe("de");
            expect(getLocale()).toBe("de");
        } finally {
            vi.doUnmock("./es");
            DICTS.es = spanish;
        }
    });
});

describe("useI18n()", () => {
    function Probe() {
        const { t: tr, locale, preference } = useI18n();
        return (
            <div>
                <span data-testid="locale">{locale}</span>
                <span data-testid="preference">{preference}</span>
                <span data-testid="label">{tr("settings.language")}</span>
            </div>
        );
    }

    it("tracks preference changes even when both choices render English", () => {
        render(<Probe />);
        expect(screen.getByTestId("preference")).toHaveTextContent("system");
        act(() => changeLocale("en"));
        expect(screen.getByTestId("preference")).toHaveTextContent("en");
        expect(screen.getByTestId("locale")).toHaveTextContent("en");
        act(() => changeLocale("system"));
        expect(screen.getByTestId("preference")).toHaveTextContent("system");
    });

    // The store update lands outside React's own event system here, so the
    // re-render is scheduled rather than synchronous — assert with waitFor
    // instead of assuming it flushed before the next line.
    it("re-renders the calling component when the language changes", async () => {
        render(<Probe />);
        expect(screen.getByTestId("label").textContent).toBe("Language");

        changeLocale("zh-CN");
        await waitFor(() => expect(screen.getByTestId("label").textContent).toBe("语言"));
        expect(screen.getByTestId("locale").textContent).toBe("zh-CN");
    });

    it("re-renders on the window event too, without a reload", async () => {
        render(<Probe />);
        window.dispatchEvent(new CustomEvent("paperling:locale-change", { detail: { preference: "zh-CN" } }));
        await waitFor(() => expect(screen.getByTestId("label").textContent).toBe("语言"));
    });

    it("lazy-loads an unloaded locale and re-renders useI18n() automatically when the chunk arrives", async () => {
        delete DICTS.es;
        render(<Probe />);
        expect(screen.getByTestId("label").textContent).toBe("Language");

        changeLocale("es");
        await waitFor(() => expect(screen.getByTestId("label").textContent).toBe("Idioma"));
        expect(screen.getByTestId("locale").textContent).toBe("es");
    });

    it("does not re-render when the same language is selected again", () => {
        changeLocale("en");
        const spy = vi.fn();
        function Counting() {
            const { t: tr } = useI18n();
            spy();
            return <span>{tr("common.cancel")}</span>;
        }
        render(<Counting />);
        const before = spy.mock.calls.length;
        changeLocale("en"); // already English
        expect(spy.mock.calls.length).toBe(before);
    });
});

describe("key typing", () => {
    it("keeps t() usable with a computed key", () => {
        const key: TKey = "settings.sectionEditor";
        expect(t(key)).toBe("Editor");
    });

    it("ignores Object.prototype properties during dictionary lookup", () => {
        expect(t("toString" as TKey)).toBe("toString");
        expect(t("constructor" as TKey)).toBe("constructor");
    });
});
