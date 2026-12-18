/**
 * W-1491 P2 (T7, T8, T9, T11): the review writer against real rows. Collected only by `jest.db.config.js`.
 * SAFETY: every tenant is a throwaway `qa-w1491-<run>-<n>-<label>` slug approved by `assertTestTenant`; `afterAll`
 * deletes exactly the tenants THIS run created.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { filterAvailableAdvances } from "../customers/available-credit";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { readPaymentReview } from "./payment-review-reader";
import {
  clearPaymentFlag,
  flagPayment,
  keepReviewTargets,
  restoreReviewTargets,
} from "./payment-review-writer";

const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs"); // eslint-disable-line @typescript-eslint/no-var-requires

const RUN = randomUUID().slice(0, 8);
const NOW = new Date("2026-12-18T15:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
let seq = 0;

describeDb("payment review writer (W-1491 P2), real Postgres", () => {
  let prisma: PrismaService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
  });

  afterAll(async () => {
    for (const tenantId of [...tenantIds].reverse()) {
      await cleanup(tenantId).catch((e) =>
        console.warn(`payment-review-writer.db.spec: cleanup of ${tenantId} failed: ${e}`),
      );
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.paymentReviewDismissal.deleteMany({ where: { tenantId } });
    await prisma.invoicePayment.deleteMany({
      where: { OR: [{ invoice: { tenantId } }, { tenantId }] }, // T8 stamps one payment with another tenant's id
    });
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
      "payment-review-writer.db.spec.ts",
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
    const staff = await prisma.user.create({
      data: {
        email: `staff-${slug}@example.invalid`,
        username: `staff-${slug}`,
        role: "OPERATOR",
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
    const invoice = await prisma.invoice.create({
      data: {
        tenantId: tenant.id,
        customerId: customer.id,
        invoiceNumber: `INV-W1491-${RUN}-${seq}`,
        status: "SENT",
        subtotal: 500,
        total: 500,
        dueDate: daysAgo(3),
      },
    });
    return {
      tenantId: tenant.id,
      customerId: customer.id,
      invoiceId: invoice.id,
      ctx: {
        tenantId: tenant.id,
        userId: staff.id,
        actor: { userId: staff.id, impersonatedBy: null, via: "STAFF" as const },
      },
    };
  }

  const draft = (s: { tenantId: string; invoiceId: string }, extra: Record<string, unknown> = {}) =>
    prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoiceId,
        amount: 40,
        method: "CASH",
        status: "DRAFT",
        createdAt: daysAgo(20),
        ...extra,
      } as never,
    });
  const read = (tenantId: string, category: Parameters<typeof readPaymentReview>[2], opts = {}) =>
    readPaymentReview({ db: prisma, tenantContext: null }, tenantId, category, {
      now: NOW,
      ...opts,
    });
  const marks = (tenantId: string) => prisma.paymentReviewDismissal.count({ where: { tenantId } });

  it("T7: a dismissal naming another tenant's payment is 404 and stores nothing", async () => {
    const a = await seedTenant("a");
    const b = await seedTenant("b");
    const bPay = await draft(b);
    await expect(
      keepReviewTargets({ db: prisma }, a.ctx, {
        category: "STALE_DRAFT",
        targets: [{ kind: "PAYMENT", id: bPay.id }],
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await marks(a.tenantId)).toBe(0);
    expect(await marks(b.tenantId)).toBe(0);
    expect((await read(b.tenantId, "STALE_DRAFT")).rows.map((r) => r.id)).toEqual([bPay.id]);
  });

  it("T8: a payment whose own tenantId is not its invoice's (a legacy row) can be kept and flagged through the invoice's tenant; another tenant gets 404", async () => {
    const a = await seedTenant("legacy");
    const b = await seedTenant("other");
    // The validated InvoicePayment_tenantId_nn check (T6 migrations) now refuses a NULL tenantId, so a null row cannot
    // be seeded; a row stamped with another tenant's id stands in: the writer must resolve it by `invoice.tenantId`.
    const legacy = await draft(a, { tenantId: b.tenantId });
    expect((await read(a.tenantId, "STALE_DRAFT")).rows.map((r) => r.id)).toEqual([legacy.id]);
    await expect(
      flagPayment({ db: prisma }, b.ctx, { paymentId: legacy.id, reason: "not ours" }),
    ).rejects.toMatchObject({ status: 404 });
    await flagPayment({ db: prisma }, a.ctx, {
      paymentId: legacy.id,
      reason: "customer says wrong amount",
    });
    expect((await read(a.tenantId, "DISPUTED")).rows.map((r) => r.id)).toEqual([legacy.id]);
    const out = await keepReviewTargets({ db: prisma }, a.ctx, {
      category: "STALE_DRAFT",
      targets: [{ kind: "PAYMENT", id: legacy.id }],
    });
    expect(out).toEqual({ kept: 1, already: 0 });
    expect((await read(a.tenantId, "STALE_DRAFT")).rows).toEqual([]);
  });

  it("T9: a batch with one already-kept target commits the rest, audit rows for the new ones only", async () => {
    const s = await seedTenant("batch");
    const [p1, p2, p3] = [await draft(s), await draft(s), await draft(s)];
    const first = await keepReviewTargets({ db: prisma }, s.ctx, {
      category: "STALE_DRAFT",
      targets: [{ kind: "PAYMENT", id: p1.id }],
    });
    expect(first).toEqual({ kept: 1, already: 0 });
    const out = await keepReviewTargets({ db: prisma }, s.ctx, {
      category: "STALE_DRAFT",
      targets: [p1, p2, p3].map((p) => ({ kind: "PAYMENT" as const, id: p.id })),
    });
    expect(out).toEqual({ kept: 2, already: 1 });
    expect(await marks(s.tenantId)).toBe(3);
    const audit = await prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action: "payment.review-kept" },
    });
    expect(audit.map((r) => r.entityId).sort()).toEqual([p1.id, p2.id, p3.id].sort());
    expect(audit).toHaveLength(3); // 1 + 2, never a second row for p1
  });

  it("NB8a: a mixed-tenant batch (one foreign id) is 404 and nothing is stored", async () => {
    const a = await seedTenant("mixa");
    const b = await seedTenant("mixb");
    const [own, foreign] = [await draft(a), await draft(b)];
    await expect(
      keepReviewTargets({ db: prisma }, a.ctx, {
        category: "STALE_DRAFT",
        targets: [own, foreign].map((p) => ({ kind: "PAYMENT" as const, id: p.id })),
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await marks(a.tenantId)).toBe(0);
    expect(await marks(b.tenantId)).toBe(0);
    expect(await prisma.auditLog.count({ where: { tenantId: a.tenantId } })).toBe(0);
  });

  it("NB8b: two concurrent Keeps on one target store one mark and one audit row", async () => {
    const s = await seedTenant("race");
    const p = await draft(s);
    const req = {
      category: "STALE_DRAFT" as const,
      targets: [{ kind: "PAYMENT" as const, id: p.id }],
    };
    const [x, y] = await Promise.all([
      keepReviewTargets({ db: prisma }, s.ctx, req),
      keepReviewTargets({ db: prisma }, s.ctx, req),
    ]);
    expect(x.kept + y.kept).toBe(1);
    expect(x.already + y.already).toBe(1);
    expect(await marks(s.tenantId)).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: { tenantId: s.tenantId, action: "payment.review-kept" },
      }),
    ).toBe(1);
  });

  it("D6: a made-up shared key over unrelated payments is refused; a real group is kept", async () => {
    const s = await seedTenant("d6");
    const at = new Date("2026-12-10T12:00:00Z");
    const mk = (reference: string) =>
      draft(s, { status: "PAID", reference, paidAt: at, createdAt: at });
    const [u1, u2, r1, r2] = [
      await mk("ACME-1"),
      await mk("ACME-2"),
      await mk("ACME-9"),
      await mk("acme 9"),
    ];
    const targets = (ids: string[], groupKey: string) =>
      ids.map((id) => ({ kind: "PAYMENT" as const, id, groupKey }));
    await expect(
      keepReviewTargets({ db: prisma }, s.ctx, {
        category: "POSSIBLE_DUPLICATE",
        targets: targets([u1.id, u2.id], "made-up"),
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await marks(s.tenantId)).toBe(0);
    const out = await keepReviewTargets({ db: prisma }, s.ctx, {
      category: "POSSIBLE_DUPLICATE",
      targets: targets([r1.id, r2.id], "whatever"),
    });
    expect(out).toEqual({ kept: 2, already: 0 });
  });

  it("T11: a kept-as-credit advance still counts everywhere; Bring back restores the row", async () => {
    const s = await seedTenant("credit");
    const adv = await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        amount: 100,
        balance: 100,
        method: "CASH",
      },
    });
    expect((await read(s.tenantId, "UNAPPLIED")).rows.map((r) => r.id)).toEqual([adv.id]);
    const out = await keepReviewTargets({ db: prisma }, s.ctx, {
      category: "UNAPPLIED",
      targets: [{ kind: "ADVANCE", id: adv.id }],
    });
    expect(out).toEqual({ kept: 1, already: 0 });
    expect((await read(s.tenantId, "UNAPPLIED")).rows).toEqual([]);
    expect((await read(s.tenantId, "UNAPPLIED", { checked: true })).rows.map((r) => r.id)).toEqual([
      adv.id,
    ]);
    const after = await prisma.advancePayment.findUniqueOrThrow({ where: { id: adv.id } });
    expect(Number(after.balance)).toBe(100); // the money is unchanged
    expect(
      (await filterAvailableAdvances(prisma as never, [after] as never)).map(
        (a) => (a as unknown as { id: string }).id,
      ),
    ).toEqual([adv.id]);
    expect(
      await restoreReviewTargets({ db: prisma }, s.ctx, {
        category: "UNAPPLIED",
        targets: [{ kind: "ADVANCE", id: adv.id }],
      }),
    ).toEqual({ restored: 1 });
    expect((await read(s.tenantId, "UNAPPLIED")).rows.map((r) => r.id)).toEqual([adv.id]);
  });

  it("T11 census: only the reader reads the dismissal table (the writer inserts and deletes by raw SQL)", () => {
    const root = path.join(__dirname, "..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.ts$/.test(e.name) &&
          !/\.spec\.ts$/.test(e.name) &&
          !p.includes(`${path.sep}testing${path.sep}`) &&
          /reviewDismissals|paymentReviewDismissal\b/.test(fs.readFileSync(p, "utf8"))
        )
          hits.push(path.relative(root, p).replace(/\\/g, "/"));
      }
    };
    walk(root);
    expect(hits).toEqual(["payment-review/payment-review-reader.ts"]);
  });

  it("Clear flag clears the three fields; clearing an unflagged payment changes nothing", async () => {
    const s = await seedTenant("clear");
    const p = await draft(s);
    expect(await clearPaymentFlag({ db: prisma }, s.ctx, { paymentId: p.id })).toEqual({
      changed: false,
    });
    await flagPayment({ db: prisma }, s.ctx, { paymentId: p.id, reason: "check it" });
    expect(await clearPaymentFlag({ db: prisma }, s.ctx, { paymentId: p.id })).toEqual({
      changed: true,
    });
    const row = await prisma.invoicePayment.findUniqueOrThrow({ where: { id: p.id } });
    expect([row.disputedAt, row.disputedById, row.disputeReason]).toEqual([null, null, null]);
  });
});
