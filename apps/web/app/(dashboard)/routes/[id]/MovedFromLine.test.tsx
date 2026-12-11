import { render, screen } from "@testing-library/react";
import { fmtDate } from "@/lib/formatting";
import { MovedFromLine } from "./MovedFromLine";

/** W-1913 PR-B: the stop view says where a moved order came from; a stop that never moved shows nothing. */
describe("MovedFromLine", () => {
  it("renders who, when, by whom and why", () => {
    const movedAt = "2026-12-11T10:00:00.000Z";
    render(
      <MovedFromLine
        movedFrom={{
          customerId: "c1",
          customerName: "Acme Old",
          movedAt,
          movedBy: "admin1",
          reason: "wrong account",
        }}
      />,
    );
    expect(
      screen.getByText(`Moved from Acme Old on ${fmtDate(movedAt)} by admin1: wrong account`),
    ).toBeInTheDocument();
  });

  it("renders nothing without movedFrom", () => {
    const { container } = render(<MovedFromLine movedFrom={null} />);
    expect(container).toBeEmptyDOMElement();
    const again = render(<MovedFromLine movedFrom={undefined} />);
    expect(again.container).toBeEmptyDOMElement();
  });
});
