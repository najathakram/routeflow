/**
 * R-1307 (IF-2c0): an import cycle back into credit-notes.service. With credit-notes.service loading first, its
 * imports reached orders/merge-idempotency -> order-inline-return -> returns/inline-returns.service -> returns.service,
 * which then read CreditNotesService while it was still undefined. Nest could not resolve ReturnsService ("index [3]
 * ... undefined") and the DB lane failed 21 suites. Unit specs mock the module boundary, so only this load-order pin
 * catches the next cycle. Keep `credit-notes.service` as this file's FIRST import after reflect-metadata.
 */
import "reflect-metadata";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { ReturnsService } from "./returns.service";
import { InlineReturnsService } from "./inline-returns.service";

const paramTypes = (cls: unknown) =>
  Reflect.getMetadata("design:paramtypes", cls as object) as unknown[];

describe("credit-notes.service loaded first: the services that inject it see it defined (R-1307)", () => {
  it("ReturnsService constructor parameter 3 is CreditNotesService, not undefined", () => {
    expect(paramTypes(ReturnsService)[3]).toBe(CreditNotesService);
  });

  it("no InlineReturnsService constructor parameter is undefined, and one is CreditNotesService", () => {
    const params = paramTypes(InlineReturnsService);
    expect(params.map((p, i) => (p === undefined ? i : null)).filter((i) => i !== null)).toEqual(
      [],
    );
    expect(params).toContain(CreditNotesService);
  });
});
