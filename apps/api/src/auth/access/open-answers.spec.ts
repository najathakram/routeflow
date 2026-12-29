import { ConflictException } from "@nestjs/common";
import { Prisma, UserRole } from "@prisma/client";
import { buildCreditRefusal } from "../../orders/credit-sites";
import { INVOICES_AND_PAYMENTS, INVOICES_ONLY } from "./invoices-only";
import { OPEN_RULES } from "./open-rules";
import { runAs } from "./testing/run-as";

/**
 * W-3531 B: what a person with a ready-made access gets back. Each row below carries EVERY column of its table (read from
 * the Prisma model, so tomorrow's column is in it too) and the figures the reads add; the scan looks at any depth.
 */
const USER = { sub: "u1", tenantId: "t1", role: UserRole.OPERATOR };
jest.mock("./own-draft", () => ({
  ownSavedDraft: async (_db: unknown, _user: unknown, id: string) =>
    id === "mine" ? { issueDate: new Date(), items: [] } : null,
}));
/** The two rules that refuse an empty request get one they take. */
const REQUESTS: Record<string, object> = {
  "InvoicesController.update": { params: { id: "mine" }, body: {} },
  "InvoicesController.recordStandalonePayment": {
    body: {
      totalAmount: 130,
      allocations: [{ invoiceId: "i1", amount: 100, seenBalance: 100 }],
      scopeInvoiceIds: ["i1"],
    },
  },
};
const as = (access: string[], key: string, out: unknown) =>
  runAs(
    { user: { findFirst: async () => ({ deniedCapabilities: access }) } },
    USER,
    key,
    REQUESTS[key] ?? { params: { id: "i1" } },
    () => {
      if (out instanceof Error) throw out;
      return out;
    },
  );

const AT = new Date("2026-12-28T15:00:00Z");
const full = (model: string, over: object = {}) => ({
  ...Object.fromEntries(
    Prisma.dmmf.datamodel.models
      .find((m) => m.name === model)!
      .fields.filter((f) => f.kind !== "object")
      .map((f) => [f.name, f.type === "DateTime" ? AT : `${model}.${f.name}`]),
  ),
  aColumnOfTomorrow: "x",
  ...over,
});

const customer = full("Customer", {
  openBalance: 70,
  unusedCredits: 30,
  collector: { id: "u9" },
  user: full("User"),
  addresses: [full("CustomerAddress")],
  tagAssignments: [{ customerId: "c1", tag: full("CustomerTag") }],
});
const payment = (over: object) =>
  full("InvoicePayment", { status: "PAID", voidedAt: null, ...over });
