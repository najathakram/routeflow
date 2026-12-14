/**
 * SA-1552 PR5: one history line per refund, on each reader (the reader itself, the advance history, the credit memo read, the
 * account statement the buyer portal also gets). Owner Q1/Q2: no approval, so only PAID and CANCELLED rows are listed.
 * Owner Q4: one line per refund. Built bare over the Prisma mock, test tenant only (acme).
 */
jest.mock("../common/tenant-time-zone", () => ({
  tenantTimeZone: jest.fn().mockResolvedValue("America/Chicago"),
}));

import { buildAccountStatement } from "../customers/account-statement";
import { loadAdvanceHistory } from "../customers/advance-history";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { paidOutOf, refundHistoryOf } from "./refund-reader";
import { refundHow } from "@routeflow/types";
import { refundHow as apiRefundHow } from "./refund-how";
import { buildAccountStatementPdfModel } from "../customers/account-statement-pdf-model";

const T = "t-acme";
const row = (o: Record<string, unknown>) => ({
  id: "r1",
  tenantId: T,
  status: "PAID",
  amount: 40,
  tender: "CHECK",
  reference: "1042",
  advancePaymentId: "adv-1",
  creditNoteId: null,
  paidById: "u-pat",
  decidedById: null,
  refundedAt: new Date("2026-12-14T15:00:00Z"),
  decidedAt: null,
  createdAt: new Date("2026-12-14T15:00:00Z"),
  ...o,
});

