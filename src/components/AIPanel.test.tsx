import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AIPanel } from "./AIPanel";
import { streamChat } from "../utils/aiChat";
import { getChatSessions, setAIHistoryTurns } from "../utils/persistence";
import { openUrl } from "@tauri-apps/plugin-opener";
import { chatScope, clearChatDrafts, MAX_TOTAL_CHARS } from "../utils/chatSessions";
import { t } from "../i18n";

vi.mock("../utils/aiChat", async (original) => ({ ...await original<typeof import("../utils/aiChat")>(), streamChat: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
const props = { isOpen: true, onClose: vi.fn(), note: "old text", docKey: "tab-1", fileName: "a.md", selectionText: "", aiConfig: { endpoint: "http://localhost:1234/v1/chat/completions", model: "local", apiKey: "" }, width: 400, onWidthChange: vi.fn() };
afterEach(() => { cleanup(); clearChatDrafts(); localStorage.clear(); vi.resetAllMocks(); });
function rejectChatStorage() {
    const set = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name, value) {
        if (name === "paperling:aiChatSessions") throw new Error("quota");
        set.call(this, name, value);
    });
}

async function send(text: string) {
    const before = vi.mocked(streamChat).mock.calls.length;
    fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
    // Persistence and the storage warning commit in an effect after the
    // streaming button disappears. Flush the mocked reply and that render.
    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    });
    await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(before + 1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull());
}

it("measures the draft without a stale scrollbar and shrinks back to one line", () => {
    const { rerender } = render(<AIPanel {...props} />);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(input.rows).toBe(1);
    expect(screen.getByRole("button", { name: "Send" })).toHaveClass("ai-composer-action");
    let measured = 224;
    const measure = vi.fn(() => {
        expect(input.style.height).toBe("auto");
        expect(input.style.overflowY).toBe("hidden");
        return measured;
    });
    Object.defineProperty(input, "scrollHeight", { configurable: true, get: measure });
    fireEvent.change(input, { target: { value: "a long draft" } });
    expect(input.style.height).toBe("168px");
    expect(input.style.overflowY).toBe("auto");
    measured = 74;
    rerender(<AIPanel {...props} width={560} />);
    expect(input.style.height).toBe("74px");
    expect(input.style.overflowY).toBe("hidden");
    measured = 32;
    fireEvent.change(input, { target: { value: "short" } });
    expect(input.style.height).toBe("32px");
    expect(measure).toHaveBeenCalledTimes(3);
});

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

it("resumes an unsent correction only in its original scope and preserves the ordinary draft", async () => {
    vi.mocked(streamChat).mockResolvedValue("answer");
    const { rerender } = render(<AIPanel {...props} />);
    await send("original");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "ordinary" } });
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "my correction" } });
    rerender(<AIPanel {...props} docKey="another" />);
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(JSON.stringify(getChatSessions())).not.toMatch(/ordinary|my correction/);
    rerender(<AIPanel {...props} />);
    expect(screen.getByRole("textbox")).toHaveValue("my correction");
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
    expect(screen.getByRole("textbox")).toHaveValue("ordinary");
    rerender(<AIPanel {...props} docKey="another" />);
    rerender(<AIPanel {...props} />);
    expect(screen.queryByRole("button", { name: "Cancel edit" })).toBeNull();
    expect(screen.getByRole("textbox")).toHaveValue("ordinary");
});

it("disables regeneration and other edit buttons until a draft edit is finished", async () => {
    vi.mocked(streamChat).mockResolvedValue("answer");
    render(<AIPanel {...props} />);
    await send("first");
    await send("second");
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "next question" } });
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    fireEvent.change(input, { target: { value: "unsubmitted correction" } });
    const regenerate = screen.getByRole("button", { name: "Regenerate reply" });
    expect(regenerate).toBeDisabled();
    expect(screen.getByRole("button", { name: "Edit message 3" })).toBeDisabled();
    fireEvent.click(regenerate);
    expect(streamChat).toHaveBeenCalledTimes(2);
    expect(input).toHaveValue("unsubmitted correction");
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
    expect(input).toHaveValue("next question");
    expect(regenerate).toBeEnabled();
});

