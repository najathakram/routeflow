/**
 * W-1491 PR-1: the payment review reader, one category per query, against real rows.
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). SAFETY: every tenant is a throwaway
 * `qa-w1491-<run>-<n>-<label>` slug approved by `assertTestTenant`; `afterAll` deletes exactly the tenants THIS run
 * created. Each test seeds its own tenant.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { randomUUID } from "crypto";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { readPaymentReview } from "./payment-review-reader";

const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs"); // eslint-disable-line @typescript-eslint/no-var-requires

const RUN = randomUUID().slice(0, 8);
const NOW = new Date("2026-12-08T15:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
let seq = 0;
const LIVE = [
  "UNAPPLIED",
  "POSSIBLE_DUPLICATE",
  "STALE_DRAFT",
  "UNCLEARED_CHEQUE",
  "DISPUTED",
] as const;

describeDb("payment review reader (W-1491 PR-1), real Postgres", () => {
  let prisma: PrismaService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
  });

  afterAll(async () => {
    await [...tenantIds]
      .reverse()
      .reduce(
        (prev, tenantId) =>
          prev.then(() =>
            cleanup(tenantId).catch((e) =>
              console.warn(`payment-review-reader.db.spec: cleanup of ${tenantId} failed: ${e}`),
            ),
          ),
        Promise.resolve(),
      );
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    await prisma.invoicePayment.deleteMany({ where: { tenantId } });
    await prisma.advancePayment.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedTenant(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w1491-${RUN}-${seq}-${label}`,
      "payment-review-reader.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `W1491 ${slug}` } });
    tenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `Acme ${label}`,
        contactName: label,
        tenantId: tenant.id,
      },
    });
    return { tenantId: tenant.id, customerId: customer.id };
  }

  async function seedCustomer(s: { tenantId: string }, label: string) {
    const user = await prisma.user.create({
      data: {
        email: `${label}-${RUN}-${++seq}@example.invalid`,
        username: `${label}-${RUN}-${seq}`,
        role: "CUSTOMER",
        tenantId: s.tenantId,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `Acme ${label}`,
        contactName: label,
        tenantId: s.tenantId,
      },
    });
    return customer.id;
  }

  async function seedInvoice(
    s: { tenantId: string; customerId: string },
    key: string,
    total: number,
  ) {
    const inv = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceNumber: `INV-W1491-${RUN}-${key}`,
        status: "SENT",
        subtotal: total,
        total,
        dueDate: daysAgo(3),
      },
    });
    return inv.id;
  }

  async function pay(
    s: { tenantId: string },
    invoiceId: string,
    extra: Record<string, unknown> & { amount: number },
  ) {
    return prisma.invoicePayment.create({
      data: { tenantId: s.tenantId, invoiceId, method: "CASH", status: "PAID", ...extra } as never,
    });
  }

  const read = (tenantId: string, category: Parameters<typeof readPaymentReview>[2]) =>
    readPaymentReview({ db: prisma, tenantContext: null }, tenantId, category, { now: NOW });

  it("UNAPPLIED lists an advance that still has a balance, not a spent one", async () => {
    const s = await seedTenant("unapplied");
    await seedInvoice(s, "owes", 500); // D3: an advance is listed only while its customer owes
    const open = await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        amount: 100,
        balance: 60,
        method: "CASH",
      },
    });
    await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        amount: 50,
        balance: 0,
        method: "CASH",
      },
    });
    const page = await read(s.tenantId, "UNAPPLIED");
    expect(page.rows.map((r) => r.id)).toEqual([open.id]);
    expect(page.rows[0]).toMatchObject({ kind: "ADVANCE", amount: 60, customerId: s.customerId });
  });

  it("UNAPPLIED lists credit only for a customer who owes; names, customerOwes and the From an import filter (D2, D3)", async () => {
    const s = await seedTenant("owes");
    const quiet = await seedCustomer(s, "quiet");
    const mk = (customerId: string, extra: Record<string, unknown> = {}) =>
      prisma.advancePayment.create({
        data: {
          tenantId: s.tenantId,
          customerId,
          amount: 70,
          balance: 70,
          method: "CASH",
          ...extra,
        },
      });
    const owing = await mk(s.customerId, { legacyDocumentId: `opening-${RUN}` });
    await mk(quiet);
    await seedInvoice(s, "o1", 120);
    const page = await read(s.tenantId, "UNAPPLIED");
    expect(page.rows.map((r) => r.id)).toEqual([owing.id]);
    expect(page.rows[0]).toMatchObject({ customerName: "Acme owes", customerOwes: 120 });
    const imp = await readPaymentReview(
      { db: prisma, tenantContext: null },
      s.tenantId,
      "UNAPPLIED",
      {
        now: NOW,
        imported: true,
      },
    );
    expect(imp.rows.map((r) => r.id)).toEqual([owing.id]);
    const other = await readPaymentReview(
      { db: prisma, tenantContext: null },
      s.tenantId,
      "UNAPPLIED",
      {
        now: NOW,
        customerId: quiet,
      },
    );
    expect(other.rows).toEqual([]);
  });

  it("From an import on payments: recordedVia IMPORT or an imported invoice; a typed payment stays out, in DISPUTED and POSSIBLE_DUPLICATE", async () => {
    const s = await seedTenant("imp-pay");
    const typed = await seedInvoice(s, "typed", 300);
    const legacy = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceNumber: `INV-W1491-${RUN}-legacy`,
        status: "SENT",
        subtotal: 300,
        total: 300,
        legacyDocumentId: `legacy-${RUN}`,
      },
    });
    const flag = { disputedAt: daysAgo(2) };
    await pay(s, typed, { amount: 10, ...flag });
    const viaImport = await pay(s, typed, { amount: 11, recordedVia: "IMPORT", ...flag });
    const onLegacy = await pay(s, legacy.id, { amount: 12, ...flag });
    const opts = { now: NOW, imported: true };
    const deps = { db: prisma, tenantContext: null };
    const page = await readPaymentReview(deps, s.tenantId, "DISPUTED", opts);
    expect(page.rows.map((r) => r.id).sort()).toEqual([viaImport.id, onLegacy.id].sort());
    // a typed payment repeats an imported one: the pair is judged, only the imported event is shown
    await pay(s, typed, { amount: 40, reference: "R-1" });
    const twin = await pay(s, legacy.id, { amount: 40, reference: "r1" });
    const dup = await readPaymentReview(deps, s.tenantId, "POSSIBLE_DUPLICATE", opts);
    expect(dup.rows.map((r) => r.id)).toEqual([twin.id]);
    expect(dup.rows[0].groupKey).toMatch(/:R1:4000:\d{4}-\d{2}-\d{2}$/);
  });

  it("UNAPPLIED hides an advance whose source payment is DRAFT or PENDING, lists a PAID one (B1385)", async () => {
    const s = await seedTenant("unapplied-avail");
    const inv = await seedInvoice(s, "av", 500);
    const paid = await pay(s, inv, { amount: 100, status: "PAID" });
    const draft = await pay(s, inv, { amount: 100, status: "DRAFT" });
    const pending = await pay(s, inv, { amount: 100, status: "PENDING" });
    const mk = (sourcePaymentId: string | null, receivedAt: Date) =>
      prisma.advancePayment.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          amount: 60,
          balance: 60,
          method: "CASH",
          sourcePaymentId,
          receivedAt,
        },
      });
    const fromDraft = await mk(draft.id, daysAgo(1));
    const fromPending = await mk(pending.id, daysAgo(2));
    const fromPaid = await mk(paid.id, daysAgo(3));
    const unsourced = await mk(null, daysAgo(4));
    const page = await read(s.tenantId, "UNAPPLIED");
    expect(page.rows.map((r) => r.id)).toEqual([fromPaid.id, unsourced.id]);
    expect(page.rows.map((r) => r.id)).not.toContain(fromDraft.id);
    expect(page.rows.map((r) => r.id)).not.toContain(fromPending.id);
    // filter before paging: page 1 of size 1 is the first AVAILABLE row and more remains
    const first = await readPaymentReview(
      { db: prisma, tenantContext: null },
      s.tenantId,
      "UNAPPLIED",
      { now: NOW, limit: 1 },
    );
    expect(first.rows.map((r) => r.id)).toEqual([fromPaid.id]);
    expect(first.hasMore).toBe(true);
    const second = await readPaymentReview(
      { db: prisma, tenantContext: null },
      s.tenantId,
      "UNAPPLIED",
      { now: NOW, limit: 1, offset: 1 },
    );
    expect(second.rows.map((r) => r.id)).toEqual([unsourced.id]);
    expect(second.hasMore).toBe(false);
  });

  it("OVERPAID is deferred: a 400, never a read", async () => {
    const s = await seedTenant("overpaid");
    await expect(read(s.tenantId, "OVERPAID")).rejects.toThrow("not yet supported");
  });

  it("POSSIBLE_DUPLICATE flags one customer, one method, one amount, one normalised reference, not one split payment", async () => {
    const s = await seedTenant("dup");
    const a = await seedInvoice(s, "a", 100);
    const b = await seedInvoice(s, "b", 100);
    const c = await seedInvoice(s, "c", 100);
    const p1 = await pay(s, a, { amount: 40, reference: "ref-1 234", method: "ACH" });
    const p2 = await pay(s, b, { amount: 40, reference: "REF1234", method: "ACH" });
    // one logical payment split over two invoices is not a duplicate
    await pay(s, c, { amount: 10, reference: "SPLIT-9", method: "ACH", paymentGroupId: "g1" });
    await pay(s, a, { amount: 10, reference: "split9", method: "ACH", paymentGroupId: "g1" });
    const page = await read(s.tenantId, "POSSIBLE_DUPLICATE");
    expect(page.rows.map((r) => r.id).sort()).toEqual([p1.id, p2.id].sort());
  });

  it("POSSIBLE_DUPLICATE: two customers who each pay CHECK 1001 are not duplicates", async () => {
    const s = await seedTenant("dup-cust");
    const other = await seedCustomer(s, "other");
    const a = await seedInvoice(s, "a", 100);
    const b = await seedInvoice({ ...s, customerId: other }, "b", 100);
    await pay(s, a, { amount: 40, reference: "1001", method: "CHECK" });
    await pay(s, b, { amount: 40, reference: "1001", method: "CHECK" });
    expect((await read(s.tenantId, "POSSIBLE_DUPLICATE")).rows).toEqual([]);
  });

  it("POSSIBLE_DUPLICATE: the same customer and reference with a different amount is not a duplicate", async () => {
    const s = await seedTenant("dup-amt");
    const a = await seedInvoice(s, "a", 100);
    await pay(s, a, { amount: 40, reference: "7777", method: "ACH" });
    await pay(s, a, { amount: 41, reference: "7777", method: "ACH" });
    expect((await read(s.tenantId, "POSSIBLE_DUPLICATE")).rows).toEqual([]);
  });

  it("POSSIBLE_DUPLICATE: an advance and a payment of one customer with one reference and amount are repeats (G4)", async () => {
    const s = await seedTenant("dup-adv");
    const inv = await seedInvoice(s, "a", 300);
    await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        amount: 100,
        balance: 0,
        method: "CHECK",
        reference: "1001",
      },
    });
    const p = await pay(s, inv, { amount: 100, reference: "1001", method: "CHECK" });
    expect((await read(s.tenantId, "POSSIBLE_DUPLICATE")).rows.map((r) => r.id)).toEqual([p.id]);
  });

  it("POSSIBLE_DUPLICATE: a $400 group with its $100 excess advance, then one $500 payment on the reference (SA-879)", async () => {
    const s = await seedTenant("dup-group");
    const inv1 = await seedInvoice(s, "g1", 900);
    const inv2 = await seedInvoice(s, "g2", 900);
    const inv3 = await seedInvoice(s, "g3", 900);
    const paidAt = daysAgo(5);
    const first = await pay(s, inv1, {
      amount: 200,
      reference: "R-77",
      method: "ACH",
      paymentGroupId: "grp-77",
      paidAt,
    });
    await pay(s, inv2, {
      amount: 200,
      reference: "R-77",
      method: "ACH",
      paymentGroupId: "grp-77",
      paidAt,
    });
    await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        amount: 100,
        balance: 100,
        method: "ACH",
        reference: "R-77",
        sourcePaymentId: first.id,
        receivedAt: paidAt,
      },
    });
    const single = await pay(s, inv3, { amount: 500, reference: "r77", method: "ACH" });
    const ids = (await read(s.tenantId, "POSSIBLE_DUPLICATE")).rows.map((r) => r.id);
    expect(ids).toContain(single.id);
  });

  it("POSSIBLE_DUPLICATE: a walk-in pair sharing a reference is never deduped", async () => {
    const s = await seedTenant("dup-walkin");
    await prisma.customer.update({ where: { id: s.customerId }, data: { isWalkIn: true } });
    const a = await seedInvoice(s, "a", 100);
    const b = await seedInvoice(s, "b", 100);
    await pay(s, a, { amount: 40, reference: "5555", method: "ACH" });
    await pay(s, b, { amount: 40, reference: "5555", method: "ACH" });
    expect((await read(s.tenantId, "POSSIBLE_DUPLICATE")).rows).toEqual([]);
  });

  it("STALE_DRAFT lists a draft payment older than the stale age, not a fresh one", async () => {
    const s = await seedTenant("stale");
    const inv = await seedInvoice(s, "d", 100);
    const old = await pay(s, inv, { amount: 20, status: "DRAFT", createdAt: daysAgo(20) });
    await pay(s, inv, { amount: 20, status: "DRAFT", createdAt: daysAgo(1) });
    await pay(s, inv, { amount: 20, status: "PAID", createdAt: daysAgo(20) }); // old, but not a draft
    const page = await read(s.tenantId, "STALE_DRAFT");
    expect(page.rows.map((r) => r.id)).toEqual([old.id]);
  });

  it("UNCLEARED_CHEQUE lists an old recorded cheque, not a cleared, bounced or post-dated one", async () => {
    const s = await seedTenant("cheque");
    const inv = await seedInvoice(s, "c", 500);
    const old = await pay(s, inv, {
      amount: 50,
      method: "CHECK",
      checkStatus: "DEPOSITED",
      paidAt: daysAgo(30),
    });
    await pay(s, inv, { amount: 50, method: "CHECK", checkStatus: "CLEARED", paidAt: daysAgo(30) });
    await pay(s, inv, {
      amount: 50,
      method: "CHECK",
      checkStatus: "DEPOSITED",
      paidAt: daysAgo(3),
    }); // inside the 14-day rule
    await pay(s, inv, {
      amount: 50,
      method: "CHECK",
      checkStatus: "BOUNCED",
      status: "VOID",
      paidAt: daysAgo(30),
    });
    await pay(s, inv, {
      amount: 50,
      method: "CHECK",
      checkStatus: "RECORDED",
      paidAt: daysAgo(30),
      checkDate: new Date(NOW.getTime() + 10 * 86_400_000),
    });
    const page = await read(s.tenantId, "UNCLEARED_CHEQUE");
    expect(page.rows.map((r) => r.id)).toEqual([old.id]);
  });

  it("DISPUTED lists a flagged payment, and the dispute does not change the invoice balance", async () => {
    const s = await seedTenant("disputed");
    const inv = await seedInvoice(s, "x", 100);
    const flagged = await pay(s, inv, {
      amount: 40,
      disputedAt: daysAgo(2),
      disputeReason: "customer says wrong amount",
    });
    await pay(s, inv, { amount: 5 }); // undisputed: never listed
    const page = await read(s.tenantId, "DISPUTED");
    expect(page.rows.map((r) => r.id)).toEqual([flagged.id]);
    // a disputed payment still counts: 100 - 40 - 5 = 55 still owed
    expect(page.rows[0].invoiceBalance).toBe(55);
  });

  it("never shows another tenant's row, in every live category", async () => {
    const a = await seedTenant("iso-a");
    const b = await seedTenant("iso-b");
    const invB = await seedInvoice(b, "b", 500);
    const invB2 = await seedInvoice(b, "b2", 500);
    await pay(b, invB, { amount: 40, disputedAt: daysAgo(2) });
    await pay(b, invB, { amount: 20, status: "DRAFT", createdAt: daysAgo(20) });
    await pay(b, invB, {
      amount: 50,
      method: "CHECK",
      checkStatus: "DEPOSITED",
      paidAt: daysAgo(30),
    });
    await pay(b, invB, { amount: 33, reference: "DUP-1", method: "ACH" });
    await pay(b, invB2, { amount: 33, reference: "dup1", method: "ACH" });
    await prisma.advancePayment.create({
      data: {
        tenantId: b.tenantId,
        customerId: b.customerId,
        amount: 10,
        balance: 10,
        method: "CASH",
      },
    });
    for (const category of LIVE) {
      expect((await read(a.tenantId, category)).rows).toEqual([]);
      expect((await read(b.tenantId, category)).rows.length).toBeGreaterThan(0);
    }
  });

  it("pages: limit and offset, with hasMore", async () => {
    const s = await seedTenant("page");
    await seedInvoice(s, "owes", 500);
    for (let n = 0; n < 3; n += 1)
      await prisma.advancePayment.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          amount: 10,
          balance: 10,
          method: "CASH",
        },
      });
    const first = await readPaymentReview(
      { db: prisma, tenantContext: null },
      s.tenantId,
      "UNAPPLIED",
      {
        now: NOW,
        limit: 2,
      },
    );
    expect(first.rows).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    const next = await readPaymentReview(
      { db: prisma, tenantContext: null },
      s.tenantId,
      "UNAPPLIED",
      {
        now: NOW,
        limit: 2,
        offset: 2,
      },
    );
    expect(next.rows).toHaveLength(1);
    expect(next.hasMore).toBe(false);
  });
});
