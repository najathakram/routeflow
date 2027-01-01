import * as React from "react";
import { render, screen } from "@testing-library/react";
import type { Customer } from "@/lib/api/customers";
import { CustomerHeading } from "./CustomerHeading";

/** W-3827: the customer's short number beside the name; the imported ID only while there is no number. */
const open = (over: Partial<Customer>) =>
  render(
    <CustomerHeading
      customer={
        {
          id: "c1",
          businessName: "Acme Market",
          contactName: "Pat Lee",
          createdAt: "2026-01-01T00:00:00.000Z",
          ...over,
        } as Customer
      }
      isRemoved={false}
      status="ACTIVE"
      tierLabel="Tier 1"
    />,
  );

describe("customer heading: the customer number", () => {
  it.each([
    ["a number", { customerNumber: "1001" }, "#1001"],
    ["both: the number wins", { customerNumber: "A-104", zohoContactId: "ACME-9" }, "#A-104"],
    [
      "only an imported ID",
      { customerNumber: null, zohoContactId: "ACME-9" },
      "Imported ID ACME-9",
    ],
  ])("%s", (_case, over, shown) => {
    open(over);
    expect(screen.getByRole("heading", { name: "Acme Market" }).nextSibling).toHaveTextContent(
      new RegExp(`^${shown}$`),
    );
  });

  it("neither: nothing beside the name", () => {
    open({});
    expect(screen.queryByText(/#|Imported ID/)).toBeNull();
  });
});
