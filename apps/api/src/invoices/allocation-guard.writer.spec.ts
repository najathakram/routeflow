/**
 * W-1471 A2 (SA-1549): the allocation guard, wired into the standalone payment writer.
 *
 * Evaluation order inside the payment transaction: the key claim, the id-sorted lock, the per-row checks for
 * EVERY row, then `assertAllocationBasis`, and only then the writes. A refusal therefore writes nothing: no
 * payment row, no excess advance (the transaction rolls the key claim back with it).
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { ConflictException, Logger } from "@nestjs/common";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { InvoicesService } from "./invoices.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { buildSplitInvoicesService } from "./testing/split-invoice-service";
import { paymentRequestHash } from "./payment-idempotency";

type Check = "WITHIN_BALANCE" | "SEEN_MATCHES";

describe("W-1471 A2: the standalone writer refuses an allocation made against a stale balance", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  const invoices: Record<string, any> = {};

  beforeEach(async () => {
    prisma = createMockPrisma();
    service = await buildSplitInvoicesService(InvoicesService, prisma);
    const p = prisma as any;
    p.paymentCounter.upsert.mockResolvedValue({ id: "test-tenant", next: 3 });
    // B was shown at $100; a second payment of $30 has landed on it since, so it now owes $70.
    invoices["inv-a"] = {
      id: "inv-a",
      invoiceNumber: "INV-A",
      status: "SENT",
      total: 50,
      dueDate: null,
      payments: [],
    };
    invoices["inv-b"] = {
      id: "inv-b",
      invoiceNumber: "INV-B",
      status: "PARTIAL",
      total: 100,
      dueDate: null,
      payments: [{ amount: 30, status: "PAID" }],
    };
    p.invoice.findFirst.mockImplementation(async ({ where }: any) => invoices[where.id] ?? null);
    p.invoicePayment.create.mockImplementation(async ({ data }: any) => ({ id: "pay-1", ...data }));
  });

  const pay = (
    allocations: Array<{ invoiceId: string; amount: number; seenBalance?: number }>,
    allocationCheck: Check = "SEEN_MATCHES",
    totalAmount = allocations.reduce((s, a) => s + a.amount, 0),
  ) =>
    service.recordStandalonePayment(
      { customerId: "cust-1", totalAmount, method: "CASH", allocations } as any,
      { by: TEST_RECORDER, source: "STAFF_ALLOCATION", allocationCheck, actor: "op-1" },
    );
  const created = () => (prisma as any).invoicePayment.create.mock.calls.length;
  const advances = () => (prisma as any).advancePayment.create.mock.calls.length;

  it("seenBalance 100 against a fresh $70: 409 ALLOCATION_BALANCE_CHANGED, 0 rows written, no advance claimed", async () => {
    const e = await pay([{ invoiceId: "inv-b", amount: 100, seenBalance: 100 }]).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toMatchObject({
      code: API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED,
      changed: [{ invoiceId: "inv-b", invoiceNumber: "INV-B", seenBalance: 100, balance: 70 }],
    });
    expect(created()).toBe(0);
    expect(advances()).toBe(0);
  });

  it("the guard runs over every row BEFORE the first write: a later stale row leaves the earlier one unwritten", async () => {
    const e = await pay([
      { invoiceId: "inv-a", amount: 50, seenBalance: 50 },
      { invoiceId: "inv-b", amount: 100, seenBalance: 100 },
    ]).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(created()).toBe(0);
  });

  it("a seen figure that matches is written as before", async () => {
    const res: any = await pay([{ invoiceId: "inv-b", amount: 70, seenBalance: 70 }]);
    expect(res.payments).toHaveLength(1);
    expect(created()).toBe(1);
  });

  it("[L-O2] a matching seen figure with an amount above the balance is a deliberate overpay, written", async () => {
    const res: any = await pay([{ invoiceId: "inv-b", amount: 90, seenBalance: 70 }]);
    expect(res.payments).toHaveLength(1);
  });

  it("an old client with no seenBalance is written as today and logged", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      const res: any = await pay([{ invoiceId: "inv-b", amount: 100 }]);
      expect(res.payments).toHaveLength(1);
      expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(/no seenBalance.*inv-b/);
    } finally {
      warn.mockRestore();
    }
  });

  it("WITHIN_BALANCE: an amount above the fresh balance is refused with the code, nothing written", async () => {
    const e = await pay([{ invoiceId: "inv-b", amount: 100 }], "WITHIN_BALANCE").catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED });
    expect(created()).toBe(0);
  });

  it("WITHIN_BALANCE: up to the fresh balance is written", async () => {
    const res: any = await pay([{ invoiceId: "inv-b", amount: 70 }], "WITHIN_BALANCE");
    expect(res.payments).toHaveLength(1);
  });

  it("seenBalance stays out of the Idempotency-Key request hash (a resend with fresher figures is the same request)", () => {
    const base = {
      customerId: "cust-1",
      totalAmount: 70,
      method: "CASH",
      allocations: [{ invoiceId: "inv-b", amount: 70 }],
    } as any;
    const withSeen = {
      ...base,
      allocations: [{ invoiceId: "inv-b", amount: 70, seenBalance: 70 }],
    };
    expect(paymentRequestHash(withSeen)).toBe(paymentRequestHash(base));
  });
});
