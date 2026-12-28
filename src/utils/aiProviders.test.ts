import { describe, it, expect } from "vitest";
import { AI_PROVIDERS, matchProvider, visibleProviders } from "./aiProviders";

describe("visibleProviders (AI-17)", () => {
    const ids = (endpoint: string, ua: string) => visibleProviders(endpoint, ua).map((p) => p.id);
    const windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
    const rapid = AI_PROVIDERS.find((p) => p.id === "rapidmlx")!.endpoint;

    it("offers Rapid-MLX on a Mac, or where it is already set up", () => {
        expect(ids("", mac)).toContain("rapidmlx");
        expect(ids("", windows)).not.toContain("rapidmlx");
        expect(ids(rapid, windows)).toContain("rapidmlx");
        expect(ids("", windows)).toHaveLength(AI_PROVIDERS.length - 1);
    });
});

describe("matchProvider", () => {
    it("matches every preset by its own endpoint", () => {
        for (const p of AI_PROVIDERS) {
            expect(matchProvider(p.endpoint)?.id).toBe(p.id);
        }
    });

    it("tolerates surrounding whitespace and trailing slashes", () => {
        expect(matchProvider("  https://api.openai.com/v1/chat/completions/ ")?.id).toBe("openai");
        expect(matchProvider("https://API.OPENAI.COM:443/v1/chat/completions")?.id).toBe("openai");
        expect(matchProvider("https://api.openai.com/v1/chat/completions?x-api-key=secret")).toBeNull();
    });

    it("matches LM Studio's default local server address", () => {
        const p = matchProvider("http://localhost:1234/v1/chat/completions");
        expect(p?.id).toBe("lmstudio");
        expect(p?.keyOptional).toBe(true);
    });

    it("matches Rapid-MLX's default local server address", () => {
        const p = matchProvider("http://127.0.0.1:8000/v1/chat/completions");
        expect(p?.id).toBe("rapidmlx");
        expect(p?.keyOptional).toBe(true);
    });

    it("returns null for empty and hand-configured endpoints", () => {
        expect(matchProvider("")).toBeNull();
        expect(matchProvider("   ")).toBeNull();
        expect(matchProvider("https://my-proxy.example.com/v1/chat/completions")).toBeNull();
    });

    it("every preset endpoint is a valid https/http URL", () => {
        for (const p of AI_PROVIDERS) {
            const u = new URL(p.endpoint);
            expect(["http:", "https:"]).toContain(u.protocol);
        }
    });
});
