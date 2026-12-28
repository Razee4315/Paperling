import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { openUrl } from "@tauri-apps/plugin-opener";
import { UpdateDialog } from "./UpdateDialog";
import { t } from "../i18n";

vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));

const makeUpdate = () => ({
    version: "9.9.9",
    currentVersion: "1.4.0",
    body: "",
    download: vi.fn().mockResolvedValue(undefined),
    install: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
});
const asUpdate = (update: ReturnType<typeof makeUpdate>) => update as unknown as Update;

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("UpdateDialog and unsaved text (UPD-05)", () => {
    it("does not touch anything when the user keeps their unsaved text open", async () => {
        const update = makeUpdate();
        const onDismiss = vi.fn();
        const onAbort = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={async () => false} onDismiss={onDismiss} onAbort={onAbort} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(onDismiss).toHaveBeenCalled());
        expect(onAbort).toHaveBeenCalledOnce();
        expect(update.close).toHaveBeenCalledOnce();
        expect(update.download).not.toHaveBeenCalled();
        expect(update.install).not.toHaveBeenCalled();
    });

    it("asks again after the download, for text typed in the meantime", async () => {
        const update = makeUpdate();
        const readyToInstall = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        const onAbort = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={readyToInstall} onAbort={onAbort} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(readyToInstall).toHaveBeenCalledTimes(2));
        expect(update.download).toHaveBeenCalledTimes(1);
        expect(onAbort).toHaveBeenCalledOnce();
        expect(update.install).not.toHaveBeenCalled();
        expect(relaunch).not.toHaveBeenCalled();
    });

    it("does not flash over an ongoing save when the confirmation closes (UPD-09)", async () => {
        const update = makeUpdate();
        const onAbort = vi.fn();
        let settle!: (ok: boolean) => void;
        const readyToInstall = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve; }));
        const props = { initialUpdate: asUpdate(update), onAbort, readyToInstall };
        const { rerender } = render(<UpdateDialog {...props} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        rerender(<UpdateDialog {...props} hidden />);
        expect(screen.queryByRole("dialog")).toBeNull();
        rerender(<UpdateDialog {...props} />);
        expect(screen.queryByRole("dialog")).toBeNull();
        await act(async () => settle(false));
        expect(onAbort).toHaveBeenCalledOnce();
        expect(readyToInstall).toHaveBeenCalledOnce();
        expect(update.download).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("uses the latest save guard for the final install decision", async () => {
        const update = makeUpdate();
        let finish!: () => void;
        update.download.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
        const first = vi.fn().mockResolvedValue(true);
        const second = vi.fn().mockResolvedValue(false);
        const onAbort = vi.fn();
        const { rerender } = render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={first} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(update.download).toHaveBeenCalledOnce());
        rerender(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={second} onAbort={onAbort} />);
        await act(async () => finish());
        expect(first).toHaveBeenCalledOnce();
        expect(second).toHaveBeenCalledOnce();
        expect(onAbort).toHaveBeenCalledOnce();
        expect(update.install).not.toHaveBeenCalled();
    });

    it.each(["first check", "download", "last check"])("releases a failed %s before retrying", async (failure) => {
        const update = makeUpdate();
        const readyToInstall = vi.fn().mockResolvedValue(true);
        const onAbort = vi.fn();
        const onInstalling = vi.fn();
        const error = new Error("failed");
        if (failure === "first check") readyToInstall.mockRejectedValueOnce(error);
        if (failure === "download") update.download.mockRejectedValueOnce(error);
        if (failure === "last check") readyToInstall.mockResolvedValueOnce(true).mockRejectedValueOnce(error);
        render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={readyToInstall} onInstalling={onInstalling} onAbort={onAbort} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await screen.findByRole("alert");
        expect(onAbort).toHaveBeenCalledOnce();
        expect(onInstalling).not.toHaveBeenCalled();
        expect(update.close).not.toHaveBeenCalled();
        const before = readyToInstall.mock.calls.length;
        fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
        await waitFor(() => expect(relaunch).toHaveBeenCalledOnce());
        expect(readyToInstall).toHaveBeenCalledTimes(before + 2);
        expect(onAbort).toHaveBeenCalledOnce();
        expect(onInstalling.mock.calls).toEqual([[true]]);
    });

    it("leaves an untouched offer alone during Strict Mode replay and closes its handle on Later", async () => {
        const update = makeUpdate();
        const onAbort = vi.fn();
        render(<StrictMode><UpdateDialog initialUpdate={asUpdate(update)} onAbort={onAbort} /></StrictMode>);
        await act(async () => {});
        expect(update.close).not.toHaveBeenCalled();
        expect(screen.getByRole("dialog")).toHaveFocus();
        fireEvent.click(screen.getByRole("button", { name: "Later" }));
        expect(update.close).toHaveBeenCalledOnce();
        expect(onAbort).not.toHaveBeenCalled();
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
        const onAbort = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} onDismiss={onDismiss} onAbort={onAbort} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
        expect(onDismiss).toHaveBeenCalledTimes(1);
        expect(onAbort).toHaveBeenCalledOnce();
        expect(update.close).not.toHaveBeenCalled();
        // Focus is back where it was before the dialog appeared on its own.
        expect(note).toHaveFocus();
        finish();
        await new Promise((r) => setTimeout(r));
        expect(update.install).not.toHaveBeenCalled();
        expect(onAbort).toHaveBeenCalledOnce();
        expect(update.close).toHaveBeenCalledOnce();
        note.remove();
    });

    it("checks cancellation after the final unsaved-files prompt as well", async () => {
        const update = makeUpdate();
        let answer!: (result: boolean) => void;
        const ready = vi.fn().mockResolvedValueOnce(true).mockImplementationOnce(() =>
            new Promise<boolean>((resolve) => { answer = resolve; }));
        const onAbort = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={ready} onAbort={onAbort} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(ready).toHaveBeenCalledTimes(2));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await act(async () => answer(true));
        expect(onAbort).toHaveBeenCalledOnce();
        expect(update.install).not.toHaveBeenCalled();
        expect(relaunch).not.toHaveBeenCalled();
    });

    it("does not install a download after the dialog unmounts", async () => {
        const update = makeUpdate();
        let finish!: () => void;
        update.download.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
        const onAbort = vi.fn();
        const { unmount } = render(<UpdateDialog initialUpdate={asUpdate(update)} onAbort={onAbort} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(update.download).toHaveBeenCalledOnce());
        unmount();
        expect(onAbort).toHaveBeenCalledOnce();
        await act(async () => finish());
        expect(onAbort).toHaveBeenCalledOnce();
        expect(update.close).toHaveBeenCalledOnce();
        expect(update.install).not.toHaveBeenCalled();
    });

    it("does not release the backup guard on unmount once native installation starts", async () => {
        const update = makeUpdate();
        let fail!: (reason: Error) => void;
        update.install.mockImplementation(() => new Promise<void>((_, reject) => { fail = reject; }));
        const sequence: string[] = [];
        const { unmount } = render(<UpdateDialog initialUpdate={asUpdate(update)}
            onInstalling={(busy) => sequence.push(busy ? "handoff" : "restore")}
            onAbort={() => sequence.push("abort")} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(update.install).toHaveBeenCalledOnce());
        unmount();
        expect(sequence).toEqual(["handoff"]);
        await act(async () => fail(new Error("installer failed")));
        expect(sequence).toEqual(["handoff", "restore", "abort"]);
        expect(relaunch).not.toHaveBeenCalled();
    });

    it("shows installation progress and gives manual restart guidance if only relaunch fails", async () => {
        const update = makeUpdate();
        let installed!: () => void;
        update.install.mockImplementation(() => new Promise<void>((resolve) => { installed = resolve; }));
        vi.mocked(relaunch).mockRejectedValueOnce(new Error("blocked"));
        const onInstalling = vi.fn();
        const onAbort = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} onInstalling={onInstalling} onAbort={onAbort} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await screen.findByText(t("dialog.installing"));
        expect(screen.queryByText(t("dialog.installedRestarting"))).toBeNull();
        await act(async () => installed());
        expect(await screen.findByRole("alert")).toHaveTextContent(t("dialog.restartFailed"));
        expect(screen.queryByRole("button", { name: "Try Again" })).toBeNull();
        expect(onInstalling.mock.calls).toEqual([[true], [false]]);
        expect(onAbort).toHaveBeenCalledOnce();
        expect(update.install).toHaveBeenCalledOnce();
    });

    it("renders release notes without fetching remote images or opening custom links", () => {
        const update = makeUpdate();
        update.body = "![art](https://example.test/art) [open](custom:action)";
        render(<UpdateDialog initialUpdate={asUpdate(update)} />);
        expect(screen.queryByRole("img")).toBeNull();
        expect(screen.queryByRole("button", { name: "open" })).toBeNull();
        expect(openUrl).not.toHaveBeenCalled();
    });

    it("leaves a copyable URL when the OS could not open a release link", async () => {
        const update = makeUpdate();
        update.body = "[More details](https://example.test/details)";
        vi.mocked(openUrl).mockRejectedValueOnce(new Error("unavailable"));
        render(<UpdateDialog initialUpdate={asUpdate(update)} />);
        fireEvent.click(screen.getByRole("button", { name: "More details" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("https://example.test/details");
    });

    it("installs and restarts once everything is saved", async () => {
        const update = makeUpdate();
        const onAbort = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} readyToInstall={async () => true} onAbort={onAbort} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await waitFor(() => expect(relaunch).toHaveBeenCalled());
        expect(update.install).toHaveBeenCalledTimes(1);
        expect(onAbort).not.toHaveBeenCalled();
    });

    it("says so when the installation fails, and offers a way on", async () => {
        const update = makeUpdate();
        update.install.mockRejectedValue("no");
        const onInstalling = vi.fn();
        const onAbort = vi.fn();
        render(<UpdateDialog initialUpdate={asUpdate(update)} onInstalling={onInstalling} onAbort={onAbort} />);
        fireEvent.click(screen.getByRole("button", { name: "Update now" }));
        await screen.findByRole("alert");
        expect(onInstalling.mock.calls).toEqual([[true], [false]]);
        expect(onAbort).toHaveBeenCalledOnce();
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
