import {
  INVOICE_CUSTOMER_MOVE_AT_STOP_MESSAGE,
  INVOICE_CUSTOMER_MOVE_EMPTIED_SKIP_REASON,
  INVOICE_CUSTOMER_MOVE_ON_THE_ROAD_MESSAGE,
  INVOICE_CUSTOMER_MOVE_ORDER_DETAIL_VALUES,
  ORDER_STATUS_VALUES,
  invoiceCustomerMoveNeedsReason,
} from "@routeflow/types";
import {
  MOVE_AT_STOP_MESSAGE,
  MOVE_ON_THE_ROAD_MESSAGE,
  MOVE_REFUSAL_COPY,
  refusalError,
  moveNeedsReason,
  customerMoveRefusal,
  orderAdmits,
  orderRefusalDetail,
  type CustomerMoveFacts,
  type MoveOrderFacts,
} from "./invoice-customer-move";
import { EMPTIED_BY_MOVE_SKIP_REASON } from "./customer-move-run";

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

/** W-1913 PR-B: a delivered order on the only (finished) stop of a finished run. */
const DONE_STOP = { status: "COMPLETED", runId: "r1", others: 0, liveOthers: 0 };
const ROUTED: MoveOrderFacts = {
  ...ADMITTED,
  routeRunId: "r1",
  routeRunStopId: "s1",
  stop: DONE_STOP,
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

  /** W-3620: off a run, or on one with no stop, an undelivered order moves; on a stop it must be read as not started. */
  it.each(ORDER_STATUS_VALUES)("status %s: off a run, and on one", (status) => {
    const off = status === "PARTIALLY_DELIVERED" ? "ORDER_STATUS" : null;
    expect(orderRefusalDetail({ ...ADMITTED, status }, false)).toBe(off);
    const on = (run: object) => orderRefusalDetail({ ...ADMITTED, status, ...run }, false);
    const at = (stop: string) =>
      on({ routeRunStopId: "s1", stop: { ...DONE_STOP, status: stop, others: 1, liveOthers: 1 } });
    const delivered = status === "DELIVERED";
    expect(on({ routeRunId: "r1" })).toBe(delivered ? "ROUTE" : off);
    expect(on({ routeRunStopId: "s1" })).toBe(delivered ? "ROUTE" : "ORDER_STATUS");
    for (const stop of ["PENDING", "SKIPPED"])
      expect(at(stop)).toBe(delivered ? "ORDER_STATUS" : off);
    expect(at("IN_PROGRESS")).toBe("ORDER_STATUS");
    expect(at("COMPLETED")).toBe(delivered ? "STOP_SHARED" : "ORDER_STATUS");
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
    ["PARTIALLY_DELIVERED", { status: "PARTIALLY_DELIVERED" }, "ORDER_STATUS"],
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
      status: "PARTIALLY_DELIVERED",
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
      { status: "PARTIALLY_DELIVERED" },
      { otherLiveInvoices: 1 },
      { routeRunId: "r" },
      { routeRunId: "r", routeRunStopId: "s", stop: { ...DONE_STOP, others: 1 } },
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

/** W-1913 PR-B (S1, S2): a delivered route order on a finished stop moves, whatever its run; anything unfinished is on the road. */
describe("orderRefusalDetail for route orders (W-1913 PR-B)", () => {
  it("admits a delivered order on the only COMPLETED stop, and its own batch", () => {
    expect(orderAdmits(ROUTED, false)).toBe(true);
    expect(
      orderAdmits({ ...ROUTED, batch: { routeRunStopId: "s1", otherInvoices: 0 } }, false),
    ).toBe(true);
    expect(
      orderAdmits({ ...ROUTED, batch: { routeRunStopId: "s2", otherInvoices: 0 } }, false),
    ).toBe(false);
  });

  it.each<[string, Partial<MoveOrderFacts>]>([
    ["on the road: a stop still waiting", { stop: { ...DONE_STOP, status: "PENDING" } }],
    ["on the road: a partly delivered order", { status: "PARTIALLY_DELIVERED" }],
    ["at the stop", { stop: { ...DONE_STOP, status: "IN_PROGRESS" } }],
    [
      "at the stop, cancelled",
      { status: "CANCELLED", stop: { ...DONE_STOP, status: "IN_PROGRESS" } },
    ],
    ["neither: cancelled on a finished stop", { status: "CANCELLED" }],
  ])("%s: ORDER_STATUS, and its sentence", (label, over) => {
    const o = { ...ROUTED, ...over };
    expect(orderRefusalDetail(o, false)).toBe("ORDER_STATUS");
    let body: any;
    try {
      refusalError("ORDER_LINKED", "DRAFT", facts(o));
    } catch (e: any) {
      body = e.getResponse();
    }
    const [atStop, onRoad] = [label.startsWith("at the stop"), label.startsWith("on the road")];
    expect([!!body.atStop, !!body.onRoad]).toEqual([atStop, onRoad]);
    if (atStop) expect(body.message).toBe(MOVE_AT_STOP_MESSAGE);
    if (onRoad) expect(body.message).toBe(MOVE_ON_THE_ROAD_MESSAGE);
  });

  it("a delivered routed order with no stop facts stays ROUTE", () => {
    expect(orderRefusalDetail({ ...ADMITTED, routeRunId: "r1" }, false)).toBe("ROUTE");
    expect(orderRefusalDetail({ ...ROUTED, stop: null }, false)).toBe("ROUTE");
  });

  it("a finished stop with another order is STOP_SHARED, a cancelled one too", () => {
    for (const liveOthers of [0, 1])
      expect(
        orderRefusalDetail({ ...ROUTED, stop: { ...DONE_STOP, others: 1, liveOthers } }, false),
      ).toBe("STOP_SHARED");
  });

  it("the sentences and the emptied stop's reason are the same ones in the API and the shared copy", () => {
    expect(MOVE_AT_STOP_MESSAGE).toBe(INVOICE_CUSTOMER_MOVE_AT_STOP_MESSAGE);
    expect(MOVE_ON_THE_ROAD_MESSAGE).toBe(INVOICE_CUSTOMER_MOVE_ON_THE_ROAD_MESSAGE);
    expect(EMPTIED_BY_MOVE_SKIP_REASON).toBe(INVOICE_CUSTOMER_MOVE_EMPTIED_SKIP_REASON);
    expect(MOVE_ON_THE_ROAD_MESSAGE).toBe(
      "This order is still on the road. Move it after it's delivered.",
    );
  });

  it.each([
    ["a plain DRAFT", { status: "DRAFT" }, { oneStep: false, paid: false, routed: false }],
    [
      "a one-step SENT",
      { status: "SENT", actorIsAdmin: true, anyPaymentRows: false, nsfFeeLine: false },
      { oneStep: true, paid: false, routed: false },
    ],
    [
      "a PAID answer",
      { status: "PAID", actorIsAdmin: true, paidBy: "NEW_CUSTOMER", paidMoney: {} },
      { oneStep: false, paid: true, routed: false },
    ],
    [
      "a routed DRAFT",
      { status: "DRAFT", order: { routeRunStopId: "s1" } },
      { oneStep: false, paid: false, routed: true },
    ],
  ])(
    "%s: the API and the shared predicate agree on needing a reason, an exact Undo never does",
    (_l, facts, shared) => {
      for (const undo of [false, true]) {
        const api = moveNeedsReason({ ...facts, undoExempt: undo ? "move-1" : null } as never);
        expect(api).toBe(invoiceCustomerMoveNeedsReason({ ...shared, undo }));
        expect(api).toBe(!undo && (shared.oneStep || shared.paid || shared.routed));
      }
    },
  );
});
