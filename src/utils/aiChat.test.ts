import { describe, it, expect, vi } from "vitest";
import { buildAgentMessages, buildAskMessages, maskKeyLikeStrings, omitEmbeddedImages, parseEdits, streamChat, type ChatMessage } from "./aiChat";
import { aiFetch } from "./aiTransport";
import type { AIConfig } from "./aiAssist";

vi.mock("./aiTransport", () => ({ aiFetch: vi.fn() }));
const mockAiFetch = vi.mocked(aiFetch);

const cfg: AIConfig = {
    endpoint: "https://api.test/v1/chat/completions",
    model: "test-model",
    apiKey: "k",
};
const messages: ChatMessage[] = [{ role: "user", content: "hi" }];

/** Make aiFetch behave like the Rust transport: status first, then chunks. */
const streamResponse = (status: number, chunks: string[]) =>
    mockAiFetch.mockImplementation(async (_endpoint, _key, _body, opts) => {
        opts.onStatus?.(status);
        for (const chunk of chunks) opts.onChunk?.(chunk);
        return { status, body: chunks.join("") };
    });

describe("streamChat", () => {
    it("sends the canonical endpoint used by credential and chat storage", async () => {
        streamResponse(200, ['{"choices":[{"message":{"content":"ok"}}]}']);
        await streamChat(messages, { ...cfg, endpoint: "https://EXAMPLE.test:443/a/../tenant/v1?api-version=1" });
        expect(mockAiFetch.mock.calls.at(-1)?.[0]).toBe("https://example.test/tenant/v1?api-version=1");
    });

    it("rejects credential-bearing query parameters before transport", async () => {
        await expect(streamChat(messages, { ...cfg, endpoint: "https://example.test/v1?x-api-key=secret" })).rejects.toThrow();
        expect(mockAiFetch).not.toHaveBeenCalled();
    });

    it("emits SSE deltas through onToken and returns the full text", async () => {
        streamResponse(200, [
            'data: {"choices":[{"delta":{"content":"Hel"}}]}\n',
            // Two events in one chunk, plus the [DONE] sentinel.
            'data: {"choices":[{"delta":{"content":"lo"}}]}\ndata: [DONE]\n',
        ]);
        const tokens: string[] = [];
        const out = await streamChat(messages, cfg, { onToken: (d) => tokens.push(d) });
        expect(tokens).toEqual(["Hel", "lo"]);
        expect(out).toBe("Hello");
    });

    it("waits for a complete frame and accepts an explicit stop without a sentinel", async () => {
        streamResponse(200, [
            'data: {"choices":[{"delta":{"content":"Hel',
            'lo"},"finish_reason":"stop"}]}',
        ]);
        await expect(streamChat(messages, cfg)).resolves.toBe("Hello");
    });

    it("fails closed for missing, malformed, truncated or filtered replies", async () => {
        const partial = 'data: {"choices":[{"delta":{"content":"start"}}]}\n';
        for (const suffix of [
            "", "data: broken\ndata: [DONE]\n",
            'data: {"choices":[{"finish_reason":"length"}]}\ndata: [DONE]\n',
            'data: {"choices":[{"finish_reason":"content_filter"}]}\n',
        ]) {
            streamResponse(200, [partial, suffix]);
            await expect(streamChat(messages, cfg)).rejects.toThrow();
        }
        streamResponse(200, ['{"choices":[{"message":{"content":"short"},"finish_reason":"length"}]}']);
        await expect(streamChat(messages, cfg)).rejects.toThrow(/too long/);
    });

    it("requires a finished Ollama response even when the HTTP stream ends cleanly", async () => {
        const part = '{"message":{"content":"part"},"done":false}\n';
        streamResponse(200, [part]);
        await expect(streamChat(messages, cfg)).rejects.toThrow(/connection dropped/i);
        streamResponse(200, [part, '{"message":{"content":" two"},"done":true}\n']);
        await expect(streamChat(messages, cfg)).resolves.toBe("part two");
    });

    it("refuses explicit unfinished nonstream messages before showing a replacement", async () => {
        const message = { content: "partial reply" };
        for (const response of [
            { choices: [{ message, finish_reason: null }] },
            { choices: [{ message, finish_reason: "" }] },
            { choices: [{ message, finish_reason: "stop" }], done: false },
            { choices: [{ message, finish_reason: null }], done: true },
            { message, done: false },
            { message, done_reason: null },
            { message, done: null },
        ]) {
            const onToken = vi.fn();
            streamResponse(200, [JSON.stringify(response)]);
            await expect(streamChat(messages, cfg, { onToken })).rejects.toThrow();
            expect(onToken).not.toHaveBeenCalled();
        }
    });

    it("streams complete Ollama frames before EOF and keeps a split final frame", async () => {
        const tokens: string[] = [];
        mockAiFetch.mockImplementation(async (_endpoint, _key, _body, opts) => {
            opts.onStatus?.(200);
            const first = '{"message":{"content":"one"},"done":false}\r\n';
            const partial = '{"message":{"content":" tw';
            const last = 'o"},"done":true,"done_reason":"stop"}';
            opts.onChunk?.(first + partial);
            expect(tokens).toEqual(["one"]);
            opts.onChunk?.(last);
            return { status: 200, body: first + partial + last };
        });
        const result = await streamChat(messages, cfg, { onToken: (delta) => tokens.push(delta) });
        expect(result).toBe("one two");
        expect(tokens).toEqual(["one", " two"]);
    });

    it("does not accept malformed, overlong or post-terminal Ollama replies", async () => {
        const first = '{"message":{"content":"one"},"done":false}\n';
        const end = '{"message":{"content":"two"},"done":true}\n';
        for (const last of [
            "bad json", '{"message":{"content":"two"}}', '{"done":"true"}',
            '{"done":true,"done_reason":"length"}', '{"done":true,"done_reason":null}\n',
            '{"message":null,"done":false}\n' + end, end + end, end + first, end + "unexpected",
        ]) {
            streamResponse(200, [first, last]);
            await expect(streamChat(messages, cfg)).rejects.toThrow();
        }
        streamResponse(200, ["malformed\n", end]);
        await expect(streamChat(messages, cfg)).rejects.toThrow();
        streamResponse(200, [first, '{"done":true}\n']);
        await expect(streamChat(messages, cfg)).resolves.toBe("one");
        const onToken = vi.fn();
        streamResponse(200, [first, end]);
        await expect(streamChat(messages, cfg, { maxChars: 4, onToken })).rejects.toThrow(/too long/);
        expect(onToken.mock.calls).toEqual([["one"]]);
    });

    it("recognizes SSE framing fields and comments without treating them as JSON", async () => {
        streamResponse(200, [
            ": waiting\n\nevent: message\nid: 1\nretry: 3000\n",
            'data: {"choices":[{"delta":{"content":"Hello"}}]}\ndata: [DONE]\n',
        ]);
        await expect(streamChat(messages, cfg)).resolves.toBe("Hello");
    });

    it("rejects malformed or unrecognized deltas even before a valid [DONE]", async () => {
        const partial = 'data: {"choices":[{"delta":{"content":"part"}}]}\n';
        for (const frame of [
            {}, [], { choices: "bad" }, { choices: [] }, { choices: [null] }, { choices: [{}] },
            { choices: [{ delta: "missing content" }] },
            { choices: [{ delta: null }] },
            { choices: [{ delta: { content: null } }] },
            { choices: [{ delta: { content: [] } }] },
            { choices: [{ delta: { text: "lost" }, finish_reason: "stop" }] },
            { choices: [{ delta: { role: "assistant", text: "lost" } }] },
            { choices: [{ text: "lost", finish_reason: "stop" }] },
            { choices: [{ delta: { tool_calls: [{}] } }] },
            { choices: [{ message: { content: "not a delta" } }] },
        ]) {
            streamResponse(200, [partial, "data: " + JSON.stringify(frame) + "\ndata: [DONE]\n"]);
            await expect(streamChat(messages, cfg)).rejects.toThrow(/connection dropped/i);
        }
        streamResponse(200, [partial, "data: [DONE]\ninvalid trailing frame"]);
        await expect(streamChat(messages, cfg)).rejects.toThrow(/connection dropped/i);
    });

    it("accepts role, usage and filtering metadata without leaking reasoning", async () => {
        streamResponse(200, [
            'data: {"choices":[],"prompt_filter_results":[]}\n',
            'data: {"choices":[{"delta":{"role":"assistant","content":null}}]}\n',
            'data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\n',
            'data: {"choices":[{"delta":{"content":"answer"}}]}\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
            'data: {"choices":[],"usage":{"total_tokens":42}}\ndata: [DONE]\n',
        ]);
        await expect(streamChat(messages, cfg)).resolves.toBe("answer");
    });

    it("blocks a credential echoed by a successful reply before any matching token is visible", async () => {
        const apiKey = "opaque.test-secret";
        const echo = "Answer " + apiKey;
        const chunks = (tokens: string[]) => tokens.map((content) =>
            "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n");
        for (const reply of [
            [...chunks(["Answer ", "opaque.", "test-", "secret"]), "data: [DONE]\n"],
            [...chunks([...echo]), "data: [DONE]\n"],
            [JSON.stringify({ message: { content: echo }, done: true })],
            [JSON.stringify({ choices: [{ message: { content: echo } }] })],
        ]) {
            const tokens: string[] = [];
            streamResponse(200, reply);
            await expect(streamChat(messages, { ...cfg, apiKey }, { onToken: (d) => tokens.push(d) }))
                .rejects.toThrow(/sent your API key back/i);
            expect(tokens.join("")).not.toContain("opaque");
        }
    });

    it("releases innocent overlapping prefixes at completion and preserves short placeholders", async () => {
        for (const apiKey of ["a", "local", "ababa9876"]) {
            const text = "a local answer abababa";
            const tokens: string[] = [];
            streamResponse(200, [...Array.from(text, (content) =>
                "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n"), "data: [DONE]\n"]);
            await expect(streamChat(messages, { ...cfg, apiKey }, { onToken: (d) => tokens.push(d) })).resolves.toBe(text);
            expect(tokens.join("")).toBe(text);
        }
    });

    it("keeps a pretty-printed regular JSON reply compatible and emits it once", async () => {
        const onToken = vi.fn();
        streamResponse(200, [JSON.stringify({ choices: [{ message: { content: "whole" } }] }, null, 2) + "\n"]);
        await expect(streamChat(messages, cfg, { onToken })).resolves.toBe("whole");
        expect(onToken.mock.calls).toEqual([["whole"]]);
    });

    it("omits wrapped image payloads from pasted requests and prior turns, too", async () => {
        const image = '<img src="data:image/png;base64,AAAA \r\n  BBBB\nCCCC">';
        streamResponse(200, ['{"choices":[{"message":{"content":"ok"}}]}']);
        const prompts = buildAskMessages([{ role: "assistant", content: image }], image, image, image);
        await streamChat(prompts, cfg);
        const sent = mockAiFetch.mock.calls[0][2];
        expect(sent).not.toMatch(/data:image|AAAA|BBBB|CCCC/);
        expect(sent.match(/image-omitted/g)).toHaveLength(4);
    });

    it("removes an arbitrary echoed API key before a provider error reaches the UI", async () => {
        const secret = "test-opaque-secret";
        for (const status of [403, 200]) {
            const payload = JSON.stringify({ error: { message: "Refused " + secret } });
            streamResponse(status, [status === 200 ? "data: " + payload + "\n" : payload]);
            await expect(streamChat(messages, { ...cfg, apiKey: secret })).rejects.toThrow(/Refused \[redacted\]/);
        }
    });

    it("falls back to a single onToken when the endpoint ignores stream:true", async () => {
        streamResponse(200, [JSON.stringify({ choices: [{ message: { content: "whole reply" } }] })]);
        const tokens: string[] = [];
        const out = await streamChat(messages, cfg, { onToken: (d) => tokens.push(d) });
        expect(tokens).toEqual(["whole reply"]);
        expect(out).toBe("whole reply");
    });

    it("maps a non-OK status to a clear message, with the body's reason below", async () => {
        streamResponse(500, ["upstream exploded"]);
        await expect(streamChat(messages, cfg)).rejects.toThrow(
            "The AI service is having problems (500). Try again in a few minutes.\nupstream exploded"
        );
    });

    it("propagates an AbortError from the transport", async () => {
        mockAiFetch.mockRejectedValue(new DOMException("The operation was aborted.", "AbortError"));
        await expect(streamChat(messages, cfg)).rejects.toMatchObject({ name: "AbortError" });
    });
});

