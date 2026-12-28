import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setRemoteImages } from "../utils/persistence";
import { MermaidBlock, renderLightMermaidSvg } from "./MermaidBlock";

const api = vi.hoisted(() => ({
    theme: "dark",
    render: vi.fn<(id: string, source: string) => Promise<{ svg: string }>>(),
    initialize: vi.fn(),
    copy: vi.fn(),
    save: vi.fn(),
}));
vi.mock("mermaid", () => ({ default: { initialize: api.initialize, render: api.render } }));
vi.mock("../context/ThemeContext", () => ({ useTheme: () => ({ theme: api.theme }) }));
vi.mock("../utils/diagramExport", () => ({ copyDiagramAsPng: api.copy, saveDiagramSvg: api.save }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const notify = vi.fn();
const drawing = (label: string) => ({ svg: '<svg viewBox="0 0 40 40"><text>' + label + "</text></svg>" });
const fullscreen = { name: "View diagram fullscreen" };
beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", undefined);
    api.theme = "dark";
    api.render.mockResolvedValue(drawing("Screen"));
    setRemoteImages(true);
    window.addEventListener("paperling:notify", notify);
});
afterEach(() => {
    cleanup();
    window.removeEventListener("paperling:notify", notify);
    localStorage.clear();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
});

function deferRender() {
    let finish!: (result: { svg: string }) => void;
    const pending = new Promise<{ svg: string }>((resolve) => { finish = resolve; });
    api.render.mockReturnValueOnce(pending);
    return () => act(async () => {
        finish(drawing("Replacement"));
        await pending;
    });
}

it.each(["Copy diagram as PNG", "Save diagram as SVG"])("never exports the cached screen SVG on a failed %s", async (name) => {
    render(<MermaidBlock code={"failure " + name} />);
    const button = await screen.findByRole("button", { name });
    api.render.mockRejectedValueOnce(new Error("renderer failed"));
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(notify.mock.calls[0][0].detail).toEqual({ type: "error", message: "Diagram failed to render" });
    expect(api.copy).not.toHaveBeenCalled();
    expect(api.save).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute("aria-disabled", "false");
});

it("uses a separate export drawing and strips blocked images before rendering", async () => {
    setRemoteImages(false);
    render(<MermaidBlock code={'flowchart LR\nA@{ img: "https://example.com/a.png" }'} />);
    const button = await screen.findByRole("button", { name: "Save diagram as SVG" });
    api.render.mockResolvedValueOnce(drawing("Export"));
    fireEvent.click(button);
    await waitFor(() => expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Export"), "diagram"));
    expect(api.render).toHaveBeenCalledTimes(2);
    for (const [, source] of api.render.mock.calls) expect(source).not.toContain("example.com");
});

it("rejects a light render when permission is revoked while the diagram is drawing", async () => {
    const finish = deferRender();
    const result = renderLightMermaidSvg("light export");
    await waitFor(() => expect(api.render).toHaveBeenCalledOnce());
    setRemoteImages(false);
    const rejected = expect(result).rejects.toThrow();
    await finish();
    await rejected;
});

it("rechecks permission after restoring the on-screen renderer, before handing the SVG to the exporter", async () => {
    render(<MermaidBlock code="late revocation" />);
    const button = await screen.findByRole("button", { name: "Copy diagram as PNG" });
    api.initialize.mockImplementation(({ htmlLabels }: { htmlLabels: boolean }) => {
        if (htmlLabels) setRemoteImages(false);
    });
    fireEvent.click(button);
    await waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(api.copy).not.toHaveBeenCalled();
});

it("observes a new pending diagram after an offscreen cache hit and can force it for print", async () => {
    const warm = render(<MermaidBlock code="cached drawing" />);
    await screen.findByRole("button", fullscreen);
    warm.unmount();
    const observe = vi.fn();
    const unobserve = vi.fn();
    vi.stubGlobal("IntersectionObserver", class {
        observe = observe;
        unobserve = unobserve;
    });
    const { container, rerender } = render(<MermaidBlock code="offscreen A" />);
    expect(observe).toHaveBeenCalledWith(container.querySelector("[data-pending]"));
    rerender(<MermaidBlock code="cached drawing" />);
    expect(screen.getByRole("button", fullscreen)).toBeInTheDocument();
    expect(unobserve).toHaveBeenCalledOnce();
    rerender(<MermaidBlock code="offscreen B" />);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenLastCalledWith(container.querySelector("[data-pending]"));
    expect(api.render).toHaveBeenCalledOnce();
    act(() => { window.dispatchEvent(new Event("paperling:load-all-images")); });
    await screen.findByRole("button", fullscreen);
    expect(api.render).toHaveBeenLastCalledWith(expect.any(String), "offscreen B");
    expect(container.querySelector("[data-pending]")).toBeNull();
});

it.each([false, true])("preserves focus through fullscreen theme replacement (moved away: %s)", async (move) => {
    // Also change the source line so the memoized block reads the mock theme.
    const shell = (line: number) => <><input /><MermaidBlock code={"theme-" + move} sourceLine={line} /></>;
    const { rerender } = render(shell(1));
    const trigger = await screen.findByRole("button", fullscreen);
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name: "Close fullscreen diagram" })).toHaveFocus();
    const finish = deferRender();
    api.theme = "light";
    rerender(shell(2));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("group", { name: "Mermaid diagram" })).toHaveFocus();
    const field = screen.getByRole("textbox");
    if (move) field.focus();
    await finish();
    const replacement = await screen.findByRole("button", fullscreen);
    expect(move ? field : replacement).toHaveFocus();
});
