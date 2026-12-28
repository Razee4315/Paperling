import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, memo } from "react";
import { createPortal } from "react-dom";
import { useTheme } from "../context/ThemeContext";
import { copyDiagramAsPng, saveDiagramSvg } from "../utils/diagramExport";
import { openUrl } from "@tauri-apps/plugin-opener";
import { attachFocusTrap } from "../utils/focusTrap";
import { sanitizeDiagramSvg, stripRemoteDiagramImages } from "../utils/diagramSanitize";
import { getRemoteImages } from "../utils/persistence";
import { useI18n } from "../i18n";
import { IS_MOBILE } from "../utils/platform";

// Single shared mermaid module promise — loaded only on first use.
let mermaidPromise: Promise<typeof import("mermaid")["default"]> | null = null;
// Mermaid mutates global config via initialize() before render(). Serialize
// all initialize+render runs so concurrent blocks or light exports never collide.
let mermaidQueue: Promise<unknown> = Promise.resolve();

function enqueueMermaid<T>(fn: (mermaid: typeof import("mermaid")["default"]) => Promise<T>): Promise<T> {
    const run = mermaidQueue.then(async () => fn(await loadMermaid()));
    // Keep the chain alive even when one diagram fails so later diagrams still render.
    mermaidQueue = run.catch(() => undefined);
    return run;
}

// Track last applied mermaid config so consecutive blocks with the same
// theme + htmlLabels skip redundant mermaid.initialize() calls. PERF-B4.
let lastMermaidConfig: { theme: "default" | "dark" | "neutral"; htmlLabels: boolean } | null = null;

function ensureMermaidConfig(
    mermaid: typeof import("mermaid")["default"],
    mermaidTheme: "default" | "dark" | "neutral",
    htmlLabels: boolean,
) {
    if (lastMermaidConfig?.theme === mermaidTheme && lastMermaidConfig.htmlLabels === htmlLabels) {
        return;
    }
    mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict", // disallow embedded scripts
        theme: mermaidTheme,
        fontFamily: "var(--font-body)",
        htmlLabels,
        flowchart: { htmlLabels },
    });
    lastMermaidConfig = { theme: mermaidTheme, htmlLabels };
}

const loadMermaid = (): Promise<typeof import("mermaid")["default"]> => {
    if (mermaidPromise) return mermaidPromise;
    mermaidPromise = import("mermaid").then((m) => {
        const mermaid = m.default;
        ensureMermaidConfig(mermaid, "dark", true);
        return mermaid;
    }).catch((error) => {
        mermaidPromise = null;
        throw error;
    });
    return mermaidPromise;
};

// Shared IntersectionObserver for deferring off-screen Mermaid rendering until
// a diagram scrolls within 400px of the viewport. PERF-B4.
const mermaidObservers = new Map<Element, () => void>();
let mermaidIO: IntersectionObserver | null = null;
let mermaidForceListenersBound = false;

function flushAllMermaidObservers() {
    const callbacks = Array.from(mermaidObservers.entries());
    mermaidObservers.clear();
    for (const [el, cb] of callbacks) {
        mermaidIO?.unobserve(el);
        cb();
    }
}

function observeMermaidVisibility(el: Element, onVisible: () => void): () => void {
    if (typeof IntersectionObserver === "undefined") {
        onVisible();
        return () => {};
    }
    if (!mermaidForceListenersBound && typeof window !== "undefined") {
        window.addEventListener("beforeprint", flushAllMermaidObservers);
        window.addEventListener("paperling:load-all-images", flushAllMermaidObservers);
        mermaidForceListenersBound = true;
    }
    if (!mermaidIO) {
        mermaidIO = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    if (entry.isIntersecting) {
                        const cb = mermaidObservers.get(entry.target);
                        if (cb) {
                            mermaidObservers.delete(entry.target);
                            mermaidIO?.unobserve(entry.target);
                            cb();
                        }
                    }
                }
            },
            { rootMargin: "400px 0px" },
        );
    }
    mermaidObservers.set(el, onVisible);
    mermaidIO.observe(el);
    return () => {
        mermaidObservers.delete(el);
        mermaidIO?.unobserve(el);
    };
}

