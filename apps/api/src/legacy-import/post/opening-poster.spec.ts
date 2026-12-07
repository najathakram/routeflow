import { planOpeningPost, type OpeningPlan, type OpeningPlanItem } from "./opening-post-plan";
import {
  OpeningPostRefusal,
  postOpeningChunk,
  reconcileCustomerInTx,
  type OpeningPosterDeps,
} from "./opening-poster";

/**
 * IF-3c PR 24a: the opening poster against an in-memory store that enforces what Postgres does (the unique marker per
 * business) and rolls a transaction back on a throw. The advance create door is the real module's contract, stubbed to
 * the store (its own audit row is pinned by the customer-credit specs).
 */
jest.mock("../../customers/advance-balance-write", () => ({
  ...jest.requireActual("../../customers/advance-balance-write"),
  createAdvanceInTx: jest.fn(async (tx: any, data: any) => tx.advancePayment.create({ data })),
}));

type Row = Record<string, any>;

function makeStore() {
  const committed = { invoice: [] as Row[], advancePayment: [] as Row[] };
  let reserved = 0;
  const matches = (r: Row, where: Row) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === "object" && "in" in v) return v.in.includes(r[k]);
      if (v && typeof v === "object" && "not" in v)
        return r[k] !== v.not && !(v.not === null && r[k] == null);
      return r[k] === v;
    });
  const table = (draft: typeof committed, name: "invoice" | "advancePayment") => ({
    findMany: async ({ where }: { where: Row }) => draft[name].filter((r) => matches(r, where)),
    create: async ({ data }: { data: Row }) => {
      const dup = draft[name].some(
        (r) => r.tenantId === data.tenantId && r.legacyDocumentId === data.legacyDocumentId,
      );
      if (dup) throw Object.assign(new Error("unique"), { code: "P2002" });
      const row = { id: `${name}-${draft[name].length + 1}`, ...data };
      draft[name].push(row);
      return row;
    },
  });
  const prisma = {
    // Calls run one at a time, so one draft at a time is enough; a throw drops the draft.
    async tenantTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const draft = {
        invoice: committed.invoice.map((r) => ({ ...r })),
        advancePayment: committed.advancePayment.map((r) => ({ ...r })),
      };
      const out = await fn({
        invoice: table(draft, "invoice"),
        advancePayment: table(draft, "advancePayment"),
      });
      committed.invoice = draft.invoice;
      committed.advancePayment = draft.advancePayment;
      return out;
    },
  };
  const deps = (over: Partial<OpeningPosterDeps> = {}): OpeningPosterDeps => ({
    prisma,
    reserveInvoiceNumber: async () => `INV-${1000 + ++reserved}`,
    timeZone: null,
    now: () => new Date("2026-12-07T12:00:00Z"),
    ...over,
  });
  return { committed, deps, reservedCount: () => reserved };
}

const item = (over: Partial<OpeningPlanItem>): OpeningPlanItem => ({
  marker: "QUICKBOOKS:untyped+:INV-1",
  kind: "INVOICE",
  sourceNumber: "Q-1",
  docDate: "2026-10-01",
  dueDate: "2026-11-01",
  amountCents: 12_345,
  state: "WILL_POST",
  ...over,
});
const customer = (
  id: string,
  items: OpeningPlanItem[],
  over: Partial<OpeningPlan["customers"][0]> = {},
) => {
  const net = items
    .filter((i) => i.state !== "REVERSED")
    .reduce((a, i) => a + (i.kind === "CREDIT" ? -i.amountCents : i.amountCents), 0);
  return {
    customerId: id,
    sourceCustomerKeys: [id],
    items,
    stagedNetCents: net,
    sourceNetCents: net,
    hold: null,
    ...over,
  } as OpeningPlan["customers"][0];
};
const planOf = (...customers: OpeningPlan["customers"]): OpeningPlan => ({
  batchId: "b-1",
  cutoverDate: "2026-11-30",
  customers,
  totals: { invoices: 0, credits: 0, netCents: 0, pastDue: 0, heldCustomers: 0 },
});

