import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { changeLocale, ensureAllLocalesLoaded, getLocalePreference, LOCALES } from "../i18n";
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
  const save = screen.getByRole("button", { name: "Not saved yet — Choose where to save this note" });
  save.focus();
  expect(save).toHaveAttribute("aria-disabled", "false");
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledOnce();
  rerender(<StatusBar {...props} hasPath={false} isSaved={false} />);
  expect(save).toHaveAccessibleName("Unsaved — Choose where to save this note");
  expect(save).toHaveFocus();
  expect(state).toHaveTextContent("Unsaved");
  rerender(<StatusBar {...props} hasPath savePulse={1} />);
  expect(save).toHaveAccessibleName("Saved");
  expect(save).toHaveFocus();
  expect(save).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledOnce();
  expect(screen.getByRole("status")).toBe(state);
  expect(state).toHaveTextContent("Saved");

  rerender(<StatusBar {...props} hasPath isSaved={false} />);
  expect(save).toHaveAccessibleName("Unsaved — Save");
  expect(save).toHaveAttribute("aria-disabled", "false");
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledTimes(2);
});

it("includes the visible status in the desktop save button's name in all languages", async () => {
  await ensureAllLocalesLoaded();
  const previous = getLocalePreference();
  const props = { lineNumber: 1, columnNumber: 1, onSave: vi.fn() };
  const { rerender } = render(<StatusBar {...props} isSaved />);
  try {
    for (const locale of LOCALES) {
      act(() => changeLocale(locale));
      for (const hasPath of [false, true]) {
        for (const isSaved of [false, true]) {
          rerender(<StatusBar {...props} hasPath={hasPath} isSaved={isSaved} />);
          const status = screen.getByRole("status").textContent!;
          const button = screen.getByText(status, { selector: "button span" }).closest("button")!;
          expect(button).toHaveAccessibleName(new RegExp("^" + status.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu"));
        }
      }
    }
  } finally {
    act(() => changeLocale(previous));
  }
});
