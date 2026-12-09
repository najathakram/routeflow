import { render, screen } from "@testing-library/react";
import { useFocusReturn } from "./useFocusReturn";

/**
 * W-1870 feel: a dialog opens with focus on its first field, not on the Close X that precedes the body in the DOM.
 * `focusFirst` makes onOpenAutoFocus take the event Radix hands over (target = the dialog content) and move focus.
 */
function openEvent(container: Element) {
  const ev = new Event("focus", { cancelable: true });
  Object.defineProperty(ev, "target", { value: container });
  return ev;
}

describe("useFocusReturn focusFirst", () => {
  it("focuses the first field, skipping Close, and cancels Radix's own focus", () => {
    let fr!: ReturnType<typeof useFocusReturn>;
    function Harness() {
      fr = useFocusReturn(undefined, { focusFirst: true });
      return (
        <div data-testid="content">
          <button aria-label="Close">x</button>
          <label>
            Amount <input aria-label="Amount" />
          </label>
          <button>Cancel</button>
        </div>
      );
    }
    render(<Harness />);
    const ev = openEvent(screen.getByTestId("content"));
    fr.onOpenAutoFocus(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(screen.getByLabelText("Amount")).toHaveFocus();
  });

  it("with no field, lands on the first control that is not Close (Cancel)", () => {
    let fr!: ReturnType<typeof useFocusReturn>;
    function Harness() {
      fr = useFocusReturn(undefined, { focusFirst: true });
      return (
        <div data-testid="content">
          <button aria-label="Close">x</button>
          <p>Email the invoice.</p>
          <button>Cancel</button>
          <button>Send</button>
        </div>
      );
    }
    render(<Harness />);
    fr.onOpenAutoFocus(openEvent(screen.getByTestId("content")));
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("without the option it leaves Radix's focus alone", () => {
    let fr!: ReturnType<typeof useFocusReturn>;
    function Harness() {
      fr = useFocusReturn();
      return (
        <div data-testid="content">
          <input aria-label="Amount" />
        </div>
      );
    }
    render(<Harness />);
    const ev = openEvent(screen.getByTestId("content"));
    fr.onOpenAutoFocus(ev);
    expect(ev.defaultPrevented).toBe(false);
  });
});
