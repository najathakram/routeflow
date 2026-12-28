import { UserRole } from "@prisma/client";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { invoiceStaffDetailFields } from "../invoice-edit-policy";
import { assertVoidSaleAcceptable, judgeVoidSale } from "./void-sale";

/**
 * IF-1S.5 PR 5b (F1): the Void sale menu flag and the route's pre-lock acceptance are ONE predicate. On each case the flag
 * equals whether the route would take the invoice (an unanswered shipped line counts as taken: the dialog asks).
 */
jest.mock("../delivered-basis-by-line", () => ({
  deliveredBasisByLine: jest.fn(async (reader: any) => ({ byLineId: reader.__basis ?? new Map() })),
}));

type Case = {
  name: string;
  accepts: boolean;
  mode?: string;
  invoice?: Record<string, unknown>;
  live?: Array<Record<string, unknown>>;
  order?: Record<string, unknown>;
  lines?: Array<Record<string, unknown>>;
  payments?: Array<Record<string, unknown>>;
  cashRefund?: boolean;
  delivered?: Map<string, number>;
};
const CASES: Case[] = [
  { name: "an open sale, nothing shipped", accepts: true },
  {
    name: "PAID by credit alone",
    accepts: true,
    invoice: { status: "PAID" },
    payments: [{ method: "CREDIT_NOTE", amount: 50, status: "CONFIRMED" }],
  },
  {
    name: "WRITTEN_OFF with no payment (B1607: refused)",
    accepts: false,
    invoice: { status: "WRITTEN_OFF" },
  },
  {
    name: "a delivered sale with a shipped line (the dialog asks)",
    accepts: true,
    order: { status: "DELIVERED" },
    lines: [{ id: "l1", qty: 5, deliveredQty: 5 }],
  },
  {
    name: "a delivered sale paid in cash (accepted: the take-back turns it into credit)",
    accepts: true,
    order: { status: "DELIVERED" },
    lines: [{ id: "l1", qty: 5, deliveredQty: 5 }],
    payments: [{ method: "CASH", amount: 20, status: "CONFIRMED" }],
  },
  {
    name: "a delivered sale with a cash refund (refused before the line questions)",
    accepts: false,
    order: { status: "DELIVERED" },
    lines: [{ id: "l1", qty: 5, deliveredQty: 5 }],
    cashRefund: true,
  },
  {
    name: "PARTIAL with a cash payment (accepted: the take-back turns it into credit)",
    accepts: true,
    invoice: { status: "PARTIAL" },
    payments: [{ method: "CASH", amount: 20, status: "CONFIRMED" }],
  },
  {
    name: "a paid sale is accepted with the take-back",
    accepts: true,
    invoice: { status: "PAID" },
    payments: [{ method: "CASH", amount: 100, status: "PAID" }],
  },
  {
    name: "an order part-way through delivery",
    accepts: false,
    order: { status: "PARTIALLY_DELIVERED" },
  },
  { name: "a sale on two invoices", accepts: false, live: [{ id: "inv-1" }, { id: "inv-2" }] },
  { name: "an already void invoice", accepts: false, invoice: { status: "VOID" }, live: [] },
  { name: "a cash refund on the order", accepts: false, cashRefund: true },
  { name: "a draft", accepts: false, invoice: { status: "DRAFT" } },
  { name: "the invoice-led switch off", accepts: false, mode: "off" },
  { name: "an invoice with no order", accepts: false, invoice: { orderId: null } },
];

/** Any model this spec does not script reads as empty (the staff detail reads many tables it does not judge). */
const withEmptyModels = (known: Record<string, unknown>): any =>
  new Proxy(known, {
    get: (t, k: string) =>
      k in t
        ? t[k]
        : new Proxy(
            {},
            {
              get: (_o, m: string) => async () =>
                m === "findMany" ? [] : m === "count" ? 0 : null,
            },
          ),
  });

const liveOf = (c: Case) => c.live ?? [{ id: "inv-1", status: c.invoice?.status ?? "SENT" }];

