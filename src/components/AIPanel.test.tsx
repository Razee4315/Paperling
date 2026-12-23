import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AIPanel } from "./AIPanel";
import { streamChat } from "../utils/aiChat";
import { getChatSessions } from "../utils/persistence";
import { openUrl } from "@tauri-apps/plugin-opener";

vi.mock("../utils/aiChat", async (original) => ({ ...await original<typeof import("../utils/aiChat")>(), streamChat: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
const props = { isOpen: true, onClose: vi.fn(), note: "old text", docKey: "tab-1", fileName: "a.md", selectionText: "", aiConfig: { endpoint: "http://localhost:1234/v1/chat/completions", model: "local", apiKey: "" }, width: 400, onWidthChange: vi.fn() };
afterEach(() => { cleanup(); localStorage.clear(); vi.resetAllMocks(); });
async function send(text: string) {
    fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull());
}

it("edits in the composer, cancels without changing history, then replaces later turns on send", async () => {
    vi.mocked(streamChat).mockImplementation(async (_messages, _cfg, opts) => { opts?.onToken?.("answer"); return "answer"; });
    render(<AIPanel {...props} />);
    await send("first");
    await send("second");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("first");
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("draft");
    expect(screen.getByText("second")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    await send("corrected");
    expect(screen.queryByText("second")).toBeNull();
    const outgoing = vi.mocked(streamChat).mock.calls.at(-1)![0];
    expect(outgoing).toHaveLength(2);
    expect(outgoing[1].content).toContain("corrected");
    await waitFor(() => expect(getChatSessions()[0].messages.map((message) => message.content)).toEqual(["corrected", "answer"]));
});

it("regenerates the latest reply without duplicating the question or losing the draft", async () => {
    const discard = vi.fn();
    vi.mocked(streamChat).mockImplementation(async (_messages, _cfg, opts) => { opts?.onToken?.("answer"); return "answer"; });
    render(<AIPanel {...props} onDiscardEdit={discard} />);
    await send("question");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "next draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Regenerate reply" }));
    await waitFor(() => expect(vi.mocked(streamChat)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(streamChat).mock.calls[1][0]).toHaveLength(2);
    expect(screen.getAllByText("question")).toHaveLength(1);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("next draft");
    expect(discard).toHaveBeenCalledTimes(2);
});

it("explains a reply without edits and offers a review only after an explicit click", async () => {
    const propose = vi.fn();
    vi.mocked(streamChat).mockImplementation(async (_messages, _cfg, opts) => { opts?.onToken?.("# Replacement"); return "# Replacement"; });
    render(<AIPanel {...props} onProposeEdit={propose} />);
    fireEvent.click(screen.getByRole("button", { name: "agent", exact: true }));
    await send("rewrite the document");
    expect(screen.getByText(/No document changes were proposed/)).toBeInTheDocument();
    expect(propose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Review full reply as replacement document" }));
    expect(propose).toHaveBeenCalledWith("# Replacement");
});

it("rejects a stale Agent response after switching to a tab with identical text", async () => {
    const propose = vi.fn();
    let finish!: (reply: string) => void;
    vi.mocked(streamChat).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { rerender } = render(<AIPanel {...props} onProposeEdit={propose} />);
    fireEvent.click(screen.getByRole("button", { name: "agent", exact: true }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "rewrite" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    rerender(<AIPanel {...props} docKey="tab-2" onProposeEdit={propose} />);
    await act(async () => finish("<<<<<<< SEARCH\nold text\n=======\nnew text\n>>>>>>> REPLACE"));
    expect(propose).not.toHaveBeenCalled();
    expect(screen.getByText(/document changed while/)).toBeInTheDocument();
});

it("ignores late tokens and completion from an aborted previous chat", async () => {
    let finish!: (reply: string) => void;
    let token!: (delta: string) => void;
    vi.mocked(streamChat).mockImplementation((_messages, _cfg, opts) => { token = opts!.onToken!; return new Promise((resolve) => { finish = resolve; }); });
    render(<AIPanel {...props} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "old question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await act(async () => { token("stale reply"); finish("stale reply"); });
    expect(screen.queryByText("stale reply")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull();
});

it("keeps the previous transcript when regeneration fails before producing a token", async () => {
    vi.mocked(streamChat).mockImplementationOnce(async (_messages, _cfg, opts) => { opts?.onToken?.("saved answer"); return "saved answer"; });
    render(<AIPanel {...props} />);
    await send("question");
    vi.mocked(streamChat).mockRejectedValueOnce(new Error("Endpoint unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "Regenerate reply" }));
    await screen.findByText("Endpoint unavailable");
    expect(screen.getByText("saved answer")).toBeInTheDocument();
    await waitFor(() => expect(getChatSessions()[0].messages.at(-1)?.content).toBe("saved answer"));
});

it("keeps the saved answer when regeneration fails after streaming a partial replacement", async () => {
    vi.mocked(streamChat).mockImplementationOnce(async (_messages, _cfg, opts) => { opts?.onToken?.("saved answer"); return "saved answer"; });
    render(<AIPanel {...props} />);
    await send("question");
    vi.mocked(streamChat).mockImplementationOnce(async (_messages, _cfg, opts) => {
        opts?.onToken?.("unfinished replacement");
        throw new Error("Connection interrupted");
    });
    fireEvent.click(screen.getByRole("button", { name: "Regenerate reply" }));
    await screen.findByText("Connection interrupted");
    expect(screen.getByText("saved answer")).toBeInTheDocument();
    expect(screen.queryByText("unfinished replacement")).toBeNull();
    await waitFor(() => expect(getChatSessions()[0].messages.map((message) => message.content)).toEqual(["question", "saved answer"]));
});

it("restores later turns and the edited composer after an edited prompt fails mid-stream", async () => {
    vi.mocked(streamChat).mockImplementation(async (_messages, _cfg, opts) => { opts?.onToken?.("saved answer"); return "saved answer"; });
    render(<AIPanel {...props} />);
    await send("first question");
    await send("second question");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "next draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    vi.mocked(streamChat).mockImplementationOnce(async (_messages, _cfg, opts) => {
        opts?.onToken?.("unfinished replacement");
        throw new Error("Connection interrupted");
    });
    await send("corrected first question");
    expect(screen.getByText("first question")).toBeInTheDocument();
    expect(screen.getByText("second question")).toBeInTheDocument();
    expect(screen.queryByText("unfinished replacement")).toBeNull();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("corrected first question");
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("next draft");
    await waitFor(() => expect(getChatSessions()[0].messages.map((message) => message.content)).toEqual(["first question", "saved answer", "second question", "saved answer"]));
});

it("restores a regenerated answer when Stop races with transport completion", async () => {
    vi.mocked(streamChat).mockImplementationOnce(async (_messages, _cfg, opts) => { opts?.onToken?.("saved answer"); return "saved answer"; });
    render(<AIPanel {...props} />);
    await send("question");
    let finish!: (reply: string) => void;
    vi.mocked(streamChat).mockImplementationOnce((_messages, _cfg, opts) => {
        opts?.onToken?.("unfinished replacement");
        return new Promise((resolve) => { finish = resolve; });
    });
    fireEvent.click(screen.getByRole("button", { name: "Regenerate reply" }));
    expect(screen.getByText("unfinished replacement")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
    await act(async () => finish("unfinished replacement"));
    expect(screen.getByText("saved answer")).toBeInTheDocument();
    expect(screen.queryByText("unfinished replacement")).toBeNull();
    await waitFor(() => expect(getChatSessions()[0].messages.at(-1)?.content).toBe("saved answer"));
});

it("preserves the original chat in history when starting a new chat during regeneration", async () => {
    vi.mocked(streamChat).mockImplementationOnce(async (_messages, _cfg, opts) => { opts?.onToken?.("saved answer"); return "saved answer"; });
    render(<AIPanel {...props} />);
    await send("question");
    let finish!: (reply: string) => void;
    vi.mocked(streamChat).mockImplementationOnce((_messages, _cfg, opts) => {
        opts?.onToken?.("unfinished replacement");
        return new Promise((resolve) => { finish = resolve; });
    });
    fireEvent.click(screen.getByRole("button", { name: "Regenerate reply" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await act(async () => finish("unfinished replacement"));
    expect(getChatSessions()[0].messages.map((message) => message.content)).toEqual(["question", "saved answer"]);
    expect(screen.queryByText("unfinished replacement")).toBeNull();
});

it("does not leave an empty reply showing Thinking after the request completed", async () => {
    vi.mocked(streamChat).mockResolvedValue("");
    render(<AIPanel {...props} />);
    await send("question");
    expect(screen.getByText(/sent back an empty reply/)).toBeInTheDocument();
    expect(screen.queryByText("Thinking…")).toBeNull();
});

// --- AI-10: assistant markdown gets the document preview's handling. ---

it("blocks a remote image in a reply while 'Load remote images' is off", async () => {
    localStorage.setItem("paperling:remoteImages", "false");
    vi.mocked(streamChat).mockImplementation(async (_m, _c, opts) => {
        opts?.onToken?.("![beacon](https://evil.com/pixel.png)");
        return "![beacon](https://evil.com/pixel.png)";
    });
    render(<AIPanel {...props} />);
    await send("draw me a picture");
    expect(screen.getByText(/Remote image not loaded/)).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
});

it("loads a remote image in a reply only when asked to, even with 'Load remote images' on (AI-10)", async () => {
    localStorage.setItem("paperling:remoteImages", "true");
    vi.mocked(streamChat).mockImplementation(async (_m, _c, opts) => {
        opts?.onToken?.("![pic](https://example.com/pic.png)");
        return "![pic](https://example.com/pic.png)";
    });
    render(<AIPanel {...props} />);
    await send("draw me a picture");
    // A hostile note could have the model put the user's text in this address.
    expect(screen.queryByRole("img")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load image" }));
    expect(screen.getByRole("img", { name: "pic" })).toHaveAttribute("src", "https://example.com/pic.png");
});

it("offers to report an answer, without putting any of it in the address (AI-18)", async () => {
    vi.mocked(openUrl).mockResolvedValue(undefined);
    vi.mocked(streamChat).mockImplementation(async (_m, _c, opts) => { opts?.onToken?.("bad words"); return "bad words"; });
    render(<AIPanel {...props} />);
    await send("say something");
    expect(screen.getByText(/^Sent to |^Stays on this computer/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Report a harmful or wrong AI answer" }));
    expect(openUrl).toHaveBeenLastCalledWith("https://github.com/Razee4315/Paperling/issues/new?template=ai_output.yml");
});

it("ignores Escape pressed elsewhere, and Enter that accepts a word (PANEL-03)", () => {
    const onClose = vi.fn();
    render(<AIPanel {...props} onClose={onClose} />);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "\u65e5\u672c" } });
    vi.mocked(streamChat).mockClear();
    fireEvent.keyDown(box, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(streamChat).not.toHaveBeenCalled();
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    box.focus();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
});

it("opens a link in a reply through the OS opener instead of navigating", async () => {
    vi.mocked(openUrl).mockResolvedValue(undefined);
    vi.mocked(streamChat).mockImplementation(async (_m, _c, opts) => {
        opts?.onToken?.("[docs](https://example.com/docs)");
        return "[docs](https://example.com/docs)";
    });
    render(<AIPanel {...props} />);
    await send("give me a link");
    fireEvent.click(screen.getByRole("link", { name: "docs" }));
    expect(openUrl).toHaveBeenCalledWith("https://example.com/docs");
});

it("blocks protocol-relative // remote image URLs when Load remote images is off", async () => {
    localStorage.setItem("paperling:remoteImages", "false");
    vi.mocked(streamChat).mockImplementation(async (_m, _c, opts) => {
        opts?.onToken?.("![px](//evil.example/px.png)");
        return "![px](//evil.example/px.png)";
    });
    render(<AIPanel {...props} />);
    await send("draw me a tracker");
    expect(screen.getByText(/Remote image not loaded/)).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
});
