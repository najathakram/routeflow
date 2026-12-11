import * as React from "react";
import { render, screen } from "@testing-library/react";
import { HeldCustomerRow } from "./HeldCustomerRow";

/** W-1918 lead ruling: a suspended customer is link-only in every picker; Activate stays on the customer page. */
jest.mock("@/lib/api/customers", () => ({
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
}));
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => mockDenied }));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "TENANT_ADMIN" } }) }));

const row = (status: "INACTIVE" | "SUSPENDED") => ({
  count: 1,
  one: { id: "c-acme", businessName: "Acme Foods", status },
  exactName: true,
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

describe("HeldCustomerRow: round 2", () => {
  it("S1: no Activate when the CUSTOMERS group is switched off for this operator", () => {
    mockDenied = ["CUSTOMERS"];
    render(<HeldCustomerRow held={row("INACTIVE")} />);
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Activate" })).toBeNull();
    mockDenied = [];
  });

  it("B2: several held customers: the count sentence plus a real link to Customers", () => {
    render(
      <HeldCustomerRow
        held={{
          count: 2,
          one: null,
          exactName: false,
          text: "2 customers match, but they are not active. Open Customers to use one.",
        }}
      />,
    );
    expect(screen.getByRole("link", { name: "Open Customers" })).toHaveAttribute(
      "href",
      "/customers",
    );
  });
});

describe("HeldCustomerRow: exact row (W-1932)", () => {
  it("several held customers but one named exactly as typed: that customer is shown", () => {
    render(
      <HeldCustomerRow
        held={{
          count: 2,
          one: null,
          exactName: true,
          text: "2 inactive customers match. Reactivate one in Customers to use it.",
          exactRow: { id: "c-ltd", businessName: "Acme Ltd", status: "INACTIVE" },
        }}
      />,
    );
    expect(screen.getByText("Acme Ltd is inactive.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open customer" })).toHaveAttribute(
      "href",
      "/customers/c-ltd",
    );
  });
});

describe("HeldCustomerRow: how many more match (W-1932)", () => {
  const exact = { id: "c-ltd", businessName: "Acme Ltd", status: "INACTIVE" as const };
  it("count 3 with an exact row: says 2 more match and links to Customers with the search", () => {
    render(
      <HeldCustomerRow
        held={{
          count: 3,
          one: null,
          exactName: true,
          text: "x",
          exactRow: exact,
          search: "Acme Ltd",
        }}
      />,
    );
    expect(screen.getByText("2 more match.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Customers" })).toHaveAttribute(
      "href",
      "/customers?search=Acme%20Ltd",
    );
  });
  it("count 2: says 1 more matches", () => {
    render(
      <HeldCustomerRow
        held={{
          count: 2,
          one: null,
          exactName: true,
          text: "x",
          exactRow: exact,
          search: "Acme Ltd",
        }}
      />,
    );
    expect(screen.getByText("1 more matches.")).toBeInTheDocument();
  });
  it("count 1: no such line", () => {
    render(<HeldCustomerRow held={{ count: 1, one: exact, exactName: true, text: null }} />);
    expect(screen.queryByText(/more match/)).toBeNull();
    expect(screen.queryByRole("link", { name: "Open Customers" })).toBeNull();
  });
});
