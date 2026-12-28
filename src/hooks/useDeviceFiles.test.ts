import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { acknowledgeOpen } from "../utils/nativePicker";
import { useDeviceFiles } from "./useDeviceFiles";
import { t } from "../i18n";

vi.mock("../utils/nativePicker", () => ({ acknowledgeOpen: vi.fn() }));

const device = window as unknown as {
    __paperlingPendingOpens?: { path: string; token?: string }[];
    __paperlingPendingErrors?: { message?: string }[];
    __paperlingOnOpenFile?: (file: { path: string; token?: string }) => void;
    __paperlingOnDeviceError?: (e: { message?: string }) => void;
};

afterEach(() => {
    cleanup();
    delete device.__paperlingPendingOpens;
    delete device.__paperlingPendingErrors;
    vi.clearAllMocks();
});

describe("Android document handoff", () => {
    it("delivers early errors and opens files in order after boot, acknowledging only visible notes", async () => {
        device.__paperlingPendingOpens = [{ path: "one", token: "1" }, { path: "two", token: "2" }];
        device.__paperlingPendingErrors = [{ message: "file-too-large" }];
        const close = vi.fn();
        const report = vi.fn();
        let finish!: (opened: boolean) => void;
        const load = vi.fn<(path: string) => Promise<boolean>>()
            .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true);
        const { rerender, unmount } = renderHook(
            (booting: boolean) => useDeviceFiles(true, booting, load, close, report),
            { initialProps: true },
        );
        expect(report).toHaveBeenCalledWith(t("fileError.deviceTooLarge"));
        expect(device.__paperlingOnOpenFile).toBeUndefined();
        rerender(false);
        device.__paperlingOnOpenFile?.({ path: "three", token: "3" });
        await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
        expect(acknowledgeOpen).not.toHaveBeenCalled();
        finish(true);
        await waitFor(() => expect(acknowledgeOpen).toHaveBeenCalledTimes(2));
        expect(load.mock.calls).toEqual([["one"], ["two"], ["three"]]);
        expect(vi.mocked(acknowledgeOpen).mock.calls).toEqual([["1", "one"], ["3", "three"]]);
        expect(close).toHaveBeenCalledTimes(3);
        expect(device.__paperlingPendingOpens).toHaveLength(0);
        unmount();
        expect(device.__paperlingOnOpenFile).toBeUndefined();
        expect(device.__paperlingOnDeviceError).toBeUndefined();
    });

    it("localizes late recovery notices without exposing unknown provider messages", () => {
        const report = vi.fn();
        renderHook(() => useDeviceFiles(true, true, vi.fn(), vi.fn(), report));
        device.__paperlingOnDeviceError?.({ message: "content://account/private" });
        device.__paperlingOnDeviceError?.({ message: "sync:source-recovered:Recovered-late.md" });
        device.__paperlingOnDeviceError?.({ message: "sync:content://account/private" });
        expect(report.mock.calls).toEqual([
            [t("toast.deviceFileOpenError")],
            [t("fileError.recovered", { name: "Recovered-late.md" })],
            [t("fileError.writeBackFailed")],
        ]);
    });

    it("uses the latest session when an intent waits behind another read", async () => {
        let finish!: (ok: boolean) => void;
        const slow = vi.fn((_path: string) => new Promise<boolean>(resolve => { finish = resolve; }));
        const next = vi.fn(async (_path: string) => true);
        const close = vi.fn();
        const report = vi.fn();
        const { rerender } = renderHook(
            (load: (path: string) => Promise<boolean>) => useDeviceFiles(true, false, load, close, report),
            { initialProps: slow },
        );
        device.__paperlingOnOpenFile?.({ path: "first" });
        device.__paperlingOnOpenFile?.({ path: "second" });
        await waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
        rerender(next);
        finish(true);
        await waitFor(() => expect(next).toHaveBeenCalledWith("second"));
        expect(slow).toHaveBeenCalledTimes(1);
        expect(acknowledgeOpen).toHaveBeenCalledTimes(2);
    });

    it("keeps subsequent intents usable after a failed read", async () => {
        const report = vi.fn();
        const load = vi.fn().mockRejectedValueOnce(new Error("bad read")).mockResolvedValue(true);
        renderHook(() => useDeviceFiles(true, false, load, vi.fn(), report));
        device.__paperlingOnOpenFile?.({ path: "broken" });
        device.__paperlingOnOpenFile?.({ path: "legacy" });
        await waitFor(() => expect(acknowledgeOpen).toHaveBeenCalledWith(undefined, "legacy"));
        expect(report).toHaveBeenCalledTimes(1);
    });
});