it("regenerates the latest reply without duplicating the question or losing the draft", async () => {
    vi.mocked(streamChat).mockImplementation(async (_messages, _cfg, opts) => { opts?.onToken?.("answer"); return "answer"; });
    render(<AIPanel {...props} />);
    await send("question");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "next draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Regenerate reply" }));
    await waitFor(() => expect(vi.mocked(streamChat)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(streamChat).mock.calls[1][0]).toHaveLength(2);
    expect(screen.getAllByText("question")).toHaveLength(1);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("next draft");
});

const proposal = "Final explanation\n<<<<<<< SEARCH\nold text\n=======\nnew text\n>>>>>>> REPLACE";

it("saves the completed explanation before the compact shell closes for review (AI-37)", async () => {
    const proposed = vi.fn();
    function CompactPanel() {
        const [open, setOpen] = useState(true);
        return open ? <AIPanel {...props} onProposeEdit={(text) => {
            proposed(text);
            setOpen(false);
        }} /> : null;
    }
    vi.mocked(streamChat).mockImplementation(async (_m, _c, opts) => {
        opts?.onToken?.("unfinished preview");
        return proposal;
    });
    render(<CompactPanel />);
    fireEvent.click(screen.getByRole("button", { name: "agent" }));
    await send("rewrite");
    expect(proposed).toHaveBeenCalledWith("new text");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(getChatSessions()[0].messages).toEqual([
        { role: "user", content: "rewrite" },
        { role: "assistant", content: "Final explanation\n\n" + t("aiPanel.proposed", { count: 1 }) },
    ]);
});

it("blocks replacement proposals while the editor is reviewing, keeping Ask and draft editing available", async () => {
    const propose = vi.fn();
    vi.mocked(streamChat).mockResolvedValueOnce(proposal).mockRejectedValueOnce(new Error("offline"));
    const panel = (reviewActive: boolean) => <AIPanel {...props} reviewActive={reviewActive} onProposeEdit={propose} />;
    const { rerender } = render(panel(false));
    fireEvent.click(screen.getByRole("button", { name: "agent" }));
    await send("rewrite");
    rerender(panel(true));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "keep my draft" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("keep my draft");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Regenerate reply" })).toBeDisabled();
    expect(streamChat).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "ask" }));
    await send("follow-up");
    expect(screen.getByText("offline")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(screen.getByRole("button", { name: "agent" })).toBeDisabled();
    expect(propose).toHaveBeenCalledOnce();
    rerender(panel(false));
    expect(screen.getByRole("button", { name: "agent" })).toBeEnabled();
});

it("retains the optional full reply review after a failed retry", async () => {
    const propose = vi.fn();
    vi.mocked(streamChat).mockResolvedValueOnce("# Replacement").mockRejectedValueOnce(new Error("offline"));
    render(<AIPanel {...props} onProposeEdit={propose} />);
    fireEvent.click(screen.getByRole("button", { name: "agent" }));
    await send("rewrite");
    fireEvent.click(screen.getByRole("button", { name: "Regenerate reply" }));
    await screen.findByText("offline");
    fireEvent.click(screen.getByRole("button", { name: t("aiPanel.reviewFull") }));
    expect(propose).toHaveBeenCalledWith("# Replacement");
});