const TENANT = "t-1";
const A = [
  item({}),
  item({
    marker: "QUICKBOOKS:untyped+:INV-2",
    sourceNumber: "Q-2",
    dueDate: "2027-01-15",
    amountCents: 5_000,
  }),
  item({
    marker: "QUICKBOOKS:untyped-:CM-1",
    kind: "CREDIT",
    sourceNumber: "CM-1",
    amountCents: 2_000,
  }),
];

describe("postOpeningChunk", () => {
  it("posts one untaxed order-less invoice per item with its own number, dates, one line and the marker", async () => {
    const s = makeStore();
    const r = await postOpeningChunk(s.deps(), {
      tenantId: TENANT,
      plan: planOf(customer("c-1", A)),
    });
    expect(r).toMatchObject({ customersPosted: 1, invoicesPosted: 2, creditsPosted: 1 });
    const [inv1, inv2] = s.committed.invoice;
    expect(inv1).toMatchObject({
      tenantId: TENANT,
      customerId: "c-1",
      invoiceNumber: "INV-1001",
      total: 123.45,
      subtotal: 123.45,
      taxAmount: 0,
      legacyDocumentId: "QUICKBOOKS:untyped+:INV-1",
    });
    expect(inv1.orderId).toBeUndefined();
    expect(inv1.issueDate).toEqual(new Date("2026-10-01T00:00:00Z"));
    expect(inv1.dueDate).toEqual(new Date("2026-11-01T00:00:00Z"));
    expect(inv1.items.create).toEqual([
      expect.objectContaining({
        tenantId: TENANT,
        description: "Balance brought forward: Q-1",
        qty: 1,
        unitPrice: 123.45,
        subtotal: 123.45,
        taxRate: 0,
      }),
    ]);
    expect(inv1.items.create[0].productId).toBeUndefined();
    expect(inv1.items.create[0].trackedCategoryId).toBeUndefined();
    expect(inv2.invoiceNumber).toBe("INV-1002");
  });

  it("sets the status by the usual rule: past due is Overdue, not yet due is Sent", async () => {
    const s = makeStore();
    await postOpeningChunk(s.deps(), { tenantId: TENANT, plan: planOf(customer("c-1", A)) });
    expect(s.committed.invoice.map((i) => i.status)).toEqual(["OVERDUE", "SENT"]);
  });

  it("posts each unapplied credit as one advance carrying the marker, with its full balance", async () => {
    const s = makeStore();
    await postOpeningChunk(s.deps(), { tenantId: TENANT, plan: planOf(customer("c-1", A)) });
    expect(s.committed.advancePayment).toEqual([
      expect.objectContaining({
        tenantId: TENANT,
        customerId: "c-1",
        amount: 20,
        balance: 20,
        legacyDocumentId: "QUICKBOOKS:untyped-:CM-1",
      }),
    ]);
  });

  it("a replay posts nothing and reserves no number", async () => {
    const s = makeStore();
    const plan = planOf(customer("c-1", A));
    await postOpeningChunk(s.deps(), { tenantId: TENANT, plan });
    const before = JSON.stringify(s.committed);
    const reserved = s.reservedCount();
    const again = await postOpeningChunk(s.deps(), { tenantId: TENANT, plan }); // the same, stale plan
    expect(again).toMatchObject({
      customersPosted: 0,
      invoicesPosted: 0,
      creditsPosted: 0,
      itemsSkipped: 3,
    });
    expect(JSON.stringify(s.committed)).toBe(before);
    expect(s.reservedCount()).toBe(reserved);
  });

  it("resumes: a chunk of one customer, then the rest, never twice", async () => {
    const s = makeStore();
    const plan = planOf(
      customer("c-1", [item({ marker: "m1" })]),
      customer("c-2", [item({ marker: "m2" })]),
      customer("c-3", [item({ marker: "m3" })]),
    );
    const first = await postOpeningChunk(s.deps(), { tenantId: TENANT, plan, maxCustomers: 2 });
    expect(first).toMatchObject({ customersPosted: 2, customersRemaining: 1 });
    const replan = planOf(
      customer("c-1", [item({ marker: "m1", state: "POSTED" })]),
      customer("c-2", [item({ marker: "m2", state: "POSTED" })]),
      customer("c-3", [item({ marker: "m3" })]),
    );
    const second = await postOpeningChunk(s.deps(), {
      tenantId: TENANT,
      plan: replan,
      maxCustomers: 2,
    });
    expect(second).toMatchObject({ customersPosted: 1, customersRemaining: 0 });
    expect(s.committed.invoice.map((i) => i.legacyDocumentId)).toEqual(["m1", "m2", "m3"]);
  });

  it("posts nothing for a held customer, a customer with no match, or a posted item", async () => {
    const s = makeStore();
    const plan = planOf(
      customer("c-1", [item({ marker: "h1" })], {
        hold: { code: "TOTALS_DIFFER", amountCents: 100 },
      }),
      customer("c-2", [item({ marker: "p1", state: "POSTED" })]),
      customer("c-3", [item({ marker: "r1", state: "REVERSED" })]),
    );
    const r = await postOpeningChunk(s.deps(), { tenantId: TENANT, plan });
    expect(r.customersPosted).toBe(0);
    expect(s.committed.invoice).toEqual([]);
  });

  it("an item another run committed after the first read is skipped inside the transaction, never doubled", async () => {
    const s = makeStore();
    const deps = s.deps();
    const real = deps.prisma.tenantTransaction.bind(deps.prisma);
    let calls = 0;
    deps.prisma.tenantTransaction = async (fn: any) => {
      calls += 1;
      // The 3rd call is the customer's write: another run commits the marker just before it.
      if (calls === 3)
        s.committed.invoice.push({
          id: "other",
          tenantId: TENANT,
          legacyDocumentId: "m1",
          customerId: "c-1",
          total: 123.45,
          status: "SENT",
        });
      return real(fn);
    };
    const plan = planOf(customer("c-1", [item({ marker: "m1" })]));
    await postOpeningChunk(deps, { tenantId: TENANT, plan });
    expect(s.committed.invoice.map((i) => i.id)).toEqual(["other"]);
  });

  it("a unique-marker race that still gets through is counted raced, and nothing of the customer is written", async () => {
    const s = makeStore();
    const deps = s.deps();
    const real = deps.prisma.tenantTransaction.bind(deps.prisma);
    let calls = 0;
    deps.prisma.tenantTransaction = async (fn: any) => {
      calls += 1;
      if (calls === 3) throw Object.assign(new Error("unique"), { code: "P2002" });
      return real(fn);
    };
    const plan = planOf(customer("c-1", [item({ marker: "m1" })]));
    const r = await postOpeningChunk(deps, { tenantId: TENANT, plan });
    expect(r).toMatchObject({ customersPosted: 0, customersRaced: 1 });
    expect(s.committed.invoice).toEqual([]);
  });

  it("refuses when another batch's opening rows exist (one batch only)", async () => {
    const s = makeStore();
    s.committed.invoice.push({
      id: "x",
      tenantId: TENANT,
      legacyDocumentId: "QUICKBOOKS:other-batch",
      customerId: "c-9",
      total: 1,
      status: "SENT",
    });
    await expect(
      postOpeningChunk(s.deps(), { tenantId: TENANT, plan: planOf(customer("c-1", A)) }),
    ).rejects.toMatchObject({ code: "ONE_BATCH_ONLY" });
    expect(s.committed.invoice).toHaveLength(1);
  });

  it("rolls the whole customer back when the posted net is not the staged net to the cent", async () => {
    const s = makeStore();
    const bad = customer("c-1", A, { stagedNetCents: 12_345 + 5_000 - 2_000 + 1 });
    await expect(
      postOpeningChunk(s.deps(), { tenantId: TENANT, plan: planOf(bad) }),
    ).rejects.toBeInstanceOf(OpeningPostRefusal);
    expect(s.committed.invoice).toEqual([]);
    expect(s.committed.advancePayment).toEqual([]);
  });
});

