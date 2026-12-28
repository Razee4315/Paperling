import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StatusBar } from "./StatusBar";

afterEach(cleanup);

describe("StatusBar encoding (ENC-05)", () => {
  it("shows the encoding when the file isn't plain UTF-8", () => {
    render(<StatusBar isSaved lineNumber={1} columnNumber={1} encoding="UTF-16 LE" />);
    expect(screen.getByLabelText("File encoding: UTF-16 LE").textContent).toBe("UTF-16 LE");
  });

  it("stays out of the way for plain UTF-8", () => {
    render(<StatusBar isSaved lineNumber={1} columnNumber={1} encoding={null} />);
    expect(screen.queryByLabelText(/File encoding/)).toBeNull();
  });
});

it("offers the first save for an unchanged pathless note and reports success only after a path exists", () => {
  const onSave = vi.fn();
  const props = { isSaved: true, onSave, lineNumber: 1, columnNumber: 1 };
  const { rerender } = render(<StatusBar {...props} hasPath={false} />);
  const state = screen.getByRole("status");
  expect(state).toHaveTextContent("Not saved yet");
  const save = screen.getByRole("button", { name: "Choose where to save this note" });
  save.focus();
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledOnce();
  rerender(<StatusBar {...props} hasPath savePulse={1} />);
  expect(save).toHaveAccessibleName("File saved");
  expect(save).toHaveFocus();
  expect(save).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledOnce();
  expect(screen.getByRole("status")).toBe(state);
  expect(state).toHaveTextContent("Saved");

  rerender(<StatusBar {...props} hasPath isSaved={false} />);
  expect(save).toHaveAttribute("aria-disabled", "false");
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledTimes(2);
});
