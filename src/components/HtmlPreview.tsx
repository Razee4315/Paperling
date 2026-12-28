import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { buildHtmlDocument, type HtmlAssetReader } from "../utils/htmlDocument";
import { parentDirectory } from "../utils/documentPaths";
import { getRemoteImages } from "../utils/persistence";
import { useI18n } from "../i18n";

interface HtmlPreviewProps {
    content: string;
    fileName: string;
    filePath: string | null;
    docKey?: string | null;
    docSwapId?: number;
    visible?: boolean;
}

const assets: HtmlAssetReader = {
    readImage: (baseDir, relPath) => invoke<ArrayBuffer>("read_image_file", { baseDir, relPath }),
    readText: async (baseDir, relPath) => {
        const sep = baseDir.includes("\\") ? "\\" : "/";
        // HTML-08. The native reader also checks containment after resolving
        // symlinks. The lexical checks in localAssetPath are only the first pass.
        const data = await invoke<{ content: string }>("read_file", {
            path: `${baseDir.replace(/[/\\]+$/, "")}${sep}${relPath}`,
            stylesheetRoot: baseDir,
        });
        return data.content;
    },
};

/**
 * Reader view of an `.html` file: the rendered page, in a frame with no
 * permissions at all. See utils/htmlDocument.ts for why this is safe, and never
 * add `allow-scripts` together with `allow-same-origin` here: that pair lets the
 * page remove its own sandbox. The white background is what a page without one
 * assumes, whatever the app's theme. #295.
 */
export function HtmlPreview({ content, fileName, filePath, docKey, docSwapId, visible }: HtmlPreviewProps) {
    useEffect(() => {
        if (visible) window.dispatchEvent(new CustomEvent("paperling:preview-ready", { detail: { docKey, docSwapId } }));
    }, [visible, docKey, docSwapId]);
    const { t } = useI18n();
    const [remoteImages, setRemoteImages] = useState(getRemoteImages);
    // A single frame belongs to a specific file, revision and image policy.
    // Hide it during the first render of a new request, before effects run.
    const request = useMemo(() => ({ content, filePath, remoteImages }), [content, filePath, remoteImages]);
    const [result, setResult] = useState<{ request: typeof request; srcDoc: string | null }>();
    const current = result?.request === request ? result : undefined;
    const srcDoc = current?.srcDoc ?? null;
    const failed = current?.srcDoc === null;

    useEffect(() => {
        const onToggle = () => setRemoteImages(getRemoteImages());
        window.addEventListener("paperling:remote-images-toggle", onToggle);
        return () => window.removeEventListener("paperling:remote-images-toggle", onToggle);
    }, []);

    useEffect(() => {
        let cancelled = false;
        buildHtmlDocument(request.content, {
            baseDir: parentDirectory(request.filePath),
            allowRemoteImages: request.remoteImages,
            assets,
        }).then(
            (doc) => {
                if (cancelled) return;
                // A slow stylesheet read can finish before the storage event
                // reaches this window. Never mount the more permissive frame.
                if (request.remoteImages && !getRemoteImages()) {
                    setRemoteImages(false);
                    return;
                }
                setResult({ request, srcDoc: doc });
            },
            () => { if (!cancelled) setResult({ request, srcDoc: null }); },
        );
        return () => { cancelled = true; };
    }, [request]);

    return (
        <section aria-label={t("modeToggle.readerAria")} className="flex-1 min-h-0 flex flex-col bg-white" data-html-preview tabIndex={-1}>
            {(failed || srcDoc === null) && (
                <p role="status" className="p-6 text-sm text-neutral-600">{failed ? t("htmlPreview.failed") : t("common.loading")}</p>
            )}
            {srcDoc !== null && !failed && (
                <iframe
                    title={t("htmlPreview.renderedTitle", { name: fileName })}
                    sandbox=""
                    referrerPolicy="no-referrer"
                    srcDoc={srcDoc}
                    className="flex-1 w-full border-0 bg-white"
                />
            )}
        </section>
    );
}
