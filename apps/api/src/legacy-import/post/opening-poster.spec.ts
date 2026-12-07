import { assertRefsInTenant } from "../../common/assert-refs-in-tenant";
import { createAdvanceInTx } from "../../customers/advance-balance-write";
import { writeAuditEvent } from "../../audit/audit-event";
import * as marker from "./opening-marker";
import type { OpeningPlanInput, OpeningPlanRow } from "./opening-post-plan";
import {
  OPENING_POST_CHUNK_ITEMS,
  OPENING_POST_TX_OPTIONS,
  isMarkerRace,
  postOpeningChunk,
  reconcileWrittenInTx,
  type OpeningPosterDeps,
} from "./opening-poster";

/**
 * IF-3c PR 24a: the opening poster against an in-memory store that enforces what Postgres does (the unique marker per
 * business, a rollback on a throw) and a LIVE loader that reads the store, so a plan is always derived inside the
 * transaction. The advance create door, the audit writer and the tenant proof are the real modules' contracts, stubbed.
 */
jest.mock("../../customers/advance-balance-write", () => ({
  ...jest.requireActual("../../customers/advance-balance-write"),
  createAdvanceInTx: jest.fn(async (tx: any, data: any) => tx.advancePayment.create({ data })),
}));
jest.mock("../../audit/audit-event", () => ({ writeAuditEvent: jest.fn(async () => undefined) }));
jest.mock("../../common/assert-refs-in-tenant", () => ({
  assertRefsInTenant: jest.fn(async () => undefined),
}));
jest.mock("../../common/db-locks", () => ({
  ...jest.requireActual("../../common/db-locks"),
  advisoryXactLock: jest.fn(async () => undefined),
}));

type Row = Record<string, any>;
const TENANT = "t-1";
const BATCH = "b-1";

