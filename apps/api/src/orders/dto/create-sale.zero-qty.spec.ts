import "reflect-metadata";
import type { ArgumentMetadata } from "@nestjs/common";
import { buildGlobalValidationPipe } from "../../common/global-validation-pipe";
import { CreateSaleDto } from "./create-sale.dto";

/**
 * W-1870 PR-0 V1: POST /orders/sell never drops a quantity-0 (or negative) line; it refuses the request.
 * Run through the one global pipe, as main.ts does. A GUARD: master already refuses these with a plain 400 (observed
 * 2026-12-08 at 6a7b1f1fb7: "items.1.qty must not be less than 1"); the drop was the web page, not the server.
 */
const pipe = buildGlobalValidationPipe();
const sale = (qty: number) => ({
  customerId: "11111111-1111-4111-8111-111111111111",
  deliveredNow: true,
  items: [
    { productId: "p-acme-1", qty: 2 },
    { productId: "p-acme-2", qty },
  ],
});
const refusal = (body: unknown) =>
  pipe.transform(body, { type: "body", metatype: CreateSaleDto } as ArgumentMetadata).then(
    () => null,
    (e: any) => e,
  );

describe("POST /orders/sell refuses a line that sells nothing", () => {
  it.each([0, -1, -3])("qty %s is a 400 that names the line", async (qty) => {
    const err = await refusal(sale(qty));
    expect(err?.getStatus?.()).toBe(400);
    expect(JSON.stringify(err?.getResponse?.())).toContain(`items.1.qty must not be less than 1`);
  });

  it("a positive qty passes", async () => {
    expect(await refusal(sale(1))).toBeNull();
  });
});
