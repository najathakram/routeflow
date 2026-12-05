/**
 * W-1474 R2: a check number reaches the ONE duplicate check through `reference` (payment-check-fields.ts), so an old
 * CHECK row with the number in `reference` and a new row with it in `checkNumber` match each other both ways.
 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { advancePaymentKey, invoicePaymentKey, keyedPayment } from "./payment-idempotency";

jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

const OLDER = {
  id: "p-old",
  amount: 120,
  paidAt: new Date("2026-11-01T12:00:00Z"),
  paymentNumber: "PAY-T-0001",
  paymentGroupId: null,
  reference: "1001",
  invoiceId: "inv-0",
  invoice: { invoiceNumber: "INV-0" },
};

function harness(rows: unknown[]) {
  const findMany = jest.fn().mockResolvedValue(rows);
  const tx: any = {
    invoicePayment: { findMany },
    advancePayment: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    customer: { findUnique: jest.fn().mockResolvedValue({ isWalkIn: false }) },
    invoice: { findUnique: jest.fn().mockResolvedValue({ customerId: "cust-1" }) },
  };
  const deps: any = {
    getTenantId: () => "test-tenant",
    forTenant: () => ({
      invoice: { findFirst: jest.fn().mockResolvedValue({ customerId: "cust-1" }) },
    }),
  };
  const write = jest.fn(async (o: any) => {
    await o?.claim?.(tx);
    return { createdPaymentId: "p-new", id: "p-new" };
  });
  return { tx, deps, findMany, write };
}

describe("W-1474 R2: a check number in the duplicate check", () => {
  it("check number 1001 against an older payment whose reference is 1001 is a duplicate", async () => {
    const { deps, write, findMany } = harness([OLDER]);
    const keyed = invoicePaymentKey("inv-1", {
      amount: 120,
      method: "CHECK",
      checkNumber: "1001",
    } as any);
    const e = await keyedPayment(deps, keyed, {} as any, write).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.DUPLICATE_PAYMENT_REF });
    expect(findMany).toHaveBeenCalled();
  });

  it("an advance by check number 1001 meets the same check", async () => {
    const { deps, write } = harness([OLDER]);
    const keyed = advancePaymentKey("cust-1", {
      amount: 120,
      method: "CHECK",
      checkNumber: "1001",
    } as any);
    const e = await keyedPayment(deps, keyed, {} as any, write).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
  });

  it("check number 1001 with a different reference is refused before anything is written", async () => {
    const { deps, write } = harness([]);
    const keyed = invoicePaymentKey("inv-1", {
      amount: 120,
      method: "CHECK",
      checkNumber: "1001",
      reference: "1002",
    } as any);
    const e = await keyedPayment(deps, keyed, {} as any, write).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.CHECK_REFERENCE_MISMATCH });
    expect(write).not.toHaveBeenCalled();
  });
});