// Shared remote-images-toggle subscription so N Mermaid blocks register 1 window
// listener instead of N.
const mermaidRemoteListeners = new Set<() => void>();
let mermaidRemoteBound = false;
const onMermaidRemoteToggle = () => {
    for (const cb of mermaidRemoteListeners) cb();
};
function subscribeMermaidRemoteToggle(cb: () => void): () => void {
    if (!mermaidRemoteBound) {
        window.addEventListener("paperling:remote-images-toggle", onMermaidRemoteToggle);
        mermaidRemoteBound = true;
    }
    mermaidRemoteListeners.add(cb);
    return () => {
        mermaidRemoteListeners.delete(cb);
        if (mermaidRemoteListeners.size === 0 && mermaidRemoteBound) {
            window.removeEventListener("paperling:remote-images-toggle", onMermaidRemoteToggle);
            mermaidRemoteBound = false;
        }
    };
}

// Map the app theme to the closest built-in mermaid theme so diagrams match the
// surrounding UI. Dracula is a dark theme (was getting the light "default"), and
// Paper's warm light tone reads better with mermaid's softer "neutral" than the
// stark "default". PREVIEW-03.
const themeToMermaid = (t: string): "default" | "dark" | "neutral" => {
    switch (t) {
        case "paper":
            return "neutral";
        case "light":
            return "default";
        // Every dark theme — including the newer Graphite/Nord/Midnight —
        // must map to mermaid's dark palette. Falling through to "default"
        // rendered light-theme text (near-black labels/legends) directly on
        // the app's dark background, where it was unreadable (MMV-02).
        default:
            return "dark";
    }
};

// Cache rendered SVG keyed by theme + source. Without this, a doc re-renders
// (every debounce tick, or when react-markdown remounts the block because blocks
// above it changed height while typing) re-run mermaid.render() — a full SVG
// layout pass — for diagrams the user never touched. Cache hits are instant.
// Bounded LRU-ish: evict the oldest when over the cap. PREVIEW-03.
// Each entry remembers the element id it was rendered with, because mermaid
// bakes that id into the SVG (root id, scoped <style>, marker/gradient refs).
// Serving one cached string to two blocks put two elements with the same id
// on the page, and arrowheads/styles resolved to the wrong copy. MMV-06.
// Cache post-gate sanitized SVG keyed by theme + remoteAllowed + source.
// Without this, a doc re-render re-runs mermaid.render() and DOMPurify for
// diagrams the user never touched. Bounded LRU (touch on hit). PREVIEW-03 / PERF-B4.
const svgCache = new Map<string, { svg: string; id: string }>();
const SVG_CACHE_CAP = 64;

function makeCacheKey(mermaidTheme: string, remoteAllowed: boolean, source: string): string {
    // \u0000 separator: can never occur in a theme name or flag.
    return `${mermaidTheme}\u0000${remoteAllowed ? "1" : "0"}\u0000${source}`;
}

function readSvgCache(cacheKey: string, targetId: string): string | null {
    const cached = svgCache.get(cacheKey);
    if (cached === undefined) return null;
    // Touch LRU order: move hit to the MRU end.
    svgCache.delete(cacheKey);
    svgCache.set(cacheKey, cached);
    return rekeySvg(cached.svg, cached.id, targetId);
}

let nextMermaidId = 0;
// Ids are "mmd<N>z": the trailing delimiter guarantees no id is a substring of
// another (mmd1z vs mmd12z), so a textual id swap can't corrupt a longer one.
const newMermaidId = () => `mmd${++nextMermaidId}z`;

