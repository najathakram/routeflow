/**
 * W-1470 PR-2: mobile's jest stub of `@routeflow/types` (it cannot `require` the real `.ts`) carries hand copies of the
 * shared invoice status table in `packages/types/invoice-status-tone.ts`. `enum-parity.spec.ts` sweeps only `*_VALUES`
 * keys, so this spec pins the copies: change one tone or word in the stub, or in the real table, and it goes red.
 */
import * as path from "path";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const REAL = require("@routeflow/types") as Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const STUB = require(
  path.resolve(__dirname, "../../../mobile/__tests__/__mocks__/@routeflow/types.js"),
) as Record<string, unknown>;

const TABLES = [
  "INVOICE_STATUS_TONE",
  "INVOICE_STATUS_LABEL",
  "INVOICE_STATUS_BUYER_LABEL",
  "INVOICE_STATUS_BUYER_TONE",
] as const;

describe("mobile's @routeflow/types stub carries the shared invoice status table", () => {
  it.each(TABLES)("%s is deep-equal to packages/types", (key) => {
    expect(REAL[key]).toBeDefined();
    expect(Object.keys(REAL[key] as object).length).toBeGreaterThan(0);
    expect(STUB[key]).toEqual(REAL[key]);
  });

  it("invoiceStatusTone agrees for every status and for an unknown one", () => {
    const real = REAL.invoiceStatusTone as (s: string) => string;
    const stub = STUB.invoiceStatusTone as (s: string) => string;
    expect(typeof stub).toBe("function");
    const statuses = [...(REAL.INVOICE_STATUS_VALUES as string[]), "SOMETHING_NEW"];
    expect(statuses.map(stub)).toEqual(statuses.map(real));
  });
});
