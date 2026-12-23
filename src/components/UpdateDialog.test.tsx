import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { openUrl } from "@tauri-apps/plugin-opener";
import { UpdateDialog } from "./UpdateDialog";

vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));

const makeUpdate = () => ({
    version: "9.9.9",
    currentVersion: "1.4.0",
    body: "",
    download: vi.fn().mockResolvedValue(undefined),
    install: vi.fn().mockResolvedValue(undefined),
});
const asUpdate = (update: ReturnType<typeof makeUpdate>) => update as unknown as Update;

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("UpdateDialog and unsaved text (UPD-05)", () => {
    it("does not touch anything when the user keeps their unsaved text open", async () => {
        const update = makeUpdate();
        const onDismiss = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={async () => false} onDismiss={onDismiss} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(onDismiss).toHaveBeenCalled());
        expect(update.download).not.toHaveBeenCalled();
        expect(update.install).not.toHaveBeenCalled();
    });

    it("asks again after the download, for text typed in the meantime", async () => {
        const update = makeUpdate();
        const readyToInstall = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={readyToInstall} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(readyToInstall).toHaveBeenCalledTimes(2));
        expect(update.download).toHaveBeenCalledTimes(1);
        expect(update.install).not.toHaveBeenCalled();
        expect(relaunch).not.toHaveBeenCalled();
    });

    it("can't be dismissed or started twice while files are still being saved (UPD-06)", async () => {
        const update = makeUpdate();
        let saved!: (ok: boolean) => void;
        const readyToInstall = vi.fn().mockImplementationOnce(() => new Promise<boolean>((r) => { saved = r; })).mockResolvedValue(false);
        render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={readyToInstall} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        expect(screen.queryByRole("button", { name: "Later" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        saved(true);
        await waitFor(() => expect(update.download).toHaveBeenCalledTimes(1));
    });

    it("lets go of a stalled download, and never installs it afterwards (UPD-07)", async () => {
        const note = document.body.appendChild(document.createElement("button"));
        note.focus();
        const update = makeUpdate();
        let finish!: () => void;
        update.download.mockImplementation(() => new Promise<void>((r) => { finish = r; }));
        const onDismiss = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} onDismiss={onDismiss} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
        expect(onDismiss).toHaveBeenCalledTimes(1);
        // Focus is back where it was before the dialog appeared on its own.
        expect(note).toHaveFocus();
        finish();
        await new Promise((r) => setTimeout(r));
        expect(update.install).not.toHaveBeenCalled();
        note.remove();
    });

    it("installs and restarts once everything is saved", async () => {
        const update = makeUpdate();
        render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={async () => true} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(relaunch).toHaveBeenCalled());
        expect(update.install).toHaveBeenCalledTimes(1);
    });

    it("says so when the installation fails, and offers a way on", async () => {
        const update = makeUpdate();
        update.install.mockRejectedValue("no");
        const onInstalling = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} onInstalling={onInstalling} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await screen.findByRole("alert");
        expect(onInstalling.mock.calls).toEqual([[true], [false]]);
        expect(screen.getByRole("button", { name: "Open download page" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Try Again" })).toBeDefined();
    });
});

it("sends a portable copy to the download page and never runs the installer (UPD-04)", async () => {
    const update = makeUpdate();
    const onDismiss = vi.fn();
    render(<UpdateDialog portable initialUpdate={asUpdate(update)} onDismiss={onDismiss} />);
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open download page" }));
    await waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(openUrl).toHaveBeenCalledWith("https://github.com/Razee4315/Paperling/releases/latest");
    expect(update.download).not.toHaveBeenCalled();
});