describe("maskKeyLikeStrings", () => {
    it("redacts bearer credentials echoed back in an error body", () => {
        expect(maskKeyLikeStrings("Unauthorized: Bearer sk-proj-abc123DEF456ghi789")).toBe(
            "Unauthorized: Bearer [redacted]",
        );
        expect(maskKeyLikeStrings("api-key: supersecretvalue123")).toBe("api-key [redacted]");
    });

    it("redacts common vendor key shapes anywhere in the snippet", () => {
        expect(maskKeyLikeStrings("bad key sk-abcdef1234567890 supplied")).toBe("bad key [redacted] supplied");
        expect(maskKeyLikeStrings("key AIzaSyA123456789_-xyz refused")).toBe("key [redacted] refused");
    });

    it("leaves ordinary error text untouched", () => {
        expect(maskKeyLikeStrings("model 'gpt-x' does not exist")).toBe("model 'gpt-x' does not exist");
    });
});

describe("parseEdits", () => {
    const block = (s: string, r: string) => `<<<<<<< SEARCH\n${s}\n=======\n${r}\n>>>>>>> REPLACE`;

    it("applies a single SEARCH/REPLACE block", () => {
        const doc = "# Title\n\nHello world.\n";
        const res = parseEdits(block("Hello world.", "Hello, brave new world!"), doc);
        expect(res.hasEdits).toBe(true);
        expect(res.applied).toBe(1);
        expect(res.failed).toBe(0);
        expect(res.proposedDoc).toBe("# Title\n\nHello, brave new world!\n");
    });

    it("applies multiple blocks in order", () => {
        const doc = "alpha\nbravo\ncharlie\n";
        const resp = block("alpha", "ALPHA") + "\n" + block("charlie", "CHARLIE");
        const res = parseEdits(resp, doc);
        expect(res.applied).toBe(2);
        expect(res.proposedDoc).toBe("ALPHA\nbravo\nCHARLIE\n");
    });

    it.each(["\n", "\r\n"])("does not let a deletion absorb a second edit with %j endings", (eol) => {
        const response = ["Two changes.", "<<<<<<< SEARCH", "alpha", "=======", ">>>>>>> REPLACE",
            "<<<<<<< SEARCH", "charlie", "=======", "CHARLIE", "delta", ">>>>>>> REPLACE"].join(eol);
        expect(parseEdits(response, ["alpha", "bravo", "charlie"].join(eol))).toEqual({
            proposedDoc: ["", "bravo", "CHARLIE", "delta"].join(eol),
            applied: 2, failed: 0, explanation: "Two changes.", hasEdits: true,
        });
    });

    it("keeps an unterminated block from swallowing another block or becoming a full rewrite", () => {
        const malformed = "<<<<<<< SEARCH\nalpha\n=======\nunfinished\n";
        expect(parseEdits(malformed + block("bravo", "B"), "alpha bravo")).toMatchObject({
            proposedDoc: "alpha B", applied: 1, failed: 1, hasEdits: true,
        });
        expect(parseEdits(malformed, "alpha")).toMatchObject({
            proposedDoc: "alpha", applied: 0, failed: 1, hasEdits: true,
        });
    });

    it("refuses ambiguous Setext separator lines on either side of an edit", () => {
        const heading = "Title\n=======\nParagraph";
        for (const response of [block(heading, "Changed"), block("Title", heading)]) {
            expect(parseEdits(response, heading)).toMatchObject({
                proposedDoc: heading, applied: 0, failed: 1, hasEdits: true,
            });
        }
        expect(parseEdits(block(heading, "Changed") + "\n" + block("Paragraph", "Body"), heading))
            .toMatchObject({ proposedDoc: "Title\n=======\nBody", failed: 1, applied: 1 });
    });

    it("counts a non-matching block as failed and leaves it out", () => {
        const doc = "one two three";
        const res = parseEdits(block("nonexistent", "x"), doc);
        expect(res.applied).toBe(0);
        expect(res.failed).toBe(1);
        expect(res.proposedDoc).toBe(doc);
    });

    it("treats a plain answer (no blocks) as not-an-edit", () => {
        const res = parseEdits("This document is about robots.", "anything");
        expect(res.hasEdits).toBe(false);
        expect(res.explanation).toContain("robots");
    });

    it("separates the summary sentence from the blocks", () => {
        const resp = "Tightened the intro.\n" + block("old", "new");
        const res = parseEdits(resp, "old text");
        expect(res.applied).toBe(1);
        expect(res.explanation).toBe("Tightened the intro.");
    });

    it("rewrites the whole document when SEARCH is the entire doc", () => {
        const doc = "completely\nold\ncontent";
        const res = parseEdits(block(doc, "brand new content"), doc);
        expect(res.proposedDoc).toBe("brand new content");
    });

    it("matches CRLF and trailing whitespace while preserving surrounding source", () => {
        const doc = "prefix\r\nalpha  \r\nbravo\r\nsuffix";
        const result = parseEdits(block("alpha\nbravo", "ALPHA\nBRAVO"), doc);
        expect(result.proposedDoc).toBe("prefix\r\nALPHA\r\nBRAVO\r\nsuffix");
        expect(result.applied).toBe(1);
    });
    it("does not turn a whitespace-only mismatch into a partial word replacement", () => {
        for (const [doc, search] of [
            ["catalog", "cat "], ["bobcat", "cat  "], ["cat_1", "cat\t"], ["cat.", "cat "],
            ["déjà  \r\nbravo", "jà\nbravo"], ["alpha  \r\nbravo2", "alpha\nbravo"],
            ["𝔸beta  \nnext", "beta\nnext"], ["alpha\r\n你好", "alpha\n你"],
        ]) {
            expect(parseEdits(block(search, "dog"), doc)).toMatchObject({ proposedDoc: doc, applied: 0, failed: 1 });
        }
        expect(parseEdits(block("cat", "dog"), "catalog").proposedDoc).toBe("dogalog");
        expect(parseEdits(block("one\ntwo", "1 and 2"), "Start one   \r\ntwo done").proposedDoc).toBe("Start 1 and 2 done");
    });
    it("refuses ambiguous exact and normalized passages and empty searches", () => {
        for (const [doc, search] of [["same same", "same"], ["same  \r\nnext\r\nsame\r\nnext", "same\nnext"], ["abc", ""]]) {
            const result = parseEdits(block(search, "replacement"), doc);
            expect(result.proposedDoc).toBe(doc);
            expect(result.applied).toBe(0);
            expect(result.failed).toBe(1);
        }
    });
    it("does not fuzzy-match different prose", () => {
        expect(parseEdits(block("nearly the original", "new"), "nearly original").applied).toBe(0);
    });
});