describe("reconcileCustomerInTx", () => {
  const tx = (invoices: Row[], advances: Row[]) => ({
    invoice: { findMany: async () => invoices },
    advancePayment: { findMany: async () => advances },
  });
  const c = customer("c-1", A);

  it("returns the net when invoices minus live credits equal the staged net", async () => {
    await expect(
      reconcileCustomerInTx(
        tx([{ total: 123.45 }, { total: 50 }], [{ amount: 20, reference: null }]),
        TENANT,
        c,
      ),
    ).resolves.toBe(15_345);
  });

  it("leaves a reversed credit out of the sum, and sums in cents (0.1 + 0.2)", async () => {
    const two = customer("c-1", [
      item({ marker: "a", amountCents: 10 }),
      item({ marker: "b", amountCents: 20 }),
    ]);
    await expect(
      reconcileCustomerInTx(tx([{ total: 0.1 }, { total: 0.2 }], []), TENANT, two),
    ).resolves.toBe(30);
    await expect(
      reconcileCustomerInTx(
        tx([{ total: 123.45 }, { total: 50 }], [{ amount: 20, reference: "x:REVERSED" }]),
        TENANT,
        c,
      ),
    ).rejects.toMatchObject({ code: "RECONCILE_FAILED" });
  });

  it("reads only this business's customer and the plan's markers, and skips voided invoices", async () => {
    const seen: Row[] = [];
    await reconcileCustomerInTx(
      {
        invoice: { findMany: async (a: Row) => (seen.push(a.where), [{ total: 173.45 }]) },
        advancePayment: {
          findMany: async (a: Row) => (seen.push(a.where), [{ amount: 20, reference: null }]),
        },
      },
      TENANT,
      c,
    );
    expect(seen[0]).toMatchObject({ tenantId: TENANT, customerId: "c-1", status: { not: "VOID" } });
    expect(seen[0].legacyDocumentId.in).toEqual(c.items.map((i) => i.marker));
    expect(seen[1]).toMatchObject({ tenantId: TENANT, customerId: "c-1" });
  });
});