it("leaves a review that appeared during generation untouched and retains the complete answer", async () => {
    const propose = vi.fn();
    let finish!: (reply: string) => void;
    vi.mocked(streamChat).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { rerender } = render(<AIPanel {...props} onProposeEdit={propose} />);
    fireEvent.click(screen.getByRole("button", { name: "agent" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "rewrite" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    rerender(<AIPanel {...props} reviewActive onProposeEdit={propose} />);
    await act(async () => finish(proposal));
    expect(propose).not.toHaveBeenCalled();
    expect(getChatSessions()[0].messages.at(-1)).toEqual({
        role: "assistant", content: proposal, excludeFromContext: true,
    });
    expect(screen.getByText(t("aiPanel.excludedReply"))).toBeInTheDocument();
});

it.each(["ask", "agent"])("keeps stale replies readable but out of later %s requests after reopening", async (mode) => {
    let finish!: (text: string) => void;
    const propose = vi.fn();
    vi.mocked(streamChat).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
        .mockResolvedValueOnce("fresh");
    const panel = (note: string) => <AIPanel {...props} note={note} onProposeEdit={propose} />;
    const first = render(panel("old text"));
    fireEvent.click(screen.getByRole("button", { name: "agent" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "private question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    first.rerender(panel("current"));
    await act(async () => { finish(proposal); });
    expect(propose).not.toHaveBeenCalled();
    first.unmount();
    render(panel("current"));
    expect(screen.getByText(t("aiPanel.excludedReply"))).toBeInTheDocument();
    expect(getChatSessions()[0].messages.at(-1)?.content).toBe(proposal);
    fireEvent.click(screen.getByRole("button", { name: mode }));
    await send("next");
    const request = vi.mocked(streamChat).mock.calls.at(-1)![0];
    expect(request.map((m) => m.role)).toEqual(["system", "user"]);
    expect(request[1].content).toContain("current");
    expect(JSON.stringify(request)).not.toMatch(/old text|private question|Final explanation|excludeFromContext/);
});

it("warns before a keyless HTTP send and regeneration without exposing the route (AI-46)", async () => {
    vi.mocked(streamChat).mockResolvedValue("reply");
    const endpoint = "http://gateway.test:8080/private?api-version=latest";
    render(<AIPanel {...props} aiConfig={{ ...props.aiConfig, endpoint }} />);
    const warning = /HTTP requests are unencrypted.*http:\/\/gateway\.test:8080/;
    expect(screen.getByText(warning)).toBeVisible();
    expect(screen.queryByText(/\/private|api-version/)).toBeNull();
    expect(screen.getByRole("textbox")).toHaveAccessibleDescription(warning);
    expect(screen.getByRole("button", { name: "Send" })).toHaveAccessibleDescription(warning);
    expect(streamChat).not.toHaveBeenCalled();
    await send("first");
    expect(screen.getByRole("button", { name: "Regenerate reply" })).toHaveAccessibleDescription(warning);
});

it("describes actual included turns for new questions, edits and regeneration", async () => {
    vi.mocked(streamChat).mockResolvedValue("reply");
    render(<AIPanel {...props} selectionText="text" selectionStart={4} />);
    const context = (count: number) => t("aiPanel.priorTurns", { count });
    const input = screen.getByRole("textbox");
    expect(input).toHaveAccessibleDescription(/Includes this note and selection/);
    await send("first");
    await send("second");
    expect(document.getElementById("ai-destination")).toHaveTextContent(context(2));
    const regenerate = screen.getByRole("button", { name: "Regenerate reply" });
    expect(regenerate.title).toContain(context(1));
    expect(regenerate).toHaveAccessibleDescription(expect.stringContaining(context(1)));
    await act(async () => { fireEvent.click(regenerate); });
    expect(vi.mocked(streamChat).mock.calls.at(-1)![0].map((m) => m.role))
        .toEqual(["system", "user", "assistant", "user"]);
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    expect(document.getElementById("ai-destination")).toHaveTextContent(context(0));
    await send("revised");
    expect(vi.mocked(streamChat).mock.calls.at(-1)![0].map((m) => m.role)).toEqual(["system", "user"]);
});

it.each(["note", "review", "ask"])("restores the original transcript and correction on stale replacement (%s)", async (change) => {
    const propose = vi.fn();
    let finish!: (reply: string) => void;
    vi.mocked(streamChat).mockResolvedValueOnce("answer one").mockResolvedValueOnce("answer two")
        .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<AIPanel {...props} onProposeEdit={propose} />);
    await send("first");
    await send("second");
    const original = getChatSessions()[0].messages;
    if (change !== "ask") fireEvent.click(screen.getByRole("button", { name: "agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "correction " } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "later draft" } });
    view.rerender(<AIPanel {...props} note={change === "review" ? props.note : "changed"}
        reviewActive={change === "review"} onProposeEdit={propose} />);
    await act(async () => { finish(proposal); });
    expect(propose).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("correction ");
    expect(screen.getByText("answer one")).toBeInTheDocument();
    expect(screen.getByText("answer two")).toBeInTheDocument();
    expect(getChatSessions()[0].messages).toEqual(original);
    view.unmount();
    render(<AIPanel {...props} />);
    expect(getChatSessions()[0].messages).toEqual(original);
    expect(screen.getByRole("textbox")).toHaveValue("correction ");
    fireEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
    expect(screen.getByRole("textbox")).toHaveValue("later draft");
});

it("pauses Enter when a pending selection becomes valid and keeps the draft", async () => {
    let current = "old";
    vi.mocked(streamChat).mockResolvedValue("ok");
    render(<AIPanel {...props} getNote={() => current} selectionText="added" selectionStart={4} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "explain" } });
    current = "old added";
    fireEvent.keyDown(input, { key: "Enter" });
    expect(streamChat).not.toHaveBeenCalled();
    expect(input).toHaveValue("explain");
    expect(input).toHaveAccessibleDescription(/Includes this note and selection/);
    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    expect(streamChat).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(vi.mocked(streamChat).mock.calls[0][0].at(-1)?.content.match(/added/g)).toHaveLength(2);
});

it("does not regenerate with additional history until the count is visible", async () => {
    setAIHistoryTurns(0);
    vi.mocked(streamChat).mockResolvedValue("ok");
    render(<AIPanel {...props} />);
    await send("first");
    await send("next");
    const retry = screen.getByRole("button", { name: "Regenerate reply" });
    setAIHistoryTurns(1);
    fireEvent.click(retry);
    expect(streamChat).toHaveBeenCalledTimes(2);
    expect(screen.getByText(t("aiPanel.contextChanged"))).toBeInTheDocument();
    expect(retry.title).toContain(t("aiPanel.priorTurns", { count: 1 }));
    await act(async () => { fireEvent.click(retry); });
    expect(vi.mocked(streamChat).mock.calls[2][0]).toHaveLength(4);
});

it("protects a clipped note even when the visible snapshot lags behind live edits", async () => {
    const propose = vi.fn();
    let current = "old text";
    vi.mocked(streamChat).mockResolvedValueOnce("# Replacement").mockResolvedValueOnce(proposal);
    render(<AIPanel {...props} getNote={() => current} onProposeEdit={propose} />);
    fireEvent.click(screen.getByRole("button", { name: "agent" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "rewrite" } });
    current = "x".repeat(100_001) + "old text";
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(streamChat).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("rewrite");
    expect(screen.getByText(t("aiPanel.contextChanged"))).toBeInTheDocument();
    await send("rewrite");
    expect(screen.getByText(t("aiPanel.noEditsPartial"))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t("aiPanel.reviewFull") })).toBeNull();
    await send("edit an omitted passage");
    expect(propose).not.toHaveBeenCalled();
    expect(screen.getByText(t("aiPanel.noneMatched"))).toBeInTheDocument();
});

it("suppresses full replacement when omitting image data but keeps targeted edits", async () => {
    const propose = vi.fn();
    const image = "![alt](data:image/png;base64," + "A".repeat(100_001) + ")";
    vi.mocked(streamChat).mockResolvedValueOnce("# Replacement").mockResolvedValueOnce(proposal);
    render(<AIPanel {...props} note={"old text " + image} onProposeEdit={propose} />);
    expect(screen.getByText(t("aiPanel.imagesOmitted"))).toBeInTheDocument();
    expect(screen.queryByText(t("aiPanel.partialContext", { count: (100_000).toLocaleString('en') }))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "agent" }));
    await send("rewrite");
    expect(screen.queryByRole("button", { name: t("aiPanel.reviewFull") })).toBeNull();
    await send("edit old text");
    expect(propose).toHaveBeenCalledWith("new text " + image);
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
    expect(vi.mocked(streamChat).mock.calls[0][2]?.signal?.aborted).toBe(true);
    expect(screen.queryByText("rewrite")).toBeNull();
    expect(screen.getByRole("textbox")).toHaveValue("");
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

it("does not submit context or drafts across tabs and services", async () => {
    vi.mocked(streamChat).mockResolvedValue("answer");
    const { rerender } = render(<AIPanel {...props} />);
    await send("private question");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "do not share" } });
    rerender(<AIPanel {...props} docKey="tab-2" />);
    expect(screen.getByRole("textbox")).toHaveValue("");
    await send("unrelated question");
    rerender(<AIPanel {...props} aiConfig={{ ...props.aiConfig, endpoint: "https://another.example/v1" }} />);
    expect(screen.getByRole("textbox")).toHaveValue("");
    await send("public question");
    for (const [messages] of vi.mocked(streamChat).mock.calls.slice(1)) {
        expect(messages).toHaveLength(2);
        expect(JSON.stringify(messages)).not.toContain("private question");
    }
    rerender(<AIPanel {...props} />);
    expect(screen.getByRole("textbox")).toHaveValue("do not share");
});

it("does not attach a stale selection from the previous note", async () => {
    vi.mocked(streamChat).mockResolvedValue("answer");
    render(<AIPanel {...props} selectionText="other note's private text" />);
    await send("explain");
    expect(JSON.stringify(vi.mocked(streamChat).mock.calls[0][0])).not.toContain("other note's private text");
});

it("omits a selected image payload even if its prefix is outside the selection", async () => {
    vi.mocked(streamChat).mockResolvedValue("answer");
    const note = "![](data:image/png;base64,privateImageBytes==)";
    render(<AIPanel {...props} note={note} selectionText="ImageBytes" selectionStart={note.indexOf("ImageBytes")} />);
    await send("explain");
    const outgoing = vi.mocked(streamChat).mock.calls[0][0].at(-1)!.content;
    expect(outgoing).not.toContain("ImageBytes");
    expect(outgoing.match(/image-omitted/g)).toHaveLength(2);
});

it("removes empty progress messages on unmount and never resends incomplete turns", async () => {
    vi.mocked(streamChat).mockImplementationOnce(() => new Promise(() => {}));
    const first = render(<AIPanel {...props} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "waiting" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    first.unmount();
    expect(getChatSessions()[0].messages).toEqual([{ role: "user", content: "waiting" }]);
    vi.mocked(streamChat).mockImplementationOnce(async (_m, _c, opts) => {
        opts?.onToken?.("incomplete preview");
        throw new Error("lost connection");
    });
    render(<AIPanel {...props} />);
    await send("request");
    expect(screen.getByText(t("aiPanel.interrupted"))).toBeInTheDocument();
    expect(getChatSessions()[0].messages.at(-1)?.interrupted).toBe(true);
    vi.mocked(streamChat).mockResolvedValueOnce("finished");
    await send("try again");
    expect(vi.mocked(streamChat).mock.calls.at(-1)![0]).toHaveLength(2);
});

it("keeps older chats and the last saved version when a large chat is followed by a small one", async () => {
    vi.mocked(streamChat).mockResolvedValue("answer");
    render(<AIPanel {...props} />);
    await send("older chat");
    fireEvent.click(screen.getByLabelText("New chat"));
    await send("last saved version");
    await send("x".repeat(MAX_TOTAL_CHARS));
    expect(screen.getByText(t("aiPanel.historyFailed"))).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("New chat"));
    await send("small chat");
    const saved = getChatSessions();
    expect(saved.map((s) => s.title).sort()).toEqual(["last saved version", "older chat", "small chat"]);
    expect(saved.find((s) => s.title === "last saved version")?.messages).toHaveLength(2);
    // The longer unsaved version remains visible for copying until close.
    fireEvent.click(screen.getByLabelText("Chat history"));
    fireEvent.click(screen.getByRole("menuitem", { name: "last saved version" }));
    expect(screen.getByRole("button", { name: "Edit message 3" })).toBeInTheDocument();
    expect(screen.getByText(t("aiPanel.historyFailed"))).toBeInTheDocument();
});

it("preserves an oversized chat from an older build until explicitly deleted (AI-40)", async () => {
    const archived = {
        id: "old", title: "Legacy", scope: chatScope(props.aiConfig.endpoint, undefined, props.docKey),
        updatedAt: 1, messages: [
            { role: "user", content: "x".repeat(MAX_TOTAL_CHARS) },
            { role: "assistant", content: "saved reply" },
        ],
    };
    localStorage.setItem("paperling:aiChatSessions", JSON.stringify([archived]));
    vi.mocked(streamChat).mockResolvedValue("ok");
    render(<AIPanel {...props} />);
    expect(screen.getByText(t("aiPanel.archived"))).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("saved reply")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await send("short note");
    expect(getChatSessions().map((s) => s.title)).toEqual(["short note", "Legacy"]);
    expect(getChatSessions()[1]).toEqual(archived);
    fireEvent.click(screen.getByLabelText("Chat history"));
    fireEvent.click(screen.getByLabelText("Delete chat: Legacy"));
    fireEvent.click(screen.getByLabelText("Confirm: Delete chat: Legacy"));
    expect(getChatSessions().map((s) => s.title)).toEqual(["short note"]);
});

it("does not overwrite a chat archive after opening with unreadable storage", async () => {
    const key = "paperling:aiChatSessions";
    const previous = JSON.stringify([{ id: "previous", title: "stored", updatedAt: 1,
        messages: [{ role: "user", content: "previous question" }] }]);
    localStorage.setItem(key, previous);
    vi.mocked(streamChat).mockResolvedValue("answer");
    const get = Storage.prototype.getItem;
    const failedRead = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, name) {
        if (name === key) throw new Error("busy");
        return get.call(this, name);
    });
    const panel = render(<AIPanel {...props} />);
    try {
        expect(screen.getByText(t("aiPanel.historyFailed"))).toBeInTheDocument();
        await send("new question");
    } finally { failedRead.mockRestore(); }
    panel.unmount();
    expect(localStorage.getItem(key)).toBe(previous);
});

