import { ConflictException, ForbiddenException } from "@nestjs/common";
import { Prisma, UserRole } from "@prisma/client";
import { invoiceTaxSplit } from "@routeflow/pricing";
import { duplicatePaymentRefBody } from "../../../../../packages/types/payment-ref-copy";
import { isDefinitiveSaleRefusal } from "../../../../../packages/types/sale-attempt";
import { duplicatePaymentRefConflict } from "../../invoices/payment-ref-dedupe";
import { withKeptOrder } from "../../invoices/send-after-commit";
import { INVOICE_NUMBER_CONFLICT } from "../../invoices/split-invoice-retry";
import { buildCreditRefusal } from "../../orders/credit-sites";
import { staffRestrictedError } from "../../selling-restrictions/selling-restrictions.service";
import { INVOICES_AND_PAYMENTS, INVOICES_ONLY, OPEN_HANDLERS } from "./invoices-only";
import { OPEN_RULES } from "./open-rules";
import { runAs } from "./testing/run-as";

/**
 * W-3531 B: what a person with a ready-made access gets back. Each row below carries EVERY column of its table (read from
 * the Prisma model, so tomorrow's column is in it too) and the figures the reads add; the scan looks at any depth.
 */
const PREVIEW = "InvoicesController.editPreview"; // its own test below: closed without the switch
const SWITCH = ["EDIT_LINE_PRICE"];
const STAYED = "A line can't be taken off here, so it stayed on the invoice. Ask your admin.";
const USER = { sub: "u1", tenantId: "t1", role: UserRole.OPERATOR };
jest.mock("./own-draft", () => ({
  ownSavedDraft: async (_db: unknown, _user: unknown, id: string) =>
    id === "mine" ? { issueDate: new Date(), items: [] } : null,
}));
/** The two rules that refuse an empty request get one they take. */
const REQUESTS: Record<string, object> = {
  "InvoicesController.update": { params: { id: "mine" }, body: {} },
  "InvoicesController.saveAddresses": { params: { id: "mine" }, body: {} },
  "InvoicesController.recordStandalonePayment": {
    body: {
      totalAmount: 130,
      allocations: [{ invoiceId: "i1", amount: 100, seenBalance: 100 }],
      scopeInvoiceIds: ["i1"],
    },
  },
};
const as = (access: string[], key: string, out: unknown, grantedCapabilities: string[] = []) =>
  runAs(
    { user: { findFirst: async () => ({ deniedCapabilities: access, grantedCapabilities }) } },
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
  billTo: { line1: "1 Main St", aColumnOfTomorrow: 1 },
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
  deliverLater: true,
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
const sale = (unitLabel: string, unitPrice: number, salePack: number, date: string) =>
  ({ date, unitPrice, unitLabel, unitsPerBox: salePack > 1 ? salePack : null, salePack, avgCostAtSale: 9, floor: 12 }); // prettier-ignore
const ANSWERS: Record<string, unknown> = {
  "InvoicesController.findAll": { data: [invoice], meta: { total: 1, aColumnOfTomorrow: 9 } },
  "InvoicesController.findOne": invoice,
  "InvoiceSoldController.sold": [
    { id: "i1", tenantId: "t1", sold: [{ name: "Acme Bolt", headline: "3 pcs", averageCost: 1 }] },
  ],
  "InvoicesController.send": invoice,
  "InvoicesController.update": invoice,
  "InvoicesController.saveAddresses": {
    id: "i1",
    billTo: { line1: "1 Main St", aColumnOfTomorrow: 1 },
    shipTo: null,
  },
  "InvoicesController.sendEmail": { success: true, sentTo: "a@b.c", ccTo: ["cc@acme.test"] },
  "InvoiceIssueSaleController.issueSale": invoice,
  "OrdersController.sell": invoice,
  "OrdersController.finalizeSell": invoice,
  "CustomersController.findAll": { data: [customer], meta: { total: 1 } },
  "CustomersController.findOne": customer,
  "CustomersController.create": { customer, user: full("User"), tempPassword: "T-1" },
  "CustomersController.getCustomerPrices": [full("CustomerPrice", { product: full("Product") })],
  "CustomerPriceHistoryController.getPriceSummary": {
    p1: {
      last3: [sale("Case", 24, 12, "2026-12-12"), sale("Case", 23, 12, "2026-12-02"), sale("Each", 2, 1, "2026-11-20")],
      low: 22.5, high: 24, unitLabel: "Case", unitsPerBox: 12, averageCost: 9, marginPct: 62,
    },
    p2: { last3: [], low: null, high: null, unitLabel: null, unitsPerBox: null },
  }, // prettier-ignore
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
  "creditApplied", "advanceApplied", "pendingAmount", "overpaidBy", "toCollect", "paidAtSale",
  "depositPercent", "depositAmount", "depositOverdue", "defaultDepositPercent", "depositDefaultPercent",
  "creditedLineIds", "dispute", "followUpState", "revisionCount", "internalNotes", "staffNote", "creditNote",
  "creditNoteNumber", "bankCharges", "recordedById", "imageKey", "averageCost", "standardCost", "overrideReason",
  "avgCostAtSale", "currentAvgCost", "floor", "marginPct",
  "restrictionOverrideReason", "collector", "tempPassword", "password", "username", "ownerName", "invoiceCcRecipients",
  "ccTo", "remittance", "showAccountBalance", "pdfUrl", "writeOffReason", "tenantId",
]; // prettier-ignore
const FIGURES = ["payments", "paidAmount", "balanceDue", "paidAt", "excess", "createdPaymentId"];

/** The open handlers that answer what they answer for everyone, and why that is right. */
const AS_IS: Record<string, string[]> = {
  "the person's own account, settings and forms": [
    "AuthController.login", "AuthController.logout", "AuthController.refresh", "AuthController.changePassword",
    "AuthController.setPassword", "AuthController.listSessions", "AuthController.revokeSession", "UsersController.getMe",
    "UsersController.getMyPermissions", "UsersController.getMyPreferences", "UsersController.updateMyPreferences",
    "DraftsController.list", "DraftsController.create", "DraftsController.get", "DraftsController.update",
    "DraftsController.remove",
  ],
  "names, labels and switches of the business, no money and no customer": [
    "AppLinksController.get", "TenantsController.getBranding", "TenantsController.getMyAddons",
    "TenantsController.getMyFeatures", "SettingsController.getPricingTierLabels", "TrackedCategoriesController.findAll",
    "PublicPlacesController.autocomplete", "PublicPlacesController.details", "PublicPlacesController.publicConfig",
    "PaymentAllocationController.methods",
  ],
  "a link only": ["InvoicesController.getPdf", "InvoicesController.uploadPaymentImage"],
  "products, prices and stock on hand; cost is already gone without the pricing group": [
    "ProductsController.findAll", "ProductsController.findOne", "ProductsController.findByBarcode",
    "ProductsController.listCategories", "ProductCategoriesController.list", "ProductCategoriesController.getLabels",
    "ProductUnitsController.list", "UnitsController.list", "OrdersController.getStockAvailability",
    "CustomerPriceLayerController.layer",
  ],
  "names of a customer's contacts and tags": ["CustomersController.listContacts", "CustomersController.listTags"],
}; // prettier-ignore

describe("the open answers of a ready-made access, scanned at any depth", () => {
  it("every open handler has an answer list, or a reason here to answer as for everyone", () => {
    const unruled = Object.keys(OPEN_HANDLERS).filter((k) => !OPEN_RULES[k]?.answer);
    expect(unruled.sort()).toEqual(Object.values(AS_IS).flat().sort());
  });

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

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "%s: the edit page works out the category tax of a changed line from this answer (W-3746)",
    async (a) => {
      jest.mock("@/lib/api/tracked-categories", () => ({}), { virtual: true }); // its hook is not called here
      const { lineLevy } = jest.requireActual(
        "../../../../web/app/(dashboard)/invoices/[id]/edit/_components/line-levy",
      );
      // 10 x 20.00 at 10%
      const line = full("InvoiceItem", {
        qty: 10,
        boxes: null,
        pieces: null,
        unitsPerBox: null,
        unitLabel: null,
        subtotal: 200,
        categoryTaxAmount: 20,
        categoryTaxType: "PERCENT_OF_SALE",
        categoryTaxRate: 0.1,
        categoryPriceIncludesTax: false,
      });
      const one = await as([a], "InvoicesController.findOne", { ...invoice, items: [line] });
      const total = (qty: number, unitPrice: number) =>
        qty * unitPrice + lineLevy({}, { qty, unitPrice, discount: 0 }, one.items[0]);
      expect([total(1, 20), total(20, 20), total(10, 18)]).toEqual([22, 440, 198]);
    },
  );

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])("%s: the saved product lines", async (a) => {
    const productLines = [{ name: "Acme Pod", products: ["Acme Pod - Mint", "Acme Pod - Lime"] }];
    const key = "SettingsController.getInvoiceSettings";
    const out = await as([a], key, { ...settings, productLines });
    expect(out.productLines).toEqual(productLines); // W-2719: else his totals differ from the admin's
  });

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "%s: W-3656, names and counts only",
    async (a) => {
      const key = "InvoiceSoldController.sold";
      expect(await as([a], key, ANSWERS[key])).toEqual([
        { id: "i1", sold: [{ name: "Acme Bolt", headline: "3 pcs" }] },
      ]);
    },
  );

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "%s: W-3924, the last price of each unit, no older one, no low or high, no cost",
    async (a) => {
      const key = "CustomerPriceHistoryController.getPriceSummary";
      const asks = { productIds: "p1", excludeInvoiceId: "i1", compare: "all" };
      let asked: unknown;
      const db = { user: { findFirst: async () => ({ deniedCapabilities: [a] }) } };
      const out = await runAs(db, USER, key, { query: asks }, (_user, query) => {
        asked = query;
        return ANSWERS[key];
      });
      expect(asked).toEqual({ productIds: "p1", excludeInvoiceId: "i1" });
      const last = (unitLabel: string, unitPrice: number, pack: number | null, date: string) =>
        ({ date, unitPrice, unitLabel, unitsPerBox: pack, salePack: pack ?? 1 }); // prettier-ignore
      expect(out).toEqual({
        p1: { last3: [last("Case", 24, 12, "2026-12-12"), last("Each", 2, null, "2026-11-20")] },
        p2: { last3: [] },
      });
    },
  );

  it("every listed route that returns an invoice or a customer is in this scan", () => {
    const ruled = Object.keys(OPEN_RULES).filter((k) => OPEN_RULES[k]!.answer && k !== PREVIEW);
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

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "%s: overdue or not, the word alone",
    async (a) => {
      const one = await as([a], "InvoicesController.findOne", invoice);
      const list = await as([a], "InvoicesController.findAll", { data: [invoice] });
      expect([one.isOverdue, list.data[0].isOverdue]).toEqual([true, true]);
    },
  );

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "%s: a deposit and an excise stay two charges with their own names (W-3734)",
    async (a) => {
      const charge = (id: string, name: string, taxType: string, categoryTaxAmount: number) =>
        full("InvoiceItem", {
          categoryTaxAmount,
          categoryTaxType: taxType,
          trackedCategoryId: id,
          trackedCategory: full("TrackedCategory", { id, name, taxType }),
        });
      const items = [
        charge("c1", "CRV", "DEPOSIT_PER_CONTAINER", 4),
        charge("c2", "Tobacco", "EXCISE_PER_UNIT", 12),
      ];
      const one = await as([a], "InvoicesController.findOne", { ...invoice, items });
      // As the page does (use-invoice-tax-split): the category counts only with the line's own id of it.
      const lines = one.items.map((i: { trackedCategoryId?: string; trackedCategory: object }) => ({
        ...i,
        trackedCategory: i.trackedCategoryId ? i.trackedCategory : null,
      }));
      const { tax, charges } = invoiceTaxSplit(24, lines);
      expect([tax, ...charges.map((c) => [c.label, c.amount])]).toEqual([
        8,
        ["CRV deposit", 4],
        ["Tobacco excise", 12],
      ]);
    },
  );

  it("W-3703: the addresses, and changing them on his own draft or with the switch", async () => {
    const one = await as([INVOICES_ONLY], "InvoicesController.findOne", invoice);
    expect(one).toMatchObject({ billTo: { line1: "1 Main St" }, addressesEditable: false });
    expect(one.customer.addresses).toEqual([expect.objectContaining({ city: "CustomerAddress.city" })]); // prettier-ignore
    const save = (id: string, granted: string[] = []) =>
      runAs(
        { user: { findFirst: async () => ({ deniedCapabilities: [INVOICES_ONLY], grantedCapabilities: granted }) } },
        USER,
        "InvoicesController.saveAddresses",
        { params: { id }, body: {} },
        () => ({ id, shipTo: { line1: "9 Dock Rd", tenantId: "t1" } }),
      ); // prettier-ignore
    const saved = { shipTo: { line1: "9 Dock Rd" } };
    expect(await save("mine")).toEqual({ id: "mine", ...saved });
    expect(await save("i1", SWITCH)).toEqual({ id: "i1", ...saved });
    await expect(save("i1")).rejects.toMatchObject({ response: { code: "ACCESS_FIELD_NOT_INCLUDED" } }); // prettier-ignore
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
      deliverLater: true, // the page says "Mark delivered", not "Issue invoice"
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

  describe.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])("W-3599, the switch on %s", (access) => {
    const answer = {
      route: "in_place", wouldRefuse: null, statusAfter: "PAID", totalAfter: 80, balanceAfter: 0, creditCreated: 20,
      stock: [{ productId: "p1", pieces: 2 }], delivered: 5, lineId: "l1", retryable: false,
      creditReturned: 7, creditUsed: 7, memoUsed: 7, creditNoteId: "cn", creditedTotal: 7, heldBy: "UNCONFIRMED", by: "lowered", uncited: false,
      notice: "Credit of $7.00 moved.", aFieldOfTomorrow: 7,
    }; // prettier-ignore
    const preview = {
      route: "in_place", orderId: "o1", paid: 100, totalBefore: 100, totalAfter: 80, balanceAfter: 0, excess: 7,
      wouldRefuse: "CREDIT_LIMIT_EXCEEDED", creditedBefore: 7, aFieldOfTomorrow: 7,
      refusal: { reason: "CREDIT_LIMIT_EXCEEDED", limit: 700, exposure: 900, creditedTotal: 7 },
      saleEdit: {
        shippedCuts: [{ orderItemId: "oi", description: "A", delivered: 5, qtyBefore: 5, qtyAfter: 3, cost: 7 }],
        byAnswer: { KEPT: answer, CAME_BACK: answer },
      },
    }; // prettier-ignore

    it("What changes: this invoice's own figures, and nothing of the customer's credit", async () => {
      await expect(as([access], PREVIEW, preview)).rejects.toMatchObject({ status: 403 });
      const out = await as([access], PREVIEW, preview, SWITCH);
      expect(out).toMatchObject({ paid: 100, totalAfter: 80, refusal: { reason: "CREDIT_LIMIT_EXCEEDED" } }); // prettier-ignore
      expect(out.saleEdit.byAnswer.KEPT).toMatchObject({ totalAfter: 80, creditCreated: 20, delivered: 5, heldBy: "UNCONFIRMED", by: "lowered", uncited: false, creditMoved: true, notice: STAYED }); // prettier-ignore
      const got = keysOf(out);
      const closed = `creditedBefore creditReturned creditUsed memoUsed creditNoteId creditedTotal excess limit
        exposure cost aFieldOfTomorrow`;
      expect(closed.split(/\s+/).filter((k) => got.has(k))).toEqual([]);
      expect(await as([], PREVIEW, preview)).toBe(preview);
    });

    it("a refused edit: one plain sentence, its code and reason, no amount in words", async () => {
      for (const [key, code] of [
        [PREVIEW, "ORDER_EDIT_BELOW_CREDIT"],
        [PREVIEW, "INVOICE_TOTAL_BELOW_PAID"],
        [PREVIEW, "INVOICE_EDIT_REFUSED"],
      ] as const) {
        const body = {
          code,
          reason: "CREDIT",
          message: "$45.00 was credited.",
          creditedTotal: 45,
          excess: 45,
          heldBy: "UNCONFIRMED",
        };
        const err: any = await as([access], key, new ConflictException(body), SWITCH).catch(
          (e) => e,
        ); // eslint-disable-line no-await-in-loop
        expect([err.getStatus(), err.getResponse()]).toEqual([409, { code, reason: "CREDIT", heldBy: "UNCONFIRMED", message: "This change can't be saved. Ask your admin." }]); // prettier-ignore
      }
      const old = new ConflictException({ code: "INVOICE_STALE", message: "Reload." });
      const err: any = await as([access], PREVIEW, old, SWITCH).catch((e) => e);
      expect(err.getResponse()).toEqual({ code: "INVOICE_STALE", message: "Reload." });
    });

    it("the invoice carries what the edit page needs, with the switch only, and no credit figure", async () => {
      const row = {
        id: "i1", status: "SENT", issuedEditOn: true, creditedLineIds: ["l1"], discountEnds: ["l1"], unitCost: 7,
        movedPrices: [{ id: "l1", was: 20, reason: null, price: 18, unitCost: 7 }],
        editBlocked: { reason: "CREDIT", creditedTotal: 45 }, items: [{ id: "l1", overrideReason: "Deal", packAtNewPrice: 4, unitCost: 7 }],
      }; // prettier-ignore
      const key = "InvoicesController.findOne";
      expect(await as([access], key, row, SWITCH)).toEqual({
        id: "i1", status: "SENT", editableByMe: false, addressesEditable: true, issuedEditOn: true, creditedLineIds: ["l1"], discountEnds: ["l1"],
        movedPrices: [{ id: "l1", was: 20, reason: null, price: 18 }],
        editBlocked: { reason: "CREDIT" }, items: [{ id: "l1", overrideReason: "Deal", packAtNewPrice: 4 }],
      }); // prettier-ignore
      expect(await as([access], key, row)).toEqual({ id: "i1", status: "SENT", editableByMe: false, addressesEditable: false, items: [{ id: "l1" }] }); // prettier-ignore
      const save = "InvoicesController.update";
      const saved = {
        ...row,
        notice: "“A” stayed on the invoice. $45.00 was credited.",
        invoicesRestated: [{ creditCreated: 45 }],
      };
      const told = { id: "i1", status: "SENT", items: [{ id: "l1", overrideReason: "Deal", packAtNewPrice: 4 }], notice: STAYED }; // prettier-ignore
      expect(await as([access], save, saved, SWITCH)).toEqual({ ...told, creditMoved: true });
      // any of the four, on any invoice of the sale; a changed total alone moves none
      const other = { invoiceId: "i2", totalBefore: 100, totalAfter: 120 };
      for (const key of ["creditCreated", "creditReturned", "creditUsed", "memoUsed"])
        expect(await as([access], save, { ...saved, invoicesRestated: [other, { ...other, [key]: 45 }] }, SWITCH)).toEqual({ ...told, creditMoved: true }); // prettier-ignore
      for (const invoicesRestated of [[other], [], undefined])
        expect(await as([access], save, { ...saved, invoicesRestated }, SWITCH)).toEqual(told); // eslint-disable-line no-await-in-loop
      const draft = { id: "i1", status: "DRAFT" };
      expect(await as([access], key, draft, SWITCH)).toEqual({
        ...draft,
        editableByMe: true,
        addressesEditable: true,
      });
    });
  });

  it.each([[INVOICES_ONLY], [INVOICES_AND_PAYMENTS]])(
    "W-3415, %s with the switch: the edit page hears of an invoice for paid-out credit, and the save of the second one",
    async (access) => {
      const own = { id: "i1", status: "SENT" };
      const row = { ...own, feeForPaymentId: "paid-back:p1" };
      const find = "InvoicesController.findOne";
      expect(await as([access], find, row, SWITCH)).toMatchObject(row);
      expect(await as([access], find, row)).not.toHaveProperty("feeForPaymentId");
      const second = { id: "i2", invoiceNumber: "INV-2", total: 50 };
      const save = "InvoicesController.update";
      const saved = { ...row, goodsInvoice: { ...second, unitCost: 7 } };
      expect(await as([access], save, saved, SWITCH)).toEqual({ ...own, goodsInvoice: second });
      expect(await as([access], save, saved)).toEqual(own);
      expect(await as([access], save, own, SWITCH)).toEqual(own);
    },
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

  const seenByPage = (err: any) => ({
    response: { status: err.getStatus(), data: err.getResponse() },
  });

  it("a refusal after the sale was saved still names the sale, so the page keeps its key", async () => {
    const saved = { orderId: "o1", orderNumber: "ORD-1", total: 100 };
    const invoices = [{ id: "i1", number: "INV-1", balanceDue: 70 }];
    const kept = (err: Error) =>
      withKeptOrder(err, "o1", { fact: { saved, missing: "rest", invoices } as never });
    const race = await failed(
      "OrdersController.sell",
      kept(new ConflictException(INVOICE_NUMBER_CONFLICT)),
    );
    expect(isDefinitiveSaleRefusal(seenByPage(race))).toBe(false);
    expect(race.getResponse()).toMatchObject({
      orderId: "o1",
      saved: { orderId: "o1", orderNumber: "ORD-1" },
      missing: "rest",
      invoices: [{ id: "i1", number: "INV-1" }],
    });
    expect(JSON.stringify(race.getResponse())).not.toMatch(/100|70/);
    // over the credit limit in the send step: no figures, and the sale is still named
    const credit = await failed("OrdersController.sell", kept(over("order")));
    expect(credit.getResponse()).toMatchObject({ code: "CREDIT_LIMIT_REFUSED", orderId: "o1" });
    expect(JSON.stringify(credit.getResponse())).not.toMatch(/500|620/);
    const moved = new ConflictException({
      code: "COUNTER_SALE_ORDER_CHANGED",
      message: "Changed.",
      recorded: { orderId: "o1", orderNumber: "ORD-1", total: 100 },
    });
    expect((await failed("OrdersController.sell", moved)).getResponse().recorded).toEqual({
      orderId: "o1",
      orderNumber: "ORD-1",
    });
  });

  it("the same reference twice: the payments access gets what 'Record anyway' needs, no more", async () => {
    const twice = duplicatePaymentRefConflict({
      id: "p1",
      paymentNumber: "PAY-1",
      paidAt: AT,
      cents: 5000,
      invoiceId: "i1",
      invoiceNumber: "INV-1",
    } as never);
    const key = "InvoicesController.recordPayment";
    const err = await failed(key, twice, [INVOICES_AND_PAYMENTS]);
    expect(duplicatePaymentRefBody(seenByPage(err))?.existingPayment).toEqual({
      paidAt: AT.toISOString(),
      amount: 50,
      invoiceNumber: "INV-1",
    });
    const only = await failed("InvoicesController.send", twice);
    expect(only.getResponse()).not.toHaveProperty("existingPayment");
  });

  it("a restricted product: named, and the admin adds it; no reason is asked for", async () => {
    const line = { lineKey: "n:0", productId: "a", displayName: "Acme Cola", rules: [] };
    const warning = (...lines: object[]) =>
      new ConflictException({
        code: "RESTRICTION_WARNING",
        message: "Give a reason to sell it anyway.",
        lines,
        warningHash: "h",
      });
    const one = await failed("OrdersController.sell", warning(line, { ...line, lineKey: "n:1" }));
    expect(one.getResponse()).toEqual({
      code: "ACCESS_PRODUCT_RESTRICTED",
      message:
        '"Acme Cola" is restricted for this customer. Ask your admin to add it to the invoice.',
    });
    const block = staffRestrictedError([
      { productId: "a", productName: "Acme Cola" },
      { productId: "b", productName: "Acme Tea" },
    ] as never);
    expect((await failed("InvoicesController.update", block)).getResponse().message).toBe(
      '"Acme Cola", "Acme Tea" are restricted for this customer. Ask your admin to add them to the invoice.',
    );
  });

  it("a refusal with no code gets the access one, so his page switches; everyone else's stays", async () => {
    const date = new ForbiddenException("Only staff can set an order date");
    const err = await failed("OrdersController.sell", date);
    expect(err.getStatus()).toBe(403);
    expect(err.getResponse()).toMatchObject({ code: "ACCESS_FIELD_NOT_INCLUDED" });
    expect(err.getResponse().message).not.toContain("Only staff");
    expect(await failed("OrdersController.sell", date, [])).toBe(date);
    const coded = new ForbiddenException({ code: "READ_ONLY", message: "Read only." });
    expect((await failed("OrdersController.sell", coded)).getResponse().code).toBe("READ_ONLY");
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
