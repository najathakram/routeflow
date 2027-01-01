import { UserRole } from "@prisma/client";
import { INVOICES_AND_PAYMENTS, INVOICES_ONLY } from "./invoices-only";
import { runAs } from "./testing/run-as";

/** W-3531 B: what a person with a ready-made access may send. The handler must not run on a refusal, so nothing is written. */
const USER = { sub: "u1", tenantId: "t1", role: UserRole.OPERATOR };
const TODAY = "2026-12-28";

function prismaFor(deniedCapabilities: string[], db: object = {}) {
  return {
    user: { findFirst: jest.fn(async () => ({ deniedCapabilities })) },
    tenantConfig: { findUnique: jest.fn(async () => ({ timezone: "America/Chicago" })) },
    forTenant: () => db,
  };
}

/** "ran", or the refusal's code. */
async function send(key: string, req: object, access: string[] = [INVOICES_ONLY], db?: object) {
  const handler = jest.fn(() => ({}));
  try {
    await runAs(prismaFor(access, db), USER, key, req, handler);
  } catch (err) {
    expect(handler).not.toHaveBeenCalled();
    expect((err as any).getStatus()).toBe(403);
    return (err as any).getResponse().code as string;
  }
  return "ran";
}
const REFUSED = "ACCESS_FIELD_NOT_INCLUDED";
const EMPTY = [null, 0, "", []];

beforeAll(() => {
  jest.useFakeTimers({ now: new Date("2026-12-29T03:00:00Z"), doNotFake: ["nextTick"] }); // still the 28th in Chicago
});
afterAll(() => jest.useRealTimers());

describe("a new sale", () => {
  const line = { productId: "p1", qty: 3, unitLabel: "Case", boxes: 1, pieces: 0, unitPrice: 5 };
  const sale = {
    customerId: "c1",
    items: [line],
    deliveredNow: true,
    deliveredOn: TODAY,
    notes: "Back door",
    dueDate: "2027-01-28",
    terms: "Net 30",
    paymentTermsLabel: "Net 30",
    referenceNumber: "PO 7",
    subject: "Weekly",
    send: true,
  };
  const sell = (extra: object, access?: string[]) =>
    send("OrdersController.sell", { body: { ...sale, ...extra } }, access);

  it("a plain sale passes, now, later or as a draft; so do empty extras and an ordinary operator's discount", async () => {
    expect(await sell({})).toBe("ran");
    expect(await sell({ deliveredNow: false, deliveredOn: "2027-01-03" })).toBe("ran");
    expect(await sell({ asDraft: true, deliveredNow: false, deliveredOn: undefined })).toBe("ran");
    for (const none of EMPTY)
      expect(
        await sell({ discountAmount: none, orderDate: none, restrictionOverrides: none }),
      ).toBe("ran");
    expect(await sell({ discountAmount: 10 }, [])).toBe("ran");
  });

  it.each([
    ["discountAmount", 10],
    ["shippingFee", 5],
    ["orderDate", "2026-12-01"],
    ["commissionRatePct", 4],
    ["commissionRatePct", 0], // 0 means "no commission on this sale"
    ["appliedCreditNotes", [{ creditNoteId: "cn1", amount: 5 }]],
    ["restrictionOverrides", [{ lineKey: "n:0", reason: "ok" }]],
    ["deliveredOn", "2026-12-27"],
    ["deliveredOn", "2026-12-28T00:00:00+14:00"],
    ["inlineReturn", { items: [] }],
    ["constructor", 1],
    ["aNewField", "x"],
    ["staffNote", "x"], // W-3530: the staff's private note
  ])("%s %j is refused", async (key, value) => {
    expect(await sell({ [key]: value })).toBe(REFUSED);
  });

  it.each([
    ["no product", { productId: undefined, name: "Service", unitPrice: 9 }],
    ["overrideReason", { overrideReason: "Friend" }],
    ["substitution", { substitution: "x" }],
  ])("a line with %s is refused", async (_l, over) => {
    expect(await sell({ items: [line, { ...line, ...over }] })).toBe(REFUSED);
  });

  it("finishing takes the revision fields and no override", async () => {
    for (const key of ["OrdersController.finalizeSell", "InvoiceIssueSaleController.issueSale"]) {
      expect(await send(key, {})).toBe("ran");
      expect(await send(key, { body: { warningHash: "h", expectedUpdatedAt: "x" } })).toBe("ran");
      expect(await send(key, { body: { restrictionOverrides: [{}] } })).toBe(REFUSED);
    }
  });
});

