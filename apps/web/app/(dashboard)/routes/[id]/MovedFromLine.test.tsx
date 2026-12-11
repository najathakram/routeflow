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

describe("MovedFromLine after an Undo", () => {
  it("reads in plain words, with no id and no code", () => {
    render(
      <MovedFromLine
        movedFrom={{
          customerId: "c1",
          customerName: "Acme New",
          movedAt: "2026-12-11T10:00:00.000Z",
          movedBy: "admin1",
          reason: "Undo of the earlier move",
        }}
      />,
    );
    const text = screen.getByText(/Moved from Acme New on /).textContent ?? "";
    expect(text).toMatch(/: Undo of the earlier move$/);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|[A-Z]{2,}_[A-Z_]+/);
  });
});
