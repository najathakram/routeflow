/**
 * W-3361 PR 1: undoing a "Record return" settles the sale's other returns. A sale's credit is price x (billed minus kept), so with
 * 40 delivered, 6 billed at 2.00 and 34 back, the 6 pieces kept are the 6 billed ones: 12.00 is owed.
 * Real Postgres, the real services; run through the DB lane (jest.db.config.js). RED = wrong on the base before this change.
 */
import { randomUUID } from "crypto";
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
import { recordRefund } from "../refunds/refund-writer";
import { orderStockReference } from "../orders/order-stock";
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
  const undo = (s: Shop, id: string, role?: "TENANT_ADMIN" | "OPERATOR"): Promise<any> =>
    inTenant(s, () => inline.cancel(id, userOf(s, role)));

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
      expect(done).not.toHaveProperty("memosReplaced");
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

    it("credit paid out in cash: the undo saves and the return keeps its figures", async () => {
      const { s, o, ids } = await forty(6, 34);
      const cn = await prisma.creditNote.findFirstOrThrow({ where: { tenantId: s.tenantId } });
      // the memo is free again, as when its invoice was paid another way, and is paid out
      await prisma.invoicePayment.deleteMany({ where: { creditNoteId: cn.id } });
      await prisma.creditNote.update({
        where: { id: cn.id },
        data: { amountUsed: 0, status: "ISSUED" },
      });
      await inTenant(s, () =>
        recordRefund(
          prisma as any,
          {
            tenantId: s.tenantId,
            customerId: s.customerId,
            sourceKind: "CREDIT_NOTE",
            sourceId: cn.id,
            amount: 12,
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
      const six = await back(s, o.orderId, [[o.products[0], 6]]);
      const done = await unchanged(s, ids[0], six);
      expect(done.cashLeft).toBe(12); // new in the answer: the page names it
    }, 60_000);

    it("a walk-in, 3 and 37 back and not paid out yet, undo the 3 on day 100: it saves", async () => {
      const s = await shop({ walkIn: true });
      const o = await sale(s, [{ delivered: 40, billed: 6 }]);
      // a cash refund needs its invoice paid
      await prisma.invoice.update({ where: { id: o.invoiceId }, data: { status: "PAID" } });
      await prisma.invoicePayment.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: o.invoiceId,
          amount: 12,
          method: "CASH",
          status: "PAID",
        } as any,
      });
      const three = await back(s, o.orderId, [[o.products[0], 3]], "REFUND");
      await back(s, o.orderId, [[o.products[0], 37]], "REFUND");
      await age(o.orderId, 100);
      expect((await undo(s, three)).status).toBe("CANCELLED");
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
