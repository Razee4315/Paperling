import { useState } from "react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AIBubble } from "./AIBubble";
import { t } from "../i18n";
import { runAIAction } from "../utils/aiAssist";
vi.mock("../utils/aiAssist", () => ({ runAIAction: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const cfg = { endpoint: "https://x/v1/chat/completions", model: "m", apiKey: "k" };
const noop = () => {};

function mockClipboard() {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const saved = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    return {
        writeText,
        restore() {
            if (saved) Object.defineProperty(navigator, "clipboard", saved);
            else Reflect.deleteProperty(navigator, "clipboard");
        },
    };
}

describe("AIBubble", () => {
    it("keeps the bubble within the resized or panned visual viewport", () => {
        const visual = Object.assign(new EventTarget(), { width: 320, height: 568, offsetLeft: 0, offsetTop: 0 });
        vi.stubGlobal("visualViewport", visual);
        try {
            render(<AIBubble anchor={{ x: 600, y: 490 }} selectedText="hello" config={cfg} onReplace={noop} onInsert={noop} onClose={noop} />);
            const panel = screen.getByRole("dialog");
            expect(panel.style.maxWidth).toBe("304px");
            const rect = new DOMRect(0, 0, 220, 92);
            vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(rect);
            visual.height = 130;
            act(() => { visual.dispatchEvent(new Event("resize")); });
            expect(panel.style.maxHeight).toBe("114px");
            visual.offsetLeft = 16;
            visual.offsetTop = 60;
            act(() => { visual.dispatchEvent(new Event("scroll")); });
            expect(parseFloat(panel.style.left) + rect.width).toBe(visual.offsetLeft + visual.width - 8);
            expect(parseFloat(panel.style.top) + rect.height).toBe(visual.offsetTop + visual.height - 8);
        } finally { vi.unstubAllGlobals(); }
    });

    it("cancels a streaming action on Back and leaves the next Back for the app", () => {
        const apply = vi.fn();
        vi.mocked(runAIAction).mockImplementationOnce((_action, _text, _cfg, signal) =>
            new Promise<string>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
        function SelectionAssist() {
            const [open, setOpen] = useState(true);
            return open ? <AIBubble anchor={{ x: 0, y: 0 }} selectedText="hello" config={cfg}
                onReplace={apply} onInsert={apply} onClose={() => setOpen(false)} /> : null;
        }
        render(<SelectionAssist />);
        fireEvent.click(screen.getByText("Rewrite"));
        const signal = vi.mocked(runAIAction).mock.calls[0][3]!;
        expect(signal.aborted).toBe(false);
        const back = () => fireEvent(window, new Event("paperling:overlay-back", { cancelable: true }));
        expect(back()).toBe(false);
        expect(signal.aborted).toBe(true);
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(back()).toBe(true);
        expect(apply).not.toHaveBeenCalled();
    });

    it("refuses partial image and stale selections before contacting a service", async () => {
        const note = 'same <img src="data:image/png;base64,AAAA\nsameBBBB">';
        const context = vi.fn<() => { note: string; start: number } | null>()
            .mockReturnValueOnce({ note, start: note.lastIndexOf("same") })
            .mockReturnValueOnce(null)
            .mockReturnValueOnce({ note, start: 0 });
        vi.mocked(runAIAction).mockResolvedValue("answer");
        render(<AIBubble anchor={{ x: 0, y: 0 }} selectedText="same" getSelectionContext={context}
            config={cfg} onReplace={noop} onInsert={noop} onClose={noop} />);
        fireEvent.click(screen.getByText("Rewrite"));
        expect(await screen.findByRole("alert")).toHaveTextContent(t("aiError.imageSelection"));
        fireEvent.click(screen.getByText("Explain"));
        expect(await screen.findByRole("alert")).toHaveTextContent(t("aiPanel.docChangedDuring"));
        expect(runAIAction).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText("Rewrite"));
        expect(await screen.findByText("answer")).toBeInTheDocument();
        expect(runAIAction).toHaveBeenCalledTimes(1);
    });

    it("shows streamed text, disables insertion during generation, and supports Stop", async () => {
        let token!: (delta: string) => void;
        vi.mocked(runAIAction).mockImplementation((_action, _text, _cfg, signal, onToken) => {
            token = onToken!;
            return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
        });
        render(<AIBubble anchor={{ x: 10, y: 10 }} selectedText="hello" config={cfg} onReplace={noop} onInsert={noop} onClose={noop} />);
        fireEvent.click(screen.getByText("Expand"));
        expect(screen.getByRole("button", { name: "Stop generating" })).toHaveFocus();
        act(() => token("streamed suggestion"));
        expect(screen.getByText("streamed suggestion")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Replace", exact: true })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull());
        expect(screen.getByRole("button", { name: "Expand", exact: true })).not.toBeDisabled();
        expect(screen.getByRole("button", { name: "Expand" })).toHaveFocus();
        expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
        expect(screen.queryByText("streamed suggestion")).toBeNull();
        expect(screen.getByRole("alert")).toHaveTextContent(t("aiPanel.interrupted"));
    });

    it("keeps a stale suggestion available for copying without editing a different selection (AI-38)", async () => {
        const { writeText, restore } = mockClipboard();
        try {
            const context = vi.fn<() => { note: string; start: number } | null>()
                .mockReturnValueOnce({ note: "original", start: 0 })
                .mockReturnValue(null);
            const edit = vi.fn();
            vi.mocked(runAIAction).mockResolvedValue("suggestion");
            render(<AIBubble anchor={{ x: 0, y: 0 }} selectedText="original" getSelectionContext={context}
                config={cfg} onReplace={edit} onInsert={edit} onClose={noop} />);
            fireEvent.click(screen.getByText("Rewrite"));
            expect(await screen.findByRole("region", { name: "Suggestion" })).toHaveFocus();
            for (const name of ["Replace", "Insert below"]) {
                fireEvent.click(screen.getByRole("button", { name }));
                expect(screen.getByRole("alert")).toHaveTextContent(t("editor.aiTextChanged"));
                expect(screen.getByRole("button", { name: "Copy" })).toHaveFocus();
            }
            expect(edit).not.toHaveBeenCalled();
            fireEvent.click(screen.getByRole("button", { name: "Copy" }));
            await screen.findByRole("button", { name: "Copied" });
            expect(writeText).toHaveBeenCalledWith("suggestion");
            writeText.mockRejectedValueOnce(new Error("permission denied"));
            fireEvent.click(screen.getByRole("button", { name: "Copied" }));
            await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(t("mermaid.copyFailed")));
            expect(screen.getByRole("region")).toHaveFocus();
            expect(screen.getByRole("region")).toHaveTextContent("suggestion");
            fireEvent.click(screen.getByRole("button", { name: "Copy" }));
            await screen.findByRole("button", { name: "Copied" });
            expect(screen.getByRole("alert")).not.toHaveTextContent(t("mermaid.copyFailed"));
            expect(screen.getByRole("alert")).toHaveTextContent(t("editor.aiTextChanged"));
        } finally {
            restore();
        }
    });

    it("leaves focus where the user moved it and clears a clipboard error after a retry (AI-41)", async () => {
        const { writeText, restore } = mockClipboard();
        try {
            let deny!: () => void;
            writeText.mockImplementationOnce(() => new Promise<void>((_, reject) => {
                deny = () => reject(new Error("denied"));
            }));
            vi.mocked(runAIAction).mockResolvedValue("suggestion");
            render(<AIBubble anchor={{ x: 0, y: 0 }} selectedText="original" config={cfg}
                onReplace={noop} onInsert={noop} onClose={noop} />);
            fireEvent.click(screen.getByText("Rewrite"));
            const copy = await screen.findByRole("button", { name: "Copy" });
            copy.focus();
            fireEvent.click(copy);
            const close = screen.getByRole("button", { name: t("aiBubble.close") });
            close.focus();
            await act(async () => deny());
            expect(close).toHaveFocus();
            expect(screen.getByRole("alert")).toHaveTextContent(t("mermaid.copyFailed"));
            copy.focus();
            fireEvent.click(copy);
            await screen.findByRole("button", { name: "Copied" });
            expect(screen.queryByRole("alert")).toBeNull();
            expect(copy).toHaveFocus();
        } finally {
            restore();
        }
    });

    it.each(["success", "failure"])("ignores clipboard completions older than the latest %s", async (latest) => {
        const { writeText, restore } = mockClipboard();
        try {
            let finishOld!: () => void;
            writeText.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
                finishOld = () => latest === "success" ? reject(new Error("old failure")) : resolve();
            }));
            if (latest === "failure") writeText.mockRejectedValueOnce(new Error("new failure"));
            vi.mocked(runAIAction).mockResolvedValue("suggestion");
            render(<AIBubble anchor={{ x: 0, y: 0 }} selectedText="original" config={cfg}
                onReplace={noop} onInsert={noop} onClose={noop} />);
            fireEvent.click(screen.getByText("Rewrite"));
            const copy = await screen.findByRole("button", { name: "Copy" });
            copy.focus();
            fireEvent.click(copy);
            fireEvent.click(copy);
            if (latest === "success") await screen.findByRole("button", { name: "Copied" });
            else await screen.findByRole("alert");
            await act(async () => finishOld());
            expect(writeText).toHaveBeenCalledTimes(2);
            if (latest === "success") {
                expect(screen.queryByRole("alert")).toBeNull();
                expect(screen.getByRole("button", { name: "Copied" })).toHaveFocus();
            } else {
                expect(screen.getByRole("alert")).toHaveTextContent(t("mermaid.copyFailed"));
                expect(screen.getByRole("button", { name: "Copy" })).toBeEnabled();
                expect(screen.getByRole("region")).toHaveFocus();
            }
        } finally {
            restore();
        }
    });

    it("respects focus moved to Close while generation was running", async () => {
        let finish!: (text: string) => void;
        vi.mocked(runAIAction).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
        render(<AIBubble anchor={{ x: 0, y: 0 }} selectedText="hello" config={cfg} onReplace={noop} onInsert={noop} onClose={noop} />);
        fireEvent.click(screen.getByText("Rewrite"));
        const close = screen.getByRole("button", { name: t("aiBubble.close") });
        close.focus();
        await act(async () => finish("suggestion"));
        expect(close).toHaveFocus();
    });

    it("never offers partial text for replacement after a provider error", async () => {
        vi.mocked(runAIAction).mockImplementation(async (_action, _text, _cfg, _signal, onToken) => {
            onToken?.("partial");
            throw new Error("lost connection");
        });
        render(<AIBubble anchor={{ x: 0, y: 0 }} selectedText="hello" config={cfg} onReplace={noop} onInsert={noop} onClose={noop} />);
        fireEvent.click(screen.getByText("Rewrite"));
        expect(await screen.findByRole("alert")).toHaveTextContent("lost connection");
        expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
    });

    it("retains keyboard focus across new handlers and identical anchors", () => {
        const renderBubble = (onClose: () => void) => <AIBubble anchor={{ x: 0, y: 0 }} selectedText="hello" config={cfg} onReplace={noop} onInsert={noop} onClose={onClose} />;
        const { rerender } = render(renderBubble(noop));
        const expand = screen.getByRole("button", { name: "Expand" });
        expand.focus();
        const close = vi.fn();
        rerender(renderBubble(close));
        expect(expand).toHaveFocus();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(close).toHaveBeenCalledOnce();
    });
    it("renders nothing without an anchor", () => {
        const { container } = render(
            <AIBubble anchor={null} selectedText="x" config={cfg} onReplace={noop} onInsert={noop} onClose={noop} />
        );
        expect(container.firstChild).toBeNull();
    });

    it("shows no action buttons when nothing is selected", () => {
        render(
            <AIBubble anchor={{ x: 0, y: 0 }} selectedText="" config={cfg} onReplace={noop} onInsert={noop} onClose={noop} />
        );
        expect(screen.queryByText("Continue")).toBeNull();
        expect(screen.queryByText("Rewrite")).toBeNull();
    });

    it("shows selection actions when text is selected", () => {
        render(
            <AIBubble anchor={{ x: 0, y: 0 }} selectedText="hello" config={cfg} onReplace={noop} onInsert={noop} onClose={noop} />
        );
        expect(screen.getByText("Rewrite")).toBeInTheDocument();
        expect(screen.getByText("Shorten")).toBeInTheDocument();
        expect(screen.getByText("Expand")).toBeInTheDocument();
    });

    it("warns before any selection action sends text to a keyless LAN model (AI-46)", () => {
        const lan = { ...cfg, endpoint: "http://192.168.1.50:11434/private", apiKey: "" };
        const bubble = (config: typeof cfg) => <AIBubble anchor={{ x: 0, y: 0 }} selectedText="hello"
            config={config} onReplace={noop} onInsert={noop} onClose={noop} />;
        const { rerender } = render(bubble(lan));
        const warning = /HTTP requests are unencrypted.*http:\/\/192\.168\.1\.50:11434/;
        expect(screen.getByText(warning)).toBeVisible();
        expect(screen.queryByText(/\/private/)).toBeNull();
        for (const name of ["Rewrite", "Shorten", "Expand", "Translate", "Explain"]) {
            const action = screen.getByRole("button", { name });
            expect(action).toBeEnabled();
            expect(action).toHaveAccessibleDescription(warning);
        }
        expect(runAIAction).not.toHaveBeenCalled();
        rerender(bubble(cfg));
        expect(screen.queryByText(/unencrypted/)).toBeNull();
        expect(screen.getByText(t("aiPanel.sentTo", { host: "x" }))).toBeVisible();
    });

    it("dismisses on Escape and supports ArrowRight focus cycling", () => {
        const onClose = vi.fn();
        render(
            <AIBubble anchor={{ x: 0, y: 0 }} selectedText="hello" config={cfg} onReplace={noop} onInsert={noop} onClose={onClose} />
        );
        const rewrite = screen.getByRole("button", { name: "Rewrite" });
        const shorten = screen.getByRole("button", { name: "Shorten" });
        rewrite.focus();
        fireEvent.keyDown(document, { key: "ArrowRight" });
        expect(document.activeElement).toBe(shorten);
        fireEvent.keyDown(document, { key: "Escape" });
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("supports Explain action and selectable Translate target language", async () => {
        vi.mocked(runAIAction).mockResolvedValue("ok");
        render(
            <AIBubble anchor={{ x: 0, y: 0 }} selectedText="hello" config={cfg} onReplace={noop} onInsert={noop} onClose={noop} />
        );
        fireEvent.click(screen.getByRole("button", { name: "Explain" }));
        await waitFor(() =>
            expect(runAIAction).toHaveBeenCalledWith("explain", "hello", cfg, expect.any(AbortSignal), expect.any(Function), undefined),
        );
        fireEvent.change(screen.getByLabelText("Translate target language"), { target: { value: "Français" } });
        fireEvent.click(screen.getByRole("button", { name: "Translate" }));
        await waitFor(() =>
            expect(runAIAction).toHaveBeenCalledWith("translate", "hello", cfg, expect.any(AbortSignal), expect.any(Function), "Français"),
        );
    });
});
