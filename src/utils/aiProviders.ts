// Provider presets for the AI settings page: picking one fills the endpoint
// and a sensible default model, leaving only the API key to paste. Every
// preset speaks the OpenAI Chat Completions protocol (Gemini through its
// OpenAI-compatibility layer), which is the one protocol the app implements,
// so no per-provider request code exists or is needed. AI-05.

export interface AIProvider {
    id: string;
    name: string;
    endpoint: string;
    defaultModel: string;
    /** Shown under the API key field while this provider is selected. */
    keyHint: string;
    /** Local providers need no key; relaxes the field's placeholder. */
    keyOptional?: boolean;
}

export const AI_PROVIDERS: AIProvider[] = [
    {
        id: "gemini",
        name: "Google Gemini",
        endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        defaultModel: "gemini-3.6-flash",
        keyHint: "Get a free key at aistudio.google.com/apikey and paste it above.",
    },
    {
        id: "openai",
        name: "OpenAI",
        endpoint: "https://api.openai.com/v1/chat/completions",
        defaultModel: "gpt-4o-mini",
        keyHint: "Create a key at platform.openai.com/api-keys and paste it above.",
    },
    {
        id: "ollama",
        name: "Ollama (local)",
        endpoint: "http://localhost:11434/v1/chat/completions",
        defaultModel: "llama3.2",
        keyHint: "No key needed. Everything stays on your machine.",
        keyOptional: true,
    },
    {
        id: "lmstudio",
        name: "LM Studio (local)",
        endpoint: "http://localhost:1234/v1/chat/completions",
        // LM Studio has no universal model id — recent versions route unknown
        // names to the loaded model, older ones want the model's API identifier.
        defaultModel: "local-model",
        keyHint: "No key needed. Start the server in LM Studio's Developer tab; set Model to the loaded model's API identifier if requests are rejected.",
        keyOptional: true,
    },
    {
        id: "rapidmlx",
        name: "Rapid-MLX (local)",
        endpoint: "http://127.0.0.1:8000/v1/chat/completions",
        // "default" routes to whichever model the server was started with.
        defaultModel: "default",
        keyHint: "No key needed. On an Apple Silicon Mac, start the server with: rapid-mlx --no-telemetry serve qwen3.5-4b-4bit --port 8000",
        keyOptional: true,
    },
];

/**
 * The presets worth offering on this computer. Rapid-MLX only runs on Apple
 * Silicon, so on Windows, Linux and phones it was an entry that could never
 * work. It stays listed wherever it is already set up, so nobody's setting
 * turns into "Custom" by itself. AI-17.
 */
export function visibleProviders(endpoint = "", userAgent = navigator.userAgent): AIProvider[] {
    const mac = /Macintosh/.test(userAgent) && !/Mobile/.test(userAgent);
    const current = matchProvider(endpoint)?.id;
    return AI_PROVIDERS.filter((p) => p.id !== "rapidmlx" || mac || current === "rapidmlx");
}

const normalize = (url: string) => url.trim().replace(/\/+$/, "");

/** The preset whose endpoint matches, or null (empty or hand-configured). */
export function matchProvider(endpoint: string): AIProvider | null {
    const e = normalize(endpoint);
    if (!e) return null;
    return AI_PROVIDERS.find((p) => normalize(p.endpoint) === e) ?? null;
}
