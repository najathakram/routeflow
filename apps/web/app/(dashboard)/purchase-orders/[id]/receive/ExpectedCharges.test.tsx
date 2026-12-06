import { render, screen } from "@testing-library/react";
import type { ChargeRow } from "@routeflow/types";
import { ExpectedCharges } from "./ExpectedCharges";

const charge = (over: Partial<ChargeRow> = {}): ChargeRow => ({
  id: "c1",
  poId: "po1",
  kind: "ESTIMATE",
  basis: "VALUE",
  label: "Freight",
  amount: 12.5,
  taxAmount: 0,
  effectiveAt: "2026-12-01T00:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  voidedAt: null,
  ...over,
});

describe("ExpectedCharges (read-only)", () => {
  it("lists each charge as Expected with the total, never as paid", () => {
    render(
      <ExpectedCharges charges={[charge(), charge({ id: "c2", label: null, amount: 7.25 })]} />,
    );
    expect(screen.getByRole("heading", { name: "Expected extra costs" })).toBeTruthy();
    expect(screen.getByText("Freight")).toBeTruthy();
    expect(screen.getByText("Extra cost")).toBeTruthy();
    expect(screen.getAllByText("Expected")).toHaveLength(2);
    expect(screen.getByTestId("expected-total").textContent).toContain("19.75");
  });

  it("says so when there are none, and shows no total", () => {
    render(<ExpectedCharges charges={[]} />);
    expect(screen.getByText("No extra costs added.")).toBeTruthy();
    expect(screen.queryByTestId("expected-total")).toBeNull();
  });

  it("offers no add, void or other control yet", () => {
    render(<ExpectedCharges charges={[charge()]} />);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});
