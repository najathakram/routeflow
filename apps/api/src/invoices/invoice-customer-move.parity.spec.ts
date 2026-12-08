import "reflect-metadata";
import * as fs from "fs";
import * as path from "path";
import { MAX_MOVE_REASON } from "./dto/change-invoice-customer.dto";
import {
  customerMoveRefusal,
  MOVE_REFUSAL_COPY,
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
};

describe("invoice customer move: the API's refusal union equals the shared one", () => {
  it("the same codes, in the same order, with the same sentence and step", () => {
    expect(Object.keys(MOVE_REFUSAL_COPY)).toEqual([
      ...shared.INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES,
    ]);
    expect(MOVE_REFUSAL_COPY).toEqual(shared.INVOICE_CUSTOMER_MOVE_COPY);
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
    },
    totalsWouldChange: false,
    filedPeriod: false,
  };

  it("a clean draft is not refused", () => {
    expect(customerMoveRefusal(CLEAN)).toBeNull();
  });

  it("with every cause set, the codes come out one at a time in the shared order", () => {
    const all: CustomerMoveFacts = {
      ...CLEAN,
      expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
      status: "SENT",
      orderId: "o",
      deliveryBatchId: "b",
      livePayments: 1,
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
      (x) => ({ ...x, creditMemoLinks: 0 }),
      (x) => ({ ...x, openPayRequests: 0 }),
      (x) => ({ ...x, invoiceGroupId: null }),
      (x) => ({ ...x, claimedCommission: 0 }),
      (x) => ({ ...x, target: CLEAN.target }),
      (x) => ({ ...x, totalsWouldChange: false }),
    ];
    for (const step of clear) {
      seen.push(customerMoveRefusal(f)!);
      f = step(f);
    }
    seen.push(customerMoveRefusal(f)!);
    expect(seen).toEqual([...shared.INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES]);
  });
});