it("warns before sending a clipped note and reports when the transcript cannot be saved", async () => {
    vi.mocked(streamChat).mockResolvedValueOnce("answer");
    const fail = rejectChatStorage();
    try {
        render(<AIPanel {...props} note={"x".repeat(100_001)} />);
        expect(screen.getByText(t("aiPanel.partialContext", { count: (100_000).toLocaleString('en') }))).toBeInTheDocument();
        await send("summarize");
        expect(screen.getByText(t("aiPanel.historyFailed"))).toBeInTheDocument();
        expect(screen.getByText("answer")).toBeInTheDocument();
    } finally { fail.mockRestore(); }
});

it("retries active and earlier unsaved conversations on close after a temporary storage failure", async () => {
    vi.mocked(streamChat).mockResolvedValue("answer");
    const panel = render(<AIPanel {...props} />);
    const fail = rejectChatStorage();
    try {
        await send("earlier question");
        fireEvent.click(screen.getByLabelText("New chat"));
        await send("active question");
        expect(getChatSessions()).toHaveLength(0);
        expect(screen.getByText(t("aiPanel.historyFailed"))).toBeInTheDocument();
    } finally { fail.mockRestore(); }
    panel.unmount();
    const sessions = getChatSessions();
    expect(sessions.map((row) => row.title).sort()).toEqual(["active question", "earlier question"]);
    for (const row of sessions) expect(row.messages.map((message) => message.content)).toEqual([row.title, "answer"]);
});

