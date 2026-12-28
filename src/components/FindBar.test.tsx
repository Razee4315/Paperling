import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent, cleanup } from "@testing-library/react";
import { FindBar, type FindController, type FindResult } from "./FindBar";

const platform = vi.hoisted(() => ({ IS_MOBILE: false }));
vi.mock("../utils/platform", async (original) => ({
    ...await original<typeof import("../utils/platform")>(),
    get IS_MOBILE() { return platform.IS_MOBILE; },
}));

// A recording mock controller. `results` maps a query to the match set it finds
// so tests can assert what got searched/painted without a real editor or DOM.
function mockController(over: Partial<FindController> = {}): FindController & {
    calls: string[];
    lastSearch: string | null;
} {
    const rec = { calls: [] as string[], lastSearch: null as string | null };
    return {
        calls: rec.calls,
        get lastSearch() { return rec.lastSearch; },
        supportsReplace: false,
        supportsRegex: false,
        isValidPattern: () => true,
        search: vi.fn((query: string): FindResult => {
            rec.calls.push(`search:${query}`);
            rec.lastSearch = query;
            // Pretend a 1-char query finds 3 hits, a 2-char query finds 1.
            const count = query.length === 1 ? 3 : query.length >= 2 ? 1 : 0;
            return { count, activeIndex: count ? 0 : -1 };
        }),
        setActive: vi.fn((i: number) => rec.calls.push(`setActive:${i}`)),
        clear: vi.fn(() => rec.calls.push("clear")),
        ...over,
    } as FindController & { calls: string[]; lastSearch: string | null };
}

