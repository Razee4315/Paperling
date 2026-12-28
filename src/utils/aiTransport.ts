// Why Rust instead of fetch: the webview origin is https://tauri.localhost, so
// every AI call is cross-origin and most OpenAI-compatible servers fail the
// CORS preflight that browsers require (curl has no CORS, hence "works in
// curl"); plain-http LAN endpoints are additionally blocked by CSP. Routing
// through reqwest in Rust gives curl parity. AI-01.

import { Channel, invoke } from "@tauri-apps/api/core";

/** Events streamed back from the `ai_request` Rust command. */
type AiEvent =
    | { type: "status"; status: number }
    | { type: "chunk"; data: string }
    | { type: "done" };

export interface AiHttpResponse {
    status: number;
    body: string;
}

// AI-29: the native process can outlive this webview. Start each counter
// at a different offset so a late cancel from a former view cannot routinely
// match the new view's first request. The IPC contract uses a u32.
let nextRequestId = Math.floor(Math.random() * 0x1_0000_0000);

/**
 * POST `body` to the AI endpoint via the Rust transport. Resolves with the
 * status and full body once the response has been fully streamed; `onChunk`
 * and `onStatus` fire along the way for streaming consumers. Non-2xx statuses
 * resolve normally (callers map them to their own messages); network
 * failures, timeouts, and aborts reject.
 */
export async function aiFetch(
    endpoint: string,
    apiKey: string,
    body: string,
    opts: {
        signal?: AbortSignal;
        connectTimeoutMs: number;
        totalTimeoutMs?: number;
        onChunk?: (text: string) => void;
        onStatus?: (status: number) => void;
    }
): Promise<AiHttpResponse> {
    const abortError = () => new DOMException("The operation was aborted.", "AbortError");
    if (opts.signal?.aborted) throw abortError();

    nextRequestId = (nextRequestId + 1) >>> 0;
    const id = nextRequestId;
    let status = 0;
    let responseBody = "";
    let finished = false;
    let markDone: () => void = () => {};
    let interrupt!: (reason: unknown) => void;
    // The IPC command can outlive the view or be waiting for registration.
    // Stop accepting callbacks and return to the UI as soon as we abort.
    const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
    // Channel messages ride a separate IPC lane from the invoke response, so
    // the command can resolve before the last events land — wait for the
    // explicit Done marker before trusting the accumulated body.
    const done = new Promise<void>((resolve) => {
        markDone = resolve;
    });

    // An error thrown by the caller's handler (an SSE `error` event from the
    // provider) ends inside the Channel, which only logs it: the request then
    // resolved normally and a reply cut off by "quota exceeded" was shown as a
    // complete answer. Keep the first one, stop the request, and fail with it.
    // AI-15.
    let handlerError: { error: unknown } | null = null;
    const handle = (event: AiEvent) => {
        if (event.type === "status") {
            status = event.status;
            opts.onStatus?.(event.status);
        } else if (event.type === "chunk") {
            responseBody += event.data;
            opts.onChunk?.(event.data);
        } else {
            markDone();
        }
    };
    const channel = new Channel<AiEvent>();
    channel.onmessage = (event) => {
        if (finished || handlerError || opts.signal?.aborted) return;
        try {
            handle(event);
        } catch (error) {
            handlerError = { error };
            interrupt(error);
            void invoke("ai_cancel", { id }).catch(() => {});
        }
    };
    const throwHandlerError = () => {
        if (handlerError) throw handlerError.error;
    };

    const onAbort = () => {
        interrupt(abortError());
        void invoke("ai_cancel", { id }).catch(() => {});
    };
    opts.signal?.addEventListener("abort", onAbort);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const request = invoke("ai_request", {
            id,
            endpoint,
            apiKey: apiKey || null,
            body,
            connectTimeoutMs: opts.connectTimeoutMs,
            totalTimeoutMs: opts.totalTimeoutMs ?? null,
            channel,
        });
        await Promise.race([request, interrupted]);
        // A lost Done is an incomplete reply, even if some valid text made
        // it through first. Never hand that partial reply to the editor.
        await Promise.race([
            done,
            interrupted,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("AI response stream failed: missing completion")), 5000);
            }),
        ]);
        if (!status) throw new Error("AI response stream failed: missing status");
        // An abort after the native request finished cannot change its
        // result. Without this check, a stale suggestion could
        // surface in a bubble the user already dismissed.
        if (opts.signal?.aborted) throw abortError();
        throwHandlerError();
    } catch (e) {
        if (!opts.signal?.aborted) throwHandlerError();
        // Tauri command rejections are plain strings, not Errors.
        const msg = String(e);
        if (msg === "cancelled" || opts.signal?.aborted) throw abortError();
        throw e instanceof Error ? e : new Error(msg);
    } finally {
        finished = true;
        if (timer !== undefined) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
    }

    return { status, body: responseBody };
}
