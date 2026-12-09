import * as React from "react";
import { render } from "@testing-library/react";
import { useRevealNearest } from "./useRevealNearest";

/** W-1870 PR-10 (F02): scrolls the element into view once when it opens, never on a re-render while open. */
function Box({ open, n }: { open: boolean; n: number }) {
  const ref = useRevealNearest<HTMLDivElement>(open);
  return <div ref={ref}>{n}</div>;
}

describe("useRevealNearest", () => {
  it("calls scrollIntoView({ block: 'nearest' }) once when it opens, not on a re-render", () => {
    const spy = jest.fn();
    Element.prototype.scrollIntoView = spy;
    const { rerender } = render(<Box open={false} n={1} />);
    expect(spy).not.toHaveBeenCalled();
    rerender(<Box open n={2} />);
    rerender(<Box open n={3} />);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ block: "nearest" });
  });
});
