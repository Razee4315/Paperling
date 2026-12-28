import { useEffect, useLayoutEffect, useRef } from "react";
import { acknowledgeOpen } from "../utils/nativePicker";
import { describeDeviceError } from "../utils/fileErrors";

type Handoff = { path: string; name?: string; token?: string | null };
type DeviceFailure = { message?: string };
interface Bridge {
    __paperlingPendingOpens?: Handoff[];
    __paperlingPendingErrors?: DeviceFailure[];
    __paperlingOnOpenFile?: (file: Handoff) => void;
    __paperlingOnDeviceError?: (failure: DeviceFailure) => void;
}

/** index.html queues Android intents even before the locale and React load.
 * The cold-launch marker is read by the session first. Reopening that same
 * path selects its existing tab. Serial reads keep the latest intent active
 * even if the preceding document takes much longer to decode. */
export function useDeviceFiles(
    enabled: boolean,
    booting: boolean,
    loadFile: (path: string) => Promise<boolean>,
    closePanels: () => void,
    report: (message?: string) => void,
) {
    const queue = useRef(Promise.resolve());
    // A second intent may have to wait for a slow provider. Use the
    // committed session and error handler when it reaches the front.
    const callbacks = useRef({ loadFile, report });
    useLayoutEffect(() => { callbacks.current = { loadFile, report }; }, [loadFile, report]);
    useEffect(() => {
        if (!enabled) return;
        const bridge = window as unknown as Bridge;
        const onError = (failure: DeviceFailure) => {
            const code = failure?.message;
            report(typeof code === "string" && code.startsWith("sync:")
                ? describeDeviceError(code.slice(5), "sync")
                : describeDeviceError(code, "open"));
        };
        bridge.__paperlingOnDeviceError = onError;
        bridge.__paperlingPendingErrors?.splice(0).forEach(onError);
        return () => {
            if (bridge.__paperlingOnDeviceError === onError) delete bridge.__paperlingOnDeviceError;
        };
    }, [enabled, report]);

    useEffect(() => {
        if (!enabled || booting) return;
        const bridge = window as unknown as Bridge;
        const receive = (file: Handoff) => {
            if (!file?.path) return;
            closePanels();
            queue.current = queue.current.then(async () => {
                if (await callbacks.current.loadFile(file.path)) acknowledgeOpen(file.token, file.path);
            }).catch(() => callbacks.current.report());
        };
        bridge.__paperlingOnOpenFile = receive;
        bridge.__paperlingPendingOpens?.splice(0).forEach(receive);
        return () => {
            if (bridge.__paperlingOnOpenFile === receive) delete bridge.__paperlingOnOpenFile;
        };
    }, [enabled, booting, closePanels]);
}
