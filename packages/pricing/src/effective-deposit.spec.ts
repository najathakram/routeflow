import { effectiveDepositPercent } from "./effective-deposit";

/**
 * C-3: the one deposit fold. The customer wins when set (>0 = theirs, 0 = an opt-out); only a customer with no
 * setting inherits the business default, and a default of 0 or none means no deposit. The API's order and plain
 * create paths and the web and mobile composers' prefill all read it.
 */
describe("effectiveDepositPercent", () => {
  it.each([
    ["customer 50", 50, 30, 50],
    ["customer 0 is an opt-out, even over a business default", 0, 30, null],
    ["no customer setting inherits the business default", null, 30, 30],
    ["undefined customer setting inherits too", undefined, 25, 25],
    ["neither set", null, null, null],
    ["a business default of 0 is no deposit", null, 0, null],
    ["string decimals from Prisma or JSON count", "50.00", "30", 50],
    ["a blank business setting is no deposit", null, "", null],
  ])("%s", (_name, customer, tenant, want) => {
    expect(effectiveDepositPercent(customer as never, tenant as never)).toBe(want);
  });
});
