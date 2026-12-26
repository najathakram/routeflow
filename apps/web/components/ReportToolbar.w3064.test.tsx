/** W-3064: a period button names the month's own first and last day, on a computer in any zone. */
import { fireEvent, render, screen } from "@testing-library/react";
import { ReportToolbar } from "./ReportToolbar";

it("This Month and Last Month are whole months", () => {
  jest.useFakeTimers({ now: new Date(2026, 11, 31, 9, 30) });
  const from = jest.fn();
  const to = jest.fn();
  render(<ReportToolbar from="" to="" onFromChange={from} onToChange={to} />);
  fireEvent.click(screen.getByText("This Month"));
  fireEvent.click(screen.getByText("Last Month"));
  expect(from.mock.calls.flat()).toEqual(["2026-12-01", "2026-11-01"]);
  expect(to.mock.calls.flat()).toEqual(["2026-12-31", "2026-11-30"]);
  jest.useRealTimers();
});