function makeStore() {
  const committed = { invoice: [] as Row[], advancePayment: [] as Row[], reserved: 0 };
  /** The staged side: what the file said. The test edits it between calls, like a user would. */
  const staged = {
    rows: [] as OpeningPlanRow[],
    removed: [] as string[],
    batchOpen: true,
    moneySince: [] as OpeningPlanInput["moneySinceCutover"][number][],
    loads: 0,
    /** null = every row is bound by a confirmed ref to its own customer, live; a test replaces either list. */
    refs: null as Row[] | null,
    customers: null as Row[] | null,
  };
  const failOn = new Map<string, any>(); // marker -> error thrown at its create
  const txOptions: unknown[] = [];
  const matches = (r: Row, where: Row) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === "object" && "in" in v) return v.in.includes(r[k]);
      if (v && typeof v === "object" && "not" in v)
        return r[k] !== v.not && !(v.not === null && r[k] == null);
      return r[k] === v;
    });
  type Draft = typeof committed;
  const table = (draft: Draft, name: "invoice" | "advancePayment") => ({
    findMany: async ({ where }: { where: Row }) => draft[name].filter((r) => matches(r, where)),
    findFirst: async ({ where }: { where: Row }) =>
      draft[name].find((r) => matches(r, where)) ?? null,
    count: async ({ where }: { where: Row }) => draft[name].filter((r) => matches(r, where)).length,
    create: async ({ data }: { data: Row }) => {
      const err = failOn.get(data.legacyDocumentId);
      if (err) throw err;
      const dup = draft[name].some(
        (r) => r.tenantId === data.tenantId && r.legacyDocumentId === data.legacyDocumentId,
      );
      if (dup)
        throw Object.assign(new Error("unique"), {
          code: "P2002",
          meta: { target: ["tenantId", "legacyDocumentId"] },
        });
      const row = { id: `${name}-${draft[name].length + 1}`, ...data };
      draft[name].push(row);
      return row;
    },
  });
  const prisma = {
    async tenantTransaction<T>(fn: (tx: any) => Promise<T>, opts?: unknown): Promise<T> {
      txOptions.push(opts);
      // Calls run one at a time, so one draft at a time is enough; a throw drops the draft (numbers included).
      const draft: Draft = {
        invoice: committed.invoice.map((r) => ({ ...r })),
        advancePayment: committed.advancePayment.map((r) => ({ ...r })),
        reserved: committed.reserved,
      };
      const out = await fn({
        invoice: table(draft, "invoice"),
        advancePayment: table(draft, "advancePayment"),
        importExternalRef: {
          findMany: async ({ where }: { where: Row }) =>
            (
              staged.refs ??
              staged.rows
                .filter((r) => r.customerId)
                .map((r) => ({
                  tenantId: TENANT,
                  entityType: "CUSTOMER",
                  externalSource: r.source.toLowerCase(),
                  externalId: r.sourceCustomerKey,
                  entityId: r.customerId,
                  confirmedAt: new Date(),
                }))
            ).filter((r) => matches(r, where)),
        },
        customer: {
          findMany: async ({ where }: { where: Row }) =>
            (
              staged.customers ??
              [...new Set(staged.rows.map((r) => r.customerId).filter(Boolean))].map((id) => ({
                id,
                tenantId: TENANT,
                businessName: staged.rows.find((r) => r.customerId === id)!.sourceCustomerKey,
                isWalkIn: false,
                deletedAt: null,
              }))
            ).filter((r) => matches(r, where)),
        },
        __draft: draft,
      });
      committed.invoice = draft.invoice;
      committed.advancePayment = draft.advancePayment;
      committed.reserved = draft.reserved;
      return out;
    },
  } as any;
  const loadPlanInput: OpeningPosterDeps["loadPlanInput"] = async (tx) => {
    staged.loads += 1;
    const posted = new Map<string, "POSTED" | "REVERSED">();
    for (const r of [...tx.__draft.invoice, ...tx.__draft.advancePayment])
      posted.set(r.legacyDocumentId, r.status === "VOID" ? "REVERSED" : "POSTED");
    return {
      batchOpen: staged.batchOpen,
      input: {
        batchId: BATCH,
        cutoverDate: "2026-11-30",
        today: "2026-12-07",
        rows: staged.rows,
        sourceAmounts: staged.rows.map((r) => ({
          customer: r.sourceCustomerKey,
          balance: r.kind === "CREDIT_MEMO" ? -r.balance : r.balance,
        })),
        removedCustomerIds: staged.removed,
        posted,
        errorItemCustomerKeys: [],
        moneySinceCutover: staged.moneySince,
      },
    };
  };
  const deps = (over: Partial<OpeningPosterDeps> = {}): OpeningPosterDeps => ({
    prisma,
    loadPlanInput,
    reserveInvoiceNumber: async (tx: any) => `INV-${1000 + ++tx.__draft.reserved}`,
    timeZone: null,
    now: () => new Date("2026-12-07T12:00:00Z"),
    ...over,
  });
  return { committed, staged, deps, prisma, failOn, txOptions };
}

let n = 0;
const row = (customerId: string, over: Partial<OpeningPlanRow> = {}): OpeningPlanRow => {
  n += 1;
  return {
    source: "QUICKBOOKS",
    sourceKey: `k${n}`,
    sourceTxnSpace: null,
    sourceTxnId: null,
    sourceNumber: `Q-${n}`,
    kind: "INVOICE",
    balance: 123.45,
    docDate: "2026-10-01",
    dueDate: "2026-11-01",
    sourceCustomerKey: `cust ${customerId}`,
    customerId,
    ...over,
  };
};
const run = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT,
  batchId: BATCH,
  actorId: "u-1",
  ...over,
});
const markersOf = (rows: Row[]) => rows.map((r) => r.legacyDocumentId);

beforeEach(() => {
  n = 0;
  jest.clearAllMocks();
});

