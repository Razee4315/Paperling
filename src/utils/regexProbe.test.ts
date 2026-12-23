import { afterEach, describe, expect, it, vi } from "vitest";
import { isRegexTooSlow } from "./regexProbe";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const workers: Array<{ onmessage?: (event: { data: string }) => void; postMessage: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> }> = [];
const stubWorker = () => vi.stubGlobal("Worker", class {
    onmessage?: (event: { data: string }) => void;
    postMessage = vi.fn();
    terminate = vi.fn();
    constructor() { workers.push(this); }
});

describe("isRegexTooSlow (FIND-10)", () => {
    it("gives up on a pattern that does not finish, and ends its worker", async () => {
        vi.useFakeTimers();
        stubWorker();
        const verdict = isRegexTooSlow(["text"], "(\\w+\\s*)+:", false);
        // A slow PC starting the worker is not a slow pattern.
        vi.advanceTimersByTime(3000);
        workers.at(-1)!.onmessage!({ data: "ready" });
        vi.advanceTimersByTime(1000);
        expect(await verdict).toBe(true);
        expect(workers.at(-1)!.terminate).toHaveBeenCalled();
    });

    it("lets a pattern through once it finished, and skips the detour when nothing repeats", async () => {
        stubWorker();
        const verdict = isRegexTooSlow(["text"], "a+", false);
        workers.at(-1)!.onmessage!({ data: "ready" });
        workers.at(-1)!.onmessage!({ data: "done" });
        expect(await verdict).toBe(false);
        const before = workers.length;
        expect(await isRegexTooSlow(["text"], "cat|dog", false)).toBe(false);
        expect(workers).toHaveLength(before);
    });
});