describe("mail, customers and lists", () => {
  it("an invoice goes to an address stored on its customer only", async () => {
    const customer = { email: "Pat@acme.test", contactPersons: [{ email: "ap@acme.test" }] };
    const db = { invoice: { findFirst: jest.fn(async () => ({ customer })) } };
    const mail = (body?: object) =>
      send("InvoicesController.sendEmail", { body, params: { id: "i1" } }, undefined, db);
    expect(await mail()).toBe("ran");
    expect(await mail({ email: "pat@acme.test ", ccRemove: ["a@b.c"], variant: "final" })).toBe(
      "ran",
    );
    expect(await mail({ email: "ap@acme.test" })).toBe("ran");
    expect(await mail({ expectedUpdatedAt: "x", shownLastSentAt: null })).toBe("ran"); // W-3664
    expect(await mail({ shownLastSentAt: "x" })).toBe("ran");
    expect(await mail({ email: "me@elsewhere.test" })).toBe(REFUSED);
    db.invoice.findFirst.mockResolvedValue(null as never);
    expect(await mail({ email: "pat@acme.test" })).toBe(REFUSED);
  });

  const form = {
    email: "new@acme.test",
    username: "acme-new",
    businessName: "Acme New",
    contactName: "Pat",
    customerType: "BUSINESS",
    taxId: "12",
    isTaxExempt: false,
    currency: "USD",
    addresses: [{ line1: "1 Main" }],
  };
  it.each([
    [{}, "ran"],
    [{ pricingTier: 1, salesAgentId: null, defaultPaymentTerms: "" }, "ran"],
    [{ creditLimit: 5000 }, REFUSED],
    [{ creditLimit: 0 }, REFUSED],
    [{ pricingTier: 3 }, REFUSED],
    [{ isTaxExempt: true }, REFUSED],
    [{ defaultPaymentTerms: "Net 90" }, REFUSED],
    [{ defaultDepositPercent: 0 }, REFUSED],
    [{ salesAgentId: "a1" }, REFUSED],
    [{ currency: "EUR" }, REFUSED],
  ])("a new customer with %j: %s", async (extra, outcome) => {
    expect(await send("CustomersController.create", { body: { ...form, ...extra } })).toBe(outcome);
  });

  // a saved sort or an old link must never turn a list he may open into a refusal
  it.each([
    [
      "InvoicesController.findAll",
      { page: "1", status: "SENT", sortBy: "dueDate", dueFrom: TODAY, dueTo: TODAY },
      {},
    ],
    [
      "InvoicesController.findAll",
      { limit: "20" },
      { sortBy: "balanceDue", toCollect: "true", collector: "me", shipped: "true" },
    ],
    // the Overdue tab and "Due soon": status and due date, which he sees; dropped, the tab would list every invoice
    ["InvoicesController.findAll", { isOverdue: "true", page: "1" }, {}],
    ["InvoicesController.findAll", { dueWithinDays: "7", page: "1" }, {}],
    ["InvoicesController.findAll", { search: "mint pod", searchProducts: "true" }, {}], // W-3532
    ["InvoiceSoldController.sold", { ids: "i1,i2", search: "mint" }, { page: "1" }], // W-3656
    ["CustomersController.findAll", { sortBy: "pricingTier", sortDir: "asc" }, {}],
    [
      "CustomersController.findAll",
      { search: "ac", exactName: "Acme", sortBy: "businessName" },
      {},
    ],
    [
      "CustomersController.findAll",
      { page: "2" },
      { sortBy: "openBalance", regulated: "1", unassigned: "1", removed: "1" },
    ],
    ["InvoicesController.getPdf", { refresh: "1", variant: "final" }, { aNewOne: "x" }],
  ])("%s: %j is kept, %j is left out and not refused", async (key, kept, leftOut) => {
    const query = { ...kept, ...leftOut };
    let q0: unknown;
    const run = (access: string[]) =>
      runAs(prismaFor(access), USER, key, { query }, (_user, q) => ((q0 = q), {})).then(() => q0);
    expect(await run([INVOICES_ONLY])).toEqual(kept);
    expect(await run([])).toBe(query);
  });
});

