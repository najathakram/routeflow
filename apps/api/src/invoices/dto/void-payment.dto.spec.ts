import "reflect-metadata";
import { PAYMENT_VOID_CLIENT_REASON_VALUES } from "@routeflow/types";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { VoidPaymentDto } from "./create-invoice.dto";

// The API never value-imports @routeflow/types, so the DTO holds a literal list; this pins it to the shared const.
describe("VoidPaymentDto reason: API literal equals the shared const", () => {
  it.each([...PAYMENT_VOID_CLIENT_REASON_VALUES])("accepts %s", async (reason) => {
    expect(await validate(plainToInstance(VoidPaymentDto, { reason }))).toEqual([]);
  });

  it("accepts no reason (the opener decides whether one is needed)", async () => {
    expect(await validate(plainToInstance(VoidPaymentDto, {}))).toEqual([]);
  });

  it.each(["SOURCE_BOUNCED", "SOURCE_VOIDED", "whatever"])("refuses %s", async (reason) => {
    const errors = await validate(plainToInstance(VoidPaymentDto, { reason }));
    expect(errors.map((e) => e.property)).toEqual(["reason"]);
  });
});
