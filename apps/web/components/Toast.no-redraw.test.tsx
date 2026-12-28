import * as React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { ToastProvider, useToast } from "@routeflow/ui/web";

/** W-3404 W2: a message must not redraw the screens that use messages: a redraw can close a cell someone is typing in. */
let draws = 0;
function Screen() {
  const { toast } = useToast();
  draws += 1;
  return <button onClick={() => toast({ title: "Saved" })}>show</button>;
}

it("a screen that uses useToast isn't drawn again when a message opens or closes", () => {
  jest.useFakeTimers();
  render(
    <ToastProvider>
      <Screen />
    </ToastProvider>,
  );
  const before = draws;
  fireEvent.click(screen.getByText("show"));
  expect(screen.getByLabelText("Dismiss")).toBeInTheDocument();
  expect(draws).toBe(before);
  act(() => jest.advanceTimersByTime(4000));
  expect(screen.queryByLabelText("Dismiss")).toBeNull();
  expect(draws).toBe(before);
  jest.useRealTimers();
});
