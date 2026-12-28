import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { ThemeProvider } from "../context/ThemeContext";

// The About panel resolves the version through the Tauri core API, which has no
// IPC host under jsdom — stub it so the panel behaves as it does in the app.
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "9.9.9") }));
import { getVersion } from "@tauri-apps/api/app";

import { SettingsModal } from "./SettingsModal";

// Vitest runs without `globals`, so React Testing Library never registers its
// own afterEach cleanup; do it here or the second render finds two dialogs.
afterEach(() => {
    cleanup();
    vi.mocked(getVersion).mockReset();
});

describe("Settings → About", () => {
    it("reports the running version (#148)", async () => {
        render(
            <ThemeProvider>
                <SettingsModal isOpen onClose={() => { }} />
            </ThemeProvider>,
        );
        fireEvent.click(screen.getByRole("button", { name: /about/i }));

        expect(await screen.findByText("v9.9.9")).toBeInTheDocument();
    });

    it("keeps the product name free of a version placeholder before and after a failed lookup", async () => {
        let fail!: (error: Error) => void;
        const pending = new Promise<string>((_, reject) => { fail = reject; });
        vi.mocked(getVersion).mockReturnValueOnce(pending);
        render(
            <ThemeProvider>
                <SettingsModal isOpen onClose={() => { }} />
            </ThemeProvider>,
        );
        fireEvent.click(screen.getByRole("button", { name: /about/i }));
        await waitFor(() => expect(getVersion).toHaveBeenCalledOnce());
        expect(screen.getByText("Paperling").parentElement).toHaveTextContent(/^Paperling$/);
        await act(async () => {
            fail(new Error("no IPC host"));
            await expect(pending).rejects.toThrow("no IPC host");
        });
        expect(screen.getByText("Paperling").parentElement).toHaveTextContent(/^Paperling$/);
    });
});
