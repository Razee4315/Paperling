// Chat persistence and the history dropdown (#111). The panel unmounts when
// closed, so before this its conversation died with it; these cover the parts
// that make close/reopen and switching chats non-destructive.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, act } from "@testing-library/react";
import { AIPanel } from "./AIPanel";
import { getChatSessions, setChatSessions } from "../utils/persistence";
import { chatScope, clearChatDrafts, type ChatSession } from "../utils/chatSessions";
import { t } from "../i18n";

// Nothing here streams; the panel only renders stored transcripts.
vi.mock("../utils/aiChat", async (orig) => ({
    ...(await orig<typeof import("../utils/aiChat")>()),
    streamChat: vi.fn(),
}));

const cfg = { endpoint: "https://x/v1/chat/completions", model: "m", apiKey: "k" };

const baseProps = {
    isOpen: true,
    onClose: () => {},
    note: "the document",
    fileName: "note.md",
    filePath: "/work/note.md",
    docKey: "tab-1",
    selectionText: "",
    aiConfig: cfg,
    width: 400,
    onWidthChange: () => {},
};

/** A stored chat for the open note and service. */
const session = (id: string, updatedAt: number, text: string): ChatSession => ({
    id,
    title: text,
    scope: chatScope(cfg.endpoint, baseProps.filePath, baseProps.docKey),
    updatedAt,
    messages: [
        { role: "user", content: text },
        { role: "assistant", content: `answer about ${text}` },
    ],
});

/** A click that also fires the mousedown the outside-click watcher listens for. */
const click = (el: HTMLElement) => {
    act(() => {
        fireEvent.mouseDown(el);
        fireEvent.click(el);
    });
};

const openHistory = () => click(screen.getByLabelText("Chat history"));

beforeEach(() => { localStorage.clear(); clearChatDrafts(); });
afterEach(cleanup);