describe("postOpeningChunk", () => {
  it("posts invoices and credits: reference on the invoice, source number in the credit's notes, no grouping, cents exact", async () => {
    const s = makeStore();
    s.staged.rows = [
      row("c-1", { balance: 0.1 }),
      row("c-1", { balance: 0.2, dueDate: "2027-01-15" }),
      row("c-1", { kind: "CREDIT_MEMO", balance: 0.05, sourceNumber: "CM-1" }),
    ];
    const r = await postOpeningChunk(s.deps(), run());
    expect(r).toMatchObject({
      customersPosted: 1,
      invoicesPosted: 2,
      creditsPosted: 1,
      failures: [],
    });
    const [a, b] = s.committed.invoice;
    expect(a).toMatchObject({
      invoiceNumber: "INV-1001",
      referenceNumber: "Q-1",
      lineGrouping: null,
      status: "OVERDUE",
      total: 0.1,
      subtotal: 0.1,
      taxAmount: 0,
      legacyDocumentId: "QUICKBOOKS:k1",
    });
    expect(a.items.create[0]).toMatchObject({
      description: "Balance brought forward: Q-1",
      subtotal: 0.1,
      position: 0,
    });
    expect(b).toMatchObject({ invoiceNumber: "INV-1002", status: "SENT", total: 0.2 });
    const credit = s.committed.advancePayment[0];
    expect(credit.notes).toContain("CM-1");
    expect(credit).not.toHaveProperty("reference");
    expect(credit.amount).toBe(0.05);
  });

  it("derives the plan live inside the transaction: a customer deleted after upload posts nothing (rule 5)", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1")];
    s.staged.removed = ["c-1"];
    const r = await postOpeningChunk(s.deps(), run());
    expect(r.customersPosted).toBe(0);
    expect(s.committed.invoice).toEqual([]);
    expect(s.staged.loads).toBeGreaterThan(0);
  });

  it("money received since the cutover that appears mid-run stops that customer, never posts it", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1"), row("c-2")];
    const deps = s.deps();
    const real = deps.loadPlanInput;
    let loads = 0;
    deps.loadPlanInput = async (tx, q) => {
      loads += 1;
      // load 1 plans the run; load 2 is c-1's own chunk transaction, after unapplied money landed.
      if (loads === 2)
        s.staged.moneySince = [{ customerId: "c-1", unappliedCents: 500, appliedCents: 0 }];
      return real(tx, q);
    };
    const r = await postOpeningChunk(deps, run());
    expect(markersOf(s.committed.invoice)).toEqual(["QUICKBOOKS:k2"]);
    expect(r.failures).toEqual([
      expect.objectContaining({ customerId: "c-1", code: "MONEY_SINCE_CUTOVER" }),
    ]);
  });

  it("refuses a batch that is not open, and a loaded batch that is not the one asked for", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1")];
    s.staged.batchOpen = false;
    await expect(postOpeningChunk(s.deps(), run())).rejects.toMatchObject({
      code: "BATCH_NOT_OPEN",
    });
    s.staged.batchOpen = true;
    await expect(postOpeningChunk(s.deps(), run({ batchId: "other" }))).rejects.toMatchObject({
      code: "BATCH_MISMATCH",
    });
    expect(s.committed.invoice).toEqual([]);
  });

  it("an edited posted invoice never blocks a later item of the same customer (the gate reads only what it wrote)", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1")];
    await postOpeningChunk(s.deps(), run());
    // Ruling 6: the amount of a posted, marked invoice is edited. Its current total is never re-read.
    s.committed.invoice[0].total = 999;
    s.staged.rows.push(row("c-1", { balance: 7 }));
    const r = await postOpeningChunk(s.deps(), run());
    expect(r).toMatchObject({ customersPosted: 1, invoicesPosted: 1, failures: [] });
    expect(s.committed.invoice).toHaveLength(2);
  });

  it("same call, same data: a 30-customer batch finishes in chunks of 25 and then posts nothing (no loop)", async () => {
    const s = makeStore();
    s.staged.rows = Array.from({ length: 30 }, (_, i) => row(`c-${i + 1}`));
    const first = await postOpeningChunk(s.deps(), run());
    expect(first).toMatchObject({ customersPosted: 25, customersRemaining: 5 });
    const second = await postOpeningChunk(s.deps(), run());
    expect(second).toMatchObject({ customersPosted: 5, customersRemaining: 0 });
    const third = await postOpeningChunk(s.deps(), run());
    expect(third).toMatchObject({ customersPosted: 0, invoicesPosted: 0, customersRemaining: 0 });
    expect(new Set(markersOf(s.committed.invoice)).size).toBe(30);
    expect(s.committed.invoice).toHaveLength(30);
  });

  it("a big customer posts in chunks of 25 items, each its own transaction with the explicit timeout", async () => {
    const s = makeStore();
    s.staged.rows = Array.from({ length: 60 }, () => row("c-1", { balance: 1 }));
    const r = await postOpeningChunk(s.deps(), run());
    expect(r).toMatchObject({ customersPosted: 1, invoicesPosted: 60, failures: [] });
    expect(s.committed.invoice.map((i) => i.invoiceNumber)).toEqual(
      Array.from({ length: 60 }, (_, i) => `INV-${1001 + i}`),
    );
    expect(OPENING_POST_CHUNK_ITEMS).toBe(25);
    expect(OPENING_POST_TX_OPTIONS).toEqual({ timeout: 5000, maxWait: 2000 });
    expect(s.txOptions).toHaveLength(1 + 3); // the plan read, then 25 + 25 + 10
    expect(s.txOptions.every((o) => o === OPENING_POST_TX_OPTIONS)).toBe(true);
  });

  it("a failing customer is recorded and skipped; the customers after it still post", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1"), row("c-2"), row("c-3")];
    s.failOn.set("QUICKBOOKS:k2", Object.assign(new Error("boom"), { code: "P2028" }));
    const r = await postOpeningChunk(s.deps(), run());
    expect(r.customersPosted).toBe(2);
    expect(r.failures).toEqual([
      expect.objectContaining({ customerId: "c-2", code: "TRANSACTION_TIMEOUT" }),
    ]);
    expect(markersOf(s.committed.invoice)).toEqual(["QUICKBOOKS:k1", "QUICKBOOKS:k3"]);
    // Resume with the failed one passed back: the run is done.
    const again = await postOpeningChunk(s.deps(), run({ skipCustomerIds: ["c-2"] }));
    expect(again).toMatchObject({ customersPosted: 0, customersRemaining: 0 });
  });

  it("a rolled-back chunk burns no invoice number (numbers are reserved inside the transaction)", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1"), row("c-1"), row("c-1")];
    s.failOn.set("QUICKBOOKS:k3", new Error("boom"));
    const r = await postOpeningChunk(s.deps(), run());
    expect(r.failures).toHaveLength(1);
    expect(s.committed.invoice).toEqual([]);
    expect(s.committed.reserved).toBe(0);
    s.failOn.clear();
    await postOpeningChunk(s.deps(), run());
    expect(s.committed.invoice.map((i) => i.invoiceNumber)).toEqual([
      "INV-1001",
      "INV-1002",
      "INV-1003",
    ]);
  });

  it("a reconcile mismatch rolls the chunk back, is recorded for that customer and the run goes on", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1"), row("c-2")];
    const real = s.prisma.tenantTransaction.bind(s.prisma);
    const deps = s.deps({
      prisma: {
        tenantTransaction: (fn: any, o: any) =>
          real(async (tx: any) => {
            // The row Postgres stores differs by one cent from the staged balance.
            const create = tx.invoice.create;
            tx.invoice.create = async (a: any) =>
              create({
                data: { ...a.data, total: a.data.customerId === "c-1" ? 123.46 : a.data.total },
              });
            return fn(tx);
          }, o),
      } as any,
    });
    const r = await postOpeningChunk(deps, run());
    expect(r.failures).toEqual([
      expect.objectContaining({ customerId: "c-1", code: "RECONCILE_FAILED" }),
    ]);
    expect(markersOf(s.committed.invoice)).toEqual(["QUICKBOOKS:k2"]);
  });

  it("a replay posts nothing and reserves no number", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1"), row("c-1", { kind: "CREDIT_MEMO", balance: 1 })];
    await postOpeningChunk(s.deps(), run());
    const reserved = s.committed.reserved;
    const again = await postOpeningChunk(s.deps(), run());
    expect(again).toMatchObject({ customersPosted: 0, invoicesPosted: 0, creditsPosted: 0 });
    expect(s.committed.reserved).toBe(reserved);
    expect(s.committed.invoice).toHaveLength(1);
    expect(s.committed.advancePayment).toHaveLength(1);
  });

  it("reads every marker form the plan carries: a row under the second form is neither posted again nor refused as another batch", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1", { sourceTxnSpace: "qbd", sourceTxnId: "77-1" })];
    const spy = jest
      .spyOn(marker, "markerCandidates")
      .mockImplementation((r) => [
        marker.openingMarker(r),
        `txn:${r.sourceTxnSpace}:${r.sourceTxnId}`,
      ]);
    try {
      s.committed.invoice.push({
        id: "old",
        tenantId: TENANT,
        customerId: "c-1",
        legacyDocumentId: "txn:qbd:77-1",
        total: 123.45,
      });
      const r = await postOpeningChunk(s.deps(), run());
      expect(r).toMatchObject({ customersPosted: 0, invoicesPosted: 0, failures: [] });
      expect(s.committed.invoice.map((i) => i.id)).toEqual(["old"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses when another batch's opening rows exist (one batch only)", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1")];
    s.committed.invoice.push({
      id: "x",
      tenantId: TENANT,
      legacyDocumentId: "QUICKBOOKS:other",
      customerId: "c-9",
      total: 1,
    });
    await expect(postOpeningChunk(s.deps(), run())).rejects.toMatchObject({
      code: "ONE_BATCH_ONLY",
    });
    expect(s.committed.invoice).toHaveLength(1);
  });

  describe("P2002 and the result counts", () => {
    it("a marker race (target names legacyDocumentId) is raced, never a failure; nothing of the chunk is written", async () => {
      const s = makeStore();
      s.staged.rows = [row("c-1")];
      s.failOn.set(
        "QUICKBOOKS:k1",
        Object.assign(new Error("unique"), {
          code: "P2002",
          meta: { target: ["tenantId", "legacyDocumentId"] },
        }),
      );
      const r = await postOpeningChunk(s.deps(), run());
      expect(r).toMatchObject({ customersPosted: 0, customersRaced: 1, failures: [] });
      expect(s.committed.invoice).toEqual([]);
    });

    it("an invoice-number collision is an error for that customer, never 'raced'", async () => {
      const s = makeStore();
      s.staged.rows = [row("c-1"), row("c-2")];
      s.failOn.set(
        "QUICKBOOKS:k1",
        Object.assign(new Error("unique"), {
          code: "P2002",
          meta: { target: ["tenantId", "invoiceNumber"] },
        }),
      );
      const r = await postOpeningChunk(s.deps(), run());
      expect(r.customersRaced).toBe(0);
      expect(r.failures).toEqual([
        expect.objectContaining({ customerId: "c-1", code: "UNIQUE_CONFLICT" }),
      ]);
      expect(r.customersPosted).toBe(1);
    });

    it("isMarkerRace reads the target in every shape Prisma gives (fields, index name, driver adapter)", () => {
      const e = (meta: unknown) => ({ code: "P2002", meta });
      expect(isMarkerRace(e({ target: ["tenantId", "legacyDocumentId"] }))).toBe(true);
      expect(isMarkerRace(e({ target: "Invoice_tenantId_legacyDocumentId_key" }))).toBe(true);
      expect(
        isMarkerRace(
          e({
            driverAdapterError: {
              cause: { constraint: { fields: ["tenantId", "legacyDocumentId"] } },
            },
          }),
        ),
      ).toBe(true);
      expect(isMarkerRace(e({ target: ["tenantId", "invoiceNumber"] }))).toBe(false);
      expect(isMarkerRace(e(undefined))).toBe(false);
      expect(isMarkerRace({ code: "P2028" })).toBe(false);
    });

    it("counts only what was written: items another run committed first add nothing to the counts", async () => {
      const s = makeStore();
      s.staged.rows = [row("c-1"), row("c-1")];
      const real = s.prisma.tenantTransaction.bind(s.prisma);
      let calls = 0;
      const deps = s.deps({
        prisma: {
          tenantTransaction: (fn: any, o: any) => {
            calls += 1;
            // call 1 is the plan; the other run commits both markers just before the customer's chunk (call 2).
            if (calls === 2)
              s.committed.invoice.push(
                {
                  id: "o1",
                  tenantId: TENANT,
                  customerId: "c-1",
                  legacyDocumentId: "QUICKBOOKS:k1",
                  total: 123.45,
                },
                {
                  id: "o2",
                  tenantId: TENANT,
                  customerId: "c-1",
                  legacyDocumentId: "QUICKBOOKS:k2",
                  total: 123.45,
                },
              );
            return real(fn, o);
          },
        } as any,
      });
      const r = await postOpeningChunk(deps, run());
      expect(r).toMatchObject({ customersPosted: 0, invoicesPosted: 0, creditsPosted: 0 });
      expect(s.committed.invoice.map((i) => i.id)).toEqual(["o1", "o2"]);
    });
  });

  describe("zero and negative amounts", () => {
    it("a 0.00 item is skipped with its reason in the result: no invoice, no number burned", async () => {
      const s = makeStore();
      s.staged.rows = [row("c-1", { balance: 0 }), row("c-1", { balance: 5 })];
      const r = await postOpeningChunk(s.deps(), run());
      expect(r).toMatchObject({ itemsSkippedZero: 1, invoicesPosted: 1, failures: [] });
      expect(s.committed.invoice).toHaveLength(1);
      expect(s.committed.reserved).toBe(1);
    });

    it("a customer with only a 0.00 item posts nothing and is not left 'remaining'", async () => {
      const s = makeStore();
      s.staged.rows = [row("c-1", { balance: 0 })];
      const r = await postOpeningChunk(s.deps(), run());
      expect(r).toMatchObject({ customersPosted: 0, customersRemaining: 0, itemsSkippedZero: 1 });
      expect(s.committed.invoice).toEqual([]);
    });

    it("a negative amount holds that customer (an issue in the plan); the run goes on", async () => {
      const s = makeStore();
      s.staged.rows = [row("c-1", { balance: -5 }), row("c-2")];
      const r = await postOpeningChunk(s.deps(), run());
      expect(r).toMatchObject({ customersPosted: 1, failures: [] });
      expect(markersOf(s.committed.invoice)).toEqual(["QUICKBOOKS:k2"]);
    });
  });

  describe("audit and actor", () => {
    it("writes ONE run-level import.opening-posted row for the whole run, with the acknowledged customers", async () => {
      const s = makeStore();
      s.staged.rows = [row("c-1"), row("c-2"), row("c-2")];
      await postOpeningChunk(s.deps(), run({ acknowledgedCustomerIds: ["c-2"] }));
      const calls = (writeAuditEvent as jest.Mock).mock.calls;
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toMatchObject({
        tenantId: TENANT,
        action: "import.opening-posted",
        entity: { type: "tenant", id: TENANT },
        actor: { userId: "u-1", via: "IMPORT" },
        after: { batchId: BATCH, acknowledgedCustomerIds: ["c-2"] },
      });
    });

    it("names the actor on every opening credit's audit row", async () => {
      const s = makeStore();
      s.staged.rows = [row("c-1", { kind: "CREDIT_MEMO", balance: 5 }), row("c-1")];
      await postOpeningChunk(s.deps(), run());
      const audit = (createAdvanceInTx as jest.Mock).mock.calls[0][2];
      expect(audit).toMatchObject({ via: "IMPORT", actor: { userId: "u-1", via: "IMPORT" } });
    });

    it("writes no run row when nothing was posted", async () => {
      const s = makeStore();
      s.staged.rows = [row("c-1")];
      s.staged.removed = ["c-1"];
      await postOpeningChunk(s.deps(), run());
      expect(writeAuditEvent).not.toHaveBeenCalled();
    });
  });

  describe("the customer binding holds NOW (R-2485)", () => {
    const ref = (key: string, entityId: string, over: Row = {}) => ({
      tenantId: TENANT,
      entityType: "CUSTOMER",
      externalSource: "quickbooks",
      externalId: key,
      entityId,
      confirmedAt: new Date(),
      ...over,
    });
    const cust = (id: string, over: Row = {}) => ({
      id,
      tenantId: TENANT,
      businessName: `cust ${id}`,
      isWalkIn: false,
      deletedAt: null,
      ...over,
    });
    const setup = () => {
      const s = makeStore();
      s.staged.rows = [row("c-1"), row("c-2")];
      return s;
    };

    it.each([
      [
        "an unconfirmed binding",
        () => [ref("cust c-1", "c-1", { confirmedAt: null }), ref("cust c-2", "c-2")],
      ],
      [
        "a binding that now points at another customer",
        () => [ref("cust c-1", "c-9"), ref("cust c-2", "c-2")],
      ],
      ["no binding at all (auto-bound by name before PR-4)", () => [ref("cust c-2", "c-2")]],
    ])(
      "%s: that customer is held NO_CUSTOMER and posts nothing, the other posts",
      async (_n, refs) => {
        const s = setup();
        s.staged.refs = refs();
        const r = await postOpeningChunk(s.deps(), run());
        expect(markersOf(s.committed.invoice)).toEqual(["QUICKBOOKS:k2"]);
        expect(r.customersPosted).toBe(1);
      },
    );

    it.each([
      ["deleted", cust("c-1", { deletedAt: new Date() })],
      ["the walk-in", cust("c-1", { isWalkIn: true })],
    ])("a customer that is %s posts nothing", async (_n, bad) => {
      const s = setup();
      s.staged.customers = [bad, cust("c-2")];
      await postOpeningChunk(s.deps(), run());
      expect(markersOf(s.committed.invoice)).toEqual(["QUICKBOOKS:k2"]);
    });

    it("an unbind that lands after the run started is recorded NO_CUSTOMER for that customer and skipped", async () => {
      const s = setup();
      const deps = s.deps();
      const real = deps.loadPlanInput;
      let loads = 0;
      deps.loadPlanInput = async (tx, q) => {
        loads += 1;
        if (loads === 2) s.staged.refs = [ref("cust c-2", "c-2")]; // c-1 unbound before its own chunk
        return real(tx, q);
      };
      const r = await postOpeningChunk(deps, run());
      expect(r.failures).toEqual([
        expect.objectContaining({ customerId: "c-1", code: "NO_CUSTOMER" }),
      ]);
      expect(markersOf(s.committed.invoice)).toEqual(["QUICKBOOKS:k2"]);
    });
  });

  it("proves the customer is a row of this business before writing; a refusal is recorded for that customer only", async () => {
    const s = makeStore();
    s.staged.rows = [row("c-1"), row("c-2")];
    (assertRefsInTenant as jest.Mock).mockImplementationOnce(async () => {
      throw new Error("Customer not found");
    });
    const r = await postOpeningChunk(s.deps(), run());
    expect(r.failures).toEqual([expect.objectContaining({ customerId: "c-1", code: "ERROR" })]);
    expect(markersOf(s.committed.invoice)).toEqual(["QUICKBOOKS:k2"]);
    expect((assertRefsInTenant as jest.Mock).mock.calls[0][1]).toEqual({ customerIds: ["c-1"] });
  });
});