it("never retries a pending conversation cleared in Settings", async () => {
    vi.mocked(streamChat).mockResolvedValue("answer");
    const panel = render(<AIPanel {...props} />);
    const fail = rejectChatStorage();
    try {
        await send("private question");
        expect(fail).toHaveBeenCalledWith("paperling:aiChatSessions", expect.any(String));
        expect(screen.getByText(t("aiPanel.historyFailed"))).toBeInTheDocument();
    } finally { fail.mockRestore(); }
    act(() => { window.dispatchEvent(new Event("paperling:ai-chats-cleared")); });
    panel.unmount();
    expect(getChatSessions()).toHaveLength(0);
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

it("reports a synchronous clipboard failure beside the reply and ignores a late refusal after retry", async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let refuse!: () => void;
    const writeText = vi.fn<(text: string) => Promise<void>>()
        .mockImplementationOnce(() => new Promise<void>((_, reject) => { refuse = () => reject(new Error("late")); }))
        .mockImplementationOnce(() => { throw new Error("private details"); })
        .mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
        vi.mocked(streamChat).mockResolvedValue("private answer");
        render(<AIPanel {...props} />);
        await send("question");
        const copy = screen.getByRole("button", { name: t("aiPanel.copyReply", { number: 2 }) });
        copy.focus();
        fireEvent.click(copy);
        expect(writeText).toHaveBeenCalledExactlyOnceWith("private answer");
        fireEvent.click(copy);
        expect(screen.getByRole("alert").textContent).toBe(t("mermaid.copyFailed"));
        await act(async () => { fireEvent.click(copy); });
        await act(async () => { refuse(); });
        expect(writeText).toHaveBeenCalledTimes(3);
        expect(screen.queryByRole("alert")).toBeNull();
        expect(copy).toHaveTextContent(t("common.copied"));
        expect(copy).toHaveFocus();
    } finally {
        if (original) Object.defineProperty(navigator, "clipboard", original);
        else Reflect.deleteProperty(navigator, "clipboard");
    }
});

it("offers to report an answer, without putting any of it in the address (AI-18)", async () => {
    vi.mocked(openUrl).mockResolvedValue(undefined);
    vi.mocked(streamChat).mockImplementation(async (_m, _c, opts) => { opts?.onToken?.("bad words"); return "bad words"; });
    render(<AIPanel {...props} />);
    await send("say something");
    expect(screen.getByText(t("aiPanel.staysLocal"))).toBeInTheDocument();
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
