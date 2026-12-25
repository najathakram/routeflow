/**
 * W-1504 PR-7a (R12; T27-T30), real Postgres: the History reader's tenant wall, keyset pages, an invoice's children
 * through `refs`, and the stock ledger merged into a product's history. Throwaway `qa-audit-*` tenants
 * (`assertTestTenant` via the payment seeder); afterAll deletes exactly what this run created. DB lane.
 */
import { BRAND } from "../common/brand";
import { createPaymentSeeder } from "../common/testing/payment-db-harness";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { createPaymentRowInTx } from "../invoices/payment-row-writer";
import { writeCustomerPriceTierLine, writePriceLines } from "../products/price-audit";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { writeAuditEvent, type AuditEvent } from "./audit-event";
import { readAuditHistory } from "./audit-history-query";

const FILE = "audit-history-query.db.spec.ts";

describeDb("readAuditHistory (real Postgres)", () => {
  let prisma: PrismaService;
  let seed: ReturnType<typeof createPaymentSeeder>;
  const sys = { userId: null, impersonatedBy: null, via: "SYSTEM" as const };

  beforeAll(async () => {
    requireLocalDatabaseUrl(); // refuses a target that is not provably local, before any connection
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "audit", FILE);
  });

  afterAll(async () => {
    const tenantId = { in: seed?.tenantIds ?? [] };
    if (seed?.tenantIds.length) {
      await prisma.auditLog.deleteMany({ where: { tenantId } });
      await prisma.stockMovement.deleteMany({ where: { tenantId } });
      await prisma.invoicePayment.deleteMany({ where: { tenantId } });
      await prisma.creditNote.deleteMany({ where: { tenantId } });
      await prisma.invoice.deleteMany({ where: { tenantId } });
      await prisma.product.deleteMany({ where: { tenantId } });
      await prisma.customer.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }
    await prisma?.$disconnect();
  });

  // AuditTx refuses the global client: every row goes through a transaction, as the writers do.
  const audit = (ev: AuditEvent) => prisma.$transaction((tx) => writeAuditEvent(tx, ev));

  const read = (tenantId: string, scope: Partial<Parameters<typeof readAuditHistory>[1]>) =>
    readAuditHistory(prisma, { tenantId, tenantContext: null, costVisible: true, ...scope });

  const voided = (tenantId: string, invoiceId: string, refs: { type: string; id: string }[] = []) =>
    audit({
      tenantId,
      action: "invoice.voided",
      entity: { type: "invoice", id: invoiceId },
      actor: sys,
      before: { status: "SENT" },
      after: { status: "VOID" },
      refs,
    });

  it("T27: tenant B asking for tenant A's invoice history gets an empty page", async () => {
    const a = await seed.tenant("wall-a");
    const b = await seed.tenant("wall-b");
    const inv = await seed.invoice(a, await seed.customer(a), 50);
    await voided(a, inv);
    expect((await read(a, { entity: { type: "invoice", id: inv } })).entries).toHaveLength(1);
    expect(await read(b, { entity: { type: "invoice", id: inv } })).toEqual({
      entries: [],
      nextCursor: null,
    });
  });

  it("T28: 30 rows with one createdAt page as 25 then 5, no duplicate, no gap", async () => {
    const t = await seed.tenant("keyset");
    const inv = await seed.invoice(t, await seed.customer(t), 50);
    const at = new Date("2026-11-30T12:00:00.000Z");
    await prisma.auditLog.createMany({
      data: Array.from({ length: 30 }, () => ({
        tenantId: t,
        action: "invoice.voided",
        entityType: "invoice",
        entityId: inv,
        createdAt: at,
        meta: { v: 1, via: "SYSTEM", before: null, after: null, reason: null, refs: [] },
      })),
    });
    // An interceptor row on the same record is never returned.
    await prisma.auditLog.create({
      data: {
        tenantId: t,
        action: "POST /api/v1/invoices/x/void",
        entityType: "invoice",
        entityId: inv,
        createdAt: at,
      },
    });
    const p1 = await read(t, { entity: { type: "invoice", id: inv } });
    expect(p1.entries).toHaveLength(25);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await read(t, { entity: { type: "invoice", id: inv }, cursor: p1.nextCursor! });
    expect(p2.entries).toHaveLength(5);
    expect(p2.nextCursor).toBeNull();
    const ids = [...p1.entries, ...p2.entries].map((e) => e.id);
    expect(new Set(ids).size).toBe(30);
    const all = await prisma.auditLog.findMany({
      where: { tenantId: t, action: "invoice.voided" },
      select: { id: true },
    });
    expect(ids.sort()).toEqual(all.map((r) => r.id).sort());
  });

  it("T29: an invoice's history has its own rows and its children's rows that ref it, never another invoice's", async () => {
    const t = await seed.tenant("refs");
    const cust = await seed.customer(t);
    const [inv, other] = [await seed.invoice(t, cust, 100), await seed.invoice(t, cust, 100)];
    const note = await prisma.creditNote.create({
      data: {
        tenantId: t,
        customerId: cust,
        creditNoteNumber: `CN-AUD-${inv.slice(0, 8)}`,
        amount: 30,
        amountUsed: 30,
        status: "APPLIED",
        appliedToInvoiceId: inv,
      } as never,
    });
    const pay = (invoiceId: string, creditNoteId: string | null, n: string) =>
      prisma.invoicePayment.create({
        data: {
          tenantId: t,
          invoiceId,
          amount: 30,
          method: creditNoteId ? "CREDIT_NOTE" : "CASH",
          status: "PAID",
          creditNoteId,
          paymentNumber: `PAY-AUD-${n}-${invoiceId.slice(0, 8)}`,
        } as never,
      });
    await pay(inv, note.id, "cn");
    const otherPay = await pay(other, null, "o");
    await voided(t, inv);
    await audit({
      tenantId: t,
      action: "credit-note.applied",
      entity: { type: "CreditNote", id: note.id },
      actor: sys,
      before: { amountUsed: 0 },
      after: { amountUsed: 30 },
      refs: [{ type: "Invoice", id: inv }],
    });
    // The same note's row about ANOTHER invoice is not this invoice's history.
    await audit({
      tenantId: t,
      action: "credit-note.applied",
      entity: { type: "CreditNote", id: note.id },
      actor: sys,
      before: null,
      after: null,
      refs: [{ type: "Invoice", id: other }],
    });
    // Another invoice's payment row that refs the other invoice.
    await prisma.auditLog.create({
      data: {
        tenantId: t,
        action: "payment.voided",
        entityType: "payment",
        entityId: (otherPay as { id: string }).id,
        meta: {
          v: 1,
          via: "STAFF",
          before: null,
          after: null,
          reason: null,
          refs: [{ type: "Invoice", id: other }],
        },
      },
    });
    const { entries } = await read(t, { entity: { type: "invoice", id: inv } });
    expect(entries.map((e) => [e.action, e.label]).sort()).toEqual([
      ["credit-note.applied", "Credit memo applied"],
      ["invoice.voided", "Invoice voided"],
    ]);
    expect(entries.find((e) => e.action === "credit-note.applied")).toMatchObject({
      before: { amountUsed: 0 },
      after: { amountUsed: 30 },
      refs: [{ type: "Invoice", id: inv }],
      source: "AUDIT",
      legacy: false,
    });
  });

  it("W-2963: a split payment is one Activity line with the total and each invoice's own part, and pages cleanly", async () => {
    const t = await seed.tenant("split");
    const cust = await seed.customer(t);
    const [a, b] = [await seed.invoice(t, cust, 100), await seed.invoice(t, cust, 100)];
    const staff = { via: "STAFF" as const, userId: "staff-1" };
    const group = `grp-${a}`;
    await prisma.$transaction(async (tx) => {
      for (const [i, [invoiceId, amount]] of (
        [
          [a, 40],
          [b, 60.1],
        ] as const
      ).entries())
        await createPaymentRowInTx(
          tx,
          {
            tenantId: t,
            invoiceId,
            amount,
            method: "CASH",
            status: "PAID",
            paymentGroupId: group,
            paymentNumber: `PAY-SPL-${invoiceId.slice(0, 8)}`,
          },
          staff,
          i > 0,
        );
    });
    const feed = await read(t, { area: "PAYMENTS", limit: 1 });
    expect(feed.entries.map((e) => e.after?.amount)).toEqual([100.1]);
    expect(feed.nextCursor).toBeNull();
    for (const [id, part] of [
      [a, 40],
      [b, 60.1],
    ] as const) {
      const { entries } = await read(t, { entity: { type: "invoice", id } });
      expect(entries.map((e) => [e.label, e.after?.amount])).toEqual([["Payment recorded", part]]);
    }
  });

  it("W-2963: a history line the database refuses leaves the payment committed", async () => {
    const t = await seed.tenant("nofail");
    const inv = await seed.invoice(t, await seed.customer(t), 50);
    await prisma.$transaction(async (tx) => {
      // a real failed statement: without the savepoint the next one would raise 25P02
      const failing = new Proxy(tx, {
        get: (target, key) =>
          key === "auditLog"
            ? { create: () => target.$executeRaw`SELECT 1/0` }
            : Reflect.get(target, key),
      });
      await createPaymentRowInTx(
        failing,
        {
          tenantId: t,
          invoiceId: inv,
          amount: 10,
          method: "CASH",
          status: "PAID",
          paymentNumber: `PAY-NF-${inv.slice(0, 8)}`,
        },
        { via: "STAFF", userId: "staff-1" },
      );
      await tx.invoice.update({ where: { id: inv }, data: { status: "PARTIAL" } });
    });
    expect(await prisma.invoicePayment.count({ where: { tenantId: t } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { tenantId: t } })).toBe(0);
  });

  it("T30: a product's history merges an ADJUSTMENT movement as before 20 -> after 17 with reason and actor", async () => {
    const t = await seed.tenant("stock");
    const staff = await prisma.user.create({
      data: {
        email: `audit-staff-${t.slice(0, 8)}@example.invalid`,
        username: `acme-staff-${t.slice(0, 8)}`,
        role: "OPERATOR",
        tenantId: t,
      },
    });
    const product = await prisma.product.create({
      data: {
        tenantId: t,
        name: "Acme Widget",
        unit: "Each",
        pricePerUnit: "10",
        currentStock: "17",
      } as never,
    });
    const pid = (product as { id: string }).id;
    await prisma.stockMovement.create({
      data: {
        tenantId: t,
        productId: pid,
        type: "ADJUSTMENT",
        quantity: "-3",
        stockAfter: "17",
        reason: "DAMAGED",
        performedById: staff.id,
        createdAt: new Date("2026-11-30T10:00:00Z"),
      } as never,
    });
    await audit({
      tenantId: t,
      action: "product.cost-changed",
      entity: { type: "Product", id: pid },
      actor: { userId: staff.id, impersonatedBy: "platform-user-1", via: "STAFF" },
      before: { cost: 1 },
      after: { cost: 2 },
      refs: [],
    });
    const { entries } = await read(t, { entity: { type: "Product", id: pid } });
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      action: "stock.adjustment",
      label: "Stock adjusted",
      area: "STOCK",
      before: { stock: 20 },
      after: { stock: 17 },
      reason: "DAMAGED",
      actor: { id: staff.id, name: staff.username },
      source: "STOCK_LEDGER",
    });
    // SA-Q9: a support write shows "{product} support" (from BRAND), never the platform user.
    expect(entries[0]).toMatchObject({
      action: "product.cost-changed",
      actor: { id: null, name: `${BRAND.name} support` },
      bySupport: true,
    });
  });

  it("W-2963: two products re-priced in one tx: a History line each, one Activity line with the count", async () => {
    const t = await seed.tenant("prices");
    const change = (productId: string) => ({
      productId,
      before: { pricePerUnit: "1.00" },
      after: { pricePerUnit: "2.00" },
    });
    await prisma.$transaction((tx) => writePriceLines(tx, t, [change("p-a"), change("p-b")]));
    const history = await read(t, { entity: { type: "Product", id: "p-a" } });
    expect(history.entries.map((e) => [e.action, e.after])).toEqual([
      ["product.price-changed-part", { pricePerUnit: 2 }],
    ]);
    const feed = await read(t, { area: "PRICES" });
    expect(feed.entries.map((e) => [e.action, e.after])).toEqual([
      ["products.prices-changed", { products: 2 }],
    ]);
  });

  it("W-3030: a tier line is in the customer's History and Activity by name, never another tenant's", async () => {
    const t = await seed.tenant("tier");
    const other = await seed.tenant("tier-other");
    const id = await seed.customer(t);
    // a consent row on the same customer is not a History line
    await prisma.auditLog.create({
      data: {
        tenantId: t,
        action: "customer.consent.import",
        entityType: "Customer",
        entityId: id,
      },
    });
    await prisma.$transaction((tx) => writeCustomerPriceTierLine(tx, t, id, 1, 3, sys));
    const entity = { type: "Customer", id };
    const { businessName } = await prisma.customer.findUniqueOrThrow({ where: { id } });
    for (const scope of [{ entity }, { area: "PRICES" as const }]) {
      const { entries } = await read(t, scope);
      expect(entries.map((e) => [e.action, e.after, e.refs[0].label])).toEqual([
        ["customer.price-tier-changed", { pricingTier: 3 }, businessName],
      ]);
    }
    expect((await read(other, { entity })).entries).toEqual([]);
  });
});