/** Re-key an SVG rendered under `fromId` to `toId` (ids are unique tokens). */
export function rekeySvg(svg: string, fromId: string, toId: string): string {
    return fromId === toId ? svg : svg.split(fromId).join(toId);
}

/** Mermaid appends a temporary `#d<id>` container (plus, on some versions, the
 *  `#<id>` element itself) to <body> and leaves it behind when rendering
 *  fails — one stray node + stylesheet per failed keystroke. MMV-05. */
function removeRenderLeftovers(id: string) {
    document.getElementById(`d${id}`)?.remove();
    const el = document.getElementById(id);
    if (el && !el.closest(".mermaid-rendered")) el.remove();
}

interface MermaidBlockProps {
    code: string;
    sourceLine?: unknown;
    sourceEndLine?: unknown;
}

// A render can wait behind other diagrams and can itself take seconds.
// Permission at the click does not authorize an export after revocation.
function requireImagePermission(allowRemoteImages: boolean): void {
    if (allowRemoteImages && !getRemoteImages()) throw new Error("Remote image permission was revoked");
}

/**
 * Re-render `code` with plain SVG <text> labels for export (MMV-07). The
 * on-screen render uses HTML labels inside <foreignObject>, which taints a
 * canvas (no PNG) and which most SVG tools (Inkscape, Office) can't show.
 */
async function renderPlainSvg(code: string, theme: string, allowRemoteImages: boolean): Promise<string> {
    return enqueueMermaid(async (mermaid) => {
        const id = newMermaidId();
        const mermaidTheme = themeToMermaid(theme);
        ensureMermaidConfig(mermaid, mermaidTheme, false);
        try {
            // Exporting draws the diagram again, so it needs the same gate. MMV-09.
            requireImagePermission(allowRemoteImages);
            const source = allowRemoteImages ? code : stripRemoteDiagramImages(code);
            const { svg } = await mermaid.render(id, source);
            requireImagePermission(allowRemoteImages);
            const clean = sanitizeDiagramSvg(svg, { allowRemoteImages });
            if (!clean) throw new Error("Empty diagram");
            return clean;
        } finally {
            removeRenderLeftovers(id);
            ensureMermaidConfig(mermaid, mermaidTheme, true);
        }
    });
}

/** Light-theme plain SVG export helper used by PDF/print export paths. */
export function renderLightMermaidSvg(code: string): Promise<string> {
    return renderPlainSvg(code, "light", getRemoteImages());
}

/* ---------- Viewer: zoom / pan / fit / fullscreen (MMV-01) ---------- */

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 4;
const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

/**
 * Natural width from the ROOT svg's viewBox. Mermaid diagrams carry
 * viewBox="min-x min-y width height" (e.g. "4 4 641.4 190") on the root tag,
 * but the string also contains nested defs/markers with their OWN tiny
 * viewBoxes — so the parse must anchor to the first <svg …> tag, not the first
 * viewBox anywhere in the markup (that pegged every diagram to an 80px floor).
 */
function parseNaturalSize(svg: string): { w: number; h: number } {
    const root = svg.match(
        /<svg[^>]*viewBox="\s*([-\d.eE]+)\s+([-\d.eE]+)\s+([-\d.eE]+)\s+([-\d.eE]+)\s*"/,
    );
    const w = root ? parseFloat(root[3]) : NaN;
    const h = root ? parseFloat(root[4]) : NaN;
    return {
        w: Number.isFinite(w) && w > 0 ? w : 768,
        h: Number.isFinite(h) && h > 0 ? h : 432,
    };
}

/**
 * The interactive surface a rendered diagram lives in: fit-to-natural-size by
 * default (the old CSS stretched every diagram to the full column width, so a
 * four-node flowchart filled the screen), ctrl+wheel zoom, drag-to-pan while
 * zoomed, double-click to toggle 1x/2x, and a hover toolbar with zoom out /
 * percentage-reset / zoom in. The fullscreen entry button lives on the block.
 */
