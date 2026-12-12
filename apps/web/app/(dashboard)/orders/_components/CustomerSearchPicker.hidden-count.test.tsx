import * as React from "react";
import { render, screen } from "@testing-library/react";
import { CustomerSearchPicker } from "./CustomerSearchPicker";

/**
 * W-1954 A4 (owner 2026-12-11, "phones" = the mobile website): at a new sale the picker hides inactive customers, and when
 * the typed search also matches some, a hint says how many are hidden. The list is a full-width dropdown, so at 390 px the
 * hint wraps inside it and is never cut.
 */
jest.mock("@/lib/api/customers", () => ({
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));

const results = [{ id: "c1", businessName: "Acme Foods" }];
function setup(hiddenCount?: number, rows = results) {
  render(
    <CustomerSearchPicker
      value="acme"
      onValueChange={() => {}}
      results={rows}
      searched
      listOpen
      onListOpenChange={() => {}}
      onPick={() => {}}
      hiddenCount={hiddenCount}
      inputRef={React.createRef()}
    />,
  );
}

describe("CustomerSearchPicker: hidden-count hint", () => {
  it("names how many inactive customers also match and are hidden", () => {
    setup(2);
    const hint = screen.getByTestId("hidden-customers-hint");
    expect(hint).toHaveTextContent("2 inactive customers also match and are not listed.");
    expect(hint).toHaveTextContent("Reactivate one in Customers to use it.");
  });

  it("says it in the singular for one", () => {
    setup(1);
    expect(screen.getByTestId("hidden-customers-hint")).toHaveTextContent(
      "1 inactive customer also matches and is not listed. Reactivate it in Customers to use it.",
    );
  });

  it("wraps at 390 px: no nowrap or truncate on the hint, and the list is the full width of its box", () => {
    setup(2);
    const hint = screen.getByTestId("hidden-customers-hint");
    expect(hint.className).toMatch(/break-words/);
    expect(hint.className).not.toMatch(/truncate|whitespace-nowrap|overflow-hidden/);
    expect(screen.getByRole("listbox").className).toMatch(/left-0 right-0/);
  });

  it("guard: no hint for zero or none, and none when there are no rows (the held row speaks then)", () => {
    setup(0);
    expect(screen.queryByTestId("hidden-customers-hint")).toBeNull();
    setup(undefined);
    expect(screen.queryByTestId("hidden-customers-hint")).toBeNull();
    setup(3, []);
    expect(screen.queryByTestId("hidden-customers-hint")).toBeNull();
  });
});