describe("FindBar", () => {
    beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); });
    afterEach(() => { cleanup(); vi.useRealTimers(); platform.IS_MOBILE = false; });

    const type = (value: string) =>
        act(() => { fireEvent.change(screen.getByLabelText("Find text"), { target: { value } }); });

    it("debounces the search briefly (search-as-you-type) and only searches the settled query", () => {
        const c = mockController();
        render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);

        type("o");
        // Before the debounce elapses, nothing has been searched yet.
        act(() => { vi.advanceTimersByTime(50); });
        expect(c.search).not.toHaveBeenCalled();

        // Keep typing inside the window: the pending "o" search is cancelled.
        type("of");
        act(() => { vi.advanceTimersByTime(89); });
        expect(c.search).not.toHaveBeenCalled();

        act(() => { vi.advanceTimersByTime(1); });
        expect(c.search).toHaveBeenCalledTimes(1);
        expect(c.lastSearch).toBe("of"); // never searched the intermediate "o"
    });

    it("replaces nothing while the new search text is still being tried (FIND-11)", () => {
        const c = mockController({ supportsReplace: true, supportsRegex: true, replaceAll: vi.fn(), replaceActive: vi.fn(), isTooSlow: () => new Promise(() => {}) } as Partial<FindController>);
        render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);
        type("a");
        act(() => { vi.advanceTimersByTime(100); });
        fireEvent.click(screen.getByRole("button", { name: "Show replace" }));
        fireEvent.click(screen.getByRole("button", { name: "Regex" }));
        type("(a+)+$");
        act(() => { vi.advanceTimersByTime(500); });
        for (const name of ["Replace", "Replace All"]) fireEvent.click(screen.getByRole("button", { name }));
        expect(c.replaceAll).not.toHaveBeenCalled();
        expect(c.replaceActive).not.toHaveBeenCalled();
    });

    it("re-searches lazily when only the document changed (FIND-09)", () => {
        const c = mockController();
        const { rerender } = render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);
        type("of");
        act(() => { vi.advanceTimersByTime(90); });
        expect(c.search).toHaveBeenCalledTimes(1);
        rerender(<FindBar isOpen controller={c} revision={1} onClose={() => {}} />);
        act(() => { vi.advanceTimersByTime(200); });
        expect(c.search).toHaveBeenCalledTimes(1);
        act(() => { vi.advanceTimersByTime(150); });
        expect(c.search).toHaveBeenCalledTimes(2);
    });

    it("invalidates active actions as soon as the document changes", () => {
        const c = mockController({ supportsReplace: true, replaceActive: vi.fn(), replaceAll: vi.fn() });
        const props = { controller: c, isOpen: true, initialMode: "replace" as const, onClose: () => {} };
        const { rerender } = render(<FindBar {...props} revision={1} />);
        type("a");
        act(() => { vi.advanceTimersByTime(100); });
        expect(screen.getByRole("button", { name: "Replace All" })).toBeEnabled();
        rerender(<FindBar {...props} revision={2} />);
        for (const name of ["Next match", "Previous match", "Replace", "Replace All"]) {
            expect(screen.getByRole("button", { name })).toBeDisabled();
        }
        fireEvent.keyDown(screen.getByLabelText("Replace with"), { key: "Enter" });
        expect(c.replaceActive).not.toHaveBeenCalled();
        act(() => { vi.advanceTimersByTime(350); });
        expect(screen.getByRole("button", { name: "Replace All" })).toBeEnabled();
    });

    it("keeps freshly searched literal replacements usable across their own prop echoes", () => {
        let next = 1;
        const replaceActive = vi.fn(() => {
            const echo = ++next;
            return { count: 1, activeIndex: 0, matchesRevision: (value: unknown) => value === echo };
        });
        const c = mockController({ supportsReplace: true, replaceActive });
        const props = { isOpen: true, controller: c, initialMode: "replace" as const, onClose: () => {} };
        const { rerender } = render(<FindBar {...props} revision={1} />);
        type("a");
        act(() => { vi.advanceTimersByTime(90); });
        const field = screen.getByLabelText("Replace with");
        fireEvent.keyDown(field, { key: "Enter" });
        rerender(<FindBar {...props} revision={2} />);
        fireEvent.keyDown(field, { key: "Enter" });
        rerender(<FindBar {...props} revision={3} />);
        expect(replaceActive).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("button", { name: "Replace" })).toBeEnabled();
        act(() => { vi.advanceTimersByTime(400); });
        expect(c.search).toHaveBeenCalledOnce();
        rerender(<FindBar {...props} revision={4} />);
        expect(screen.getByRole("button", { name: "Replace" })).toBeDisabled();
    });

    it("probes the new revision after a regex replacement even when a result claims an echo", async () => {
        const isTooSlow = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        const replaceActive = vi.fn(() => ({ count: 1, activeIndex: 0, matchesRevision: () => true }));
        const c = mockController({ supportsReplace: true, supportsRegex: true, replaceActive, isTooSlow });
        const props = { isOpen: true, controller: c, initialMode: "replace" as const, onClose: () => {} };
        const { rerender } = render(<FindBar {...props} revision={1} />);
        fireEvent.click(screen.getByRole("button", { name: "Regex" }));
        type("a");
        await act(async () => { await vi.advanceTimersByTimeAsync(90); });
        const field = screen.getByLabelText("Replace with");
        fireEvent.keyDown(field, { key: "Enter" });
        rerender(<FindBar {...props} revision={2} />);
        fireEvent.keyDown(field, { key: "Enter" });
        expect(replaceActive).toHaveBeenCalledOnce();
        await act(async () => { await vi.advanceTimersByTimeAsync(350); });
        expect(isTooSlow).toHaveBeenCalledTimes(2);
        expect(c.search).toHaveBeenCalledOnce();
        expect(screen.getByText("Pattern too slow")).toBeInTheDocument();
    });

    it("removes private query and replacement text from persisted preferences", () => {
        localStorage.setItem("paperling.find.state", JSON.stringify({ query: "old query", replacement: "old replacement", caseSensitive: true }));
        const c = mockController({ supportsReplace: true });
        render(<FindBar isOpen initialMode="replace" controller={c} revision={0} onClose={() => {}} />);
        expect(screen.getByLabelText("Find text")).toHaveValue("");
        type("personal text");
        fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "more personal text" } });
        act(() => { vi.advanceTimersByTime(400); });
        expect(JSON.parse(localStorage.getItem("paperling.find.state")!)).toEqual({
            caseSensitive: true, regex: false, showReplace: true,
        });
    });

    it("distinguishes the highlight cap from Replace All scope", () => {
        const c = mockController({ supportsReplace: true, search: () => ({ count: 10000, activeIndex: 0, capped: true }) });
        render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);
        type("a");
        act(() => { vi.advanceTimersByTime(100); });
        expect(screen.getByRole("note")).toHaveTextContent(/Replace All/i);
    });

    it("an open request seeds the query from the selection (FIND-06)", () => {
        const c = mockController();
        const { rerender } = render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} openRequest={{ nonce: 0 }} />);
        rerender(<FindBar isOpen controller={c} revision={0} onClose={() => {}} openRequest={{ nonce: 1, text: "answer" }} />);
        expect((screen.getByLabelText("Find text") as HTMLInputElement).value).toBe("answer");
        // A request without a selection keeps the previous query.
        rerender(<FindBar isOpen controller={c} revision={0} onClose={() => {}} openRequest={{ nonce: 2 }} />);
        expect((screen.getByLabelText("Find text") as HTMLInputElement).value).toBe("answer");
    });

    it("clears previous highlights the instant the query changes", () => {
        const c = mockController();
        render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);

        type("of");
        act(() => { vi.advanceTimersByTime(400); });
        c.calls.length = 0;

        // Changing the query clears immediately, before any new search runs.
        type("ox");
        expect(c.calls).toContain("clear");
        expect(c.calls.some((x) => x.startsWith("search:"))).toBe(false); // debounce hasn't fired yet
    });

    it("ends with only the settled query highlighted", () => {
        const c = mockController();
        render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);

        type("of");
        act(() => { vi.advanceTimersByTime(400); });

        expect(c.search).toHaveBeenCalledTimes(1);
        expect(c.lastSearch).toBe("of");
        expect(screen.getByText("1 of 1")).toBeInTheDocument();
    });

    it("clears highlights when it closes", () => {
        const c = mockController();
        const { rerender } = render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);
        type("of");
        act(() => { vi.advanceTimersByTime(400); });
        c.calls.length = 0;

        rerender(<FindBar isOpen={false} controller={c} revision={0} onClose={() => {}} />);
        expect(c.calls).toContain("clear");
    });

    it("keeps Close beside the phone query, with one live count by the navigation buttons", () => {
        platform.IS_MOBILE = true;
        const onClose = vi.fn();
        const c = mockController({ supportsReplace: true, supportsRegex: true });
        render(<FindBar isOpen initialMode="replace" controller={c} revision={0} onClose={onClose} />);
        type("a");
        act(() => { vi.advanceTimersByTime(100); });
        const query = screen.getByLabelText("Find text");
        const close = screen.getByRole("button", { name: "Close find" });
        const next = screen.getByRole("button", { name: "Next match" });
        const count = screen.getByRole("status");
        expect(screen.getByRole("dialog").style.maxWidth).toBe("");
        expect(query.nextElementSibling).toBe(close);
        expect(close.tabIndex).toBe(0);
        expect(count.parentElement).toBe(next.parentElement);
        expect(count.parentElement).not.toBe(query.parentElement);
        expect(count).toHaveTextContent("1 of 3");
        fireEvent.click(next);
        expect(count).toHaveTextContent("2 of 3");
        fireEvent.keyDown(screen.getByLabelText("Replace with"), { key: "Escape" });
        expect(onClose).toHaveBeenCalledOnce();
    });

    it("keeps phone input and selection when tapping Find tools and returns from a collapsed replacement", () => {
        platform.IS_MOBILE = true;
        const c = mockController({ supportsReplace: true, supportsRegex: true });
        render(<FindBar isOpen initialMode="replace" controller={c} revision={0} onClose={() => {}} />);
        type("a");
        act(() => { vi.advanceTimersByTime(100); });
        const query = screen.getByLabelText("Find text") as HTMLInputElement;
        const replacement = screen.getByLabelText("Replace with");
        const next = screen.getByRole("button", { name: "Next match" });
        expect(query).toHaveFocus();
        query.select();
        expect(fireEvent.mouseDown(next.querySelector("span")!)).toBe(false);
        fireEvent.click(next);
        expect(screen.getByRole("status")).toHaveTextContent("2 of 3");
        expect(query).toHaveFocus();
        expect([query.selectionStart, query.selectionEnd]).toEqual([0, 1]);

        expect(fireEvent.mouseDown(replacement)).toBe(true);
        replacement.focus();
        fireEvent.change(replacement, { target: { value: "draft" } });
        const hide = screen.getByLabelText("Hide replace");
        expect(fireEvent.mouseDown(hide)).toBe(false);
        fireEvent.click(hide);
        expect(query).toHaveFocus();
        fireEvent.click(screen.getByLabelText("Show replace"));
        expect(screen.getByLabelText("Replace with")).toHaveValue("draft");

        next.focus();
        expect(fireEvent.mouseDown(hide)).toBe(true);
        expect(next).toHaveFocus();
    });

    it("leaves desktop Find button focus to the browser", () => {
        render(<FindBar isOpen controller={mockController()} revision={0} onClose={() => {}} />);
        expect(screen.getByLabelText("Find text")).toHaveFocus();
        expect(fireEvent.mouseDown(screen.getByTitle("Match case"))).toBe(true);
    });

    it("includes the visible Aa in the spoken toggle name and switches case sensitivity", () => {
        const c = mockController();
        render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);
        const toggle = screen.getByRole("button", { name: "Match case (Aa)", pressed: false });
        expect(toggle).toHaveTextContent("Aa");
        type("A");
        fireEvent.click(toggle);
        act(() => { vi.advanceTimersByTime(100); });
        expect(toggle).toHaveAttribute("aria-pressed", "true");
        expect(c.search).toHaveBeenLastCalledWith("A", { caseSensitive: true, regex: false });
    });

    it("hides replace and regex when the controller doesn't support them", () => {
        const c = mockController({ supportsReplace: false, supportsRegex: false });
        render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);
        expect(screen.queryByLabelText("Replace with")).not.toBeInTheDocument();
        expect(screen.queryByTitle("Regex")).not.toBeInTheDocument();
        expect(screen.getByTitle("Match case")).toBeInTheDocument();
    });

    it("shows replace and regex when the controller supports them", () => {
        const c = mockController({ supportsReplace: true, supportsRegex: true });
        render(<FindBar isOpen initialMode="replace" controller={c} revision={0} onClose={() => {}} />);
        expect(screen.getByLabelText("Replace with")).toBeInTheDocument();
        expect(screen.getByTitle("Regex")).toBeInTheDocument();
    });

    it("lets users collapse the replace row even when opened with initialMode='replace'", () => {
        localStorage.clear();
        const c = mockController({ supportsReplace: true, supportsRegex: true });
        render(<FindBar isOpen initialMode="replace" controller={c} revision={0} onClose={() => {}} />);
        expect(screen.getByLabelText("Replace with")).toBeInTheDocument();
        act(() => { fireEvent.click(screen.getByLabelText("Hide replace")); });
        expect(screen.queryByLabelText("Replace with")).not.toBeInTheDocument();
    });

    it("reveals the only match again in either direction without a new search", () => {
        const setActive = vi.fn();
        const c = mockController({ setActive });
        render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);
        type("one");
        act(() => { vi.advanceTimersByTime(90); });
        setActive.mockClear();
        fireEvent.click(screen.getByRole("button", { name: "Next match" }));
        fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
        fireEvent.keyDown(screen.getByLabelText("Find text"), { key: "Enter" });
        fireEvent.keyDown(screen.getByLabelText("Find text"), { key: "Enter", shiftKey: true });
        expect(setActive.mock.calls).toEqual([[0, true], [0, true], [0, true], [0, true]]);
        expect(c.search).toHaveBeenCalledTimes(1);
    });

    it("calls setActive(idx, false) on passive revision updates so selection isn't stolen while typing", () => {
        localStorage.clear();
        const setActive = vi.fn();
        const c = mockController({ setActive });
        const { rerender } = render(<FindBar isOpen controller={c} revision={0} onClose={() => {}} />);
        type("of");
        act(() => { vi.advanceTimersByTime(90); });
        expect(setActive).toHaveBeenLastCalledWith(0, true);
        setActive.mockClear();
        rerender(<FindBar isOpen controller={c} revision={1} onClose={() => {}} />);
        act(() => { vi.advanceTimersByTime(350); });
        expect(setActive).toHaveBeenLastCalledWith(0, false);
    });
});