describe("AIPanel chat history", () => {
    it("resumes the most recent chat on mount", () => {
        setChatSessions([session("a", 1, "older question"), session("b", 9, "newest question")]);

        render(<AIPanel {...baseProps} />);

        // The newest session's transcript, not an empty panel.
        expect(screen.getByText("newest question")).toBeInTheDocument();
        expect(screen.queryByText("older question")).toBeNull();
    });

    it("survives the panel closing and reopening", () => {
        setChatSessions([session("a", 5, "remember me")]);

        const first = render(<AIPanel {...baseProps} />);
        expect(screen.getByText("remember me")).toBeInTheDocument();

        // Closing the panel unmounts it entirely — that was the bug.
        first.unmount();
        render(<AIPanel {...baseProps} />);

        expect(screen.getByText("remember me")).toBeInTheDocument();
    });

    it("shows an empty panel when nothing was ever stored", () => {
        render(<AIPanel {...baseProps} />);
        expect(screen.getByText("Ask about this note")).toBeInTheDocument();
        // Nothing to browse, so the history button is not offered.
        expect(screen.getByLabelText("Chat history")).toBeDisabled();
    });

    it("lists stored chats in the dropdown, newest first", () => {
        setChatSessions([session("a", 1, "first topic"), session("b", 2, "second topic")]);

        render(<AIPanel {...baseProps} />);
        openHistory();

        expect(screen.getAllByRole("menuitem").filter((el) => !el.hasAttribute("aria-label")).map((el) => el.textContent)).toEqual([
            "second topic",
            "first topic",
        ]);
    });

    it("switches to a chat picked from history", () => {
        setChatSessions([session("a", 1, "the old question"), session("b", 2, "the new question")]);

        render(<AIPanel {...baseProps} />);
        expect(screen.getByText("the new question")).toBeInTheDocument();

        openHistory();
        click(screen.getByRole("menuitem", { name: "the old question" }));

        expect(screen.getByText("the old question")).toBeInTheDocument();
        expect(screen.queryByText("the new question")).toBeNull();
    });

    it("starting a new chat keeps the previous one in history", () => {
        setChatSessions([session("a", 5, "prior question")]);

        render(<AIPanel {...baseProps} />);
        click(screen.getByLabelText("New chat"));

        // Fresh, empty chat...
        expect(screen.getByText("Ask about this note")).toBeInTheDocument();
        expect(screen.queryByText("prior question")).toBeNull();

        // ...and the old one is still reachable and still stored.
        openHistory();
        expect(screen.getByRole("menuitem", { name: "prior question" })).toBeInTheDocument();
        expect(getChatSessions().some((s) => s.id === "a")).toBe(true);
    });

    it("deletes a chat from history and from storage", async () => {
        setChatSessions([session("a", 1, "keep me"), session("b", 2, "delete me")]);

        render(<AIPanel {...baseProps} />);
        openHistory();
        click(screen.getByLabelText("Delete chat: keep me"));
        const armed = screen.getByLabelText("Confirm: Delete chat: keep me");
        for (const key of ["Enter", " "]) expect(fireEvent.keyDown(armed, { key, repeat: true })).toBe(false);
        expect(getChatSessions()).toHaveLength(2);
        click(screen.getByLabelText("Confirm: Delete chat: keep me"));

        await waitFor(() => expect(getChatSessions().map((s) => s.id)).toEqual(["b"]));
        expect(screen.queryByRole("menuitem", { name: "keep me" })).toBeNull();
    });

    it("deleting the open chat leaves an empty one, not a stale transcript", () => {
        setChatSessions([session("b", 9, "showing now")]);

        render(<AIPanel {...baseProps} />);
        expect(screen.getByText("showing now")).toBeInTheDocument();

        openHistory();
        click(screen.getByLabelText("Delete chat: showing now"));
        click(screen.getByLabelText("Confirm: Delete chat: showing now"));

        expect(screen.queryByText("showing now")).toBeNull();
        expect(screen.getByText("Ask about this note")).toBeInTheDocument();
    });

    it("closes the dropdown on Escape", () => {
        setChatSessions([session("a", 1, "some chat")]);

        render(<AIPanel {...baseProps} />);
        openHistory();
        expect(screen.getByRole("menu")).toBeInTheDocument();
        const first = screen.getByRole("menuitem", { name: "some chat" });
        expect(first).toHaveFocus();
        fireEvent.keyDown(first, { key: "ArrowDown" });
        expect(screen.getByRole("menuitem", { name: "Delete chat: some chat" })).toHaveFocus();
        act(() => { fireEvent.keyDown(document, { key: "Escape" }); });
        expect(screen.queryByRole("menu")).toBeNull();
        expect(screen.getByLabelText("Chat history")).toHaveFocus();
    });

    it("closes the dropdown on a click outside it", () => {
        setChatSessions([session("a", 1, "some chat")]);

        render(<AIPanel {...baseProps} />);
        openHistory();
        expect(screen.getByRole("menu")).toBeInTheDocument();

        act(() => { fireEvent.mouseDown(document.body); });
        expect(screen.queryByRole("menu")).toBeNull();
    });

    it("keeps previous providers, other files and legacy chats available only for reading", () => {
        const prior = session("a", 1, "private topic");
        setChatSessions([prior, { ...session("b", 2, "unbound topic"), scope: undefined }]);
        const { rerender } = render(<AIPanel {...baseProps} filePath="/other/note.md" />);
        expect(screen.queryByText("private topic")).toBeNull();
        expect(screen.queryByText("unbound topic")).toBeNull();
        openHistory();
        click(screen.getByRole("menuitem", { name: "private topic" }));
        expect(screen.getByText(t("aiPanel.otherContext"))).toBeInTheDocument();
        expect(screen.queryByRole("textbox")).toBeNull();
        expect(screen.queryByLabelText("Regenerate reply")).toBeNull();
        click(screen.getByLabelText("Chat history"));
        click(screen.getByRole("menuitem", { name: "unbound topic" }));
        expect(screen.queryByRole("textbox")).toBeNull();
        expect(getChatSessions()[0].scope).toBeUndefined();
        click(screen.getByRole("button", { name: "New chat" }));
        expect(screen.getByRole("textbox")).toHaveValue("");
        rerender(<AIPanel {...baseProps} aiConfig={{ ...cfg, endpoint: "https://different.example/v1" }} />);
        expect(screen.queryByText("private topic")).toBeNull();
        rerender(<AIPanel {...baseProps} />);
        expect(screen.getByText("private topic")).toBeInTheDocument();
    });

    it("keeps other routes and origin-only history read-only on the same gateway", () => {
        const oldScope = JSON.stringify(["https://x", ["file", baseProps.filePath]]);
        setChatSessions([session("a", 1, "private topic"), { ...session("b", 2, "origin only"), scope: oldScope }]);
        const { rerender } = render(<AIPanel {...baseProps} />);
        expect(screen.getByText("private topic")).toBeInTheDocument();
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "private draft" } });
        rerender(<AIPanel {...baseProps} aiConfig={{ ...cfg, endpoint: "https://x/other/chat/completions" }} />);
        expect(screen.queryByText("private topic")).toBeNull();
        expect(screen.getByRole("textbox")).toHaveValue("");
        for (const name of ["private topic", "origin only"]) {
            openHistory();
            click(screen.getByRole("menuitem", { name }));
            expect(screen.queryByRole("textbox")).toBeNull();
            expect(screen.queryByLabelText("Regenerate reply")).toBeNull();
        }
        rerender(<AIPanel {...baseProps} />);
        expect(screen.getByRole("textbox")).toHaveValue("private draft");
    });

    it("keeps unsent drafts in memory per chat and clears them on a history reset", () => {
        setChatSessions([session("a", 1, "old chat"), session("b", 2, "current chat")]);
        const first = render(<AIPanel {...baseProps} />);
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "private draft" } });
        openHistory();
        click(screen.getByRole("menuitem", { name: "old chat" }));
        expect(screen.getByRole("textbox")).toHaveValue("");
        openHistory();
        click(screen.getByRole("menuitem", { name: "current chat" }));
        expect(screen.getByRole("textbox")).toHaveValue("private draft");
        click(screen.getByLabelText("New chat"));
        expect(screen.getByRole("textbox")).toHaveValue("");
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "fresh draft" } });
        first.unmount();
        expect(JSON.stringify(getChatSessions())).not.toContain("draft");
        render(<AIPanel {...baseProps} />);
        expect(screen.getByRole("textbox")).toHaveValue("fresh draft");
        act(() => { window.dispatchEvent(new Event("paperling:ai-chats-cleared")); });
        expect(screen.getByRole("textbox")).toHaveValue("");
    });

    it("ignores a corrupted stored value instead of failing to render", () => {
        localStorage.setItem("paperling:aiChatSessions", "{not json");
        render(<AIPanel {...baseProps} />);
        expect(screen.getByText("Ask about this note")).toBeInTheDocument();
    });

    it("does not store an empty chat just because the panel was opened", () => {
        render(<AIPanel {...baseProps} />);
        expect(getChatSessions()).toEqual([]);
    });
});

describe("AIPanel width", () => {
    it("applies the width it is given", () => {
        const { container } = render(<AIPanel {...baseProps} width={640} />);
        expect((container.querySelector("aside") as HTMLElement).style.width).toBe("640px");
    });

    it("exposes a resize separator carrying the current width", () => {
        render(<AIPanel {...baseProps} width={512} />);
        expect(screen.getByRole("separator", { name: "Resize AI panel" })).toHaveAttribute(
            "aria-valuenow",
            "512"
        );
    });
});
