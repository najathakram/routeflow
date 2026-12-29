/**
 * W-3361 PR 1: undoing a "Record return" settles the sale's other returns. A sale's credit is price x (billed minus kept), so with
 * 40 delivered, 6 billed at 2.00 and 34 back, the 6 pieces kept are the 6 billed ones: 12.00 is owed. Credit that was paid out in
 * cash meanwhile goes on an invoice in the same undo.
 * Real Postgres, the real services; run through the DB lane (jest.db.config.js). RED = wrong on the base before this change.
 */
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { IdempotencyService } from "../common/idempotency.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { returnCashPaid } from "../refunds/refund-reader";
import { recordRefund } from "../refunds/refund-writer";
import { orderStockReference } from "../orders/order-stock";
import {
  RAISED_ON_INVOICE_NOTE,
  billableQtyFromBasis,
  deliveredBasisByLine,
} from "../invoices/delivered-basis-by-line";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const cents = (n: number) => Math.round(n * 100) / 100;

interface Line {
  /** In the line's own unit (packs on a packed line). */
  delivered: number;
  billed: number;
  price?: number;
  pack?: number;
}

describeDb("W-3361: an undo settles the other returns of the sale, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let inline: any;
  const events: Array<[string, number]> = [];
  let sent = 0; // every message to a page, whatever its name
  const tenantIds: string[] = [];
  let seq = 0;
  let numSeq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const gateway = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === "then" || typeof prop === "symbol") return undefined;
          return (_tenant: string, note: any) => {
            sent += 1;
            if (prop === "emitCreditNoteCreated") events.push(["issued", Number(note.amount)]);
            if (prop === "emitCreditNoteVoided") events.push(["voided", Number(note.amount)]);
          };
        },
      },
    );
    const numbering = { reserveNext: async () => `N-3361-${RUN}-${++numSeq}` };
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: async () => false } },
        { provide: RouteFlowGateway, useValue: gateway },
        { provide: NumberingService, useValue: numbering },
      ],
    }).compile();
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway,
      ledger: mod.get(RegulatedLedgerService),
      creditNotes: mod.get(CreditNotesService),
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, systemConfig),
      idempotency: new IdempotencyService(),
    });
  }, 120_000);

  beforeEach(() => void events.splice(0));

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    const tables = [
      "deliveryMutation",
      "customerRefund",
      "orderCreditNote",
      "returnItem",
      "return",
      "invoicePayment",
      "creditNoteItem",
      "creditNote",
      "invoiceItem",
      "invoice",
      "orderItem",
      "order",
    ];
    for (const tenantId of tenantIds) {
      for (const t of tables)
        await (prisma as any)[t].deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.stockMovement.deleteMany({ where: { product: { tenantId } } }).catch(swallow);
      for (const t of ["product", "customer", "auditLog", "user"])
        await (prisma as any)[t].deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  }, 120_000);

  async function shop(o: { walkIn?: boolean } = {}) {
    seq += 1;
    const slug = assertTestTenant(`qa-w3361-${RUN}-${seq}`, "sale-credit.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(tenantId);
    const person = (role: "TENANT_ADMIN" | "OPERATOR" | "CUSTOMER") =>
      prisma.user.create({
        data: {
          email: `${slug}-${role}@example.invalid`,
          username: `${slug}-${role}`,
          role,
          tenantId,
        },
      });
    const admin = await person("TENANT_ADMIN");
    const staff = await person("OPERATOR");
    const customer = await prisma.customer.create({
      data: {
        userId: (await person("CUSTOMER")).id,
        businessName: "acme store",
        contactName: "acme buyer",
        isWalkIn: o.walkIn ?? false,
        tenantId,
      } as any,
    });
    return { tenantId, slug, adminId: admin.id, staffId: staff.id, customerId: customer.id };
  }
  type Shop = Awaited<ReturnType<typeof shop>>;

  /** A DELIVERED order with its SENT invoice; the stock book carries what left. */
  async function sale(s: Shop, lines: Line[], o: { tax?: number; booked?: number } = {}) {
    const n = ++numSeq;
    const tax = o.tax ?? 0;
    const net = lines.reduce((sum, l) => sum + l.billed * (l.price ?? 2), 0);
    const total = cents(net + cents(net * tax));
    const order = await prisma.order.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderNumber: `ORD-3361-${RUN}-${n}`,
        subtotal: net,
        tax: cents(net * tax),
        taxRate: tax,
        total,
        status: "DELIVERED",
      } as any,
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId: order.id,
        invoiceNumber: `INV-3361-${RUN}-${n}`,
        status: "SENT",
        subtotal: net,
        taxAmount: cents(net * tax),
        total,
        issueDate: new Date(),
      } as any,
    });
    const products: string[] = [];
    const lineIds: string[] = [];
    for (const [i, l] of lines.entries()) {
      const price = l.price ?? 2;
      const product = await prisma.product.create({
        data: {
          tenantId: s.tenantId,
          name: `acme widget ${n}-${i}`,
          unit: "each",
          pricePerUnit: price,
          currentStock: 0,
          unitsPerBox: l.pack ?? null,
        } as any,
      });
      const line = await prisma.orderItem.create({
        data: {
          tenantId: s.tenantId,
          orderId: order.id,
          productId: product.id,
          name: product.name,
          qty: l.billed,
          deliveredQty: l.delivered,
          status: "DELIVERED",
          unitPrice: price,
          subtotal: l.billed * price,
          unitsPerBox: l.pack ?? null,
        } as any,
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: invoice.id,
          orderItemId: line.id,
          productId: product.id,
          description: "Widget",
          ...(l.pack
            ? { qty: l.billed * l.pack, boxes: l.billed, pieces: 0, unitsPerBox: l.pack }
            : { qty: l.billed }),
          unitPrice: price,
          taxRate: tax,
          subtotal: l.billed * price,
        } as any,
      });
      await prisma.stockMovement.create({
        data: {
          tenantId: s.tenantId,
          productId: product.id,
          type: "SALE",
          quantity: -(o.booked ?? l.delivered * (l.pack ?? 1)),
          reference: orderStockReference(order.id),
          notes: "CREATE",
        } as any,
      });
      products.push(product.id);
      lineIds.push(line.id);
    }
    return { orderId: order.id, invoiceId: invoice.id, products, lineIds };
  }

  const userOf = (s: Shop, role: "TENANT_ADMIN" | "OPERATOR" = "TENANT_ADMIN") => ({
    sub: role === "TENANT_ADMIN" ? s.adminId : s.staffId,
    username: role.toLowerCase(),
    role: role as any,
    status: "ACTIVE" as any,
    forcePasswordChange: false,
    tenantId: s.tenantId,
    tenantSlug: s.slug,
  });
  const inTenant = <T>(s: Shop, fn: () => Promise<T>): Promise<T> =>
    tenantCtx.run(s.tenantId, fn) as Promise<T>;
  /** Records a return of `items` ([product, pieces, typed credit price?]) and gives its id. */
  async function back(
    s: Shop,
    orderId: string,
    items: Array<[string, number, number?]>,
    resolution = "STORE_CREDIT",
    alreadyReturnedReason?: string,
  ): Promise<string> {
    const r: any = await inTenant(s, () =>
      inline.capture(
        {
          customerId: s.customerId,
          orderId,
          items: items.map(([productId, qty, typed]) => ({
            productId,
            qty,
            boxes: 0,
            pieces: qty,
            alreadyReturnedReason,
            ...(typed == null ? {} : { creditUnitPrice: typed, overrideReason: "agreed" }),
          })),
          returnKey: randomUUID(),
          resolution,
        },
        userOf(s),
      ),
    );
    return (r?.ret ?? r).id;
  }
  const undo = (
    s: Shop,
    id: string,
    role?: "TENANT_ADMIN" | "OPERATOR",
    dto?: object,
  ): Promise<any> => inTenant(s, () => inline.cancel(id, userOf(s, role), dto));
  const previewed = (s: Shop, id: string): Promise<any> =>
    inTenant(s, () => inline.undoPreview(id, userOf(s)));
  const preview = async (s: Shop, id: string) => (await previewed(s, id)).cash;
  /** What a person does: the page reads the preview, then sends what it showed, with the older invoice when that is picked. */
  async function pressed(s: Shop, id: string, onOlder = false): Promise<any> {
    const cash = await preview(s, id);
    const older = onOlder && {
      olderInvoiceId: cash.older.invoiceId,
      olderOwes: cash.older.owes,
    };
    return undo(s, id, undefined, { expectedCash: cash?.amount ?? 0, ...older });
  }
  /** The customer paid the invoice, in cash unless said. */
  async function paid(s: Shop, invoiceId: string, amount: number, method = "CASH") {
    await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId,
        amount,
        method,
        status: "PAID",
        paidAt: new Date(),
      } as any,
    });
    await prisma.invoice.update({ where: { id: invoiceId }, data: { status: "PAID" } });
  }
  /** The credit of a return leaves in cash. */
  async function paidOut(s: Shop, id: string, amount: number) {
    const ret = await prisma.return.findUniqueOrThrow({ where: { id } });
    await inTenant(s, () =>
      recordRefund(
        prisma as any,
        {
          tenantId: s.tenantId,
          customerId: s.customerId,
          sourceKind: "CREDIT_NOTE",
          sourceId: ret.creditNoteId,
          amount,
          tender: "CASH",
          registerKey: null,
          reason: "Paid out",
          idempotencyKey: randomUUID(),
          requestedById: s.adminId,
          threshold: 0,
          selfApprove: true,
        } as any,
      ),
    );
  }
  /** Invoices less what was paid on them, less credit still open. */
  async function balance(s: Shop): Promise<number> {
    const where = { tenantId: s.tenantId, status: { not: "VOID" as const } };
    const bills = await prisma.invoice.findMany({ where, include: { payments: true } });
    const notes = await prisma.creditNote.findMany({ where });
    const live = bills.flatMap((b) => b.payments).filter((p) => p.status !== "VOID");
    const sum = (rows: any[], key: string) => rows.reduce((n, r) => n + Number(r[key]), 0);
    return cents(
      sum(bills, "total") - sum(live, "amount") - sum(notes, "amount") + sum(notes, "amountUsed"),
    );
  }
  /** Every row of every table, as one digest a table. */
  async function everyRow(): Promise<Record<string, string>> {
    const tables: Array<{ name: string }> = await prisma.$queryRaw`
      SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`;
    const out: Record<string, string> = {};
    for (const { name } of tables) {
      const [row]: any[] = await prisma.$queryRawUnsafe(
        `SELECT count(*) || ' ' || coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS d FROM "${name}" t`,
      );
      out[name] = row.d;
    }
    return out;
  }

  /** Billed, minus every live memo, plus what was paid out of one. */
  async function owed(s: Shop): Promise<number> {
    const [bills, notes, refunds] = await Promise.all([
      prisma.invoice.findMany({ where: { tenantId: s.tenantId, status: { not: "VOID" } } }),
      prisma.creditNote.findMany({ where: { tenantId: s.tenantId, status: { not: "VOID" } } }),
      prisma.customerRefund.findMany({ where: { tenantId: s.tenantId } }),
    ]);
    const sum = (rows: any[], key: string) => rows.reduce((n, r) => n + Number(r[key]), 0);
    return cents(sum(bills, "total") - sum(notes, "amount") + sum(refunds, "amount"));
  }
  const refundOf = async (id: string) =>
    Number((await prisma.return.findUniqueOrThrow({ where: { id } })).refundAmount ?? 0);
  /** Everything a settle could write on a return: unchanged means exactly as on master. */
  const stateOf = (id: string) =>
    prisma.return.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { id: "asc" } } },
    });
  const age = async (orderId: string, days: number) => {
    const then = new Date(Date.now() - days * 86_400_000);
    await prisma.order.update({ where: { id: orderId }, data: { createdAt: then } });
    await prisma.invoice.updateMany({
      where: { orderId },
      data: { createdAt: then, issueDate: then },
    });
  };
  /** 40 delivered and `billed` of them billed at 2.00, then the given returns in turn. */
  async function forty(billed: number, ...returns: number[]) {
    const s = await shop();
    const o = await sale(s, [{ delivered: 40, billed }]);
    const ids: string[] = [];
    for (const n of returns) ids.push(await back(s, o.orderId, [[o.products[0], n]]));
    return { s, o, ids };
  }

  describe("the kept pieces are the billed ones", () => {
    it("RED 6 back, 34 back, undo the 34: 12.00 owed", async () => {
      const { s, ids } = await forty(6, 6, 34);
      events.splice(0);
      const done = await undo(s, ids[1]);
      expect(await owed(s)).toBe(12);
      expect(events).toEqual([["voided", 12]]);
      expect(done.memosReplaced).toEqual([
        { from: { number: expect.any(String), amount: 12 }, to: null },
      ]);
    }, 60_000);

    it("RED 34 back, 6 back, undo the 6: 12.00 owed", async () => {
      const { s, ids } = await forty(6, 34, 6);
      expect(await owed(s)).toBe(0);
      await undo(s, ids[1]);
      expect(await owed(s)).toBe(12);
    }, 60_000);

    it("the goods come back again after the undo: 0.00 owed", async () => {
      const { s, o, ids } = await forty(6, 34, 6);
      await undo(s, ids[1]);
      await back(s, o.orderId, [[o.products[0], 6]]);
      expect(await owed(s)).toBe(0);
    }, 60_000);

    it("RED 36 billed, 10 back, 30 back, undo the 30: the 20.00 memo becomes 12.00 and pays the same invoice", async () => {
      const { s, o, ids } = await forty(36, 10, 30);
      expect(await refundOf(ids[0])).toBe(20);
      expect(await refundOf(ids[1])).toBe(52);
      events.splice(0);
      const done = await undo(s, ids[1]);
      expect(await owed(s)).toBe(60);
      expect([...events].sort()).toEqual([
        ["issued", 12],
        ["voided", 52],
      ]);
      expect(done.memosReplaced).toEqual([
        {
          from: { number: expect.any(String), amount: 20 },
          to: { number: expect.any(String), amount: 12 },
        },
      ]);
      const paid = await prisma.invoicePayment.findMany({
        where: { invoiceId: o.invoiceId, status: { not: "VOID" } },
      });
      expect(paid.reduce((n, p) => n + Number(p.amount), 0)).toBe(12);
    }, 60_000);

    it("a sale that is right writes nothing: 3 back, 37 back, undo the 3", async () => {
      const { s, ids } = await forty(6, 3, 37);
      const before = await stateOf(ids[1]);
      const done = await undo(s, ids[0]);
      expect(await stateOf(ids[1])).toEqual(before);
      expect(done.memosReplaced).toBeUndefined();
      expect(await owed(s)).toBe(6);
    }, 60_000);
  });

  describe("the second pricing", () => {
    it("RED a bill 100 days old with tax and a changed list price: 36 and 4 back, undo the 4: 8.66 owed", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 40, billed: 6 }], { tax: 0.0825 });
      await back(s, o.orderId, [[o.products[0], 36]]);
      const four = await back(s, o.orderId, [[o.products[0], 4]]);
      await age(o.orderId, 100);
      await prisma.product.update({ where: { id: o.products[0] }, data: { pricePerUnit: 1.5 } });
      await undo(s, four);
      expect(await owed(s)).toBe(8.66);
    }, 60_000);

    it("the same bill, 3 and 37 back, undo the 3: 6.50 owed", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 40, billed: 6 }], { tax: 0.0825 });
      const three = await back(s, o.orderId, [[o.products[0], 3]]);
      await back(s, o.orderId, [[o.products[0], 37]]);
      await age(o.orderId, 100);
      await undo(s, three);
      expect(Math.abs((await owed(s)) - 6.5)).toBeLessThanOrEqual(0.0101);
    }, 60_000);

    it("RED a typed credit price stays, whoever undoes: 10 back at 1.00, 30 back, undo the 30 by staff", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 40, billed: 36 }]);
      const ten = await back(s, o.orderId, [[o.products[0], 10, 1]]);
      const thirty = await back(s, o.orderId, [[o.products[0], 30]]);
      expect(await refundOf(ten)).toBe(10);
      await undo(s, thirty, "OPERATOR");
      expect(await refundOf(ten)).toBe(6);
    }, 60_000);

    it("a return approved for less keeps that amount and its memo", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 12, billed: 10, price: 5 }]);
      const ten = await back(s, o.orderId, [[o.products[0], 10]]);
      const two = await back(s, o.orderId, [[o.products[0], 2]]);
      // as approve() leaves a hold of 50.00 approved for 30.00
      const { creditNoteId } = await prisma.return.update({
        where: { id: ten },
        data: { approvedAt: new Date(), refundAmount: 30, creditSubtotal: 30 },
      });
      await prisma.creditNote.update({
        where: { id: creditNoteId! },
        data: { amount: 30, amountUsed: 30 },
      });
      await prisma.invoicePayment.updateMany({
        where: { creditNoteId: creditNoteId! },
        data: { amount: 30 },
      });
      await undo(s, two);
      const now = await stateOf(ten);
      expect([Number(now.refundAmount), now.creditNoteId]).toEqual([30, creditNoteId]);
      expect(await owed(s)).toBe(20);
    }, 60_000);

    it("RED packs: 5 packs of 12 at 24.00, 2 billed: 36, 19 and 5 back, undo the 5, 5 again", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 5, billed: 2, price: 24, pack: 12 }]);
      await back(s, o.orderId, [[o.products[0], 36]]);
      await back(s, o.orderId, [[o.products[0], 19]]);
      const five = await back(s, o.orderId, [[o.products[0], 5]]);
      expect(await owed(s)).toBe(0);
      await undo(s, five);
      expect(await owed(s)).toBe(10);
      await back(s, o.orderId, [[o.products[0], 5]]);
      expect(await owed(s)).toBe(0);
    }, 60_000);

    it("RED two products on one memo: only the moved one changes, 16.00 becomes 4.00", async () => {
      const s = await shop();
      const o = await sale(s, [
        { delivered: 40, billed: 6 },
        { delivered: 2, billed: 2 },
      ]);
      const both = await back(s, o.orderId, [
        [o.products[0], 34],
        [o.products[1], 2],
      ]);
      const six = await back(s, o.orderId, [[o.products[0], 6]]);
      expect(await refundOf(both)).toBe(16);
      await undo(s, six);
      expect(await owed(s)).toBe(12);
      expect(await refundOf(both)).toBe(4);
    }, 60_000);

    it("RED goods of two sales on one memo: the other sale keeps its share", async () => {
      const s = await shop();
      const other = await sale(s, [{ delivered: 4, billed: 4 }]);
      const o = await sale(s, [{ delivered: 40, billed: 6 }]);
      const both = await back(s, o.orderId, [
        [o.products[0], 34],
        [other.products[0], 4],
      ]);
      const six = await back(s, o.orderId, [[o.products[0], 6]]);
      expect(await refundOf(both)).toBe(20);
      await undo(s, six);
      expect(await owed(s)).toBe(12);
      expect(await refundOf(both)).toBe(8);
    }, 60_000);
  });

  describe("exactly as on master", () => {
    async function unchanged(s: Shop, kept: string, gone: string) {
      const before = await stateOf(kept);
      const done = await undo(s, gone);
      expect(done.status).toBe("CANCELLED");
      expect(await stateOf(kept)).toEqual(before);
      return done;
    }

    it("the stock book says 38, the delivered count 40", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 40, billed: 6 }], { booked: 38 });
      const kept = await back(s, o.orderId, [[o.products[0], 34]]);
      await unchanged(s, kept, await back(s, o.orderId, [[o.products[0], 4]]));
    }, 60_000);

    it("the product was taken off the bill and put back with 6", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 40, billed: 6 }]);
      const old = await prisma.orderItem.findUniqueOrThrow({ where: { id: o.lineIds[0] } });
      const again = await prisma.orderItem.create({
        data: {
          tenantId: s.tenantId,
          orderId: o.orderId,
          productId: old.productId,
          name: old.name,
          qty: 6,
          deliveredQty: 6,
          status: "DELIVERED",
          unitPrice: 2,
          subtotal: 12,
        } as any,
      });
      await prisma.invoiceItem.updateMany({
        where: { orderItemId: old.id },
        data: { orderItemId: again.id },
      });
      await prisma.orderItem.update({
        where: { id: old.id },
        data: { status: "CANCELLED", qty: 0 },
      });
      const kept = await back(s, o.orderId, [[o.products[0], 34]]);
      await unchanged(s, kept, await back(s, o.orderId, [[o.products[0], 6]]));
    }, 60_000);

    it('a live "Create Return" on the sale', async () => {
      const { s, o, ids } = await forty(6, 33, 6);
      await prisma.return.create({
        data: {
          tenantId: s.tenantId,
          orderId: o.orderId,
          customerId: s.customerId,
          reason: "EXCESS_ORDER",
          status: "RECEIVED",
          items: {
            create: {
              productId: o.products[0],
              qty: 1,
              reason: "EXCESS_ORDER",
              tenantId: s.tenantId,
            },
          },
        } as any,
      });
      await unchanged(s, ids[0], ids[1]);
    }, 60_000);

    it("a return still held for approval", async () => {
      const { s, ids } = await forty(6, 34, 6);
      await prisma.return.update({
        where: { id: ids[0] },
        data: { holdReason: "OVER_RETURN", status: "RECEIVED" },
      });
      await unchanged(s, ids[0], ids[1]);
    }, 60_000);

    it("credit paid out in cash, on a page that showed nothing: the undo saves and the return keeps its figures", async () => {
      const { s, o, ids } = await forty(6, 34);
      const cn = await prisma.creditNote.findFirstOrThrow({ where: { tenantId: s.tenantId } });
      // the memo is free again, as when its invoice was paid another way, and is paid out
      await prisma.invoicePayment.deleteMany({ where: { creditNoteId: cn.id } });
      await prisma.creditNote.update({
        where: { id: cn.id },
        data: { amountUsed: 0, status: "ISSUED" },
      });
      await paidOut(s, ids[0], 12);
      const six = await back(s, o.orderId, [[o.products[0], 6]]);
      const done = await unchanged(s, ids[0], six);
      expect(done.cashLeft).toBe(12); // new in the answer: the page names it
    }, 60_000);

    it("a walk-in, 3 and 37 back and not paid out yet, undo the 3 on day 100: it saves", async () => {
      const s = await shop({ walkIn: true });
      const o = await sale(s, [{ delivered: 40, billed: 6 }]);
      // a cash refund needs its invoice paid
      await paid(s, o.invoiceId, 12);
      const three = await back(s, o.orderId, [[o.products[0], 3]], "REFUND");
      await back(s, o.orderId, [[o.products[0], 37]], "REFUND");
      await age(o.orderId, 100);
      expect((await undo(s, three)).status).toBe("CANCELLED");
    }, 60_000);
  });

  describe("the credit was paid out in cash", () => {
    /** The driver counted fewer pieces than left: the rest was added on the invoice after delivery (W-3364). */
    const raisedFrom = (s: Shop, o: Awaited<ReturnType<typeof sale>>, driver: number) => {
      const of = { orderId: o.orderId, orderItemId: o.lineIds[0], tenantId: s.tenantId };
      return prisma.deliveryMutation.createMany({
        data: [
          { ...of, type: "DELIVERED", quantityDelivered: driver },
          { ...of, type: "ADD_ON", qty: driver, note: RAISED_ON_INVOICE_NOTE },
        ] as any,
      });
    };
    /** 40 (or more) delivered, 6 billed and paid, then two returns; the credit of one of them leaves in cash. */
    async function fortyPaidOut(returns: number[], out = 0, cash = 12, delivered = 40) {
      const s = await shop();
      const o = await sale(s, [{ delivered, billed: 6 }]);
      if (delivered > 40) await raisedFrom(s, o, 40);
      await paid(s, o.invoiceId, 12);
      const ids: string[] = [];
      for (const n of returns) ids.push(await back(s, o.orderId, [[o.products[0], n]]));
      expect(await refundOf(ids[out])).toBeGreaterThanOrEqual(cash);
      await paidOut(s, ids[out], cash);
      return { s, o, ids };
    }
    const bill = async (id: string) => {
      const inv = await prisma.invoice.findUniqueOrThrow({
        where: { id },
        include: { payments: true },
      });
      const live = inv.payments.filter((p) => p.status !== "VOID");
      const due = cents(Number(inv.total) - live.reduce((n, p) => n + Number(p.amount), 0));
      return { total: Number(inv.total), due, status: inv.status };
    };

    it.each([
      { returns: [34, 6], out: 0, cash: 12, gone: 0, owed: 12, credit: null, was: "12.00 owed" },
      { returns: [34, 6], out: 0, cash: 12, gone: 1, owed: 12, credit: null, was: "0.00 owed" },
      { returns: [36, 4], out: 0, cash: 12, gone: 1, owed: 8, credit: 4, was: "0.00 owed" },
      { returns: [4, 36], out: 1, cash: 4, gone: 1, owed: 4, credit: null, was: "refused" },
      // a driver's 40 raised to 50 on the invoice, then cut to 6
      {
        returns: [4, 46],
        out: 1,
        cash: 12,
        gone: 1,
        owed: 12,
        credit: null,
        was: "12.00 owed",
        of: 50,
      },
      { returns: [46, 4], out: 0, cash: 12, gone: 1, owed: 8, credit: 4, was: "0.00 owed", of: 50 },
    ])(
      "$returns back, the $cash.00 of #$out paid out, undo #$gone: $owed.00 owed on either invoice (was $was)",
      async (row) => {
        const { cash } = row;
        for (const onOlder of [false, true]) {
          const { s, o, ids } = await fortyPaidOut(row.returns, row.out, cash, row.of);
          expect(await preview(s, ids[row.gone])).toMatchObject({
            amount: cash,
            inCash: true,
            canBill: true,
            ofOthers: row.gone === row.out ? 0 : cash,
            older: { invoiceId: o.invoiceId, owes: cash, opensAgain: true },
          });
          const done = await pressed(s, ids[row.gone], onOlder);
          expect(await balance(s)).toBe(row.owed);
          expect(done.cashLeft).toBeUndefined();
          expect(done.cashInvoice.amount).toBe(cash);
          const old = await bill(o.invoiceId);
          const fresh = await bill(done.cashInvoice.id);
          expect([old.due, fresh.total, fresh.due]).toEqual(
            onOlder ? [cash, cash, 0] : [0, cash, cash],
          );
          expect(fresh.status).toBe(onOlder ? "PAID" : "SENT");
          const still = await prisma.return.findUniqueOrThrow({
            where: { id: ids[1 - row.gone] },
          });
          const memo =
            still.creditNoteId &&
            (await prisma.creditNote.findUniqueOrThrow({ where: { id: still.creditNoteId } }));
          expect(memo && Number(memo.amount)).toBe(row.credit);
          const refunds = await prisma.customerRefund.findMany({ where: { tenantId: s.tenantId } });
          expect(refunds.map((r) => Number(r.amount))).toEqual([cash]); // the cash itself, once
        }
      },
      120_000,
    );

    it("the preview writes nothing at all, and says what the undo then does", async () => {
      const { s, ids } = await fortyPaidOut([36, 4]);
      const before = await everyRow();
      expect(before.AuditLog).toBeDefined();
      sent = 0;
      const said = await preview(s, ids[1]);
      expect(await everyRow()).toEqual(before);
      expect(sent).toBe(0);
      expect((await pressed(s, ids[1])).cashInvoice.amount).toBe(said.amount);
      expect(await everyRow()).not.toEqual(before);
    }, 60_000);

    it("paid out after the page was read: asks to try again with nothing written, then saves", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 40, billed: 6 }]);
      await paid(s, o.invoiceId, 12);
      const rest = await back(s, o.orderId, [[o.products[0], 36]]);
      const four = await back(s, o.orderId, [[o.products[0], 4]]);
      expect(await preview(s, four)).toBeNull();
      await paidOut(s, rest, 12);
      const before = await everyRow();
      const err = await undo(s, four, undefined, { expectedCash: 0 }).catch((e) => e);
      expect(err.getResponse().code).toBe("RETURN_CANCEL_RETRY");
      expect(await everyRow()).toEqual(before);
      await pressed(s, four);
      expect(await balance(s)).toBe(8);
    }, 60_000);

    it("both returns paid out, 10 and 30 back with 36 billed: one invoice, a line for each", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 40, billed: 36 }]);
      await paid(s, o.invoiceId, 72);
      const ten = await back(s, o.orderId, [[o.products[0], 10]]);
      const thirty = await back(s, o.orderId, [[o.products[0], 30]]);
      await paidOut(s, ten, 20);
      await paidOut(s, thirty, 52);
      expect(await preview(s, thirty)).toMatchObject({ amount: 72, ofOthers: 20 });
      const done = await pressed(s, thirty);
      expect(await balance(s)).toBe(60); // 30 kept; what was paid for them went back in cash
      expect(await refundOf(ten)).toBe(12);
      const items = await prisma.invoiceItem.findMany({
        where: { invoiceId: done.cashInvoice.id },
      });
      expect(items.map((i) => Number(i.subtotal)).sort()).toEqual([20, 52]);
    }, 60_000);

    describe("40 delivered, 36 billed, 10 and 30 back, undo the 30: the 10 are still worth 12.00", () => {
      /** The 10's memo of 20.00, `cash` of it paid out; `money` was paid on the invoice before the returns. */
      async function tenAndThirty(cash: number, money = 72) {
        const s = await shop();
        const o = await sale(s, [{ delivered: 40, billed: 36 }]);
        await paid(s, o.invoiceId, money);
        if (money < 72)
          await prisma.invoice.update({ where: { id: o.invoiceId }, data: { status: "SENT" } });
        const ten = await back(s, o.orderId, [[o.products[0], 10]]);
        const thirty = await back(s, o.orderId, [[o.products[0], 30]]);
        await paidOut(s, ten, cash);
        return { s, o, ten, thirty };
      }
      const memoOf = async (id: string) => {
        const { creditNoteId } = await prisma.return.findUniqueOrThrow({ where: { id } });
        const m = await prisma.creditNote.findUniqueOrThrow({ where: { id: creditNoteId! } });
        return { id: m.id, amount: Number(m.amount), used: Number(m.amountUsed) };
      };

      it.each([
        { cash: 5, removed: false },
        { cash: 12, removed: false },
        { cash: 5, removed: true }, // nobody to bill, and nothing needs billing
      ])(
        "$cash.00 paid out (customer removed: $removed): nothing billed, it stands on the new memo",
        async ({ cash, removed }) => {
          const { s, ten, thirty } = await tenAndThirty(cash);
          if (removed)
            await prisma.customer.update({
              where: { id: s.customerId },
              data: { deletedAt: new Date() },
            });
          expect((await previewed(s, thirty)).cash).toBeNull();
          const done = await pressed(s, thirty);
          expect(done).not.toHaveProperty("cashInvoice");
          expect(done.cashLeft).toBeUndefined();
          expect(await prisma.invoice.count({ where: { tenantId: s.tenantId } })).toBe(1);
          const memo = await memoOf(ten);
          expect(memo).toMatchObject({ amount: 12, used: cash });
          const out = await prisma.customerRefund.findMany({ where: { tenantId: s.tenantId } });
          expect(out.map((r) => [r.creditNoteId, Number(r.amount)])).toEqual([[memo.id, cash]]);
          expect(await balance(s)).toBe(cash - 12); // 30 kept: 60.00, less 72.00 paid, plus the cash
        },
        60_000,
      );

      /** One press that gave what cash the sale had left, and the rest as credit: the row names its sale (W-3198). */
      const inBoth = (s: Shop, id: string, cash: number) =>
        inTenant(s, () => inline.storeCreditInstead(id, userOf(s), cash));
      /** What the return's page and its slip call cash. */
      const cashPaid = (s: Shop, id: string) => returnCashPaid(prisma, s.tenantId, id);
      const cashRows = async (s: Shop) =>
        (
          await prisma.customerRefund.findMany({
            where: { tenantId: s.tenantId },
            orderBy: { amount: "asc" },
          })
        ).map((r) => ({ amount: Number(r.amount), memo: r.creditNoteId, sale: r.orderId }));

      it("5.00 of the 20.00 given in cash stays given: the next cash refund gets only what the sale has left", async () => {
        const s = await shop();
        const o = await sale(s, [{ delivered: 40, billed: 36 }]);
        await paid(s, o.invoiceId, 5);
        await paid(s, o.invoiceId, 67, "CREDIT_CARD");
        const ten = await back(s, o.orderId, [[o.products[0], 10]], "REFUND");
        await inBoth(s, ten, 5);
        const thirty = await back(s, o.orderId, [[o.products[0], 30]]);
        await pressed(s, thirty);
        const { id, ...memo } = await memoOf(ten);
        expect(memo).toEqual({ amount: 12, used: 5 });
        expect(await cashRows(s)).toEqual([{ amount: 5, memo: id, sale: o.orderId }]);
        expect(await cashPaid(s, ten)).toBe(5);

        await paid(s, o.invoiceId, 3); // 3.00 of the card money was cash after all
        await prisma.invoicePayment.updateMany({
          where: { invoiceId: o.invoiceId, method: "CREDIT_CARD" },
          data: { amount: 64 },
        });
        const five = await back(s, o.orderId, [[o.products[0], 5]], "REFUND");
        const err: any = await inBoth(s, five, 8).catch((e) => e);
        expect(err.getResponse()).toMatchObject({ cashLeft: 3 });
        await inBoth(s, five, 3);
        expect((await cashRows(s)).map((r) => r.amount)).toEqual([3, 5]); // 8.00 taken, 8.00 given
      }, 60_000);

      it("15.00 of the 20.00 given in cash is billed: the return is 12.00 of credit, and no cash", async () => {
        const s = await shop();
        const o = await sale(s, [{ delivered: 40, billed: 36 }]);
        await paid(s, o.invoiceId, 15);
        await paid(s, o.invoiceId, 57, "CREDIT_CARD");
        const ten = await back(s, o.orderId, [[o.products[0], 10]], "REFUND");
        await inBoth(s, ten, 15);
        expect(await cashPaid(s, ten)).toBe(15);
        const thirty = await back(s, o.orderId, [[o.products[0], 30]]);
        const done = await pressed(s, thirty);
        expect(done.cashInvoice.amount).toBe(15);
        expect(await memoOf(ten)).toMatchObject({ amount: 12, used: 0 });
        expect(await cashPaid(s, ten)).toBe(0); // or the slip says 15.00 in cash and -3.00 of credit
        expect(await balance(s)).toBe(3); // 30 kept: 60.00, less 72.00 paid, plus the 15.00
      }, 60_000);

      it("one undo, two pay-outs: 20.00 is billed and leaves its sale, 5.00 moves to the new memo and stays", async () => {
        const s = await shop();
        const o = await sale(s, [{ delivered: 40, billed: 26 }]);
        await paid(s, o.invoiceId, 25);
        await paid(s, o.invoiceId, 27, "CREDIT_CARD");
        const first = await back(s, o.orderId, [[o.products[0], 10]], "REFUND");
        const second = await back(s, o.orderId, [[o.products[0], 10]], "REFUND");
        await inBoth(s, second, 20);
        await inBoth(s, first, 5);
        const twenty = await back(s, o.orderId, [[o.products[0], 20]]);
        const done = await pressed(s, twenty);
        expect(done.cashInvoice.amount).toBe(20);
        const { id, ...memo } = await memoOf(first);
        expect(memo).toEqual({ amount: 12, used: 5 });
        expect(await cashRows(s)).toEqual([
          { amount: 5, memo: id, sale: o.orderId },
          { amount: 20, memo: expect.any(String), sale: null },
        ]);
        expect([await cashPaid(s, first), await cashPaid(s, second)]).toEqual([5, 0]);
        expect(await balance(s)).toBe(13); // 20 kept: 40.00, less 52.00 paid, plus the 25.00
      }, 60_000);

      it("the memo had paid the invoice too: 5.00 stays paid out, and only 7.00 is left for the invoice", async () => {
        const { s, o, ten, thirty } = await tenAndThirty(5, 61);
        const said = await previewed(s, thirty);
        const done = await pressed(s, thirty);
        expect(done).not.toHaveProperty("cashInvoice");
        expect(await memoOf(ten)).toMatchObject({ amount: 12, used: 12 });
        expect(said.invoices).toEqual([expect.objectContaining({ amount: 4 })]);
        expect((await bill(o.invoiceId)).due).toBe(4); // 60.00, less 61.00 paid, plus the 5.00
        expect(await balance(s)).toBe(4);
      }, 60_000);

      it("36 of 6 billed back, 5.00 paid out, then all 36 billed: its credit grows, the 5.00 stands on it", async () => {
        const { s, o, ids } = await fortyPaidOut([36, 4], 0, 5);
        const line = { qty: 36, subtotal: 72 };
        await prisma.orderItem.update({ where: { id: o.lineIds[0] }, data: line });
        await prisma.invoiceItem.updateMany({ where: { invoiceId: o.invoiceId }, data: line });
        await prisma.invoice.update({
          where: { id: o.invoiceId },
          data: { subtotal: 72, total: 72, status: "SENT" },
        });
        await pressed(s, ids[1]);
        expect(await memoOf(ids[0])).toMatchObject({ amount: 64, used: 5 });
        expect(await balance(s)).toBe(1); // 4 kept: 8.00, less 12.00 paid, plus the 5.00
      }, 60_000);
    });

    // [invoice owes more, other memos as [was, becomes], new invoice for the cash, balance goes up by]
    it.each([
      { billed: 36, money: 0, returns: [10, 30], out: [], more: 60, memos: [[20, 12]], up: 60 },
      { billed: 6, money: 12, returns: [36, 4], out: [12, 0], cash: 12, memos: [[12, 4]], up: 8 },
      {
        billed: 36,
        money: 72,
        returns: [10, 30],
        out: [20, 52],
        cash: 72,
        memos: [[20, 12]],
        up: 60,
      },
      { billed: 6, money: 0, returns: [6, 34], out: [], more: 12, memos: [[12, null]], up: 12 },
    ])(
      "$billed billed, $returns back, $out paid out, undo the last: the page says every figure before the press",
      async (row) => {
        const { s, o, ids } = await forty(row.billed);
        if (row.money) await paid(s, o.invoiceId, row.money);
        for (const n of row.returns) ids.push(await back(s, o.orderId, [[o.products[0], n]]));
        for (const [i, n] of row.out.entries()) if (n) await paidOut(s, ids[i], n);
        const [due, was] = [(await bill(o.invoiceId)).due, await balance(s)];
        const said = await previewed(s, ids[1]);
        const { invoiceNumber } = await prisma.invoice.findUniqueOrThrow({
          where: { id: o.invoiceId },
        });
        expect(said.invoices).toEqual(
          row.more ? [{ invoiceId: o.invoiceId, invoiceNumber, amount: row.more }] : [],
        );
        expect(said.cash?.amount).toBe(row.cash);
        const amounts = (of: any) =>
          of.memosReplaced.map((m: any) => [m.from.amount, m.to?.amount ?? null]);
        expect(amounts(said)).toEqual(row.memos);
        const done = await pressed(s, ids[1]);
        expect(amounts(done)).toEqual(row.memos);
        expect(done.cashInvoice?.amount).toBe(row.cash);
        expect(cents((await bill(o.invoiceId)).due - due)).toBe(row.more ?? 0);
        expect(cents((await balance(s)) - was)).toBe(row.up);
      },
      60_000,
    );

    it("a walk-in: nobody to bill, so the undo of the other return saves and names the amount", async () => {
      const { s, ids } = await fortyPaidOut([36, 4]);
      await prisma.customer.update({ where: { id: s.customerId }, data: { isWalkIn: true } });
      const before = await stateOf(ids[0]);
      expect(await previewed(s, ids[1])).toMatchObject({ cash: null, cashLeft: 8 });
      expect((await pressed(s, ids[1])).cashLeft).toBe(8);
      expect(await stateOf(ids[0])).toEqual(before);
    }, 60_000);

    it.each([
      { driver: 10, raised: 12, billed: 10, returns: [4, 8], credit: 16, cash: 12, toBill: 2 },
      { driver: 10, raised: 12, billed: 10, returns: [4, 8], credit: 16, cash: 16, toBill: 2 },
      { driver: 40, raised: 50, billed: 25, returns: [4, 46], credit: 92, cash: 42, toBill: 25 },
    ])(
      "a driver's $driver raised to $raised, $billed billed: $returns back, $cash.00 of the last paid out, undone: $cash.00 owed",
      async (row) => {
        const s = await shop();
        const o = await sale(s, [{ delivered: row.raised, billed: row.billed }]);
        await paid(s, o.invoiceId, row.billed * 2);
        const [orderItemId] = o.lineIds;
        await raisedFrom(s, o, row.driver);
        await prisma.orderItem.update({ where: { id: orderItemId }, data: { qty: row.raised } });
        const [first, last] = [
          await back(s, o.orderId, [[o.products[0], row.returns[0]]]),
          // more than was billed so far: RouteFlow asks for a reason and credits all of it
          await back(s, o.orderId, [[o.products[0], row.returns[1]]], undefined, "agreed"),
        ];
        expect([await refundOf(first), await refundOf(last)]).toEqual([8, row.credit]);
        await paidOut(s, last, row.cash);
        const kept = await stateOf(first);
        const done = await pressed(s, last);
        const owes = { total: row.cash, due: row.cash, status: "SENT" };
        expect(await bill(done.cashInvoice.id)).toEqual(owes);
        expect(await stateOf(first)).toEqual(kept); // its 8.00 stay
        const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: orderItemId } });
        const basis = await deliveredBasisByLine(prisma as any, o.orderId);
        expect(billableQtyFromBasis(line, basis) - row.billed).toBe(row.toBill);
      },
      60_000,
    );
  });

  describe("on the same sale", () => {
    it("free goods: 10 at 2.00 and 2 free, 4 and 8 back, undo the 4: 8.00 owed", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 10, billed: 10 }]);
      const productId = o.products[0];
      const free = { tenantId: s.tenantId, productId, qty: 2, unitPrice: 0, subtotal: 0 };
      const { orderId, invoiceId } = o;
      const line = await prisma.orderItem.create({
        data: { ...free, orderId, name: "Widget", deliveredQty: 2, status: "DELIVERED" } as any,
      });
      await prisma.invoiceItem.create({
        data: { ...free, invoiceId, orderItemId: line.id, description: "Widget" } as any,
      });
      await prisma.stockMovement.create({
        data: {
          tenantId: s.tenantId,
          productId,
          type: "SALE",
          quantity: -2,
          reference: orderStockReference(orderId),
          notes: "CREATE",
        } as any,
      });
      const four = await back(s, orderId, [[productId, 4]]);
      const eight = await back(s, orderId, [[productId, 8]]);
      expect(await owed(s)).toBe(0);
      const before = await stateOf(eight);
      await undo(s, four);
      expect(await owed(s)).toBe(8);
      expect(await stateOf(eight)).toEqual(before);
    }, 60_000);

    it("RED a return saved before its request was kept: the typed 1.00 stays", async () => {
      const s = await shop();
      const o = await sale(s, [{ delivered: 40, billed: 36 }]);
      const ten = await back(s, o.orderId, [[o.products[0], 10, 1]]);
      await prisma.return.update({ where: { id: ten }, data: { capturePayload: Prisma.DbNull } });
      await undo(s, await back(s, o.orderId, [[o.products[0], 30]]));
      expect(await refundOf(ten)).toBe(6);
    }, 60_000);

    it("RED a memo somebody typed on the sale's invoice isn't touched", async () => {
      const { s, o, ids } = await forty(6, 6, 34);
      const typed = await prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: o.invoiceId,
          creditNoteNumber: `CN-TYPED-${RUN}`,
          amount: 3,
          reason: "Goodwill",
          status: "ISSUED",
        } as any,
      });
      await undo(s, ids[1]);
      expect(await prisma.creditNote.findUniqueOrThrow({ where: { id: typed.id } })).toEqual(typed);
      expect(await owed(s)).toBe(9); // 12.00 less the 3.00
    }, 60_000);
  });

  it("RED two undos at once both save, and no one deadlocks", async () => {
    const { s, ids } = await forty(20, 10, 10, 10, 10);
    const done = await Promise.all([undo(s, ids[1]), undo(s, ids[2])]);
    expect(done.map((d) => d.status)).toEqual(["CANCELLED", "CANCELLED"]);
    // 20 kept, 20 billed: nothing is credited any more
    expect(await owed(s)).toBe(40);
  }, 60_000);

  it("RED ten returns redone in one undo stay far below the transaction limit", async () => {
    const s = await shop();
    const lines = Array.from({ length: 10 }, () => ({ delivered: 4, billed: 2 }));
    const o = await sale(s, lines);
    for (const p of o.products) await back(s, o.orderId, [[p, 2]]);
    const rest = await back(
      s,
      o.orderId,
      o.products.map((p) => [p, 2] as [string, number]),
    );
    expect(await owed(s)).toBe(0);
    const start = Date.now();
    const done = await undo(s, rest);
    const ms = Date.now() - start;
    console.log(`W-3361 ten returns redone in ${ms} ms`);
    expect(await owed(s)).toBe(40);
    expect(done.memosReplaced).toHaveLength(10);
    expect(ms).toBeLessThan(7_500);
  }, 120_000);
});
