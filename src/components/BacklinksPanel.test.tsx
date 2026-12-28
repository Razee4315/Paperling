import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BacklinksPanel } from "./BacklinksPanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("BacklinksPanel", () => {
    beforeEach(() => vi.mocked(invoke).mockReset());

    it("loads backlinks for the active file and opens the selected match", async () => {
        vi.mocked(invoke).mockResolvedValue([
            { path: "C:/notes/source.md", name: "source.md", matches: [{ line: 4, text: "See [[target]]" }] },
        ]);
        const onFileSelect = vi.fn();

        render(
            <BacklinksPanel
                isOpen
                directory="C:/notes"
                currentFilePath="C:/notes/target.md"
                onFileSelect={onFileSelect}
                onClose={vi.fn()}
            />,
        );

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("find_backlinks", {
                directory: "C:/notes",
                targetFile: "C:/notes/target.md",
            }),
        );
        const panel = screen.getByRole("navigation", { name: "Backlinks" });
        expect(panel).toHaveAttribute("data-note-sidebar", "backlinks");
        expect(screen.getByRole("button", { name: "Refresh backlinks" })).toHaveClass("note-sidebar-tool");
        expect(screen.getByRole("button", { name: "Close backlinks" })).toHaveClass("panel-close");
        const match = await screen.findByRole("button", { name: "4 See [[target]] — Open source.md at line 4" });
        expect(match).toHaveTextContent("4 See [[target]]");
        fireEvent.click(match);
        expect(onFileSelect).toHaveBeenCalledWith("C:/notes/source.md", 4);
    });

    it("shows an empty state when no note links to the file", async () => {
        vi.mocked(invoke).mockResolvedValue([]);

        render(
            <BacklinksPanel
                isOpen
                directory="C:/notes"
                currentFilePath="C:/notes/target.md"
                onFileSelect={vi.fn()}
                onClose={vi.fn()}
            />,
        );

        expect(await screen.findByText("No notes link here yet.")).toBeInTheDocument();
    });

    it("throttles automatic window focus refreshes with a 3s cooldown", async () => {
        vi.mocked(invoke).mockResolvedValue([]);
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(10_000);
        try {
            render(
                <BacklinksPanel
                    isOpen
                    directory="C:/notes"
                    currentFilePath="C:/notes/target.md"
                    onFileSelect={vi.fn()}
                    onClose={vi.fn()}
                />,
            );
            await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));

            // Focus within 3s cooldown is ignored.
            nowSpy.mockReturnValue(11_500);
            fireEvent(window, new Event("focus"));
            expect(invoke).toHaveBeenCalledTimes(1);

            // Focus after 3s cooldown refreshes.
            nowSpy.mockReturnValue(13_500);
            fireEvent(window, new Event("focus"));
            await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
        } finally {
            nowSpy.mockRestore();
        }
    });

    it("removes results from the previous folder and ignores late replies", async () => {
        let resolveOld!: (value: unknown) => void;
        const old = new Promise((resolve) => { resolveOld = resolve; });
        vi.mocked(invoke).mockReturnValueOnce(old).mockResolvedValueOnce([
            { path: "/two/b.md", name: "b.md", matches: [{ line: 7, text: "Current" }] },
        ]);
        const props = { isOpen: true, currentFilePath: "/target.md", onFileSelect: vi.fn(), onClose: vi.fn() };
        const { rerender } = render(<BacklinksPanel {...props} directory="/one" />);
        rerender(<BacklinksPanel {...props} directory="/two" />);
        const current = await screen.findByRole("button", { name: "7 Current — Open b.md at line 7" });
        expect(current.getAttribute("aria-description")).toBe("/two/b.md");
        resolveOld([{ path: "/one/a.md", name: "a.md", matches: [{ line: 2, text: "Stale" }] }]);
        await old;
        expect(screen.queryByText("Stale")).toBeNull();
        expect(screen.getByText("Current")).toBeTruthy();
    });
});
