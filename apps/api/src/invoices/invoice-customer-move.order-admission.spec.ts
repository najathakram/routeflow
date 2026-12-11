import { INVOICE_CUSTOMER_MOVE_ORDER_DETAIL_VALUES } from "@routeflow/types";
import {
  MOVE_REFUSAL_COPY,
  customerMoveRefusal,
  orderAdmits,
  orderRefusalDetail,
  type CustomerMoveFacts,
  type MoveOrderFacts,
} from "./invoice-customer-move";

/**
 * W-1854 (W-1850 PR-2): the admission set of a New-sale order, one pure rule. Each row flips ONE fact of an admitted order
 * and expects ORDER_LINKED; the base row is admitted. The DB spec proves the same set against real rows.
 */
const ADMITTED: MoveOrderFacts = {
  status: "DELIVERED",
  customerId: "a",
  routeRunId: null,
  routeRunStopId: null,
  templateId: null,
  counterSale: false,
  source: "PHONE",
  sourceRecorded: true,
  taxRateSource: "TENANT_DEFAULT",
  otherLiveInvoices: 0,
  returns: 0,
  orderCreditNotes: 0,
  transactions: 0,
  openReviews: 0,
  batch: null,
};

const facts = (
  order: MoveOrderFacts | null,
  over: Partial<CustomerMoveFacts> = {},
): CustomerMoveFacts => ({
  expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  status: "DRAFT",
  orderId: order ? "o1" : null,
  deliveryBatchId: null,
  livePayments: 0,
  actorIsAdmin: false,
  anyPaymentRows: false,
  nsfFeeLine: false,
  sharedReceiptRows: 0,
  creditMemoLinks: 0,
  openPayRequests: 0,
  invoiceGroupId: null,
  feeForPaymentId: null,
  legacyDocumentId: null,
  recurringInvoiceId: null,
  estimateLinks: 0,
  claimedCommission: 0,
  order,
  target: {
    targetExempt: false,
    sameCustomer: false,
    deleted: false,
    supplierOnly: false,
    walkIn: false,
    inactive: false,
    name: "Acme",
  },
  totalsWouldChange: false,
  filedPeriod: false,
  ...over,
});

describe("orderAdmits (W-1854)", () => {
  it("admits a delivered, single-invoice office sale", () => {
    expect(orderAdmits(ADMITTED, false)).toBe(true);
    expect(customerMoveRefusal(facts(ADMITTED))).toBeNull();
  });

  it.each<[string, Partial<MoveOrderFacts>]>([
    ["PENDING", { status: "PENDING" }],
    ["CONFIRMED", { status: "CONFIRMED" }],
    ["PARTIALLY_DELIVERED", { status: "PARTIALLY_DELIVERED" }],
    ["a second live invoice", { otherLiveInvoices: 1 }],
    ["a route run", { routeRunId: "r1" }],
    ["a route stop", { routeRunStopId: "s1" }],
    ["a batch with a stop", { batch: { routeRunStopId: "s1", otherInvoices: 0 } }],
    ["a batch shared with another invoice", { batch: { routeRunStopId: null, otherInvoices: 1 } }],
    ["a counter sale", { counterSale: true }],
    ["any return", { returns: 1 }],
    ["an order credit note", { orderCreditNotes: 1 }],
    ["a transaction", { transactions: 1 }],
    ["an open change request or review flag", { openReviews: 1 }],
    ["a template", { templateId: "t1" }],
    ["the buyer portal", { source: "APP", sourceRecorded: true }],
    ["a customer-exempt stamp against a non-exempt target", { taxRateSource: "CUSTOMER_EXEMPT" }],
  ])("refuses %s as ORDER_LINKED", (_label, over) => {
    const order = { ...ADMITTED, ...over };
    expect(orderAdmits(order, false)).toBe(false);
    expect(customerMoveRefusal(facts(order))).toBe("ORDER_LINKED");
  });

  it("a batch with no stop and no other invoice, and a legacy APP row, are admitted", () => {
    expect(
      orderAdmits({ ...ADMITTED, batch: { routeRunStopId: null, otherInvoices: 0 } }, false),
    ).toBe(true);
    expect(orderAdmits({ ...ADMITTED, source: "APP", sourceRecorded: false }, false)).toBe(true);
  });

  it("the stamp must agree with the target's exemption both ways", () => {
    expect(orderAdmits({ ...ADMITTED, taxRateSource: "CUSTOMER_EXEMPT" }, true)).toBe(true);
    expect(orderAdmits(ADMITTED, true)).toBe(false);
  });

  it("an order-less invoice with a batch still refuses DELIVERY_BATCH", () => {
    expect(customerMoveRefusal(facts(null, { deliveryBatchId: "b1" }))).toBe("DELIVERY_BATCH");
  });

  it("H3: the FILED_PERIOD refusal names a next step, as a sentence and as a button", () => {
    expect(MOVE_REFUSAL_COPY.FILED_PERIOD.nextStep).toBe("VOID_INVOICE");
    expect(MOVE_REFUSAL_COPY.FILED_PERIOD.message).toMatch(/void it/i);
  });
});