describe("the plan feeds the poster", () => {
  it("a plan built by planOpeningPost posts exactly its WILL_POST items", async () => {
    const plan = planOpeningPost({
      batchId: "b-1",
      cutoverDate: "2026-11-30",
      today: "2026-12-07",
      rows: [
        {
          source: "QUICKBOOKS",
          sourceKey: "untyped+:1",
          sourceTxnSpace: null,
          sourceTxnId: null,
          sourceNumber: "Q-1",
          kind: "INVOICE",
          balance: 10.5,
          docDate: "2026-10-01",
          dueDate: "2026-11-01",
          sourceCustomerKey: "Acme Foods",
          customerId: "c-1",
        },
        {
          source: "QUICKBOOKS",
          sourceKey: "untyped+:2",
          sourceTxnSpace: null,
          sourceTxnId: null,
          sourceNumber: "Q-2",
          kind: "INVOICE",
          balance: 4,
          docDate: "2026-10-02",
          dueDate: null,
          sourceCustomerKey: "Acme Foods",
          customerId: "c-1",
        },
      ],
      sourceAmounts: [{ customer: "Acme Foods", balance: 14.5 }],
      removedCustomerIds: [],
      posted: new Map([["QUICKBOOKS:untyped+:2", "POSTED"]]),
      errorItemCustomerKeys: [],
      moneySinceCutover: [],
    });
    const s = makeStore();
    s.committed.invoice.push({
      id: "old",
      tenantId: TENANT,
      customerId: "c-1",
      legacyDocumentId: "QUICKBOOKS:untyped+:2",
      total: 4,
      status: "SENT",
    });
    const r = await postOpeningChunk(s.deps(), { tenantId: TENANT, plan });
    expect(r.invoicesPosted).toBe(1);
    expect(s.committed.invoice.map((i) => i.legacyDocumentId)).toEqual([
      "QUICKBOOKS:untyped+:2",
      "QUICKBOOKS:untyped+:1",
    ]);
  });
});
