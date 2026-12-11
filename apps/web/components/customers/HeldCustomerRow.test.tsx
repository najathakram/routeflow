import * as React from "react";
import { render, screen } from "@testing-library/react";
import { HeldCustomerRow } from "./HeldCustomerRow";

/** W-1918 lead ruling: a suspended customer is link-only in every picker; Activate stays on the customer page. */
jest.mock("@/lib/api/customers", () => ({
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "TENANT_ADMIN" } }) }));

const row = (status: "INACTIVE" | "SUSPENDED") => ({
  count: 1,
  one: { id: "c-acme", businessName: "Acme Foods", status },
  text: null,
});

describe("HeldCustomerRow", () => {
  it("suspended: names the state and links to the customer, no Activate", () => {
    render(<HeldCustomerRow held={row("SUSPENDED")} />);
    expect(screen.getByText("Acme Foods is suspended.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open customer" })).toHaveAttribute(
      "href",
      "/customers/c-acme",
    );
    expect(screen.queryByRole("button", { name: "Activate" })).toBeNull();
    expect(screen.queryByText(/as a new customer/)).toBeNull();
  });

  it("inactive: keeps the one-click Activate for an allowed role", () => {
    render(<HeldCustomerRow held={row("INACTIVE")} />);
    expect(screen.getByRole("button", { name: "Activate" })).toBeInTheDocument();
  });
});