describe("reconcileWrittenInTx", () => {
  const item = (m: string, kind: "INVOICE" | "CREDIT", amountCents: number) =>
    ({
      marker: m,
      markers: [m],
      kind,
      sourceNumber: m,
      docDate: "",
      dueDate: null,
      amountCents,
      state: "WILL_POST",
    }) as any;
  const tx = (invoices: Row[], advances: Row[]) => ({
    invoice: {
      findFirst: async ({ where }: Row) =>
        invoices.find((r) => r.legacyDocumentId === where.legacyDocumentId) ?? null,
    },
    advancePayment: {
      findFirst: async ({ where }: Row) =>
        advances.find((r) => r.legacyDocumentId === where.legacyDocumentId) ?? null,
    },
  });

  it("returns the written net in cents, summing in cents (0.1 + 0.2)", async () => {
    await expect(
      reconcileWrittenInTx(
        tx(
          [
            { legacyDocumentId: "a", total: 0.1 },
            { legacyDocumentId: "b", total: 0.2 },
          ],
          [{ legacyDocumentId: "c", amount: 0.05 }],
        ),
        TENANT,
        "c-1",
        [item("a", "INVOICE", 10), item("b", "INVOICE", 20), item("c", "CREDIT", 5)],
      ),
    ).resolves.toBe(25);
  });

  it("fails on a one-cent difference or a missing row", async () => {
    await expect(
      reconcileWrittenInTx(tx([{ legacyDocumentId: "a", total: 0.11 }], []), TENANT, "c-1", [
        item("a", "INVOICE", 10),
      ]),
    ).rejects.toMatchObject({ code: "RECONCILE_FAILED" });
    await expect(
      reconcileWrittenInTx(tx([], []), TENANT, "c-1", [item("a", "INVOICE", 10)]),
    ).rejects.toMatchObject({ code: "RECONCILE_FAILED" });
  });

  it("reads only this business's customer and only the markers it just wrote", async () => {
    const seen: Row[] = [];
    await reconcileWrittenInTx(
      {
        invoice: {
          findFirst: async (a: Row) => (seen.push(a.where), { legacyDocumentId: "a", total: 0.1 }),
        },
        advancePayment: { findFirst: async () => null },
      },
      TENANT,
      "c-1",
      [item("a", "INVOICE", 10)],
    );
    expect(seen[0]).toEqual({ tenantId: TENANT, customerId: "c-1", legacyDocumentId: "a" });
  });
});
