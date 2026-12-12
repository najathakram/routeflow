import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { CustomerSearchPicker } from "./CustomerSearchPicker";

/**
 * W-1918 / W-1925: the Create Order picker. A search whose only match is a hidden (inactive or suspended) customer
 * shows ONE row naming it, and never offers `Add "<typed>" as a new customer` (a duplicate-customer risk).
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

function setup(value: string, heldMatches?: ReturnType<typeof held> | null) {
  const onCreateNew = jest.fn();
  render(
    <CustomerSearchPicker
      value={value}
      onValueChange={() => {}}
      results={[]}
      searched
      listOpen
      onListOpenChange={() => {}}
      onPick={() => {}}
      onCreateNew={onCreateNew}
      held={heldMatches}
      inputRef={React.createRef()}
    />,
  );
  return { onCreateNew };
}

describe("CustomerSearchPicker: hidden matches (W-1918)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRole = "OPERATOR";
  });

  it("inactive match: names it, offers Activate, and no Add", () => {
    setup("Acme Foods", held("INACTIVE"));
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.queryByText("No customers found.")).toBeNull();
    expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Activate" }));
    expect(mockActivate).toHaveBeenCalledWith({ id: "c-acme", status: "ACTIVE" });
  });

  it("suspended match: names the state; no Add", () => {
    setup("Acme Foods", held("SUSPENDED"));
    expect(screen.getByText("Acme Foods is suspended.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
  });

  it("no hidden match: 'No customers found.' and the Add stay", () => {
    setup("Acme Foods", null);
    expect(screen.getByText("No customers found.")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: 'Add "Acme Foods" as a new customer' }),
    ).toBeInTheDocument();
  });

  it("long search: the Add keeps the whole name in its tooltip and shortens the label", () => {
    const long = "Acme ".repeat(20).trim();
    setup(long, null);
    expect(screen.getByText("No customers found. Try a shorter search.")).toBeInTheDocument();
    const add = screen.getByRole("button", { name: /as a new customer/ });
    expect(add).toHaveAttribute("title", `Add "${long}" as a new customer`);
    expect(add.textContent).toContain("…");
  });
});