const MermaidView = memo(function MermaidView({
    svg,
    source,
    onFullscreen,
    getExportSvg,
    contain = false,
}: {
    svg: string;
    source?: string;
    /** Always use a dedicated plain-text render for export. */
    getExportSvg: (allowRemoteImages: boolean) => Promise<string>;
    /** Shows the fullscreen button inside the toolbar (inline view only). */
    onFullscreen?: () => void;
    /** Fullscreen: fit BOTH axes and allow scaling up, so a small diagram
     *  fills the screen and a tall one fits without scrolling. */
    contain?: boolean;
}) {
    const { t } = useI18n();
    const viewportRef = useRef<HTMLDivElement>(null);
    const [containerW, setContainerW] = useState(0);
    const [containerH, setContainerH] = useState(0);
    const [zoom, setZoom] = useState(1);
    const [dragging, setDragging] = useState(false);
    const dragRef = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);

    // Track the viewport width so "fit" can cap a small diagram at its natural
    // size instead of stretching to the column. Only track height in contain
    // (fullscreen) mode so inline diagrams skip redundant state updates. PERF-D1.
    useLayoutEffect(() => {
        const el = viewportRef.current;
        if (!el) return;
        const update = () => {
            setContainerW(el.clientWidth);
            if (contain) setContainerH(el.clientHeight);
        };
        update();
        if (typeof ResizeObserver === "undefined") return;
        const ro = new ResizeObserver(update);
        ro.observe(el);
        return () => ro.disconnect();
    }, [contain]);

    // ctrl+wheel zoom. React's onWheel is passive, so preventDefault needs a
    // manual non-passive listener. Plain wheel keeps scrolling the page.
    useEffect(() => {
        const el = viewportRef.current;
        if (!el) return;
        const onWheel = (e: WheelEvent) => {
            if (!e.ctrlKey) return;
            e.preventDefault();
            setZoom((z) => clampZoom(z * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
        };
        el.addEventListener("wheel", onWheel, { passive: false });
        return () => el.removeEventListener("wheel", onWheel);
    }, []);

    const natural = useMemo(() => parseNaturalSize(svg), [svg]);
    const naturalW = natural.w;
    const fitWidth = contain && containerW > 0 && containerH > 0
        ? Math.min(containerW - 16, (containerH - 16) * (natural.w / natural.h))
        : containerW > 0 ? Math.min(naturalW, containerW) : naturalW;
    const width = Math.max(80, Math.round(fitWidth * zoom));

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (zoom <= 1 || e.button !== 0 || e.pointerType === "touch" ||
            (e.target as Element).closest("a, button")) return;
        const el = viewportRef.current;
        if (!el) return;
        dragRef.current = { x: e.clientX, y: e.clientY, sl: el.scrollLeft, st: el.scrollTop };
        el.setPointerCapture(e.pointerId);
        setDragging(true);
    };
    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        const d = dragRef.current;
        const el = viewportRef.current;
        if (!d || !el) return;
        el.scrollLeft = d.sl - (e.clientX - d.x);
        el.scrollTop = d.st - (e.clientY - d.y);
    };
    const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!dragRef.current) return;
        dragRef.current = null;
        setDragging(false);
        viewportRef.current?.releasePointerCapture(e.pointerId);
    };

    // Drawing the picture again takes a moment on a large diagram: one at a time.
    const [exporting, setExporting] = useState(false);
    const exportDiagram = async (use: (picture: string) => Promise<void>) => {
        if (exporting) return;
        setExporting(true);
        try {
            const allowed = getRemoteImages();
            const picture = await getExportSvg(allowed);
            requireImagePermission(allowed);
            await use(picture);
        } catch {
            // Never substitute the cached screen SVG. That can contain HTML
            // labels and resources allowed by an earlier privacy setting.
            window.dispatchEvent(new CustomEvent("paperling:notify", {
                detail: { type: "error", message: t("mermaid.renderFailed") },
            }));
        } finally {
            setExporting(false);
        }
    };

    const toolbar = (
        <div
            aria-busy={exporting}
            data-copy-exclude=""
            style={contain ? { maxWidth: "calc(100% - 3rem)" } : undefined}
            className={`${contain || IS_MOBILE
                ? "relative ms-auto mb-2"
                : "absolute top-2 right-2 opacity-0 group-hover/diagram:opacity-100 group-focus-within/diagram:opacity-100 [@media(hover:none)]:opacity-100"
            } z-10 max-w-full flex flex-wrap items-center gap-0.5 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)]/95 shadow-lg p-0.5 transition-opacity ${IS_MOBILE ? "[&>button]:min-w-9 [&>button]:min-h-9" : ""}`}
            role="toolbar"
            aria-label={t("mermaid.toolbarAria")}
        >
            <button
                type="button"
                aria-label={t("mermaid.zoomOut")}
                className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                onClick={() => setZoom((z) => clampZoom(z / 1.25))}
            >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">remove</span>
            </button>
            <button
                type="button"
                aria-label={t("mermaid.resetZoomAria")}
                title={t("mermaid.resetZoomTitle")}
                className="h-7 px-1.5 rounded-md hover:bg-[var(--bg-hover)] text-[11px] font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)] min-w-[44px]"
                onClick={() => setZoom(1)}
            >
                {Math.round(zoom * 100)}%
            </button>
            <button
                type="button"
                aria-label={t("mermaid.zoomIn")}
                className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                onClick={() => setZoom((z) => clampZoom(z * 1.25))}
            >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">add</span>
            </button>
            <span className="w-px h-4 bg-[var(--border)] mx-0.5" aria-hidden="true" />
            <button
                type="button"
                aria-label={t("mermaid.copyPngAria")}
                title={t("mermaid.copyPngTitle")}
                className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                aria-disabled={exporting}
                onClick={() => exportDiagram(copyDiagramAsPng)}
            >
                <span className={`material-symbols-outlined text-[16px] ${exporting ? "animate-spin" : ""}`} aria-hidden="true">{exporting ? "progress_activity" : "content_copy"}</span>
            </button>
            <button
                type="button"
                aria-label={t("mermaid.saveSvgAria")}
                title={t("mermaid.saveSvgTitle")}
                className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                aria-disabled={exporting}
                onClick={() => exportDiagram((picture) => saveDiagramSvg(picture, "diagram"))}
            >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">download</span>
            </button>
            {/* Fullscreen lives INSIDE the toolbar. It used to be a separate
                absolutely-positioned button at the same top-right spot, laid
                exactly over "Zoom in" — clicking + opened fullscreen. MMV-04. */}
            {onFullscreen && (
                <button
                    type="button"
                    data-diagram-fullscreen
                    aria-label={t("mermaid.fullscreenAria")}
                    title={t("mermaid.fullscreenTitle")}
                    className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    onClick={(e) => {
                        e.stopPropagation();
                        onFullscreen();
                    }}
                >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">open_in_full</span>
                </button>
            )}
        </div>
    );

    return (
        <div className={`relative group/diagram w-full ${contain ? "h-full flex flex-col" : ""}`}>
            {toolbar}
            <div
                ref={viewportRef}
                role="group"
                // Focusable so the diagram can be zoomed from the keyboard:
                // + / - step, 0 resets (the toolbar is also reachable by Tab).
                tabIndex={0}
                aria-label={t("mermaid.viewportAria")}
                onKeyDown={(e) => {
                    if (e.ctrlKey || e.metaKey || e.altKey) return;
                    if (e.key === "+" || e.key === "=") { e.preventDefault(); setZoom((z) => clampZoom(z * 1.25)); }
                    else if (e.key === "-" || e.key === "_") { e.preventDefault(); setZoom((z) => clampZoom(z / 1.25)); }
                    else if (e.key === "0") { e.preventDefault(); setZoom(1); }
                }}
                className={`relative w-full ${contain ? "flex-1 min-h-0 flex flex-col" : ""} overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] rounded-md ${dragging ? "cursor-grabbing select-none" : zoom > 1 ? "cursor-grab" : ""}`}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onDoubleClick={(e) => {
                    // Ignore double clicks on the toolbar/buttons — two rapid
                    // clicks on a zoom control are a dblclick to the viewport,
                    // and the 2x toggle then fought the stepped zoom (zoom out
                    // twice -> snap to 200%). MMV-03.
                    if ((e.target as HTMLElement).closest('[role="toolbar"], button')) return;
                    setZoom((z) => (z > 1 ? 1 : 2));
                }}
            >
                <div className={`mermaid-sizer mx-auto shrink-0 ${contain ? "my-auto" : ""}`}
                    style={{ width, maxWidth: zoom > 1 ? "none" : "100%" }}>
                    {/* mermaid output is double-sanitized: strict mode at render,
                        then a DOMPurify pass (MMV-08) before it reaches this DOM */}
                    <div
                        className="mermaid-rendered flex justify-center"
                        data-mermaid-source={source}
                        onClick={openDiagramLink}
                        onAuxClick={(event) => event.preventDefault()}
                        dangerouslySetInnerHTML={{ __html: svg }}
                    />
                </div>
            </div>
        </div>
    );
});

