import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";
import { revealMainWindow } from "../utils/appWindow";

vi.mock("../utils/appWindow", () => ({ revealMainWindow: vi.fn() }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("reveals a usable reload screen without echoing the exception", () => {
    // React itself reports caught render exceptions in development.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const Broken = (): never => { throw new Error("sensitive note excerpt"); };
    render(<ErrorBoundary><Broken /></ErrorBoundary>);
    expect(revealMainWindow).toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
    expect(screen.getByRole("button", { name: "Try Again" })).toBeEnabled();
    expect(screen.queryByText(/sensitive note excerpt/)).toBeNull();
});