const payments = [
  payment({ id: "p1", method: "CASH", amount: 40, recordedById: "u1" }),
  payment({ id: "p2", method: "CREDIT_NOTE", amount: 30, creditNote: full("CreditNote") }),
];
const invoice = full("Invoice", {
  status: "PARTIAL",
  total: 100,
  dueDate: null,
  customer,
  items: [
    full("InvoiceItem", { product: full("Product"), trackedCategory: full("TrackedCategory") }),
  ],
  order: full("Order"),
  payments,
  balanceDue: 30,
  overpaidBy: 1,
  paidAmount: 40,
  creditApplied: 30,
  advanceApplied: 5,
  pendingAmount: 5,
  isOverdue: true,
  depositAmount: 20,
  depositOverdue: true,
  toCollect: "x",
  paidAtSale: true,
  accountBlock: { balance: 700 },
  creditedLineIds: ["l1"],
  dispute: {},
  followUpState: {},
  revisionCount: 2,
  editAction: "EDIT",
  issueSaleOffered: true,
  sendState: { state: "never", lastSentAt: null, lastSentTo: null, aColumnOfTomorrow: 1 },
  pdfVariant: "final",
});
const written = full("Invoice", { ...invoice, balanceDue: undefined, createdPaymentId: "p1" });
const settings = {
  businessName: "Acme",
  ownerName: "Pat",
  email: "owner@acme.test",
  timezone: "UTC",
  navLayout: {},
  invoiceCcRecipients: ["cc@acme.test"],
  invoiceCcAutomaticSends: true,
  remittance: {},
  defaultTerms: "Net 30",
  hideDueTerms: true,
  depositDefaultPercent: 20,
  showAccountBalance: true,
};
const ANSWERS: Record<string, unknown> = {
  "InvoicesController.findAll": { data: [invoice], meta: { total: 1, aColumnOfTomorrow: 9 } },
  "InvoicesController.findOne": invoice,
  "InvoicesController.send": invoice,
  "InvoicesController.update": invoice,
  "InvoicesController.sendEmail": { success: true, sentTo: "a@b.c", ccTo: ["cc@acme.test"] },
  "InvoiceIssueSaleController.issueSale": invoice,
  "OrdersController.sell": invoice,
  "OrdersController.finalizeSell": invoice,
  "CustomersController.findAll": { data: [customer], meta: { total: 1 } },
  "CustomersController.findOne": customer,
  "CustomersController.create": { customer, user: full("User"), tempPassword: "T-1" },
  "CustomersController.getCustomerPrices": [full("CustomerPrice", { product: full("Product") })],
  "SettingsController.getSettings": settings,
  "SettingsController.getInvoiceSettings": settings,
};
const PAYMENT_ANSWERS: Record<string, unknown> = {
  "InvoicesController.recordPayment": written,
  "InvoicesController.recordStandalonePayment": {
    payments: [payment({ id: "p1", amount: 100 })],
    paymentGroupId: "g1",
    excess: 30,
  },
  "PaymentKeyStatusController.resolve": {
    ...written,
    state: "found",
    scope: "invoice",
    replayed: true,
  },
};

/** Every key at any depth. */
function keysOf(value: unknown, seen = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, seen));
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) keysOf(v, seen.add(k));
  return seen;
}
const NEVER = [
  "aColumnOfTomorrow", "accountBlock", "openBalance", "unusedCredits", "creditLimit", "creditHoldReason", "taxId",
  "creditApplied", "advanceApplied", "pendingAmount", "overpaidBy", "toCollect", "paidAtSale", "isOverdue",
  "depositPercent", "depositAmount", "depositOverdue", "defaultDepositPercent", "depositDefaultPercent",
  "creditedLineIds", "dispute", "followUpState", "revisionCount", "internalNotes", "creditNote",
  "creditNoteNumber", "bankCharges", "recordedById", "imageKey", "averageCost", "standardCost", "overrideReason",
  "restrictionOverrideReason", "collector", "tempPassword", "password", "username", "ownerName", "invoiceCcRecipients",
  "ccTo", "remittance", "showAccountBalance", "pdfUrl", "writeOffReason", "tenantId",
]; // prettier-ignore
const FIGURES = ["payments", "paidAmount", "balanceDue", "paidAt", "excess", "createdPaymentId"];