describe("findSeedFromSelection", () => {
    it("accepts a one-line selection and rejects blank, multi-line or huge ones", async () => {
        const { findSeedFromSelection } = await import("./FindBar");
        expect(findSeedFromSelection("answer")).toBe("answer");
        expect(findSeedFromSelection("  ")).toBeUndefined();
        expect(findSeedFromSelection("a\nb")).toBeUndefined();
        expect(findSeedFromSelection("x".repeat(201))).toBeUndefined();
        expect(findSeedFromSelection(undefined)).toBeUndefined();
    });
});

describe("slow patterns and button keys", () => {
    beforeEach(() => { localStorage.clear(); });
    afterEach(() => { cleanup(); localStorage.clear(); });
    const controller = (over: Partial<FindController>): FindController => ({
        supportsReplace: true, supportsRegex: true, isValidPattern: () => true,
        search: vi.fn(() => ({ count: 2, activeIndex: 0 })), setActive: vi.fn(), clear: vi.fn(), ...over,
    });

    it("never runs a pattern that would freeze the window (FIND-10)", async () => {
        const c = controller({ isTooSlow: vi.fn().mockResolvedValue(true) });
        render(<FindBar isOpen controller={c} revision="" onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Regex" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Find text" }), { target: { value: "(a+)+b" } });
        expect(await screen.findByText("Pattern too slow")).toBeInTheDocument();
        expect(c.search).not.toHaveBeenCalled();
    });

    it("lets Enter press the button that has focus (KEY-01)", () => {
        render(<FindBar isOpen controller={controller({})} revision="" onClose={() => {}} />);
        const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
        screen.getByRole("button", { name: "Close find" }).dispatchEvent(enter);
        expect(enter.defaultPrevented).toBe(false);
    });
});
