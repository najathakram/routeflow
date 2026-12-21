import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { PoLotExpiry } from "./PoLotExpiry";

const mutate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useUpdatePurchaseOrder: () => ({ mutate, isPending: false }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));

describe("PoLotExpiry (W-2481)", () => {
  it("Change on a received line sends lotExpiry and nothing else", () => {
    render(
      <PoLotExpiry
        poId="po1"
        items={[{ productId: "p1", qtyReceived: "10", product: { name: "Milk" } }]}
        lotExpiry={[{ productId: "p1", expiryDate: "2027-01-15", distinctDates: 1 }]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.change(screen.getByLabelText("Expiry date Milk"), {
      target: { value: "2027-02-01" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mutate.mock.calls[0][0]).toEqual({
      id: "po1",
      lotExpiry: [{ productId: "p1", expiryDate: "2027-02-01" }],
    });
  });
});
