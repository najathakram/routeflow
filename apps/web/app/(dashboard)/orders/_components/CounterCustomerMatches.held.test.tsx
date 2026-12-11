import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { CounterCustomerMatches } from "./CounterCustomerMatches";

/**
 * W-1918 / W-1925: the counter-sale picker. A search whose only match is a hidden (inactive or suspended) customer
 * shows ONE row naming it and offers no Add.
 */
let mockRole = "OPERATOR";
const mockActivate = jest.fn();
jest.mock("@/lib/api/customers", () => ({
  useUpdateCustomerStatus: () => ({ mutate: mockActivate, isPending: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: mockRole } }) }));

const held = (status: "INACTIVE" | "SUSPENDED") => ({
  count: 1,
  one: { id: "c-acme", businessName: "Acme Foods", status },
  exactName: true,
  text: null,
});

function setup(search: string, heldMatches?: ReturnType<typeof held> | null) {
  render(
    <CounterCustomerMatches
      search={search}
      matches={[]}
      answered
      disabled={false}
      onPick={() => {}}
      onCreateNew={() => {}}
      held={heldMatches}
    />,
  );
}

describe("CounterCustomerMatches: hidden matches (W-1918)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRole = "OPERATOR";
  });

  it("inactive match: names it, offers Activate, no Add", () => {
    setup("Acme Foods", held("INACTIVE"));
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.queryByText("No customers found")).toBeNull();
    expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Activate" }));
    expect(mockActivate).toHaveBeenCalledWith({ id: "c-acme", status: "ACTIVE" });
  });

  it("suspended match: names the state; no Add", () => {
    setup("Acme Foods", held("SUSPENDED"));
    expect(screen.getByText("Acme Foods is suspended.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
  });

  it("no hidden match: 'No customers found' and the Add stay", () => {
    setup("Acme Foods", null);
    expect(screen.getByText("No customers found")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: 'Add "Acme Foods" as a new customer' }),
    ).toBeInTheDocument();
  });

  it("long search: says so, and the Add label is shortened with the full name in its tooltip", () => {
    const long = "Acme ".repeat(20).trim();
    setup(long, null);
    expect(screen.getByText("No customers found. Try a shorter search.")).toBeInTheDocument();
    const add = screen.getByRole("button", { name: /as a new customer/ });
    expect(add).toHaveAttribute("title", `Add "${long}" as a new customer`);
    expect(add.textContent).toContain("…");
  });
});
