/** W-3064: a period button names the month's own first and last day, on a computer in any zone. */
import { fireEvent, render, screen } from "@testing-library/react";
import { ReportToolbar } from "./ReportToolbar";

it("This Month and Last Month are whole months", () => {
  jest.useFakeTimers({ now: new Date(2026, 11, 31, 9, 30) });
  const change = jest.fn();
  render(<ReportToolbar from="" to="" onChange={change} />);
  fireEvent.click(screen.getByText("This Month"));
  fireEvent.click(screen.getByText("Last Month"));
  expect(change.mock.calls.flat()).toEqual([
    { from: "2026-12-01", to: "2026-12-31" },
    { from: "2026-11-01", to: "2026-11-30" },
  ]);
  jest.useRealTimers();
});
