import { t } from "../i18n";

export interface AIConfig {
    endpoint: string;
    model: string;
    apiKey: string;
}

export function isValidEndpoint(raw: string): boolean {
    try { return ["http:", "https:"].includes(new URL(raw).protocol); }
    catch { return false; }
}

export function isLoopbackHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
    return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** AI-04: keyless LAN models are supported, but credentials must never cross
 * the network in cleartext. Both editor actions and chat use this guard. */
export function endpointLeaksKey(endpoint: string, apiKey: string | undefined | null): boolean {
    if (!apiKey) return false;
    try {
        const url = new URL(endpoint);
        return url.protocol === "http:" && !isLoopbackHost(url.hostname);
    } catch { return false; }
}

/** Who gets the text, shown where it is sent from. AI-18. */
export function aiDestination(endpoint: string): string {
    try {
        const url = new URL(endpoint);
        return isLoopbackHost(url.hostname) ? t("aiPanel.staysLocal") : t("aiPanel.sentTo", { host: url.host });
    } catch { return ""; }
}