describe("refundHistoryOf", () => {
  const arrange = (rows: unknown[]) => {
    const prisma = createMockPrisma();
    prisma.customerRefund.findMany.mockResolvedValue(rows);
    prisma.user.findMany.mockResolvedValue([{ id: "u-pat", username: "Pat" }]);
    return prisma;
  };

  it("one line per refund, grouped by source, with the staff name; two refunds of one credit are two lines", async () => {
    const prisma = arrange([
      row({ id: "r1", amount: 40 }),
      row({ id: "r2", amount: 10.1, tender: "CASH", reference: null }),
      row({ id: "r3", advancePaymentId: null, creditNoteId: "cn-1", amount: 5 }),
    ]);
    const out = await refundHistoryOf(
      prisma,
      T,
      { advanceIds: ["adv-1"], creditNoteIds: ["cn-1"] },
      true,
    );
    expect(out.get("adv-1")?.map((l) => [l.id, l.amount, l.tender, l.by])).toEqual([
      ["r1", 40, "CHECK", "Pat"],
      ["r2", 10.1, "CASH", "Pat"],
    ]);
    expect(out.get("cn-1")).toHaveLength(1);
    expect(paidOutOf(out.get("adv-1"))).toBe(50.1);
  });

  it("asks only for PAID and CANCELLED, scoped to the tenant", async () => {
    const prisma = arrange([]);
    await refundHistoryOf(prisma, T, { advanceIds: ["adv-1"] }, true);
    const where = prisma.customerRefund.findMany.mock.calls[0][0].where;
    expect(where.tenantId).toBe(T);
    expect(where.status).toEqual({ in: ["PAID", "CANCELLED"] });
  });

  it("a customer-facing read carries no staff name and never looks the user up", async () => {
    const prisma = arrange([row({})]);
    const out = await refundHistoryOf(prisma, T, { advanceIds: ["adv-1"] }, false);
    expect(out.get("adv-1")?.[0]).not.toHaveProperty("by");
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it("a cancelled refund is listed as cancelled and adds nothing to the paid-out figure", async () => {
    const prisma = arrange([
      row({
        id: "r9",
        status: "CANCELLED",
        paidById: null,
        decidedById: "u-pat",
        decidedAt: new Date("2026-12-14T16:00:00Z"),
      }),
    ]);
    const lines = (await refundHistoryOf(prisma, T, { advanceIds: ["adv-1"] }, true)).get("adv-1");
    expect(lines?.[0]).toMatchObject({
      status: "CANCELLED",
      by: "Pat",
      at: "2026-12-14T16:00:00.000Z",
    });
    expect(paidOutOf(lines)).toBe(0);
  });

  it("no credits, or a credit with no refunds, reads as before (no query / empty)", async () => {
    const prisma = arrange([]);
    expect((await refundHistoryOf(prisma, T, {}, true)).size).toBe(0);
    expect(prisma.customerRefund.findMany).not.toHaveBeenCalled();
    expect(
      (await refundHistoryOf(prisma, T, { advanceIds: ["adv-1"] }, true)).get("adv-1"),
    ).toBeUndefined();
  });
});

describe("advance history and the credit memo read", () => {
  it("an advance row carries its refund lines, and [] when it has none", async () => {
    const prisma = createMockPrisma();
    prisma.advancePayment.findMany.mockResolvedValue([
      {
        id: "adv-1",
        tenantId: T,
        balance: 0,
        sourcePaymentId: null,
        receivedAt: new Date("2026-12-01"),
      },
      {
        id: "adv-2",
        tenantId: T,
        balance: 5,
        sourcePaymentId: null,
        receivedAt: new Date("2026-11-01"),
      },
    ]);
    prisma.invoicePayment.findMany.mockResolvedValue([]);
    prisma.customerRefund.findMany.mockResolvedValue([row({})]);
    prisma.user.findMany.mockResolvedValue([{ id: "u-pat", username: "Pat" }]);
    const rows = await loadAdvanceHistory(prisma as any, "cust-1");
    expect(rows.find((r) => r.id === "adv-1")?.refunds).toHaveLength(1);
    expect(rows.find((r) => r.id === "adv-2")?.refunds).toEqual([]);
  });

  const memo = async (role: string) => {
    const prisma = createMockPrisma();
    prisma.creditNote.findUnique.mockResolvedValue({
      id: "cn-1",
      tenantId: T,
      customerId: "cust-1",
      amount: 100,
      amountUsed: 70,
    });
    prisma.customer.findFirst.mockResolvedValue({ id: "cust-1" });
    prisma.customerRefund.findMany.mockResolvedValue([
      row({ id: "r1", advancePaymentId: null, creditNoteId: "cn-1", amount: 40 }),
    ]);
    prisma.user.findMany.mockResolvedValue([{ id: "u-pat", username: "Pat" }]);
    const service = Object.create(CreditNotesService.prototype) as CreditNotesService;
    (service as any).prisma = prisma;
    return service.findOneForUser("cn-1", { sub: "u1", role } as any);
  };

  it("the memo splits Paid out from Applied: $70 used with $40 paid out is $30 applied", async () => {
    const cn: any = await memo("OPERATOR");
    expect(cn.paidOut).toBe(40);
    expect(cn.amountApplied).toBe(30);
    expect(cn.refunds).toHaveLength(1);
    expect(cn.refunds[0].by).toBe("Pat");
  });

  it("the customer's own read of the memo has the line without the staff name", async () => {
    const cn: any = await memo("CUSTOMER");
    expect(cn.refunds).toHaveLength(1);
    expect(cn.refunds[0]).not.toHaveProperty("by");
  });
});

describe("account statement refund lines (staff and portal share the read)", () => {
  it("lists a PAID refund of this customer in the window, dated in the tenant zone, with no staff name", async () => {
    const prisma = createMockPrisma();
    prisma.invoice.findMany.mockResolvedValue([]);
    prisma.creditNote.findMany.mockResolvedValue([]);
    prisma.advancePayment.findMany.mockResolvedValue([]);
    prisma.invoicePayment.findMany.mockResolvedValue([]);
    prisma.customerRefund.findMany.mockResolvedValue([
      {
        ...row({ refundedAt: new Date("2026-12-15T03:30:00Z") }),
        customer: { id: "cust-1", businessName: "Acme" },
      },
    ]);
    const s = await buildAccountStatement(
      prisma as any,
      { id: "cust-1", businessName: "Acme", tenantId: T },
      { staff: false, now: new Date("2026-12-15T12:00:00Z") },
    );
    // 03:30Z on the 15th is the evening of the 14th in Chicago
    expect(s.recentRefunds).toEqual([
      { date: "2026-12-14", amount: 40, tender: "CHECK", reference: "1042" },
    ]);
    // the customer filter is in the query, not in code
    expect(prisma.customerRefund.findMany.mock.calls[0][0].where.customerId).toBe("cust-1");
    expect(JSON.stringify(s.recentRefunds)).not.toMatch(/Pat|paidById/);
    expect(s.openBalance).toBe(0);
  });

  it("a customer with no refunds has an empty list and the statement is unchanged", async () => {
    const prisma = createMockPrisma();
    prisma.invoice.findMany.mockResolvedValue([]);
    prisma.creditNote.findMany.mockResolvedValue([]);
    prisma.advancePayment.findMany.mockResolvedValue([]);
    prisma.invoicePayment.findMany.mockResolvedValue([]);
    prisma.customerRefund.findMany.mockResolvedValue([]);
    const s = await buildAccountStatement(
      prisma as any,
      { id: "cust-1", businessName: "Acme", tenantId: T },
      { staff: true },
    );
    expect(s.recentRefunds).toEqual([]);
  });
});

describe("PDF and web say a refund in the same words (R-3329 B3)", () => {
  it.each([
    ["CHECK", "1042", "by check 1042"],
    ["CASH", null, "in cash"],
    ["CREDIT_CARD", "x9", "by card x9"],
    ["OTHER", null, "by other payment"],
    [null, null, "by other payment"],
  ])("%s %s -> %s", (tender, reference, how) => {
    expect(refundHow(tender, reference)).toBe(how);
    expect(apiRefundHow(tender, reference)).toBe(how); // the API copy equals the shared one
    const model = buildAccountStatementPdfModel({
      asOf: "2026-12-14",
      customer: { id: "c", businessName: "Acme" },
      openBalance: 0,
      overdue: 0,
      creditAvailable: 0,
      afterCredit: 0,
      waitingToClear: 0,
      openInvoices: [],
      recentPayments: [],
      recentPaymentsTruncated: false,
      recentRefunds: [{ date: "2026-12-14", amount: 40, tender, reference }],
      credits: [],
    });
    expect(model.refunds[0].what).toBe(`Refunded ${how}`);
  });
});
