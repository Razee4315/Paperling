import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

let keychain = "";
let answerKey: () => void = () => {};
beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    keychain = "stored-key";
    vi.mocked(invoke).mockReset().mockImplementation((command, args) => {
        if (command === "get_ai_key") return new Promise((resolve) => { answerKey = () => resolve(keychain); });
        if (command === "set_ai_key") keychain = (args as { key: string }).key;
        return Promise.resolve(null);
    });
});
afterEach(cleanup);

const open = async () => {
    const { ThemeProvider } = await import("../context/ThemeContext");
    const { SettingsModal } = await import("./SettingsModal");
    return render(<ThemeProvider><SettingsModal isOpen onClose={vi.fn()} initialSection="ai" /></ThemeProvider>);
};

describe("AI settings", () => {
    it("keeps the stored key when the address is changed before the key has loaded (AI-20)", async () => {
        const { unmount } = await open();
        fireEvent.change(screen.getByPlaceholderText(/chat\/completions/), { target: { value: "https://example.com/v1/chat/completions" } });
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("get_ai_key"));
        await act(async () => { answerKey(); await new Promise((resolve) => setTimeout(resolve)); });
        unmount();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(keychain).toBe("stored-key");
    });

    it("does not hand the key of one service to another, and gives it back (AI-21)", async () => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify("https://one.example/v1/chat/completions"));
        await open();
        const address = screen.getByPlaceholderText(/chat\/completions/);
        const key = screen.getByLabelText(/API key/i, { selector: "input" }) as HTMLInputElement;
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("get_ai_key"));
        await act(async () => { answerKey(); await new Promise((resolve) => setTimeout(resolve)); });
        expect(key.value).toBe("stored-key");
        fireEvent.change(address, { target: { value: "" } });
        fireEvent.change(address, { target: { value: "https://two.example/v1/chat/completions" } });
        expect(key.value).toBe("");
        fireEvent.change(address, { target: { value: "https://one.example/v1/chat/completions" } });
        expect(key.value).toBe("stored-key");
        // Also when Settings is closed in between: nothing was deleted.
        fireEvent.change(address, { target: { value: "https://two.example/v1/chat/completions" } });
        cleanup();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(keychain).toBe("stored-key");
        const { getAIConfig } = await import("../utils/persistence");
        expect(getAIConfig().apiKey).toBe("");
    });

    it("keeps a key typed just now for the service that is chosen next", async () => {
        await open();
        const address = screen.getByPlaceholderText(/chat\/completions/);
        const key = screen.getByLabelText(/API key/i, { selector: "input" }) as HTMLInputElement;
        fireEvent.change(address, { target: { value: "https://one.example/v1/chat/completions" } });
        fireEvent.change(key, { target: { value: "new-key" } });
        fireEvent.change(address, { target: { value: "https://two.example/v1/chat/completions" } });
        expect(key.value).toBe("new-key");
    });

    it("sends no connection test while AI is off (AI-19)", async () => {
        await open();
        fireEvent.change(screen.getByPlaceholderText(/chat\/completions/), { target: { value: "https://example.com/v1/chat/completions" } });
        fireEvent.change(screen.getByPlaceholderText(/gpt/), { target: { value: "model" } });
        const test = screen.getByRole("button", { name: "Test connection" });
        expect(test).toBeDisabled();
        fireEvent.click(screen.getByRole("switch", { name: /Enable AI/ }));
        expect(test).toBeEnabled();
    });
});
