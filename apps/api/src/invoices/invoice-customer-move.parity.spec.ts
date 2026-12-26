import "reflect-metadata";
import * as fs from "fs";
import * as path from "path";
import { MAX_MOVE_REASON, MOVE_PAID_BY_VALUES } from "./dto/change-invoice-customer.dto";
import {
  customerMoveRefusal,
  MOVE_REFUSAL_COPY,
  MOVE_PAID_GROUP_MESSAGE,
  MOVE_CLOSED_MESSAGE,
  MOVE_EXTERNAL_PAYMENT_COPY,
  MOVE_SENT_PAYMENT_MESSAGE,
  MOVE_UNCLEARED_MESSAGE,
  MOVE_PAID_REOPEN_MESSAGE,
  MOVE_PAID_REOPEN_ORDER_MESSAGE,
  MOVE_COUNTER_SALE_MESSAGE,
  MOVE_WRITTEN_OFF_MESSAGE,
  MOVE_ASK_ADMIN_MESSAGE,
  MOVE_VOID_PAYMENT_FIRST_MESSAGE,
  MOVE_VOID_FILED_PERIOD_COPY,
  moveInactiveMessage,
  OPEN_PAY_REQUEST_STATUSES,
  type CustomerMoveFacts,
} from "./invoice-customer-move";

