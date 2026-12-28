import { t } from "../i18n";

export interface AIConfig {
    endpoint: string;
    model: string;
    apiKey: string;
}

export { isValidEndpoint, normalizeAIEndpoint } from "./aiEndpoint";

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
        if (isLoopbackHost(url.hostname)) return t("aiPanel.staysLocal");
        // AI-46. A keyless LAN model can still receive private text in
        // cleartext. Warn before sending and keep route details private.
        if (url.protocol === "http:") {
            const warning = t("settings.aiPrivacyLead") + t("settings.aiPrivacyUnencrypted");
            return `${warning} · ${t("aiPanel.sentTo", { host: url.origin })}`;
        }
        return t("aiPanel.sentTo", { host: url.host });
    } catch { return ""; }
}
