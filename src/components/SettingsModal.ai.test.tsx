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
    // Delay only the initial read. Migration then verifies its own native
    // write with a second read, before offering the pending key to the user.
    let firstRead = true;
    answerKey = () => {};
    vi.mocked(invoke).mockReset().mockImplementation((command, args) => {
        if (command === "get_ai_key") {
            if (!firstRead) return Promise.resolve(keychain);
            firstRead = false;
            const snapshot = keychain;
            return new Promise((resolve) => { answerKey = () => resolve(snapshot); });
        }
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

async function finishInitialRead() {
    const settings = await import("../utils/persistence");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("get_ai_key"));
    const pending = settings.initAIKey();
    await act(async () => { answerKey(); await pending; });
}

describe("AI settings", () => {
    it("keeps the stored key when the address is changed before the key has loaded (AI-20)", async () => {
        const { unmount } = await open();
        fireEvent.change(screen.getByPlaceholderText(/chat\/completions/), { target: { value: "https://example.com/v1/chat/completions" } });
        await finishInitialRead();
        unmount();
        expect(keychain).toBe("stored-key");
        expect(invoke).not.toHaveBeenCalledWith("set_ai_key", expect.anything());
    });

    it("does not hand the key of one service to another, and gives it back (AI-21)", async () => {
        localStorage.setItem("paperling:aiEndpoint", JSON.stringify("https://one.example/v1/chat/completions"));
        await open();
        const address = screen.getByPlaceholderText(/chat\/completions/);
        const key = screen.getByLabelText(/API key/i, { selector: "input" }) as HTMLInputElement;
        await finishInitialRead();
        expect(key.value).toBe("");
        const { t } = await import("../i18n");
        expect(await screen.findByText("https://one.example/v1/chat/completions")).toBeInTheDocument();
        expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "get_ai_key")).toHaveLength(2);
        const pending = JSON.parse(keychain);
        expect(pending).toMatchObject({ pending: true, endpoint: "https://one.example/v1/chat/completions" });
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
        await waitFor(() => expect(JSON.parse(keychain)).toEqual({
            revision: pending.revision, endpoint: "https://one.example/v1/chat/completions", key: "stored-key",
        }));
        vi.resetModules();
        const settings = await import("../utils/persistence");
        await settings.initAIKey();
        expect(settings.getAIConfig()).toMatchObject({ endpoint: "https://two.example/v1/chat/completions", apiKey: "" });
        settings.setAIConfig({ endpoint: "https://one.example/v1/chat/completions", model: "chat" });
        expect(settings.getAIConfig().apiKey).toBe("stored-key");
    });

    it("keeps a freshly pasted key bound to the service it was entered for", async () => {
        await open();
        const address = screen.getByPlaceholderText(/chat\/completions/);
        const key = screen.getByLabelText(/API key/i, { selector: "input" }) as HTMLInputElement;
        fireEvent.change(address, { target: { value: "https://one.example/v1/chat/completions" } });
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("get_ai_key"));
        fireEvent.change(key, { target: { value: "new-key" } });
        fireEvent.blur(key);
        await waitFor(() => expect(JSON.parse(keychain)).toMatchObject({
            endpoint: "https://one.example/v1/chat/completions", key: "new-key",
        }));
        await finishInitialRead();
        expect(key.value).toBe("new-key");
        fireEvent.change(address, { target: { value: "https://two.example/v1/chat/completions" } });
        expect(key.value).toBe("");
        fireEvent.change(address, { target: { value: "https://one.example/v1/other" } });
        expect(key.value).toBe("");
        fireEvent.change(address, { target: { value: "https://one.example/v1/chat/completions" } });
        expect(key.value).toBe("new-key");
    });

    it("keeps accessible names stable and describes invalid input separately", async () => {
        await open();
        const { t } = await import("../i18n");
        const address = screen.getByRole("textbox", { name: t("settings.aiEndpoint") });
        const history = screen.getByRole("spinbutton", { name: t("settings.aiHistoryDepth") });
        expect(history).toHaveAccessibleDescription(t("settings.aiHistoryHint"));
        fireEvent.change(address, { target: { value: "not a URL" } });
        expect(address).toHaveAccessibleName(t("settings.aiEndpoint"));
        expect(address).toHaveAccessibleDescription(t("settings.aiEndpointInvalid"));
        fireEvent.change(address, { target: { value: "https://example.test/v1" } });
        expect(address).not.toHaveAttribute("aria-describedby");
        expect(address).toHaveAttribute("aria-invalid", "false");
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
