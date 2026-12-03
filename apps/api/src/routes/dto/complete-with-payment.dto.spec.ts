import { buildGlobalValidationPipe } from "../../common/global-validation-pipe";
import { CompleteWithPaymentDto, DRIVER_PAYMENT_METHODS } from "./complete-with-payment.dto";

/**
 * W-1474 R5 (panel decision 2026-12-01, O3b): the driver stop payment's method is checked against the methods a driver
 * can collect before anything is written. A lowercase or unknown method used to pass `@IsString` and fail inside the
 * transaction (a 500); ADVANCE and CREDIT_NOTE used to complete the stop with the payment silently not applied. The
 * installed driver app sends only CASH, CREDIT_CARD, CHECK, ZELLE or OTHER with an amount ("Account" collects 0 and
 * sends no payment), so none of its completions are refused.
 */
describe("CompleteWithPaymentDto: the driver payment method (W-1474 R5)", () => {
  const pipe = buildGlobalValidationPipe();
  const run = (method: unknown) =>
    pipe.transform(
      { deliveries: [], payment: { amount: 50, method } },
      { type: "body", metatype: CompleteWithPaymentDto },
    );

  it("the methods a driver can collect are the selectable six, never CREDIT_NOTE or ADVANCE", () => {
    expect([...DRIVER_PAYMENT_METHODS].sort()).toEqual(
      ["ACH", "CASH", "CHECK", "CREDIT_CARD", "OTHER", "ZELLE"].sort(),
    );
  });

  it.each(["CASH", "CREDIT_CARD", "CHECK", "ZELLE", "OTHER"])(
    "%s, as the installed driver app sends it, is accepted",
    async (method) => {
      await expect(run(method)).resolves.toMatchObject({ payment: { method } });
    },
  );

  it("a lowercase method is refused before any write", async () => {
    await expect(run("cash")).rejects.toMatchObject({ status: 400 });
  });

  it("an unknown method is refused", async () => {
    await expect(run("BITCOIN")).rejects.toMatchObject({ status: 400 });
  });

  it.each(["ADVANCE", "CREDIT_NOTE"])("%s is refused before any write", async (method) => {
    await expect(run(method)).rejects.toMatchObject({ status: 400 });
  });

  it("a completion with no payment is unchanged", async () => {
    await expect(
      pipe.transform({ deliveries: [] }, { type: "body", metatype: CompleteWithPaymentDto }),
    ).resolves.toBeTruthy();
  });
});
