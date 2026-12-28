import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ThemeProvider } from "../context/ThemeContext";
import { ExportMenu } from "./ExportMenu";

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function open(getExportHtml: () => Promise<string | null>) {
    render(<ThemeProvider><ExportMenu fileName="a.md" getExportHtml={getExportHtml} onCopy={vi.fn()} /></ThemeProvider>);
    const trigger = screen.getByRole("button", { name: "Export document" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    return trigger;
}

it("keeps focus during export and ignores pointer and keyboard retries", async () => {
    let finish!: (value: null) => void;
    const capture = vi.fn(() => new Promise<null>((resolve) => { finish = resolve; }));
    const trigger = open(capture);
    const html = screen.getByRole("menuitem", { name: "HTML" });
    expect(html).toHaveFocus();
    fireEvent.click(html);
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-disabled", "true");
    expect(trigger).toHaveAttribute("aria-busy", "true");
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(capture).toHaveBeenCalledOnce();
    await act(async () => { finish(null); });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();
});

it("clamps a wide panel near the right edge and follows visual viewport changes", () => {
    const viewport = Object.assign(new EventTarget(), { offsetLeft: 32, offsetTop: 20, width: 320, height: 180 });
    vi.stubGlobal("visualViewport", viewport);
    const trigger = open(async () => null);
    const menu = screen.getByRole("menu");
    vi.spyOn(trigger.parentElement!, "getBoundingClientRect").mockReturnValue({ left: 310, bottom: 52 } as DOMRect);
    vi.spyOn(menu, "offsetWidth", "get").mockReturnValue(214);
    viewport.dispatchEvent(new Event("resize"));
    expect(menu.style.left).toBe("130px");
    expect(menu.style.top).toBe("56px");
    expect(menu.style.maxHeight).toBe("136px");
    viewport.offsetLeft = 120;
    viewport.dispatchEvent(new Event("scroll"));
    expect(menu.style.left).toBe("218px");
    viewport.height = 120;
    viewport.dispatchEvent(new Event("resize"));
    expect(menu.style.maxHeight).toBe("80px");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(trigger).toHaveFocus();
    viewport.offsetLeft = 0;
    viewport.dispatchEvent(new Event("scroll"));
    expect(menu.style.left).toBe("218px");
});
