import * as React from "react";
import { render, screen } from "@testing-library/react";
import { CustomerSearchPicker } from "./CustomerSearchPicker";

/**
 * W-1918 round 2 (S3): the held row always shows; the Add is hidden ONLY on an exact business-name match. A hit on part of
 * the name, the contact, the phone or the email keeps the Add: a real new customer is never blocked by a partial hit.
 */
jest.mock("@/lib/api/customers", () => ({
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));

function setup(
  value: string,
  exactName: boolean,
  results: { id: string; businessName: string }[] = [],
) {
  render(
    <CustomerSearchPicker
      value={value}
      onValueChange={() => {}}
      results={results}
      searched
      listOpen
      onListOpenChange={() => {}}
      onPick={() => {}}
      onCreateNew={() => {}}
      held={{
        count: 1,
        one: { id: "c-acme", businessName: "Acme Foods", status: "INACTIVE" },
        exactName,
        text: null,
      }}
      inputRef={React.createRef()}
    />,
  );
}

describe("CustomerSearchPicker: exact-name rule", () => {
  it("exact name: held row, no Add", () => {
    setup("acme foods", true);
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
  });
  it("partial name: held row plus Add", () => {
    setup("Acme", false);
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: 'Add "Acme" as a new customer' }),
    ).toBeInTheDocument();
  });
  it("contact or email match: held row plus Add", () => {
    setup("jane@acme.test", false);
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: 'Add "jane@acme.test" as a new customer' }),
    ).toBeInTheDocument();
  });
  it("W-1934: exact held name beside an active partial match: the held row shows, there is no Add", () => {
    setup("acme foods", true, [{ id: "c-w", businessName: "Acme Foods Wholesale" }]);
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.getByText("Acme Foods Wholesale")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
  });
});
