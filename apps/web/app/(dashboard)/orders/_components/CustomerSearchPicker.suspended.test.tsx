import * as React from "react";
import { render, screen } from "@testing-library/react";
import { CustomerSearchPicker } from "./CustomerSearchPicker";

/** W-1918 lead ruling: in the Create Order picker a suspended match has no Activate and no Add. */
jest.mock("@/lib/api/customers", () => ({
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));

it("suspended match: Open customer only", () => {
  render(
    <CustomerSearchPicker
      value="Acme Foods"
      onValueChange={() => {}}
      results={[]}
      searched
      listOpen
      onListOpenChange={() => {}}
      onPick={() => {}}
      onCreateNew={() => {}}
      held={{
        count: 1,
        one: { id: "c-acme", businessName: "Acme Foods", status: "SUSPENDED" },
        exactName: true,
        text: null,
      }}
      inputRef={React.createRef()}
    />,
  );
  expect(screen.getByText("Acme Foods is suspended.")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open customer" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Activate" })).toBeNull();
  expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
});
