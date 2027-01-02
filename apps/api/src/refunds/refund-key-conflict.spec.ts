import { recordRefundInTx, type RecordRefundInput } from "./refund-writer";

/** W-3996: the refund window names what the first send of a key paid, so its 409 must carry that amount. */
it("the same key with another amount is a 409 that names the saved refund's amount and writes nothing", async () => {
  const createMany = jest.fn();
  const findFirst = async () => ({ requestHash: "of 10.00", amount: "10.00" }); // a Decimal reads as text
  const input: RecordRefundInput = {
    ...{ tenantId: "t", customerId: "c", sourceKind: "CREDIT_NOTE", sourceId: "cn", amount: 5 },
    ...{ tender: "CASH", reason: "Paid out", registerKey: null, idempotencyKey: "k" },
    ...{ requestedById: "u", threshold: 0, selfApprove: true },
  };
  await expect(
    recordRefundInTx({ customerRefund: { findFirst, createMany } }, input),
  ).rejects.toMatchObject({
    status: 409,
    response: { code: "IDEMPOTENCY_KEY_CONFLICT", savedAmount: 10 },
  });
  expect(createMany).not.toHaveBeenCalled();
});
