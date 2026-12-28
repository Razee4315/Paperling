import { describe, it, expect, vi, beforeEach } from "vitest";
import {
    getInstalledFontFamilies,
    resetFontDiscoveryCache,
    candidateFontFamilies,
} from "./fontDiscovery";

describe("fontDiscovery (SET-03)", () => {
    beforeEach(() => {
        resetFontDiscoveryCache();
        vi.restoreAllMocks();
    });

    it("exposes a curated deduplicated candidate list that includes the bundled fonts", () => {
        const candidates = candidateFontFamilies();
        expect(candidates).toContain("Inter");
        expect(candidates).toContain("Segoe UI");
        expect(candidates).toContain("Helvetica Neue");
        expect(candidates.length).toBeGreaterThan(80);
        expect(new Set(candidates).size).toBe(candidates.length);
    });

    it("probes via offscreen Canvas 2D measureText without touching DOM layout when available", async () => {
        delete (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts;
        let currentFont = "";
        const fakeCtx = {
            set font(v: string) { currentFont = v; },
            get font() { return currentFont; },
            measureText: () => ({ width: currentFont.includes('"Inter"') ? 512 : 400 }),
        };
        const getContextSpy = vi
            .spyOn(HTMLCanvasElement.prototype, "getContext")
            .mockReturnValue(fakeCtx as unknown as CanvasRenderingContext2D);
        try {
            const fonts = await getInstalledFontFamilies();
            expect(fonts).toEqual(["Inter"]);
            expect(getContextSpy).toHaveBeenCalledWith("2d");
        } finally {
            getContextSpy.mockRestore();
        }
    });

    it("uses queryLocalFonts when available and permitted, sorted + deduped", async () => {
        const queryLocalFonts = vi.fn().mockResolvedValue([
            { family: "Zapfino" },
            { family: "Arial" },
            { family: "Arial" }, // duplicate family entry
            { family: "Inter" },
        ]);
        (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts = queryLocalFonts;
        const fonts = await getInstalledFontFamilies();
        expect(fonts).toEqual(["Arial", "Inter", "Zapfino"]);
    });

    it("falls back to probing when the API is missing (returns a usable list)", async () => {
        delete (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts;
        const fonts = await getInstalledFontFamilies();
        // In jsdom nothing measures differently, so the probe finds nothing —
        // but it must still resolve (empty list is fine) and never throw.
        expect(Array.isArray(fonts)).toBe(true);
    });

    it("respects denied local font permission without a second probe", async () => {
        (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts =
            vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError"));
        const probe = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
        expect(await getInstalledFontFamilies()).toEqual([]);
        expect(probe).not.toHaveBeenCalled();
    });

    it("caches: the second call does not re-enumerate", async () => {
        const queryLocalFonts = vi.fn().mockResolvedValue([{ family: "Arial" }]);
        (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts = queryLocalFonts;
        await getInstalledFontFamilies();
        await getInstalledFontFamilies();
        expect(queryLocalFonts).toHaveBeenCalledTimes(1);
    });
});
