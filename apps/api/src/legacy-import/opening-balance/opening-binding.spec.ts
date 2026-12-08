import { bindOpeningCustomers } from "./opening-binding";

// W-1437 PR-4 (C8): opening items bind only through a confirmed binding; a name match is a candidate. Pure, acme twins.
const live = [
  { id: "c-foods", businessName: "Acme Foods" },
  { id: "c-market", businessName: "Acme Market" },
];

describe("bindOpeningCustomers", () => {
  it("one live exact hit is a candidate, not a binding", () => {
    const r = bindOpeningCustomers(["Acme Foods"], live, []).get("Acme Foods")!;
    expect(r.customerId).toBeNull();
    expect(r.issue?.code).toBe("CANDIDATE_EXACT");
  });

  it("a confirmed binding on the full Parent:Job key binds that customer", () => {
    const b = [{ sourceCustomerKey: "Acme Foods:Dock 2", customerId: "c-foods", confirmed: true }];
    const out = bindOpeningCustomers(["Acme Foods:Dock 2", "Acme Foods:Dock 3"], live, b);
    expect(out.get("Acme Foods:Dock 2")).toEqual({ customerId: "c-foods", issue: null });
    expect(out.get("Acme Foods:Dock 3")!.customerId).toBeNull(); // the parent binding is not the job's
  });

  it("an unconfirmed binding does not bind", () => {
    const b = [{ sourceCustomerKey: "Acme Foods", customerId: "c-foods", confirmed: false }];
    expect(bindOpeningCustomers(["Acme Foods"], live, b).get("Acme Foods")!.customerId).toBeNull();
  });

  it("a binding to a customer no longer in the live list (deleted or walk-in) never binds", () => {
    const b = [{ sourceCustomerKey: "Acme Gone", customerId: "c-deleted", confirmed: true }];
    const r = bindOpeningCustomers(["Acme Gone"], live, b).get("Acme Gone")!;
    expect(r.customerId).toBeNull();
    expect(r.issue?.code).toBe("UNKNOWN_CUSTOMER");
  });

  it("a name with no live namesake is UNKNOWN_CUSTOMER and nothing is created", () => {
    const r = bindOpeningCustomers(["Acme Nowhere"], live, []).get("Acme Nowhere")!;
    expect(r).toMatchObject({ customerId: null, issue: { code: "UNKNOWN_CUSTOMER" } });
  });

  it("a blank name is never bound", () => {
    expect(bindOpeningCustomers([""], live, []).get("")!.customerId).toBeNull();
  });
});