/** W-1909 PR-2 (T18): the refusal says which rule of the order failed, so the screen can say what to do next. */
describe("orderRefusalDetail (W-1909 PR-2)", () => {
  it.each<[string, Partial<MoveOrderFacts>, string]>([
    ["PENDING", { status: "PENDING" }, "ORDER_STATUS"],
    ["a second live invoice", { otherLiveInvoices: 1 }, "OTHER_INVOICE"],
    ["a route run", { routeRunId: "r1" }, "ROUTE"],
    ["a route stop", { routeRunStopId: "s1" }, "ROUTE"],
    [
      "a batch with a stop",
      { batch: { routeRunStopId: "s1", otherInvoices: 0 } },
      "DELIVERY_BATCH",
    ],
    ["a shared batch", { batch: { routeRunStopId: null, otherInvoices: 1 } }, "DELIVERY_BATCH"],
    ["a counter sale", { counterSale: true }, "COUNTER_SALE"],
    ["any return", { returns: 1 }, "RETURN"],
    ["an order credit note", { orderCreditNotes: 1 }, "CREDIT_NOTE"],
    ["a transaction", { transactions: 1 }, "TRANSACTION"],
    ["an open review", { openReviews: 1 }, "OPEN_REVIEW"],
    ["a template", { templateId: "t1" }, "TEMPLATE"],
    ["the buyer portal", { source: "APP", sourceRecorded: true }, "BUYER_PORTAL"],
    [
      "a customer-exempt stamp against a non-exempt target",
      { taxRateSource: "CUSTOMER_EXEMPT" },
      "TAX_EXEMPTION",
    ],
  ])("names %s", (_label, over, detail) => {
    expect(orderRefusalDetail({ ...ADMITTED, ...over }, false)).toBe(detail);
  });

  it("returns null for an admitted order, and orderAdmits is exactly that", () => {
    expect(orderRefusalDetail(ADMITTED, false)).toBeNull();
    expect(orderRefusalDetail({ ...ADMITTED, taxRateSource: "CUSTOMER_EXEMPT" }, true)).toBeNull();
    expect(orderAdmits(ADMITTED, false)).toBe(true);
  });

  it("returns the FIRST failing rule, in the order the admission set reads them", () => {
    const worst: MoveOrderFacts = {
      ...ADMITTED,
      status: "PENDING",
      otherLiveInvoices: 1,
      routeRunId: "r1",
      counterSale: true,
      returns: 1,
      templateId: "t1",
    };
    expect(orderRefusalDetail(worst, false)).toBe("ORDER_STATUS");
    expect(orderRefusalDetail({ ...worst, status: "DELIVERED" }, false)).toBe("OTHER_INVOICE");
    expect(orderRefusalDetail({ ...worst, status: "DELIVERED", otherLiveInvoices: 0 }, false)).toBe(
      "ROUTE",
    );
  });

  it("every detail it can return is one the shared copy knows", () => {
    const seen = new Set<string>();
    const rows: Array<Partial<MoveOrderFacts>> = [
      { status: "PENDING" },
      { otherLiveInvoices: 1 },
      { routeRunId: "r" },
      { batch: { routeRunStopId: "s", otherInvoices: 0 } },
      { counterSale: true },
      { returns: 1 },
      { orderCreditNotes: 1 },
      { transactions: 1 },
      { openReviews: 1 },
      { templateId: "t" },
      { source: "APP", sourceRecorded: true },
      { taxRateSource: "CUSTOMER_EXEMPT" },
    ];
    for (const r of rows) seen.add(orderRefusalDetail({ ...ADMITTED, ...r }, false)!);
    expect([...seen].sort()).toEqual([...INVOICE_CUSTOMER_MOVE_ORDER_DETAIL_VALUES].sort());
  });
});