const readerOf = (c: Case) =>
  withEmptyModels({
    // the other staff-detail reads (send state, edit decision) this spec does not judge
    auditLog: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
    buyerPaymentRequest: { findMany: jest.fn().mockResolvedValue([]) },
    creditNote: { count: jest.fn().mockResolvedValue(0) },
    returnItem: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null), // W-2588: a return recorded on the order counts too
    },
    customer: { findFirst: jest.fn().mockResolvedValue({ isTaxExempt: false }) },
    systemConfig: { findFirst: jest.fn().mockResolvedValue(null) },
    __basis: c.delivered,
    invoice: {
      findMany: jest.fn(async (args: any) =>
        args.select?.payments
          ? liveOf(c).map((l) => ({
              invoiceNumber: "INV-1",
              payments: c.payments ?? [],
              ...l,
            }))
          : liveOf(c),
      ),
    },
    order: {
      findUnique: jest.fn(async () => ({ status: "PENDING", ...c.order })),
      findFirst: jest.fn(async () => null), // W-3319: the sign for goods still out
    },
    orderItem: {
      findMany: jest.fn(async () => c.lines ?? [{ id: "l1", qty: 5, deliveredQty: 0 }]),
    },
    invoiceItem: { findMany: jest.fn(async () => []) },
    return: { findFirst: jest.fn(async () => (c.cashRefund ? { id: "r1" } : null)) },
  });

describe("void sale: the menu flag is the route's own acceptance", () => {
  it.each(CASES)("$name", async (c) => {
    const reader = readerOf(c);
    const inv = { id: "inv-1", orderId: "o1", status: "SENT", ...c.invoice };
    const prisma = { getTenantId: () => "t1", forTenant: () => reader };
    const featureConfig = { getEffectiveMode: async () => c.mode ?? "on" };
    const flag = (
      await invoiceStaffDetailFields(
        prisma as any,
        featureConfig,
        { role: UserRole.OPERATOR } as JwtPayload,
        {
          ...inv,
          sentAt: null,
          deliveryBatchId: null,
          items: [],
          customerId: "c1",
          total: 100,
        } as any,
      )
    ).voidSaleOffered;
    // the route, answering every shipped line the way the dialog would (the answer is not the refusal under test)
    const answers = new Map(
      (c.lines ?? [])
        .filter((l) => Number(l.deliveredQty) > 0)
        .map((l) => [l.id as string, "KEPT" as const]),
    );
    const routeTakes = await assertVoidSaleAcceptable(
      featureConfig,
      "t1",
      reader,
      "inv-1",
      inv,
      answers,
      true,
    ).then(
      () => true,
      () => false,
    );
    expect(routeTakes).toBe(c.accepts);
    expect(flag).toBe(c.accepts);
  });
});

describe("W-2606: a charge (a line with no product) is never a shipped line", () => {
  const goods = { id: "l1", productId: "pA", qty: 2, deliveredQty: 2 };
  const fee = { id: "l2", productId: null, qty: 1, deliveredQty: 1 };
  const judge = (lines: Array<Record<string, unknown>>, answers = new Map<string, "KEPT">()) =>
    judgeVoidSale(
      "inv-1",
      "o1",
      [{ id: "inv-1" }],
      { status: "DELIVERED" } as never,
      lines as never,
      answers,
    );
  const refusal = (run: () => unknown): any => {
    try {
      run();
    } catch (e) {
      return (e as { getResponse: () => unknown }).getResponse();
    }
    return null;
  };

  it("asks about the product only", () => {
    expect(refusal(() => judge([goods, fee])).orderItemIds).toEqual(["l1"]);
  });
  it("a sale whose only delivered line is a charge voids with no question", () => {
    expect(judge([{ ...goods, deliveredQty: 0 }, fee]).shipped).toEqual([]);
  });
  it("an answer naming the charge is refused as not a shipped line", () => {
    const answers = new Map([
      ["l1", "KEPT" as const],
      ["l2", "KEPT" as const],
    ]);
    expect(refusal(() => judge([goods, fee], answers)).message).toBe(
      "An answer names a line that is not a shipped line of this sale.",
    );
  });
  it("a line whose productId was never read still asks", () => {
    const unread = { id: "l2", qty: 1, deliveredQty: 1 };
    expect(refusal(() => judge([unread])).orderItemIds).toEqual(["l2"]);
  });
  it("the sale read selects productId, so the judgment can tell them apart", async () => {
    const reader = readerOf({ name: "charge", accepts: true, lines: [fee] });
    await assertVoidSaleAcceptable(
      { getEffectiveMode: async () => "on" } as never,
      "t1",
      reader,
      "inv-1",
      { orderId: "o1", status: "SENT" },
    ).catch(() => undefined);
    expect(reader.orderItem.findMany.mock.calls[0]?.[0]?.select).toMatchObject({ productId: true });
  });
});
