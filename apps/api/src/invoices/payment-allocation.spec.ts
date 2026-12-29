/**
 * W-1503 A3 (W-1471, W-1472): the payment preview and the hand-split check.
 *
 * - `POST /invoices/payments/preview` plans a payment over the customer's open invoices with `planAllocation` (oldest
 *   first, pins kept, the rest filled) and answers every open invoice's balance before and after. It takes no lock and
 *   writes nothing. Unconfirmed (DRAFT / PENDING) payment rows are listed, never counted (W-769).
 * - On the staff record route, after A2's stale-read check, the list is compared with the plan over the fresh open set
 *   (same scope, no pins) as an invoice-to-cents map. A different list is written when the person holds
 *   `SPLIT_PAYMENT_BY_HAND`; otherwise it is refused (403 for a hand-set row or two or more picked invoices, 409 with
 *   the fresh plan for drift). The check runs in shadow (one would-refuse line) until the FINANCE switch-on.
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));
jest.mock("../auth/permissions/operator-denied-groups", () => ({
  operatorDeniedGroups: jest.fn(),
}));

import { ConflictException, ForbiddenException, Logger } from "@nestjs/common";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import { InvoicesService } from "./invoices.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { buildSplitInvoicesService } from "./testing/split-invoice-service";
import { paymentRequestHash } from "./payment-idempotency";
import { PaymentAllocationService, planScopeOf } from "./payment-allocation.service";

/** The receivables reader's statement (`receivablesSql`): the only raw read over "Invoice" in these paths. */
const isReceivablesSql = (sql: any) =>
  Array.isArray(sql?.strings) && sql.strings.join("?").includes('FROM "Invoice" "i"');

const OPERATOR = { sub: "op-1", tenantId: "test-tenant", role: "OPERATOR" } as any;

