import * as React from "react";
import { render, screen } from "@testing-library/react";
import { OrderStaffFlags } from "./OrderStaffFlags";

/** W-2170: the order header draws W-2172's question from the order read's own fields, nothing else. */
jest.mock("@/lib/api/orders", () => ({
  useUpdateOrderItems: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

it("a stamped pickup line cut below its count gets both answers in the order's header flags", () => {
  const line = {
    id: "L1",
    status: "CONFIRMED",
    name: "Cola",
    qty: 6,
    deliveredQty: 40,
    lineEditMode: "CORRECT" as const,
    correctionBasis: "NONE" as const,
  };
  render(<OrderStaffFlags order={{ id: "o1", status: "CONFIRMED", lineItems: [line] }} />);
  expect(screen.getByRole("button", { name: "Customer has them" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Never left, put back in stock" })).toBeInTheDocument();
});