describe("the open answers of a ready-made access, scanned at any depth", () => {
  it.each(Object.keys(ANSWERS))(
    "%s with Invoices only: nothing paid, nothing owed",
    async (key) => {
      const got = keysOf(await as([INVOICES_ONLY], key, ANSWERS[key]));
      expect([...NEVER, ...FIGURES].filter((k) => got.has(k))).toEqual([]);
      expect(got.size).toBeGreaterThan(1); // an empty answer would pass the scan
    },
  );

  it.each(Object.keys({ ...ANSWERS, ...PAYMENT_ANSWERS }))(
    "%s with the payments access",
    async (key) => {
      const out = await as([INVOICES_AND_PAYMENTS], key, { ...ANSWERS, ...PAYMENT_ANSWERS }[key]);
      const got = keysOf(out);
      expect(NEVER.filter((k) => got.has(k))).toEqual([]);
      expect(got.size).toBeGreaterThan(1);
    },
  );

  it.each(Object.keys({ ...ANSWERS, ...PAYMENT_ANSWERS }))(
    "%s: an ordinary operator gets the same object",
    async (key) => {
      const out = { ...ANSWERS, ...PAYMENT_ANSWERS }[key];
      expect(await as([], key, out)).toBe(out);
    },
  );

  it("every listed route that returns an invoice or a customer is in this scan", () => {
    const ruled = Object.keys(OPEN_RULES).filter((k) => OPEN_RULES[k]!.answer);
    expect(ruled.sort()).toEqual(Object.keys({ ...ANSWERS, ...PAYMENT_ANSWERS }).sort());
  });

  it("the payments access sees one invoice's own figures, and rows that add up to them", async () => {
    const list = await as([INVOICES_AND_PAYMENTS], "InvoicesController.findAll", {
      data: [invoice],
    });
    expect(list.data[0]).toMatchObject({ total: 100, paidAmount: 40, balanceDue: 30 });
    expect(list.data[0]).not.toHaveProperty("payments");
    const one = await as([INVOICES_AND_PAYMENTS], "InvoicesController.findOne", invoice);
    expect(one).toMatchObject({ paidAmount: 40, balanceDue: 30, editableByMe: false });
    expect(one.payments).toEqual([
      expect.objectContaining({ id: "p1", method: "CASH", amount: 40, mine: true }),
      expect.objectContaining({ id: "p2", method: "CREDIT_NOTE", amount: 30, mine: false }),
    ]);
    const paid = await as([INVOICES_AND_PAYMENTS], "InvoicesController.recordPayment", written);
    expect(paid).toMatchObject({ createdPaymentId: "p1", paidAmount: 40, balanceDue: 30 });
    const kept = PAYMENT_ANSWERS["InvoicesController.recordStandalonePayment"];
    expect(
      await as([INVOICES_AND_PAYMENTS], "InvoicesController.recordStandalonePayment", kept),
    ).toEqual({
      payments: [{ id: "p1", amount: 100 }],
      createdPaymentId: "p1",
      excess: 30,
    });
  });

  it("the page still gets what it shows", async () => {
    const one = await as([INVOICES_ONLY], "InvoicesController.findOne", invoice);
    expect(one).toMatchObject({
      invoiceNumber: "Invoice.invoiceNumber",
      total: 100,
      updatedAt: AT,
      customer: { businessName: "Customer.businessName", email: "Customer.email" },
      items: [
        {
          qty: "InvoiceItem.qty",
          unitPrice: "InvoiceItem.unitPrice",
          subtotal: "InvoiceItem.subtotal",
        },
      ],
      order: { orderNumber: "Order.orderNumber", status: "Order.status" },
      issueSaleOffered: true,
      sendState: { state: "never", lastSentAt: null, lastSentTo: null },
    });
    const c = await as(
      [INVOICES_ONLY],
      "CustomersController.create",
      ANSWERS["CustomersController.create"],
    );
    expect(c.customer).toMatchObject({
      pricingTier: "Customer.pricingTier",
      user: { status: "User.status" },
    });
  });
});

describe("errors", () => {
  const over = (action: "order" | "edit") =>
    buildCreditRefusal({ action, limit: 500, exposure: 620 }, true);
  const failed = (key: string, err: Error, access = [INVOICES_ONLY]) =>
    as(access, key, err).then(
      () => Promise.reject(new Error("did not fail")),
      (e) => e,
    );

  it("over the credit limit: refused without the figures, in the body or the sentence", async () => {
    for (const access of [[INVOICES_ONLY], [INVOICES_AND_PAYMENTS]]) {
      const err = await failed("OrdersController.sell", over("order"), access);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: "CREDIT_LIMIT_REFUSED" });
      expect(JSON.stringify(err.getResponse())).not.toMatch(/500|620|limit"|exposure/);
    }
    const same = over("order");
    expect(await failed("OrdersController.sell", same, [])).toBe(same);
  });

  it("any other error keeps its status, code and sentence and loses the rest", async () => {
    const stale = new ConflictException({
      code: "BALANCE_CHANGED",
      message: "Reload.",
      plan: [{ balanceDue: 7 }],
    });
    const err = await failed("OrdersController.sell", stale);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual({ code: "BALANCE_CHANGED", message: "Reload." });
    const plain = new Error("db down");
    expect(await failed("OrdersController.sell", plain)).toBe(plain);
  });
});
