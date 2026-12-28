// AI-24: a gateway can route different paths or API versions to unrelated
// services. Match the exact URL we send, including the path's case and any
// trailing slash. Do not infer the destination from the origin alone.
// Query names are unbounded (x-api-key, vendor-specific tokens, etc.). Allow
// only one public version selector. Mirror endpoint_is_valid in ai.rs.
const VERSION_QUERY = /^\?api-version=(?:v?[0-9]{1,4}(?:[.-][0-9]{1,4}){0,3}(?:-?(?:alpha|beta|preview)(?:\.?[0-9]{1,3})?)?|preview|latest)$/;

export function normalizeAIEndpoint(raw: string): string | null {
    try {
        const url = new URL(raw);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.includes("#")) return null;
        if (url.search && !VERSION_QUERY.test(url.search)) return null;
        return url.href;
    } catch { return null; }
}

export function isValidEndpoint(raw: string): boolean {
    return normalizeAIEndpoint(raw) !== null;
}
