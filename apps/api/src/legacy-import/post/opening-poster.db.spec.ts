/**
 * IF-3c PR 24a, real Postgres: the poster's rows are accepted by the real Invoice, InvoiceItem and AdvancePayment tables
 * (with the advance's own audit row and the run-level row), a replay posts nothing, a marker race is "raced" while an
 * invoice-number collision is an error (the REAL P2002 meta of the pg adapter), a big customer posts in chunks, a failed
 * chunk leaves no row, and the opening invoice is outside the credit exposure. Throwaway `qa-if3c-pr24-<run>` business
 * approved by `assertTestTenant`. DB lane.
 */
import { randomUUID } from "crypto";
import { Pool } from "pg";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
import type { OpeningPlanRow } from "./opening-post-plan";
import { isMarkerRace, postOpeningChunk, type OpeningPosterDeps } from "./opening-poster";
import { loadCreditExposure } from "../../invoices/credit-exposure";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

describeDb("opening poster (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const run = randomUUID().slice(0, 8);
  let tenantId: string;
  let customerId: string;
  let n = 0;
  let staged: OpeningPlanRow[] = [];
  let numberFor: () => string = () => `OB-${run}-${++n}`;
  /** The acknowledgements the batch itself carries (what a loader supplies when the caller passes none). */
  let loaderAcks: string[] | undefined;
  const deps = (): OpeningPosterDeps => ({
    prisma: {
      tenantTransaction: (fn: any, opts: any) => prisma.$transaction((tx) => fn(tx), opts),
      forTenant: () => prisma,
      getTenantId: () => tenantId,
    } as any,
    // The live read: the staged rows of this spec and whatever markers the database holds right now.
    loadPlanInput: async (tx) => {
      const where = { tenantId, legacyDocumentId: { not: null } };
      const [inv, adv] = await Promise.all([
        tx.invoice.findMany({ where, select: { legacyDocumentId: true, status: true } }),
        tx.advancePayment.findMany({ where, select: { legacyDocumentId: true } }),
      ]);
      const posted = new Map<string, "POSTED" | "REVERSED">();
      for (const r of inv)
        posted.set(r.legacyDocumentId, r.status === "VOID" ? "REVERSED" : "POSTED");
      for (const r of adv) posted.set(r.legacyDocumentId, "POSTED");
      return {
        batchOpen: true,
        input: {
          batchId: "b-1",
          cutoverDate: "2026-11-30",
          today: "2026-12-07",
          rows: staged,
          sourceAmounts: staged.map((r) => ({
            customer: r.sourceCustomerKey,
            balance: r.kind === "CREDIT_MEMO" ? -r.balance : r.balance,
          })),
          removedCustomerIds: [],
          posted,
          errorItemCustomerKeys: [],
          moneySinceCutover: [],
          acknowledgedCustomerIds: loaderAcks,
        },
      };
    },
    reserveInvoiceNumber: async () => numberFor(),
    timeZone: null,
    now: () => new Date("2026-12-07T12:00:00Z"),
  });
  const row = (key: string, over: Partial<OpeningPlanRow> = {}): OpeningPlanRow => ({
    source: "QUICKBOOKS",
    sourceKey: `${run}:${key}`,
    sourceTxnSpace: null,
    sourceTxnId: null,
    sourceNumber: `Q-${key}`,
    kind: "INVOICE",
    balance: 123.45,
    docDate: "2026-10-01",
    dueDate: "2026-11-01",
    sourceCustomerKey: "Acme Foods",
    customerId,
    ...over,
  });
  const input = (over: Record<string, unknown> = {}) => ({
    tenantId,
    batchId: "b-1",
    actor: { userId: actorId, impersonatedBy: null, via: "IMPORT" as const },
    ...over,
  });
  let actorId: string;
  const confirmedRef = (entityId: string) => ({
    tenantId,
    entityType: "CUSTOMER" as const,
    entityId,
    externalSource: "quickbooks",
    externalId: "Acme Foods",
    confirmedAt: new Date(),
  });

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    const slug = assertTestTenant(`qa-if3c-pr24-${run}`, "opening-poster.db.spec.ts");
    const t = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantId = t.id;
    const u = await prisma.user.create({
      data: { email: `u-${run}@example.invalid`, username: `u-${run}`, role: "CUSTOMER", tenantId },
    });
    actorId = u.id;
    const c = await prisma.customer.create({
      data: { userId: u.id, businessName: "Acme Foods", contactName: "Acme", tenantId },
    });
    customerId = c.id;
    await prisma.importExternalRef.create({ data: confirmedRef(c.id) });
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.advancePayment.deleteMany({ where: { tenantId } });
    await prisma.importExternalRef.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
    await pool.end();
  });

  it("an unconfirmed or stale binding posts nothing (R-2485): the customer is held NO_CUSTOMER", async () => {
    staged = [row("bind-1")];
    const where = { tenantId, entityType: "CUSTOMER" as const, externalId: "Acme Foods" };
    // unconfirmed
    await prisma.importExternalRef.updateMany({ where, data: { confirmedAt: null } });
    let r = await postOpeningChunk(deps(), input());
    expect(r).toMatchObject({ customersPosted: 0, invoicesPosted: 0 });
    // confirmed, but the file's customer was re-bound to somebody else since (stale row)
    const otherUser = await prisma.user.create({
      data: { email: `o-${run}@example.invalid`, username: `o-${run}`, role: "CUSTOMER", tenantId },
    });
    const other = await prisma.customer.create({
      data: { userId: otherUser.id, businessName: "Other Co", contactName: "O", tenantId },
    });
    await prisma.importExternalRef.updateMany({
      where,
      data: { confirmedAt: new Date(), entityId: other.id },
    });
    r = await postOpeningChunk(deps(), input());
    expect(r).toMatchObject({ customersPosted: 0, invoicesPosted: 0 });
    // the customer is deleted
    await prisma.importExternalRef.updateMany({ where, data: { entityId: customerId } });
    await prisma.customer.update({ where: { id: customerId }, data: { deletedAt: new Date() } });
    r = await postOpeningChunk(deps(), input());
    expect(r).toMatchObject({ customersPosted: 0, invoicesPosted: 0 });
    expect(await prisma.invoice.count({ where: { tenantId } })).toBe(0);
    // restored and confirmed again: it posts (and the later cases start from a clean business)
    await prisma.customer.update({ where: { id: customerId }, data: { deletedAt: null } });
    await prisma.customer.delete({ where: { id: other.id } });
    await prisma.user.delete({ where: { id: otherUser.id } });
  });

  it("an invoice-number collision is an error for the customer (real P2002 meta), leaves no row and no audit row", async () => {
    await prisma.invoice.create({
      data: { tenantId, customerId, invoiceNumber: `TAKEN-${run}`, subtotal: 1, total: 1 },
    });
    numberFor = () => `TAKEN-${run}`;
    staged = [row("inv-1")];
    const r = await postOpeningChunk(deps(), input());
    expect(r.customersRaced).toBe(0);
    expect(r.failures).toEqual([expect.objectContaining({ customerId, code: "UNIQUE_CONFLICT" })]);
    expect(
      await prisma.invoice.count({ where: { tenantId, legacyDocumentId: { not: null } } }),
    ).toBe(0);
    expect(await prisma.auditLog.count({ where: { tenantId } })).toBe(0);
    await prisma.invoice.deleteMany({ where: { tenantId } });
    numberFor = () => `OB-${run}-${++n}`;
  });

  it("a marker collision is read as the marker race from the real driver error", async () => {
    await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        invoiceNumber: `RACED-${run}`,
        subtotal: 1,
        total: 1,
        legacyDocumentId: `QUICKBOOKS:${run}:dup`,
      },
    });
    const err = await prisma.invoice
      .create({
        data: {
          tenantId,
          customerId,
          invoiceNumber: `RACED2-${run}`,
          subtotal: 1,
          total: 1,
          legacyDocumentId: `QUICKBOOKS:${run}:dup`,
        },
      })
      .catch((e) => e);
    expect(isMarkerRace(err)).toBe(true);
    const numberErr = await prisma.invoice
      .create({
        data: { tenantId, customerId, invoiceNumber: `RACED-${run}`, subtotal: 1, total: 1 },
      })
      .catch((e) => e);
    expect(numberErr.code).toBe("P2002");
    expect(isMarkerRace(numberErr)).toBe(false);
    await prisma.invoice.deleteMany({ where: { tenantId } });
  });

  it("posts the invoice and the credit with the actor and one run row, then a replay posts nothing", async () => {
    staged = [
      row("inv-1"),
      row("cm-1", { kind: "CREDIT_MEMO", balance: 20, sourceNumber: "CM-1" }),
    ];
    const first = await postOpeningChunk(deps(), input({ acknowledgedCustomerIds: [customerId] }));
    expect(first).toMatchObject({ invoicesPosted: 1, creditsPosted: 1, failures: [] });
    const inv = await prisma.invoice.findFirstOrThrow({
      where: { tenantId },
      include: { items: true },
    });
    expect(inv).toMatchObject({
      status: "OVERDUE",
      orderId: null,
      referenceNumber: "Q-inv-1",
      lineGrouping: null,
      legacyDocumentId: `QUICKBOOKS:${run}:inv-1`,
    });
    expect(Number(inv.total)).toBe(123.45);
    expect(Number(inv.taxAmount)).toBe(0);
    expect(inv.items).toHaveLength(1);
    expect(inv.items[0]).toMatchObject({
      description: "Balance brought forward: Q-inv-1",
      position: 0,
      productId: null,
      trackedCategoryId: null,
    });
    const adv = await prisma.advancePayment.findFirstOrThrow({ where: { tenantId } });
    expect(Number(adv.balance)).toBe(20);
    expect(adv.reference).toBeNull();
    expect(adv.notes).toContain("CM-1");
    const rows = await prisma.auditLog.findMany({
      where: { tenantId },
      orderBy: { createdAt: "asc" },
    });
    expect(rows.map((r) => r.action).sort()).toEqual([
      "customer-credit.created",
      "import.opening-posted",
    ]);
    for (const r of rows) expect(r.userId).toBe(actorId);
    const run1 = rows.find((r) => r.action === "import.opening-posted")!;
    expect(run1.entityId).toBe(tenantId);
    expect((run1.meta as any).after.acknowledgedCustomerIds).toEqual([customerId]);

    const again = await postOpeningChunk(deps(), input());
    expect(again).toMatchObject({ invoicesPosted: 0, creditsPosted: 0, itemsSkipped: 2 });
    expect(await prisma.invoice.count({ where: { tenantId } })).toBe(1);
    expect(await prisma.advancePayment.count({ where: { tenantId } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { tenantId } })).toBe(2);
  });

  it("the opening invoice is outside the credit exposure, an ordinary invoice of the same size is not", async () => {
    expect((await loadCreditExposure(prisma as any, customerId)).counted).toBe(0);
    await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        invoiceNumber: `ORD-${run}`,
        status: "SENT",
        subtotal: 50,
        total: 50,
      },
    });
    expect((await loadCreditExposure(prisma as any, customerId)).counted).toBe(50);
  });

  it("a customer of 60 items posts in ONE transaction and a rerun posts nothing", async () => {
    // the first batch's two rows stay staged: the plan names every marker the business holds (one batch only)
    staged = [...staged, ...Array.from({ length: 60 }, (_, i) => row(`big-${i}`, { balance: 1 }))];
    const r = await postOpeningChunk(deps(), input());
    expect(r).toMatchObject({ customersPosted: 1, invoicesPosted: 60, failures: [] });
    expect(
      await prisma.invoice.count({
        where: { tenantId, legacyDocumentId: { startsWith: `QUICKBOOKS:${run}:big-` } },
      }),
    ).toBe(60);
    const again = await postOpeningChunk(deps(), input());
    expect(again).toMatchObject({ customersPosted: 0, invoicesPosted: 0 });
  });

  it("the unique index refuses a second invoice with the same marker", async () => {
    await expect(
      prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          invoiceNumber: `dup-${run}`,
          subtotal: 1,
          total: 1,
          legacyDocumentId: `QUICKBOOKS:${run}:inv-1`,
        },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });
  describe("run-level audit row and whole-customer transactions", () => {
    let betaId: string;
    const wipe = async () => {
      await prisma.auditLog.deleteMany({ where: { tenantId } });
      await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } });
      await prisma.invoice.deleteMany({ where: { tenantId } });
      await prisma.advancePayment.deleteMany({ where: { tenantId } });
      await prisma.importExternalRef.deleteMany({
        where: { tenantId, externalSource: "opening-post" },
      });
    };
    beforeAll(async () => {
      const u = await prisma.user.create({
        data: {
          email: `b-${run}@example.invalid`,
          username: `b-${run}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      const c = await prisma.customer.create({
        data: { userId: u.id, businessName: "Beta Co", contactName: "Beta", tenantId },
      });
      betaId = c.id;
      await prisma.importExternalRef.create({
        data: { ...confirmedRef(c.id), externalId: "Beta Co" },
      });
    });

    it("R-2533 B1: each customer's own transaction writes its audit row: callId, actor, acks, documents; a replay writes none", async () => {
      await wipe();
      staged = [row("pc-a"), row("pc-b", { sourceCustomerKey: "Beta Co", customerId: betaId })];
      const support = { userId: actorId, impersonatedBy: "support-1", via: "IMPORT" as const };
      const first = await postOpeningChunk(
        deps(),
        input({ acknowledgedCustomerIds: [betaId], actor: support }),
      );
      expect(first).toMatchObject({ customersPosted: 2, invoicesPosted: 2 });
      const rows = await prisma.auditLog.findMany({
        where: { tenantId, action: "import.opening-posted" },
      });
      expect(rows).toHaveLength(2);
      const after = rows.map((r) => (r.meta as any).after);
      expect(new Set(after.map((a) => a.callId)).size).toBe(1); // one call, one callId
      expect(after.map((a) => a.customerId).sort()).toEqual([betaId, customerId].sort());
      const beta = after.find((a) => a.customerId === betaId);
      expect(beta).toMatchObject({ acknowledgedCustomerIds: [betaId], invoicesPosted: 1 });
      expect(beta.documents).toEqual([
        expect.objectContaining({ sourceNumber: "Q-pc-b", amountCents: 12345 }),
      ]);
      expect(rows.every((r) => r.impersonatedBy === "support-1")).toBe(true);
      const again = await postOpeningChunk(deps(), input({ runState: first.runState }));
      expect(again.invoicesPosted).toBe(0);
      expect(
        await prisma.auditLog.count({ where: { tenantId, action: "import.opening-posted" } }),
      ).toBe(2);
    });

    it("R-2533 B1: a failing audit insert rolls the customer's posting back: no invoice, reported FAILED", async () => {
      await wipe();
      staged = [row("af-a")];
      const d = deps();
      const real = d.prisma.tenantTransaction.bind(d.prisma);
      (d.prisma as any).tenantTransaction = (fn: any, opts: any) =>
        real(
          (tx: any) =>
            fn(
              new Proxy(tx, {
                get: (t, k) =>
                  k === "auditLog"
                    ? new Proxy(t.auditLog, {
                        get: (a, m) =>
                          m === "create"
                            ? async () => {
                                throw new Error("audit insert failed");
                              }
                            : a[m],
                      })
                    : t[k],
              }),
            ),
          opts,
        );
      const support = { userId: actorId, impersonatedBy: "support-1", via: "IMPORT" as const };
      const r = await postOpeningChunk(
        d,
        input({ actor: support, acknowledgedCustomerIds: [customerId] }),
      );
      expect(r.invoicesPosted).toBe(0);
      expect(r.failures).toEqual([expect.objectContaining({ customerId, code: "ERROR" })]);
      expect(r.notPosted).toContainEqual(expect.objectContaining({ customerId, code: "FAILED" }));
      expect(await prisma.invoice.count({ where: { tenantId } })).toBe(0);
      expect(
        await prisma.importExternalRef.count({
          where: { tenantId, externalSource: "opening-post" },
        }),
      ).toBe(0);
    });

    it("R-2517 P2: a customer that times out on two consecutive calls is set aside with reason TIMEOUT, the next customer posts", async () => {
      await wipe();
      staged = [row("to-a"), row("to-b", { sourceCustomerKey: "Beta Co", customerId: betaId })];
      const slowFirst = () => {
        const d = deps();
        const reserve = d.reserveInvoiceNumber;
        let first = true;
        d.reserveInvoiceNumber = async (tx: any) => {
          if (first) {
            first = false;
            await new Promise((r) => setTimeout(r, 5600)); // past the 5 s budget of the first customer
          }
          return reserve(tx);
        };
        return d;
      };
      const one = await postOpeningChunk(slowFirst(), input());
      expect(one).toMatchObject({ status: "TIMEOUT", invoicesPosted: 0 });
      const two = await postOpeningChunk(slowFirst(), input({ runState: one.runState }));
      expect(two.status).not.toBe("TIMEOUT");
      expect(two.invoicesPosted).toBe(1);
      expect(two.runState.failedCustomerIds).toHaveLength(1);
      expect(Object.values(two.runState.failedReasons ?? {})).toEqual(["TIMEOUT"]);
      expect(
        await prisma.invoice.count({ where: { tenantId, legacyDocumentId: { not: null } } }),
      ).toBe(1);
    }, 40000);

    it("M2: a customer of 30 items is one transaction: a failure on the 28th rolls all 30 back, the rerun posts all 30", async () => {
      await wipe();
      staged = Array.from({ length: 30 }, (_, i) => row(`whole-${i}`, { balance: 1 }));
      let calls = 0;
      numberFor = () => {
        if (++calls === 28) throw new Error("boom on the 28th number");
        return `OB-${run}-w${calls}`;
      };
      const failed = await postOpeningChunk(deps(), input());
      expect(failed.failures).toEqual([expect.objectContaining({ customerId, code: "ERROR" })]);
      expect(
        await prisma.invoice.count({ where: { tenantId, legacyDocumentId: { not: null } } }),
      ).toBe(0);
      numberFor = () => `OB-${run}-${++n}`;
      const ok = await postOpeningChunk(deps(), input());
      expect(ok).toMatchObject({ customersPosted: 1, invoicesPosted: 30, failures: [] });
    });
    it("B3: a posted item stays posted after its invoice or credit is deleted: nothing is posted twice", async () => {
      await wipe();
      staged = [
        row("del-1"),
        row("del-2", { kind: "CREDIT_MEMO", balance: 5, sourceNumber: "CM-D" }),
      ];
      const first = await postOpeningChunk(deps(), input());
      expect(first).toMatchObject({ invoicesPosted: 1, creditsPosted: 1 });
      // the posts left their own durable record: one ImportExternalRef per marker, INVOICE and PAYMENT
      const refs = await prisma.importExternalRef.findMany({
        where: { tenantId, externalSource: "opening-post" },
        orderBy: { externalId: "asc" },
      });
      expect(refs.map((r) => [r.entityType, r.externalId])).toEqual([
        ["INVOICE", `QUICKBOOKS:${run}:del-1`],
        ["PAYMENT", `QUICKBOOKS:${run}:del-2`],
      ]);
      // the owner deletes both rows
      await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } });
      await prisma.invoice.deleteMany({ where: { tenantId } });
      await prisma.advancePayment.deleteMany({ where: { tenantId } });
      const again = await postOpeningChunk(deps(), input({ runState: { failedCustomerIds: [] } }));
      expect(again).toMatchObject({ invoicesPosted: 0, creditsPosted: 0, itemsSkipped: 2 });
      expect(await prisma.invoice.count({ where: { tenantId } })).toBe(0);
      expect(await prisma.advancePayment.count({ where: { tenantId } })).toBe(0);
    });

    it("B3: a second ref write for the same marker is refused by the unique index: the customer rolls back whole", async () => {
      await wipe();
      staged = [row("race-1"), row("race-2"), row("race-3")];
      let calls = 0;
      numberFor = () => `OB-${run}-r${++calls}`;
      const d = deps();
      const reserve = d.reserveInvoiceNumber;
      d.reserveInvoiceNumber = async (tx: any) => {
        // another run commits the ref of the 3rd item after this transaction read the plan
        if (calls === 2)
          await prisma.importExternalRef.create({
            data: {
              tenantId,
              entityType: "INVOICE",
              entityId: "other-run",
              externalSource: "opening-post",
              externalId: `QUICKBOOKS:${run}:race-3`,
            },
          });
        return reserve(tx);
      };
      const r = await postOpeningChunk(d, input());
      expect(r.failures).toEqual([
        expect.objectContaining({ customerId, code: "UNIQUE_CONFLICT" }),
      ]);
      expect(await prisma.invoice.count({ where: { tenantId } })).toBe(0);
      expect(
        await prisma.importExternalRef.count({
          where: { tenantId, externalSource: "opening-post", entityId: { not: "other-run" } },
        }),
      ).toBe(0);
      numberFor = () => `OB-${run}-${++n}`;
      await wipe();
    });
  });
});