/**
 * A `click A "https://..."` link in a diagram is a plain <a> in its SVG, and
 * following it replaced the whole app with that page: no title bar, no way back,
 * and free to look like Paperling. It opens in the browser, like every other
 * link. lib.rs refuses such a navigation as well. SEC-06.
 */
function openDiagramLink(e: React.MouseEvent) {
    const link = (e.target as Element).closest("a");
    if (!link) return;
    e.preventDefault();
    const href = link.getAttribute("href") ?? link.getAttribute("xlink:href") ?? "";
    if (/^(https?:\/\/|mailto:)/i.test(href)) openUrl(href).catch(() => {/* no browser to open it in */});
}

function MermaidBlockImpl({ code, sourceLine, sourceEndLine }: MermaidBlockProps) {
    const { t } = useI18n();
    // Subscribe to the app theme so diagrams re-render on light/dark switches —
    // previously mermaid.initialize ran once for the app lifetime, so existing
    // diagrams kept their original theme after a switch. PREVIEW-03.
    const { theme } = useTheme();
    // Diagrams honor the same "Load remote images" consent as document images
    // (AI-10): a malicious diagram embedding an https image must not beacon
    // on render when the user turned remote images off.
    const [remoteAllowed, setRemoteAllowed] = useState(getRemoteImages);
    useEffect(() => subscribeMermaidRemoteToggle(() => setRemoteAllowed(getRemoteImages())), []);

    const fsDialogRef = useRef<HTMLDivElement>(null);
    const fsCloseRef = useRef<HTMLButtonElement>(null);
    // Stay mounted across theme changes while the replacement SVG renders.
    const fsTriggerRef = useRef<HTMLDivElement>(null);
    const idRef = useRef<string>(newMermaidId());

    const mermaidTheme = themeToMermaid(theme);
    const source = useMemo(
        () => (remoteAllowed ? code : stripRemoteDiagramImages(code)),
        [code, remoteAllowed],
    );
    const cacheKey = makeCacheKey(mermaidTheme, remoteAllowed, source);

    // Synchronously initialize from svgCache on mount to avoid a skeleton flash
    // and scroll jump on cache hits (PERF-B4).
    // A result belongs to the code, theme and image permission that produced
    // it. Do not export or display an old SVG while a replacement is queued.
    const [result, setResult] = useState<{ key: string; svg: string | null; error?: string }>(() => ({
        key: cacheKey, svg: readSvgCache(cacheKey, idRef.current),
    }));
    const svg = result.key === cacheKey ? result.svg : null;
    const error = result.key === cacheKey ? result.error : undefined;
    const [fullscreen, setFullscreen] = useState(false);
    const [inView, setInView] = useState<boolean>(
        () => typeof IntersectionObserver === "undefined" || svg !== null,
    );

    const pending = !svg && error === undefined;
    useEffect(() => {
        const el = fsTriggerRef.current;
        if (inView || !pending || !el) return;
        // A cached result can appear between two off-screen cache misses.
        // Re-arm when a placeholder returns, even if inView never changed.
        return observeMermaidVisibility(el, () => setInView(true));
    }, [inView, pending]);

    const openFullscreen = useCallback(() => setFullscreen(true), []);
    const getExportSvg = useCallback((allowed: boolean) => renderPlainSvg(code, theme, allowed), [code, theme]);

    useEffect(() => {
        let cancelled = false;
        if (result.key !== cacheKey) setFullscreen(false);
        const cached = readSvgCache(cacheKey, idRef.current);
        if (cached !== null) {
            setResult({ key: cacheKey, svg: cached });
            return;
        }
        if (!inView) return;
        // A fresh id per ATTEMPT: after a failed render mermaid can leave an
        // element with the old id behind, and re-rendering under a live id
        // is exactly what produces duplicate-id collisions.
        idRef.current = newMermaidId();
        const renderId = idRef.current;
        enqueueMermaid(async (mermaid) => {
            if (cancelled) return null;
            if (remoteAllowed && !getRemoteImages()) {
                setRemoteAllowed(false);
                return null;
            }
            // Re-apply theme serialized in the queue before rendering so
            // concurrent blocks or exports cannot race global mermaid.initialize.
            ensureMermaidConfig(mermaid, mermaidTheme, true);
            return mermaid.render(renderId, source);
        })
            .then((result) => {
                if (cancelled || !result) return;
                if (remoteAllowed && !getRemoteImages()) {
                    setRemoteAllowed(false);
                    return;
                }
                // Second sanitize pass (MMV-08) + consent gate (MMV-09) cached
                // once per (theme, remoteAllowed, source) so hits skip DOMPurify.
                const gated = sanitizeDiagramSvg(result.svg, { allowRemoteImages: remoteAllowed });
                if (!gated) throw new Error(t("mermaid.renderFailed"));
                svgCache.set(cacheKey, { svg: gated, id: renderId });
                if (svgCache.size > SVG_CACHE_CAP) {
                    const oldest = svgCache.keys().next().value;
                    if (oldest !== undefined) svgCache.delete(oldest);
                }
                setResult({ key: cacheKey, svg: gated });
            })
            .catch((err: unknown) => {
                removeRenderLeftovers(renderId);
                if (cancelled) return;
                const msg = err instanceof Error ? err.message : t("mermaid.renderFailed");
                setResult({ key: cacheKey, svg: null, error: msg });
            });
        return () => { cancelled = true; };
    }, [cacheKey, mermaidTheme, source, remoteAllowed, inView]);

    // Focus can rest on the wrapper while the fullscreen trigger is
    // unavailable. Never steal it back after the user moves elsewhere.
    useLayoutEffect(() => {
        const wrapper = fsTriggerRef.current;
        if (svg && wrapper && document.activeElement === wrapper) {
            wrapper.querySelector<HTMLElement>("[data-diagram-fullscreen]")?.focus({ preventScroll: true });
        }
    }, [svg]);

    // Fullscreen lifecycle: Escape exits, focus moves to the close button and
    // back to the trigger on close.
    useEffect(() => {
        if (!fullscreen || !svg) return;
        const wrapper = fsTriggerRef.current;
        const dialog = fsDialogRef.current;
        const detachTrap = attachFocusTrap(dialog);
        fsCloseRef.current?.focus();
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setFullscreen(false);
            }
        };
        const back = (event: Event) => {
            if (event.defaultPrevented) return;
            event.preventDefault();
            setFullscreen(false);
        };
        window.addEventListener("paperling:overlay-back", back, true);
        document.addEventListener("keydown", onKey, true);
        return () => {
            window.removeEventListener("paperling:overlay-back", back, true);
            document.removeEventListener("keydown", onKey, true);
            const restore = document.activeElement === document.body || dialog?.contains(document.activeElement);
            detachTrap();
            if (restore && wrapper?.isConnected && !document.querySelector('[aria-modal="true"]')) {
                const trigger = wrapper.querySelector<HTMLElement>("[data-diagram-fullscreen]");
                (trigger ?? wrapper).focus({ preventScroll: true });
            }
        };
    }, [fullscreen, svg]);

    return (
        <>
            <div
                ref={fsTriggerRef}
                tabIndex={-1}
                role="group"
                aria-label={t("slashMenu.mermaid")}
                className="relative my-4 group focus-visible:outline-2 focus-visible:outline-[var(--accent-ink)]"
                data-diagram-view={svg ? "" : undefined}
                data-pending={pending ? "" : undefined}
                data-source-line={sourceLine != null ? String(sourceLine) : undefined}
                data-source-end-line={sourceEndLine != null ? String(sourceEndLine) : undefined}
            >
                {error !== undefined ? (
                    <div role="status" className="p-4 border border-[var(--danger)] rounded-lg bg-[var(--bg-secondary)]">
                        <div className="text-sm font-semibold text-[var(--danger)] mb-1">{t("mermaid.errorTitle")}</div>
                        <div className="text-xs font-mono text-[var(--text-secondary)] whitespace-pre-wrap">{error}</div>
                        <pre className="mt-2 text-xs opacity-70 overflow-x-auto">{code}</pre>
                    </div>
                ) : svg ? (
                    <MermaidView svg={svg} source={code} onFullscreen={openFullscreen} getExportSvg={getExportSvg} />
                ) : (
                    <div className="p-4 border border-[var(--border-subtle)] rounded-lg bg-[var(--bg-secondary)] animate-pulse text-xs text-[var(--text-muted)] text-center">
                        {t("mermaid.rendering")}
                    </div>
                )}
            </div>
            {fullscreen && svg &&
                createPortal(
                    <div
                        ref={fsDialogRef}
                        role="dialog"
                        aria-modal="true"
                        aria-label={t("mermaid.fullscreenDialogAria")}
                        className="fixed inset-0 z-[220] bg-black/80 flex items-center justify-center p-4 md:p-10"
                        onClick={(e) => {
                            if (e.target === e.currentTarget) setFullscreen(false);
                        }}
                    >
                        <div className="relative w-full max-w-[95vw] h-full max-h-[92vh] bg-[var(--bg-primary)] border border-[var(--border)] rounded-xl shadow-2xl overflow-hidden">
                            <div className="absolute top-3 left-3 z-20 flex items-center gap-1">
                                <button
                                    ref={fsCloseRef}
                                    type="button"
                                    aria-label={t("mermaid.closeFullscreenAria")}
                                    className="w-8 h-8 flex items-center justify-center rounded-md border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                                    onClick={() => setFullscreen(false)}
                                >
                                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
                                </button>
                            </div>
                            <div className="w-full h-full p-2">
                                {/* Same SVG, re-keyed: two copies with one id
                                    would share markers/styles. MMV-06. */}
                                <MermaidView svg={rekeySvg(svg, idRef.current, `${idRef.current}fs`)} getExportSvg={getExportSvg} contain />
                            </div>
                        </div>
                    </div>,
                    document.body,
                )}
        </>
    );
}

// Memoized so a parent re-render with unchanged `code` skips re-running the
// effect entirely (the cache covers remounts; memo covers same-position renders).
export const MermaidBlock = memo(MermaidBlockImpl);

/** Quick check used in the components map to short-circuit normal code rendering. */
export const isMermaidLanguage = (className: string | undefined): boolean =>
    typeof className === "string" && /\blanguage-mermaid\b/.test(className);
