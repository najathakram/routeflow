import * as React from "react";
import { act, render, screen } from "@testing-library/react";
import { useReturnFocus } from "./use-return-focus";

/** W-1870 r2 FEEL-1: focus goes back to the opener; if that node is gone, to the fallback (More actions). */
function Host({ open, showOpener }: { open: boolean; showOpener: boolean }) {
  useReturnFocus(open, () => document.getElementById("more"));
  return (
    <div>
      {showOpener && <button id="opener">Open</button>}
      <button id="more">More actions</button>
    </div>
  );
}

describe("useReturnFocus", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("returns focus to the control that was focused when the dialog opened", () => {
    const { rerender } = render(<Host open={false} showOpener />);
    screen.getByText("Open").focus();
    rerender(<Host open showOpener />);
    (document.activeElement as HTMLElement).blur();
    rerender(<Host open={false} showOpener />);
    act(() => void jest.runAllTimers());
    expect(screen.getByText("Open")).toHaveFocus();
  });

  it("falls back to More actions when the opener is gone", () => {
    const { rerender } = render(<Host open={false} showOpener />);
    screen.getByText("Open").focus();
    rerender(<Host open showOpener />);
    rerender(<Host open showOpener={false} />);
    rerender(<Host open={false} showOpener={false} />);
    act(() => void jest.runAllTimers());
    expect(screen.getByText("More actions")).toHaveFocus();
  });
});
