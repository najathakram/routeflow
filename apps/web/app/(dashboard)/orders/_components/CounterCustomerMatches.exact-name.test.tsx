import * as React from "react";
import { render, screen } from "@testing-library/react";
import { CounterCustomerMatches } from "./CounterCustomerMatches";

/** W-1918 round 2 (S3): at the Counter the inline Add is hidden only on an exact business-name match. */
jest.mock("@/lib/api/customers", () => ({
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));

const setup = (search: string, exactName: boolean) =>
  render(
    <CounterCustomerMatches
      search={search}
      matches={[]}
      answered
      disabled={false}
      onPick={() => {}}
      onCreateNew={() => {}}
      held={{
        count: 1,
        one: { id: "c-acme", businessName: "Acme Foods", status: "INACTIVE" },
        exactName,
        text: null,
      }}
    />,
  );

it("exact name: held row, no inline Add", () => {
  setup("Acme Foods", true);
  expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
});

it("partial name: held row plus the inline Add", () => {
  setup("Acme", false);
  expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: 'Add "Acme" as a new customer' })).toBeInTheDocument();
});

it("W-1934: an exact held name beside an active partial match: the held row shows", () => {
  render(
    <CounterCustomerMatches
      search="Acme Foods"
      matches={[{ id: "c-w", businessName: "Acme Foods Wholesale" }]}
      answered
      disabled={false}
      onPick={() => {}}
      onCreateNew={() => {}}
      held={{
        count: 1,
        one: { id: "c-acme", businessName: "Acme Foods", status: "INACTIVE" },
        exactName: true,
        text: null,
      }}
    />,
  );
  expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
  expect(screen.getByText("Acme Foods Wholesale")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
});
