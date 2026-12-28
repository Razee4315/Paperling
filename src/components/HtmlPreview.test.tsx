import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { render, waitFor } from "@testing-library/react";
import { HtmlPreview } from "./HtmlPreview";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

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

    it("passes the document folder to the native stylesheet reader", async () => {
        vi.mocked(invoke).mockResolvedValueOnce({ content: "p{color:green}" });
        const { container } = render(<HtmlPreview content={'<link rel="stylesheet" href="style.css"><p>Text</p>'} fileName="page.html" filePath="/docs/page.html" />);
        await waitFor(() => expect(container.querySelector("iframe")?.srcdoc).toContain("color:green"));
        expect(invoke).toHaveBeenCalledWith("read_file", { path: "/docs/style.css", stylesheetRoot: "/docs" });
    });
});