describe("W-1503 A3: payment preview and hand-split check", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let invoices: Record<string, any>;
  const denied = operatorDeniedGroups as jest.Mock;

  const inv = (
    id: string,
    invoiceNumber: string,
    issueDate: string,
    total: number,
    payments: any[] = [],
  ) => ({
    id,
    invoiceNumber,
    status: payments.some((p) => p.status === "PAID") ? "PARTIAL" : "SENT",
    total,
    issueDate: new Date(issueDate),
    createdAt: new Date(issueDate),
    dueDate: null,
    payments,
  });

  beforeEach(async () => {
    prisma = createMockPrisma();
    service = await buildSplitInvoicesService(InvoicesService, prisma);
    const p = prisma as any;
    p.paymentCounter.upsert.mockResolvedValue({ id: "test-tenant", next: 3 });
    invoices = {
      "inv-old": inv("inv-old", "INV-1", "2026-10-01T12:00:00Z", 100),
      "inv-new": inv("inv-new", "INV-2", "2026-11-01T12:00:00Z", 50),
    };
    p.invoice.findFirst.mockImplementation(async ({ where }: any) => invoices[where.id] ?? null);
    // one client for the request, its forTenant() view and the transaction, so every read below sees these mocks
    p.forTenant.mockReturnValue(p);
    p.tenantTransaction.mockImplementation((fn: any) => fn(p));
    p.$transaction.mockImplementation((fn: any) => fn(p));
    // readReceivables' one statement: this tenant's and customer's issued invoices (and drafts), as SQL text rows
    p.$queryRaw.mockImplementation(async (sql: any) => {
      if (!isReceivablesSql(sql)) return [];
      const values = sql.values.flat();
      if (!values.includes("test-tenant") || !values.includes("cust-1")) return [];
      return Object.values(invoices)
        .filter((i: any) => ["SENT", "VIEWED", "PARTIAL", "OVERDUE", "DRAFT"].includes(i.status))
        .map((i: any) => ({
          id: i.id,
          invoiceNumber: i.invoiceNumber,
          customerId: "cust-1",
          status: i.status,
          orderStatus: i.orderStatus ?? null,
          total: String(i.total),
          confirmedPaid: String(
            i.payments
              .filter((x: any) => x.status === "PAID")
              .reduce((a: number, x: any) => a + x.amount, 0),
          ),
          dueDate: i.dueDate,
          issueDate: i.issueDate,
          sentAt: null,
          depositPercent: null,
          depositDueDate: null,
          expectedPaymentMethod: null,
          updatedAt: new Date("2026-10-02T00:00:00.000Z"),
        }));
    });
    // the by-id reads: the lock helper's and the planner's createdAt + payments read
    p.invoice.findMany.mockImplementation(async ({ where }: any) =>
      Object.values(invoices).filter((i: any) => where.id?.in?.includes(i.id)),
    );
    p.invoicePayment.create.mockImplementation(async ({ data }: any) => ({ id: "pay-1", ...data }));
    denied.mockReset().mockResolvedValue(["FINANCE"]); // no grant unless a test says so
  });

  const preview = (body: Record<string, unknown>) =>
    new PaymentAllocationService(prisma as any).preview({ customerId: "cust-1", ...body } as any);

  describe("the preview", () => {
    it("a request with no business plans nothing: no scope, no read", () => {
      (prisma as any).getTenantId.mockReturnValue(null);
      expect(() => planScopeOf(prisma as any)).toThrow(ForbiddenException);
      expect((prisma as any).$queryRaw).not.toHaveBeenCalled();
    });

    it("W-2158: a post-delivery DRAFT is returned in `unsent`, never allocated; an OTHER_DRAFT is not", async () => {
      invoices["inv-draft"] = {
        ...inv("inv-draft", "INV-9", "2026-11-05T12:00:00Z", 80),
        status: "DRAFT",
        orderStatus: "DELIVERED",
      };
      invoices["inv-open"] = {
        ...inv("inv-open", "INV-10", "2026-11-06T12:00:00Z", 40),
        status: "DRAFT",
        orderStatus: "PENDING",
      };
      const res: any = await preview({ totalAmount: 230 });
      expect(res.unsent).toEqual([
        {
          invoiceId: "inv-draft",
          invoiceNumber: "INV-9",
          balance: 80,
          updatedAt: "2026-10-02T00:00:00.000Z", // W-3459
        },
      ]);
      expect(res.rows.map((r: any) => r.invoiceId)).toEqual(["inv-old", "inv-new"]);
      expect(res).toMatchObject({ allocated: 150, excess: 80 });
    });

    it("fills oldest first and answers every open invoice's balance before and after", async () => {
      const res: any = await preview({ totalAmount: 120 });
      expect(res).toMatchObject({
        ok: true,
        allocated: 120,
        excess: 0,
        truncated: false,
        placeable: 150,
      });
      expect(res.rows).toEqual([
        expect.objectContaining({
          invoiceId: "inv-old",
          invoiceNumber: "INV-1",
          amount: 100,
          balanceBefore: 100,
          balanceAfter: 0,
          handSet: false,
        }),
        expect.objectContaining({
          invoiceId: "inv-new",
          invoiceNumber: "INV-2",
          amount: 20,
          balanceBefore: 50,
          balanceAfter: 30,
          handSet: false,
        }),
      ]);
      expect(res.rows[0]).toHaveProperty("issueDate");
      expect(res.rows[0]).toHaveProperty("dueDate");
    });

    it("a payment above every balance leaves the rest as excess; an invoice the money does not reach shows amount 0", async () => {
      expect(await preview({ totalAmount: 200 })).toMatchObject({ allocated: 150, excess: 50 });
      const small: any = await preview({ totalAmount: 30 });
      expect(small.rows.map((r: any) => [r.invoiceId, r.amount, r.balanceAfter])).toEqual([
        ["inv-old", 30, 70],
        ["inv-new", 0, 50],
      ]);
    });

    it("a pin keeps its amount and is marked hand-set; the rest refill oldest first", async () => {
      const res: any = await preview({
        totalAmount: 120,
        pinned: [{ invoiceId: "inv-new", amount: 50 }],
      });
      expect(res.rows.map((r: any) => [r.invoiceId, r.amount, r.handSet])).toEqual([
        ["inv-old", 70, false],
        ["inv-new", 50, true],
      ]);
    });

    it("a pin over its balance is returned as a refusal on that invoice, not thrown", async () => {
      expect(
        await preview({ totalAmount: 120, pinned: [{ invoiceId: "inv-new", amount: 60 }] }),
      ).toEqual({
        ok: false,
        code: "PIN_OVER_BALANCE",
        invoiceId: "inv-new",
      });
    });

    it("fillRest false places only the pins", async () => {
      const res: any = await preview({
        totalAmount: 120,
        fillRest: false,
        pinned: [{ invoiceId: "inv-new", amount: 50 }],
      });
      expect(res).toMatchObject({ allocated: 50, excess: 70 });
    });

    it("a scope plans over the picked invoices only", async () => {
      const res: any = await preview({ totalAmount: 120, scopeInvoiceIds: ["inv-new"] });
      expect(res.rows.map((r: any) => r.invoiceId)).toEqual(["inv-new"]);
      expect(res).toMatchObject({ allocated: 50, excess: 70, placeable: 50 });
    });

    it("W-2139: firstInvoiceId pays that invoice first and its row is not hand-set [firstId ignored: old 100 / new 20]", async () => {
      const res: any = await preview({ totalAmount: 120, firstInvoiceId: "inv-new" });
      expect(res.rows.map((r: any) => [r.invoiceId, r.amount, r.handSet])).toEqual([
        ["inv-old", 70, false],
        ["inv-new", 50, false],
      ]);
      const small: any = await preview({ totalAmount: 30, firstInvoiceId: "inv-new" });
      expect(small.rows.map((r: any) => [r.invoiceId, r.amount, r.handSet])).toEqual([
        ["inv-old", 0, false],
        ["inv-new", 30, false],
      ]);
    });

    it("W-2139: a firstInvoiceId of another customer, a PAID or an unknown invoice is ignored: the plain plan", async () => {
      invoices["inv-paid"] = inv("inv-paid", "INV-0", "2026-08-01T12:00:00Z", 40, [
        { id: "p-1", paymentNumber: "PAY-T-0009", amount: 40, status: "PAID" },
      ]);
      for (const firstInvoiceId of ["inv-paid", "inv-other-customer", "inv-nope"]) {
        const res: any = await preview({ totalAmount: 120, firstInvoiceId });
        expect(res.ok).toBe(true);
        expect(res.rows.map((r: any) => [r.invoiceId, r.amount])).toEqual([
          ["inv-old", 100],
          ["inv-new", 20],
        ]);
      }
    });

    it("R15 (W-769, B839): an unconfirmed row for the full balance is listed, never counted", async () => {
      invoices["inv-old"].payments = [
        { id: "p-d", paymentNumber: "PAY-T-0001", amount: 100, status: "DRAFT" },
      ];
      const res: any = await preview({ totalAmount: 100 });
      expect(res.rows[0]).toMatchObject({ invoiceId: "inv-old", balanceBefore: 100, amount: 100 });
      expect(res.unconfirmed).toEqual([
        {
          invoiceId: "inv-old",
          paymentId: "p-d",
          paymentNumber: "PAY-T-0001",
          amount: 100,
          status: "DRAFT",
        },
      ]);
    });

    it("writes nothing", async () => {
      await preview({ totalAmount: 120 });
      expect((prisma as any).invoicePayment.create).not.toHaveBeenCalled();
      expect((prisma as any).invoice.update).not.toHaveBeenCalled();
    });
  });

  describe("the hand-split check on the staff record route", () => {
    const created = () => (prisma as any).invoicePayment.create.mock.calls.length;
    const record = (
      allocations: Array<{
        invoiceId: string;
        amount: number;
        seenBalance?: number;
        handSet?: boolean;
      }>,
      extra: {
        scopeInvoiceIds?: string[];
        firstInvoiceId?: string;
        mode?: "shadow" | "live";
        principal?: any;
      } = {},
      totalAmount = allocations.reduce((s, a) => s + a.amount, 0),
    ) =>
      service.recordStandalonePayment(
        {
          customerId: "cust-1",
          totalAmount,
          method: "CASH",
          allocations,
          scopeInvoiceIds: extra.scopeInvoiceIds,
          firstInvoiceId: extra.firstInvoiceId,
        } as any,
        {
          ...({
            source: "STAFF_ALLOCATION",
            allocationCheck: "SEEN_MATCHES",
            actor: "op-1",
            handSplit: { principal: extra.principal ?? OPERATOR, mode: extra.mode ?? "live" },
          } as any),
          by: TEST_RECORDER,
        },
      );

    it("the planned list is written for a person without the grant", async () => {
      const res: any = await record([
        { invoiceId: "inv-old", amount: 100, seenBalance: 100 },
        { invoiceId: "inv-new", amount: 20, seenBalance: 50 },
      ]);
      expect(res.payments).toHaveLength(2);
    });

    it("R5: one row for the newer of two invoices with a scope of one is written without the grant", async () => {
      const res: any = await record([{ invoiceId: "inv-new", amount: 50, seenBalance: 50 }], {
        scopeInvoiceIds: ["inv-new"],
      });
      expect(res.payments).toHaveLength(1);
    });

    it("W-2139: a no-grant save with firstInvoiceId equals the plan: written in live, no would-refuse line in shadow [field dropped: ALLOCATION_PLAN_CHANGED]", async () => {
      const list = [
        { invoiceId: "inv-new", amount: 50, seenBalance: 50 },
        { invoiceId: "inv-old", amount: 20, seenBalance: 100 },
      ];
      const live: any = await record(list, { firstInvoiceId: "inv-new" });
      expect(live.payments).toHaveLength(2);
      const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      try {
        await record(list, { firstInvoiceId: "inv-new", mode: "shadow" });
        expect(
          warn.mock.calls.map((c) => String(c[0])).filter((l) => /would refuse/.test(l)),
        ).toHaveLength(0);
      } finally {
        warn.mockRestore();
      }
    });

    it("W-2139: the 409 redraw re-plans with firstInvoiceId at the fresh balance", async () => {
      invoices["inv-older"] = inv("inv-older", "INV-0", "2026-09-01T12:00:00Z", 30);
      const e = await record(
        [
          { invoiceId: "inv-new", amount: 50, seenBalance: 50 },
          { invoiceId: "inv-old", amount: 20, seenBalance: 100 },
        ],
        { firstInvoiceId: "inv-new" },
      ).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.getResponse().plan.rows.map((r: any) => [r.invoiceId, r.amount, r.handSet])).toEqual(
        [
          ["inv-older", 20, false],
          ["inv-old", 0, false],
          ["inv-new", 50, false],
        ],
      );
      expect(created()).toBe(0);
    });

    it("R5: an earlier invoice added after the preview gives 409 ALLOCATION_PLAN_CHANGED with the fresh plan, nothing written", async () => {
      invoices["inv-older"] = inv("inv-older", "INV-0", "2026-09-01T12:00:00Z", 30);
      const e = await record([
        { invoiceId: "inv-old", amount: 100, seenBalance: 100 },
        { invoiceId: "inv-new", amount: 20, seenBalance: 50 },
      ]).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.ALLOCATION_PLAN_CHANGED });
      expect(e.getResponse().plan.rows.map((r: any) => [r.invoiceId, r.amount])).toEqual([
        ["inv-older", 30],
        ["inv-old", 90],
        ["inv-new", 0],
      ]);
      expect(created()).toBe(0);
    });

    it("R6: a hand-set row without the grant, mode live: 403 HAND_ALLOCATION_NOT_ALLOWED, nothing written", async () => {
      const e = await record([
        { invoiceId: "inv-new", amount: 50, seenBalance: 50, handSet: true },
      ]).catch((x) => x);
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.HAND_ALLOCATION_NOT_ALLOWED });
      expect(created()).toBe(0);
    });

    it("R6: in shadow the same list is written, with one would-refuse line", async () => {
      const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      try {
        const res: any = await record(
          [{ invoiceId: "inv-new", amount: 50, seenBalance: 50, handSet: true }],
          {
            mode: "shadow",
          },
        );
        expect(res.payments).toHaveLength(1);
        const lines = warn.mock.calls
          .map((c) => String(c[0]))
          .filter((l) => /would refuse/.test(l));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/HAND_ALLOCATION_NOT_ALLOWED/);
      } finally {
        warn.mockRestore();
      }
    });

    it("the default mode is shadow", async () => {
      const res: any = await service.recordStandalonePayment(
        {
          customerId: "cust-1",
          totalAmount: 50,
          method: "CASH",
          allocations: [{ invoiceId: "inv-new", amount: 50, seenBalance: 50, handSet: true }],
        } as any,
        {
          ...({
            source: "STAFF_ALLOCATION",
            allocationCheck: "SEEN_MATCHES",
            handSplit: { principal: OPERATOR },
          } as any),
          by: TEST_RECORDER,
        },
      );
      expect(res.payments).toHaveLength(1);
    });

    it("a person with SPLIT_PAYMENT_BY_HAND may split by hand (mode live)", async () => {
      denied.mockResolvedValue([]);
      const res: any = await record([
        { invoiceId: "inv-new", amount: 50, seenBalance: 50, handSet: true },
      ]);
      expect(res.payments).toHaveLength(1);
    });

    it("a tenant admin always holds the grant", async () => {
      denied.mockResolvedValue(["FINANCE"]);
      const res: any = await record(
        [{ invoiceId: "inv-new", amount: 50, seenBalance: 50, handSet: true }],
        {
          principal: { ...OPERATOR, role: "TENANT_ADMIN" },
        },
      );
      expect(res.payments).toHaveLength(1);
    });

    it("two or more picked invoices whose list differs from their plan: 403 without the grant", async () => {
      const e = await record([{ invoiceId: "inv-new", amount: 50, seenBalance: 50 }], {
        scopeInvoiceIds: ["inv-old", "inv-new"],
      }).catch((x) => x);
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(created()).toBe(0);
    });

    it("R-701: a grant holder's list that differs from the plan, in shadow, logs one would-refuse line and is written", async () => {
      denied.mockResolvedValue([]); // holds SPLIT_PAYMENT_BY_HAND
      const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      try {
        const res: any = await record(
          [{ invoiceId: "inv-new", amount: 50, seenBalance: 50, handSet: true }],
          { mode: "shadow" },
        );
        expect(res.payments).toHaveLength(1);
        const lines = warn.mock.calls
          .map((c) => String(c[0]))
          .filter((l) => /would refuse/.test(l));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/HAND_ALLOCATION_NOT_ALLOWED.*grant held/);
      } finally {
        warn.mockRestore();
      }
    });

    it("R-701: a deliberate overpay on a PAID invoice (outside the open set), scope of one, live: capped at 0, not drift", async () => {
      invoices["inv-paid"] = {
        ...inv("inv-paid", "INV-0", "2026-09-01T12:00:00Z", 80, [{ amount: 80, status: "PAID" }]),
        status: "PAID",
      };
      const e = await record([{ invoiceId: "inv-paid", amount: 20, seenBalance: 0 }], {
        scopeInvoiceIds: ["inv-paid"],
      }).catch((x) => x);
      const code = (e as any)?.getResponse?.()?.code;
      expect(code).not.toBe(API_ERROR_CODES.ALLOCATION_PLAN_CHANGED);
      expect(code).not.toBe(API_ERROR_CODES.HAND_ALLOCATION_NOT_ALLOWED);
    });

    it("R-849: a row on an open invoice OUTSIDE the scope is not capped away: refused without the grant, nothing written", async () => {
      // scope [inv-new] plans inv-new only; a smuggled row on open inv-old must count, not read as 0 and slip through
      const e = await record(
        [
          { invoiceId: "inv-new", amount: 50, seenBalance: 50 },
          { invoiceId: "inv-old", amount: 30, seenBalance: 100 },
        ],
        { scopeInvoiceIds: ["inv-new"] },
      ).catch((x) => x);
      expect(e).toBeInstanceOf(Error);
      expect([
        API_ERROR_CODES.ALLOCATION_PLAN_CHANGED,
        API_ERROR_CODES.HAND_ALLOCATION_NOT_ALLOWED,
      ]).toContain((e as any)?.getResponse?.()?.code);
      expect(created()).toBe(0);
    });

    it("[L-O2] a deliberate overpay on a scope of one is not a hand split: written", async () => {
      const res: any = await record([{ invoiceId: "inv-old", amount: 130, seenBalance: 100 }], {
        scopeInvoiceIds: ["inv-old"],
      });
      expect(res.payments).toHaveLength(1);
    });

    it("R2 (two tabs): a stale seen balance is 409 ALLOCATION_BALANCE_CHANGED carrying the fresh plan, nothing written", async () => {
      invoices["inv-old"] = inv("inv-old", "INV-1", "2026-10-01T12:00:00Z", 100, [
        { amount: 30, status: "PAID" },
      ]);
      const e = await record([
        { invoiceId: "inv-old", amount: 100, seenBalance: 100 },
        { invoiceId: "inv-new", amount: 20, seenBalance: 50 },
      ]).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED });
      expect(
        e.getResponse().plan.rows.map((r: any) => [r.invoiceId, r.amount, r.balanceBefore]),
      ).toEqual([
        ["inv-old", 70, 70],
        ["inv-new", 50, 50],
      ]);
      expect(created()).toBe(0);
    });

    it("a caller with no handSplit option (buyer paths, imports) runs no check and reads no open set", async () => {
      await service.recordStandalonePayment(
        {
          customerId: "cust-1",
          totalAmount: 50,
          method: "CASH",
          allocations: [{ invoiceId: "inv-new", amount: 50, handSet: true }],
        } as any,
        { by: TEST_RECORDER, source: "STAFF_ALLOCATION", allocationCheck: "WITHIN_BALANCE" },
      );
      // the open set is read only through readReceivables; no check, no read
      const openSetReads = (prisma as any).$queryRaw.mock.calls.filter(([a]: any) =>
        isReceivablesSql(a),
      );
      expect(openSetReads).toHaveLength(0);
      expect(denied).not.toHaveBeenCalled();
    });

    it("W-2139 (GUARD): firstInvoiceId stays out of the Idempotency-Key request hash", () => {
      const base = {
        customerId: "cust-1",
        totalAmount: 50,
        method: "CASH",
        allocations: [{ invoiceId: "inv-new", amount: 50 }],
      } as any;
      expect(paymentRequestHash({ ...base, firstInvoiceId: "inv-new" })).toBe(
        paymentRequestHash(base),
      );
    });

    it("handSet and scopeInvoiceIds stay out of the Idempotency-Key request hash", () => {
      const base = {
        customerId: "cust-1",
        totalAmount: 50,
        method: "CASH",
        allocations: [{ invoiceId: "inv-new", amount: 50 }],
      } as any;
      const marked = {
        ...base,
        scopeInvoiceIds: ["inv-new"],
        allocations: [{ invoiceId: "inv-new", amount: 50, handSet: true }],
      };
      expect(paymentRequestHash(marked)).toBe(paymentRequestHash(base));
    });
  });
});
