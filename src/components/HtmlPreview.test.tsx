import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { cleanup, render, waitFor } from "@testing-library/react";
import { setRemoteImages } from "../utils/persistence";
import { HtmlPreview } from "./HtmlPreview";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => {
    cleanup();
    vi.mocked(invoke).mockReset();
    localStorage.removeItem("paperling:remoteImages");
});

describe("HtmlPreview (#295)", () => {
    it("renders the page in a frame with no sandbox permissions", async () => {
        const { container } = render(<HtmlPreview content="<h1>Hello</h1><script>alert(1)</script>" fileName="page.html" filePath={null} />);
        await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
        const frame = container.querySelector("iframe")!;
        // Empty value = every restriction on. A permission here is a security bug.
        expect(frame.getAttribute("sandbox")).toBe("");
        const srcdoc = frame.getAttribute("srcdoc") ?? "";
        expect(srcdoc).toContain("<h1>Hello</h1>");
        expect(srcdoc).not.toContain("<script");
        expect(frame.getAttribute("title")).toBe("Rendered page.html");
    });

    it("removes the previous document before preparing the next frame", async () => {
        const { container, rerender } = render(<HtmlPreview content="<p>First</p>" fileName="one.html" filePath="/one.html" />);
        await waitFor(() => expect(container.querySelector("iframe")?.srcdoc).toContain("First"));
        rerender(<HtmlPreview content="<p>Second</p>" fileName="two.html" filePath="/two.html" />);
        expect(container.querySelector("iframe")).toBeNull();
        await waitFor(() => expect(container.querySelector("iframe")?.srcdoc).toContain("Second"));
        expect(container.querySelector("iframe")?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    it("rechecks a failed opt-out before mounting a pending remote-enabled frame", async () => {
        setRemoteImages(true);
        let finish: (() => void) | undefined;
        vi.mocked(invoke).mockImplementationOnce(() => new Promise((resolve) => {
            finish = () => resolve({ content: "p { color: green }" });
        })).mockResolvedValueOnce({ content: "p { color: blue }" });
        const content = '<link rel="stylesheet" href="style.css"><img src="https://example.com/image.png">';
        const { container, unmount } = render(<HtmlPreview content={content} fileName="page.html" filePath="/docs/page.html" />);
        try {
            await waitFor(() => expect(finish).toBeDefined());
            const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
            try {
                setRemoteImages(false);
            } finally {
                write.mockRestore();
            }
            // Simulate a storage notification that has not arrived yet.
            finish!();
            await waitFor(() => expect(container.querySelector("iframe")?.srcdoc).toContain("img-src data:;"));
        } finally {
            unmount();
            setRemoteImages(true);
        }
    });

    it.each([
        ["/docs/page.html", "/docs"],
        ["/docs/a\\b/page.html", "/docs/a\\b"],
        ["/docs/maps\\/page.html", "/docs/maps\\"],
        ["D:\\docs/maps\\page.html", "D:/docs/maps"],
        ["\\\\server\\share\\page.html", "//server/share"],
    ])("passes the document folder for %s to the native stylesheet reader (HTML-09)", async (filePath, stylesheetRoot) => {
        vi.mocked(invoke).mockResolvedValueOnce({ content: "p{color:green}" });
        const { container } = render(<HtmlPreview content={'<link rel="stylesheet" href="style.css"><p>Text</p>'} fileName="page.html" filePath={filePath} />);
        await waitFor(() => expect(container.querySelector("iframe")?.srcdoc).toContain("color:green"));
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(invoke).toHaveBeenCalledWith("read_file", { path: `${stylesheetRoot}/style.css`, stylesheetRoot });
    });
});
