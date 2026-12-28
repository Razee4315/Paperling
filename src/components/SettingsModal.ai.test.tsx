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
        expect(key.value).toBe("");
        const { t } = await import("../i18n");
        expect(screen.getByText("https://one.example/v1/chat/completions")).toBeInTheDocument();
        fireEvent.change(address, { target: { value: "https://one.example/v1/other" } });
        expect(screen.queryByRole("button", { name: t("settings.aiConfirmKey") })).toBeNull();
        fireEvent.change(address, { target: { value: "https://one.example/v1/chat/completions" } });
        fireEvent.click(screen.getByRole("button", { name: t("settings.aiConfirmKey") }));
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
        expect(JSON.parse(keychain)).toMatchObject({ endpoint: "https://one.example/v1/chat/completions", key: "stored-key" });
        const { getAIConfig } = await import("../utils/persistence");
        expect(getAIConfig().apiKey).toBe("");
    });

    it("keeps a freshly pasted key bound to the service it was entered for", async () => {
        await open();
        const address = screen.getByPlaceholderText(/chat\/completions/);
        const key = screen.getByLabelText(/API key/i, { selector: "input" }) as HTMLInputElement;
        fireEvent.change(address, { target: { value: "https://one.example/v1/chat/completions" } });
        fireEvent.change(key, { target: { value: "new-key" } });
        fireEvent.change(address, { target: { value: "https://two.example/v1/chat/completions" } });
        expect(key.value).toBe("");
        fireEvent.change(address, { target: { value: "https://one.example/v1/other" } });
        expect(key.value).toBe("");
        fireEvent.change(address, { target: { value: "https://one.example/v1/chat/completions" } });
        expect(key.value).toBe("new-key");
    });

    it("disconnects if the new endpoint is invalid and never stores pasted credentials", async () => {
        const { unmount } = await open();
        fireEvent.click(screen.getByRole("button", { name: "OpenAI" }));
        const address = screen.getByPlaceholderText(/chat\/completions/);
        fireEvent.change(address, { target: { value: "https://secret@example.test/v1" } });
        expect(address).toHaveAttribute("aria-invalid", "true");
        fireEvent.change(address, { target: { value: "https://example.test/v1?x-api-key=secret" } });
        expect(address).toHaveAttribute("aria-invalid", "true");
        unmount();
        const { getAIConfig } = await import("../utils/persistence");
        expect(getAIConfig().endpoint).toBe("");
        expect(JSON.stringify(localStorage)).not.toContain("secret");
    });

    it("does not mark a disabled or keyless cloud provider ready", async () => {
        await open();
        const key = screen.getByLabelText(/API key/i, { selector: "input" });
        expect(key).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "OpenAI" }));
        const { t } = await import("../i18n");
        expect(screen.getByText(t("settings.aiStatusOff"))).toBeInTheDocument();
        fireEvent.click(screen.getByRole("switch", { name: /Enable AI/ }));
        expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
        fireEvent.change(key, { target: { value: "valid-key" } });
        expect(screen.getByText(t("settings.aiStatusReady"))).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled();
    });

    it("can delete a key after selecting a different service, with confirmation", async () => {
        await open();
        fireEvent.click(screen.getByRole("button", { name: "OpenAI" }));
        fireEvent.change(screen.getByLabelText(/API key/i, { selector: "input" }), { target: { value: "new-key" } });
        fireEvent.click(screen.getByRole("button", { name: /Ollama/ }));
        const { t } = await import("../i18n");
        fireEvent.click(screen.getByRole("button", { name: t("settings.aiClearKey") }));
        expect(keychain).not.toBe("");
        fireEvent.click(screen.getByRole("button", { name: `${t("search.confirm")}: ${t("settings.aiClearKey")}` }));
        await waitFor(() => expect(keychain).toBe(""));
        fireEvent.click(screen.getByRole("button", { name: "OpenAI" }));
        expect(screen.getByLabelText(/API key/i, { selector: "input" })).toHaveValue("");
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