/**
 * W-1850 (L-072): the API never value-imports `@routeflow/types` (no-runtime-workspace-imports.spec.ts), so the refusal
 * union, its words and the two literals it mirrors are pinned here against the shared source clients read.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const shared = require("@routeflow/types") as {
  INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES: readonly string[];
  INVOICE_CUSTOMER_MOVE_COPY: Record<string, { message: string; nextStep: string | null }>;
  MAX_INVOICE_CUSTOMER_MOVE_REASON: number;
  INVOICE_CUSTOMER_MOVE_PAID_BY_VALUES: readonly string[];
  INVOICE_CUSTOMER_MOVE_PAID_GROUP_MESSAGE: string;
  INVOICE_CUSTOMER_MOVE_VOID_FILED_PERIOD_COPY: { message: string; nextStep: string | null };
  invoiceCustomerMoveInactiveMessage: (name: string) => string;
  INVOICE_CUSTOMER_MOVE_EXTERNAL_PAYMENT_COPY: { message: string; nextStep: string | null };
  INVOICE_CUSTOMER_MOVE_CLOSED_MESSAGE: string;
  INVOICE_CUSTOMER_MOVE_SENT_PAYMENT_COPY: { message: string };
  INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY: { message: string };
  INVOICE_CUSTOMER_MOVE_PAID_REOPEN_COPY: { message: string };
  INVOICE_CUSTOMER_MOVE_PAID_REOPEN_ORDER_COPY: { message: string };
  INVOICE_CUSTOMER_MOVE_COUNTER_SALE_COPY: { message: string };
  INVOICE_CUSTOMER_MOVE_WRITTEN_OFF_COPY: { message: string };
  INVOICE_CUSTOMER_MOVE_ASK_ADMIN_MESSAGE: string;
  INVOICE_CUSTOMER_MOVE_VOID_PAYMENT_FIRST_MESSAGE: string;
};

describe("invoice customer move: the API's refusal union equals the shared one", () => {
  it("the same codes, in the same order, with the same sentence and step", () => {
    expect(Object.keys(MOVE_REFUSAL_COPY)).toEqual([
      ...shared.INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES,
    ]);
    expect(MOVE_REFUSAL_COPY).toEqual(shared.INVOICE_CUSTOMER_MOVE_COPY);
  });

  it("W-1909: TARGET_INACTIVE is the one new code, right after TARGET_INVALID; there is no regulated-history code", () => {
    const codes = [...shared.INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES];
    expect(codes.indexOf("TARGET_INACTIVE")).toBe(codes.indexOf("TARGET_INVALID") + 1);
    expect(codes).not.toContain("REGULATED_HISTORY");
    expect(codes).toHaveLength(18);
  });

  it("W-1909 PR-2: the money-received sentence and the closed-invoice sentence are the shared ones", () => {
    expect(MOVE_EXTERNAL_PAYMENT_COPY).toEqual(shared.INVOICE_CUSTOMER_MOVE_EXTERNAL_PAYMENT_COPY);
    expect(MOVE_CLOSED_MESSAGE).toBe(shared.INVOICE_CUSTOMER_MOVE_CLOSED_MESSAGE);
    expect(MOVE_SENT_PAYMENT_MESSAGE).toBe(shared.INVOICE_CUSTOMER_MOVE_SENT_PAYMENT_COPY.message);
    expect(MOVE_UNCLEARED_MESSAGE).toBe(shared.INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY.message);
    expect(MOVE_PAID_REOPEN_MESSAGE).toBe(shared.INVOICE_CUSTOMER_MOVE_PAID_REOPEN_COPY.message);
    expect(MOVE_PAID_REOPEN_ORDER_MESSAGE).toBe(
      shared.INVOICE_CUSTOMER_MOVE_PAID_REOPEN_ORDER_COPY.message,
    );
    expect(MOVE_COUNTER_SALE_MESSAGE).toBe(shared.INVOICE_CUSTOMER_MOVE_COUNTER_SALE_COPY.message);
    expect(MOVE_WRITTEN_OFF_MESSAGE).toBe(shared.INVOICE_CUSTOMER_MOVE_WRITTEN_OFF_COPY.message);
  });

  it("W-2616: the two sale sentences are the shared ones", () => {
    expect(MOVE_ASK_ADMIN_MESSAGE).toBe(shared.INVOICE_CUSTOMER_MOVE_ASK_ADMIN_MESSAGE);
    expect(MOVE_VOID_PAYMENT_FIRST_MESSAGE).toBe(
      shared.INVOICE_CUSTOMER_MOVE_VOID_PAYMENT_FIRST_MESSAGE,
    );
  });

  it("W-1909: the void FILED_PERIOD sentence and the named inactive sentence are the shared ones", () => {
    expect(MOVE_VOID_FILED_PERIOD_COPY).toEqual(
      shared.INVOICE_CUSTOMER_MOVE_VOID_FILED_PERIOD_COPY,
    );
    expect(moveInactiveMessage("Acme Two")).toBe(
      shared.invoiceCustomerMoveInactiveMessage("Acme Two"),
    );
    expect(moveInactiveMessage("Acme Two")).toBe("Acme Two is inactive. Pick an active customer.");
  });

  it("the reason cap is the shared one", () => {
    expect(MAX_MOVE_REASON).toBe(shared.MAX_INVOICE_CUSTOMER_MOVE_REASON);
  });

  it("the open pay-request statuses are the ones payment-requests.service.ts holds open", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "..", "payment-requests", "payment-requests.service.ts"),
      "utf8",
    );
    const m = src.match(/const OPEN_REQUEST_STATUSES = \[([^\]]*)\] as const;/);
    expect(m).not.toBeNull();
    const there = [...m![1].matchAll(/"([A-Z_]+)"/g)].map((x) => x[1]);
    expect([...OPEN_PAY_REQUEST_STATUSES]).toEqual(there);
  });
});

describe("customerMoveRefusal: first hit wins, in the shared order", () => {
  const CLEAN: CustomerMoveFacts = {
    expectedUpdatedAt: "2026-12-07T10:00:00.000Z",
    updatedAt: new Date("2026-12-07T10:00:00.000Z"),
    status: "DRAFT",
    orderId: null,
    deliveryBatchId: null,
    livePayments: 0,
    actorMayEditIssued: false,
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
    order: null,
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
  };

  it("a clean draft is not refused", () => {
    expect(customerMoveRefusal(CLEAN)).toBeNull();
  });

  it("W-1909: a clean VOID invoice is not refused; every other state still is NOT_DRAFT", () => {
    expect(customerMoveRefusal({ ...CLEAN, status: "VOID" })).toBeNull();
    for (const status of ["SENT", "VIEWED", "PARTIAL", "PAID", "OVERDUE", "WRITTEN_OFF"])
      expect(customerMoveRefusal({ ...CLEAN, status })).toBe("NOT_DRAFT");
  });

  it("W-1909: a VOID invoice follows the draft rule for a filed month (FILED_PERIOD), and only TARGET_INACTIVE is new", () => {
    const void_ = { ...CLEAN, status: "VOID" };
    expect(customerMoveRefusal({ ...void_, filedPeriod: true })).toBe("FILED_PERIOD");
    expect(customerMoveRefusal({ ...CLEAN, filedPeriod: true })).toBe("FILED_PERIOD");
    expect(customerMoveRefusal({ ...void_, target: { ...CLEAN.target, inactive: true } })).toBe(
      "TARGET_INACTIVE",
    );
    // every cause but the inactive target answers the same code on a draft and on a void invoice
    for (const over of [
      { livePayments: 1 },
      { creditMemoLinks: 1 },
      { openPayRequests: 1 },
      { invoiceGroupId: "g" },
      { claimedCommission: 1 },
      { totalsWouldChange: true },
      { deliveryBatchId: "b" },
    ] as Array<Partial<CustomerMoveFacts>>)
      expect(customerMoveRefusal({ ...void_, ...over })).toBe(
        customerMoveRefusal({ ...CLEAN, ...over }),
      );
  });

  it("with every cause set, the codes come out one at a time in the shared order", () => {
    const all: CustomerMoveFacts = {
      ...CLEAN,
      expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
      status: "SENT",
      orderId: "o",
      deliveryBatchId: "b",
      livePayments: 1,
      sharedReceiptRows: 1,
      creditMemoLinks: 1,
      openPayRequests: 1,
      invoiceGroupId: "g",
      claimedCommission: 1,
      target: {
        targetExempt: false,
        sameCustomer: true,
        deleted: false,
        supplierOnly: false,
        walkIn: false,
        inactive: true,
        name: "Acme",
      },
      totalsWouldChange: true,
      filedPeriod: true,
    };
    const seen: string[] = [];
    let f = all;
    const clear: Array<(x: CustomerMoveFacts) => CustomerMoveFacts> = [
      (x) => ({ ...x, expectedUpdatedAt: "2026-12-07T10:00:00.000Z" }),
      (x) => ({ ...x, status: "DRAFT" }),
      (x) => ({ ...x, orderId: null }),
      (x) => ({ ...x, deliveryBatchId: null }),
      (x) => ({ ...x, livePayments: 0 }),
      (x) => ({ ...x, sharedReceiptRows: 0 }),
      (x) => ({ ...x, creditMemoLinks: 0 }),
      (x) => ({ ...x, openPayRequests: 0 }),
      (x) => ({ ...x, invoiceGroupId: null }),
      (x) => ({ ...x, claimedCommission: 0 }),
      (x) => ({ ...x, target: { ...CLEAN.target, inactive: true } }),
      (x) => ({ ...x, target: CLEAN.target }),
      (x) => ({ ...x, totalsWouldChange: false }),
    ];
    for (const step of clear) {
      seen.push(customerMoveRefusal(f)!);
      f = step(f);
    }
    seen.push(customerMoveRefusal(f)!);
    // W-1913: the four PAID-only codes are reached through the PAID admission (next test), not on this path.
    expect(seen).toEqual(
      shared.INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES.filter((c) => !PAID_ONLY.includes(c)),
    );
  });

  const PAID_ONLY: string[] = ["WHO_PAID", "CARD_OR_ONLINE", "EXCESS_KEPT", "PAID_MONEY_LINKED"];
  it("W-1913: a PAID invoice (admin, an answer) hits its four codes in the shared order, right after NOT_DRAFT", () => {
    const codes = [...shared.INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES];
    expect(codes.slice(codes.indexOf("NOT_DRAFT") + 1, codes.indexOf("NOT_DRAFT") + 5)).toEqual(
      PAID_ONLY,
    );
    const paid: CustomerMoveFacts = {
      ...CLEAN,
      status: "PAID",
      actorMayEditIssued: true,
      paidBy: "OLD_CUSTOMER",
      paidMoney: {
        cardOrOnline: true,
        groupTouchesOther: false,
        excessKept: true,
        linkedMoney: true,
      },
    };
    expect(customerMoveRefusal(paid)).toBe("WHO_PAID");
    expect(customerMoveRefusal({ ...paid, paidBy: "NEW_CUSTOMER" })).toBe("CARD_OR_ONLINE");
    const m = paid.paidMoney!;
    expect(
      customerMoveRefusal({
        ...paid,
        paidBy: "NEW_CUSTOMER",
        paidMoney: { ...m, cardOrOnline: false },
      }),
    ).toBe("EXCESS_KEPT");
    expect(
      customerMoveRefusal({
        ...paid,
        paidBy: "NEW_CUSTOMER",
        paidMoney: { ...m, cardOrOnline: false, excessKept: false },
      }),
    ).toBe("PAID_MONEY_LINKED");
    expect(
      customerMoveRefusal({
        ...paid,
        paidBy: "NEW_CUSTOMER",
        paidMoney: { ...m, cardOrOnline: false, excessKept: false, linkedMoney: false },
      }),
    ).toBeNull();
    // no answer, or not an admin: today's refusal, unchanged
    expect(customerMoveRefusal({ ...paid, paidBy: null, paidMoney: undefined })).toBe("NOT_DRAFT");
    expect(customerMoveRefusal({ ...paid, actorMayEditIssued: false })).toBe("NOT_DRAFT");
  });

  it("W-1913: with every cause set on the PAID path, the codes come out one at a time in the shared order", () => {
    const all: CustomerMoveFacts = {
      ...CLEAN,
      expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
      status: "PAID",
      actorMayEditIssued: true,
      paidBy: "OLD_CUSTOMER",
      paidMoney: {
        cardOrOnline: true,
        groupTouchesOther: true,
        excessKept: true,
        linkedMoney: true,
      },
      orderId: "o",
      deliveryBatchId: "b",
      livePayments: 1,
      sharedReceiptRows: 1,
      creditMemoLinks: 1,
      openPayRequests: 1,
      invoiceGroupId: "g",
      claimedCommission: 1,
      target: { ...CLEAN.target, sameCustomer: true, inactive: true },
      totalsWouldChange: true,
      filedPeriod: true,
    };
    const m = all.paidMoney!;
    const clear: Array<(x: CustomerMoveFacts) => CustomerMoveFacts> = [
      (x) => ({ ...x, expectedUpdatedAt: "2026-12-07T10:00:00.000Z" }),
      (x) => ({ ...x, paidBy: "NEW_CUSTOMER" }),
      (x) => ({ ...x, paidMoney: { ...m, cardOrOnline: false } }),
      (x) => ({ ...x, paidMoney: { ...x.paidMoney!, excessKept: false } }),
      (x) => ({ ...x, paidMoney: { ...x.paidMoney!, linkedMoney: false } }),
      (x) => ({ ...x, orderId: null }),
      (x) => ({ ...x, deliveryBatchId: null }),
      (x) => ({ ...x, paidMoney: { ...x.paidMoney!, groupTouchesOther: false } }),
      (x) => ({ ...x, creditMemoLinks: 0 }),
      (x) => ({ ...x, openPayRequests: 0 }),
      (x) => ({ ...x, invoiceGroupId: null }),
      (x) => ({ ...x, claimedCommission: 0 }),
      (x) => ({ ...x, target: { ...CLEAN.target, inactive: true } }),
      (x) => ({ ...x, target: CLEAN.target }),
      (x) => ({ ...x, totalsWouldChange: false }),
    ];
    const seen: string[] = [];
    let f = all;
    for (const step of clear) {
      seen.push(customerMoveRefusal(f)!);
      f = step(f);
    }
    seen.push(customerMoveRefusal(f)!);
    // NOT_DRAFT (the admission replaces it) and PAYMENT_RECORDED (a PAID invoice holds payments by definition) cannot occur here
    expect(seen).toEqual(
      shared.INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES.filter(
        (c) => c !== "NOT_DRAFT" && c !== "PAYMENT_RECORDED",
      ),
    );
  });

  it("W-1913: the API-local paid-by tuple and the four new sentences equal the shared ones", () => {
    expect(MOVE_PAID_BY_VALUES).toEqual(shared.INVOICE_CUSTOMER_MOVE_PAID_BY_VALUES);
    expect(MOVE_PAID_GROUP_MESSAGE).toBe(shared.INVOICE_CUSTOMER_MOVE_PAID_GROUP_MESSAGE);
  });
});

describe("W-1915: PAYMENT_GROUP, a payment group stays one customer's receipt", () => {
  const CLEAN: CustomerMoveFacts = {
    expectedUpdatedAt: "2026-12-07T10:00:00.000Z",
    updatedAt: new Date("2026-12-07T10:00:00.000Z"),
    status: "DRAFT",
    orderId: null,
    deliveryBatchId: null,
    livePayments: 0,
    actorMayEditIssued: false,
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
    order: null,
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
  };

  it("W-1915: PAYMENT_GROUP comes right after PAYMENT_RECORDED, with the shared sentence", () => {
    const codes = [...shared.INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES];
    expect(codes.indexOf("PAYMENT_GROUP")).toBe(codes.indexOf("PAYMENT_RECORDED") + 1);
    expect(Object.keys(MOVE_REFUSAL_COPY)).toEqual(codes);
    expect(MOVE_REFUSAL_COPY.PAYMENT_GROUP).toEqual(
      shared.INVOICE_CUSTOMER_MOVE_COPY.PAYMENT_GROUP,
    );
    expect(codes).toHaveLength(18);
  });

  it("W-1915: sharedReceiptRows > 0 refuses PAYMENT_GROUP on a DRAFT and on a VOID invoice", () => {
    for (const status of ["DRAFT", "VOID"])
      expect(customerMoveRefusal({ ...CLEAN, status, sharedReceiptRows: 1 })).toBe("PAYMENT_GROUP");
    expect(customerMoveRefusal({ ...CLEAN, sharedReceiptRows: 0 })).toBeNull();
    // PAYMENT_RECORDED still wins when both hold
    expect(customerMoveRefusal({ ...CLEAN, livePayments: 1, sharedReceiptRows: 1 })).toBe(
      "PAYMENT_RECORDED",
    );
  });
});

describe("W-1909 PR-3: the one-step admission (admin, no payment row in any status, no NSF line)", () => {
  const base: CustomerMoveFacts = {
    expectedUpdatedAt: "2026-12-07T10:00:00.000Z",
    updatedAt: new Date("2026-12-07T10:00:00.000Z"),
    status: "SENT",
    orderId: null,
    deliveryBatchId: null,
    livePayments: 0,
    actorMayEditIssued: true,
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
    order: null,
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
  };

  it.each(["SENT", "VIEWED", "OVERDUE"])(
    "%s: an admin with no payment row or NSF line is admitted",
    (status) => {
      expect(customerMoveRefusal({ ...base, status })).toBeNull();
      expect(customerMoveRefusal({ ...base, status, actorMayEditIssued: false })).toBe("NOT_DRAFT");
      expect(customerMoveRefusal({ ...base, status, anyPaymentRows: true })).toBe("NOT_DRAFT");
      expect(customerMoveRefusal({ ...base, status, nsfFeeLine: true })).toBe("NOT_DRAFT");
    },
  );

  it("PARTIAL, PAID and WRITTEN_OFF stay NOT_DRAFT for an admin; DRAFT and VOID never read the admission", () => {
    for (const status of ["PARTIAL", "PAID", "WRITTEN_OFF"])
      expect(customerMoveRefusal({ ...base, status })).toBe("NOT_DRAFT");
    for (const status of ["DRAFT", "VOID"])
      expect(
        customerMoveRefusal({ ...base, status, actorMayEditIssued: false, anyPaymentRows: true }),
      ).toBeNull();
  });

  it("once admitted, every other rule runs in its usual order (no new refusal code)", () => {
    expect(customerMoveRefusal({ ...base, livePayments: 0, creditMemoLinks: 1 })).toBe(
      "CREDIT_MEMO_LINKED",
    );
    expect(customerMoveRefusal({ ...base, filedPeriod: true })).toBe("FILED_PERIOD");
    expect(customerMoveRefusal({ ...base, totalsWouldChange: true })).toBe("TOTALS_WOULD_CHANGE");
  });
});