describe("payments", () => {
  const BOTH = [INVOICES_AND_PAYMENTS];
  const one = { amount: 40, method: "CHECK", checkNumber: "12", paidAt: TODAY, status: "PAID" };
  const row = { invoiceId: "i1", amount: 100, seenBalance: 100 };
  const more = {
    customerId: "c1",
    method: "CASH",
    totalAmount: 130,
    allocations: [row],
    scopeInvoiceIds: ["i1"],
  };
  it.each([
    ["recordPayment", one, "ran"],
    ["recordPayment", { ...one, status: "DRAFT" }, REFUSED],
    ["recordPayment", { ...one, bankCharges: 1 }, REFUSED],
    ["recordStandalonePayment", more, "ran"],
    ["recordStandalonePayment", { ...more, status: "DRAFT" }, REFUSED],
    ["recordStandalonePayment", { ...more, bankCharges: 1 }, REFUSED],
    ["recordStandalonePayment", { ...more, firstInvoiceId: "i1" }, REFUSED],
    ["recordStandalonePayment", { ...more, totalAmount: 100 }, REFUSED],
    ["recordStandalonePayment", { ...more, allocations: [] }, REFUSED],
    [
      "recordStandalonePayment",
      { ...more, allocations: [row, { ...row, invoiceId: "i2" }] },
      REFUSED,
    ],
    [
      "recordStandalonePayment",
      { ...more, allocations: [{ ...row, seenBalance: undefined }] },
      REFUSED,
    ],
    [
      "recordStandalonePayment",
      { ...more, allocations: [{ ...row, amount: 0, seenBalance: 0 }] },
      REFUSED,
    ],
    ["recordStandalonePayment", { ...more, allocations: [{ ...row, amount: 130 }] }, REFUSED],
    ["recordStandalonePayment", { ...more, allocations: [{ ...row, handSet: true }] }, REFUSED],
    ["recordStandalonePayment", { ...more, scopeInvoiceIds: ["i2"] }, REFUSED],
    ["recordStandalonePayment", { ...more, scopeInvoiceIds: ["i1", "i2"] }, REFUSED],
    ["recordStandalonePayment", undefined, REFUSED],
  ])("%s %j: %s; with Invoices only always closed", async (name, body, outcome) => {
    const key = `InvoicesController.${name}`;
    expect(await send(key, { body }, BOTH)).toBe(outcome);
    expect(await send(key, { body })).toBe("ACCESS_NOT_INCLUDED");
  });

  it("a picture goes on a payment he recorded himself only", async () => {
    const findFirst = jest.fn(async (a: any) => (a.where.id === "mine" ? { id: "mine" } : null));
    const image = (paymentId: string, access = BOTH) =>
      send("InvoicesController.uploadPaymentImage", { params: { paymentId } }, access, {
        invoicePayment: { findFirst },
      });
    expect(await image("mine")).toBe("ran");
    expect(findFirst.mock.calls[0]![0].where).toEqual({ id: "mine", recordedById: "u1" });
    expect(await image("theirs")).toBe(REFUSED);
    expect(await image("mine", [INVOICES_ONLY])).toBe("ACCESS_NOT_INCLUDED");
  });
});