describe("buildAskMessages", () => {
    it("puts the system prompt first and the document only in the latest turn", () => {
        const history = [
            { role: "user" as const, content: "hi" },
            { role: "assistant" as const, content: "hello" },
        ];
        const msgs = buildAskMessages(history, "# My Note\nbody", "", "summarize it");

        expect(msgs[0].role).toBe("system");
        // History is carried through verbatim and stays document-free (token efficiency).
        expect(msgs.some((m) => m.content === "hi")).toBe(true);
        expect(history.every((h) => !h.content.includes("My Note"))).toBe(true);

        const last = msgs[msgs.length - 1];
        expect(last.role).toBe("user");
        expect(last.content).toContain("# My Note");
        expect(last.content).toContain("summarize it");
    });

    it("includes the selected passage when present", () => {
        const msgs = buildAskMessages([], "full document text", "the selected bit", "what is this");
        const last = msgs[msgs.length - 1];
        expect(last.content).toContain("the selected bit");
        expect(last.content.toLowerCase()).toContain("selected");
    });

    it("checks selection offsets against complete embedded images in both panel modes", () => {
        const note = 'Example\n<img src="data:image/png;base64,Example\nSecretTail=="> after';
        for (const build of [buildAskMessages, buildAgentMessages]) {
            const prompt = (selection: string, start?: number) => build([], note, selection, "question", start).at(-1)!.content;
            const inside = note.lastIndexOf("Example");
            expect(prompt("SecretTail", note.indexOf("SecretTail"))).not.toContain("SecretTail");
            expect(prompt(note.slice(inside), inside)).toContain('image-omitted"> after');
            expect(prompt("Example", inside).match(/Example/g)).toHaveLength(1);
            expect(prompt("Example", 0).match(/Example/g)).toHaveLength(2);
            expect(prompt("Example").match(/Example/g)).toHaveLength(1);
            expect(prompt("SecretTail", 0)).not.toContain("SecretTail");
        }
    });

    it("omits embedded images from HTML, reference and titled-image contexts", () => {
        const data = "data:image/png;base64,AAAA";
        const note = `<img src="${data}">\n[art]: ${data}\n![photo](${data} "title")`;
        const payload = buildAskMessages([], note, "", "summarize").at(-1)!.content;
        expect(payload).not.toContain(data);
        expect(payload.split("image-omitted")).toHaveLength(4);
    });

    it("omits quoted and wrapped data without swallowing neighboring paragraphs or titles", () => {
        const wrapped = "data:image/svg+xml;charset=utf-8;base64,\r\n AAAA \n\tBBBB==";
        expect(omitEmbeddedImages("<img src='" + wrapped + "' alt='logo'>")).toBe("<img src='image-omitted' alt='logo'>");
        expect(omitEmbeddedImages("![alt](" + wrapped + ' "title") text')).toBe('![alt](image-omitted "title") text');
        expect(omitEmbeddedImages("[ref]: data:image/png;base64,AAAA\n\nA paragraph"))
            .toBe("[ref]: image-omitted\n\nA paragraph");
    });

    it("parses empty REPLACE deletion blocks and strips inline data URIs from AI context", () => {
        const deleted = parseEdits("<<<<<<< SEARCH\nremove me\n=======\n>>>>>>> REPLACE\n", "before\nremove me\nafter");
        expect(deleted.hasEdits).toBe(true);
        expect(deleted.applied).toBe(1);
        expect(deleted.proposedDoc).toBe("before\n\nafter");

        const msgs = buildAskMessages([], "before ![](data:image/png;base64,AAAA) after", "", "summarize");
        const userMsg = msgs[msgs.length - 1];
        expect(userMsg.content).not.toContain("data:image/png;base64");
        expect(userMsg.content).toContain("image-omitted");
    });
});
