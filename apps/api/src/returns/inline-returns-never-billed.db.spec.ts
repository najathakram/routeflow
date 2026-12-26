/**
 * F8 (INV-RET record, point 6; L-427; owner box R3 = A, 12-01): an INLINE return of pieces that were delivered but never
 * billed credits nothing for them and puts them back in stock, the same rule a STANDARD return follows (B1458, IF-1S
 * Amendment 1 pin 2). Before the fix the inline quote never read the billed split: the pieces past the billed line became an
 * unreferenced chunk credited at the product's price.
 *
 * Fixture (one named customer, test tenant, acme placeholders): a DELIVERED order whose line of P was delivered 10 and cut to
 * a bill of 8 afterwards (`qty` 8, `deliveredQty` 10; the IF-1S Amendment 1 shape), and its SENT invoice of 8 at 10.00 (80.00).
 *
 * SA plan-w1475 Lens ruling (12-02): the CREATING ROLE decides the order. A driver takes never-billed pieces first (the truck
 * rule, SA-1328 widened); every other role is billed first and takes them only from what is past the billed lines. Both read
 * the order's ONE gap (`never-billed-gap.ts`), and the capture freezes what it took on `ReturnItem.neverBilledQty` (pieces).
 *
 *   NB-1  (red, the record's case "delivered 10, billed 8, inline return 10", office captor): 80.00, never 100.00; stock +10;
 *         2 pieces frozen as never billed.
 *   NB-1d the same case, driver captor at a stop of its own run: 80.00, stock +10.
 *   NB-2  a driver returns 2: 0.00, `neverBilledQty` 2, stock +2.
 *   NB-3  an office captor returns 2: credits 20.00 (billed first), nothing frozen, stock +2.
 *   NB-4  two driver captures of 2 share ONE gap: the first is 0.00, the second credits 20.00.
 *   NB-5  a truck receive after an inline capture took the gap freezes 0 (the receive reads the same gap).
 *   NB-6  Amendment 2 guard: an INLINE return on the order, refunded and carrying `neverBilledQty`, never enters the
 *         never-invoiced pool; a STANDARD refunded return beside it does (the positive control).
 *   NB-7  a boxed line (pack 12): delivered 2 boxes, billed 1 box at 120.00. A driver returns 1 piece at 0.00 (never billed),
 *         then an office captor returns 12 pieces at 120.00 (billed first), with no unreferenced chunk.
 *   NB-8  #4943 R-1357: packs 48 and 60, a driver's whole-piece take freezes whole pieces at 0.00 (4, 2, 20).
 *
 * Run via `npm run local:test:db` (compose Postgres) - collected only by jest.db.config.js.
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
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";
import { freezeFromGap, readNeverBilledGap } from "./never-billed-gap";
import { freezeNeverBilled } from "./never-billed-split";
import { orderStockReference } from "../orders/order-stock";
import { priorBilledOnOrder } from "./prior-billed";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "F8 - an inline return of never-billed pieces credits 0.00 and restocks, real Postgres",
  () => {
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let inline: any;
    let quoteService: InlineReturnsQuoteService;
    const tenantIds: string[] = [];
    let seq = 0;
    let numSeq = 0;
    let keySeq = 0;

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      const anyMethod = new Proxy(
        {},
        {
          get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()),
        },
      );
      const numbering = {
        reserveNext: jest.fn().mockImplementation(async () => `N-F8-${RUN}-${++numSeq}`),
      };
      const mod = await Test.createTestingModule({
        providers: [
          CreditNotesService,
          RegulatedLedgerService,
          CommissionEngineService,
          AuditService,
          { provide: PrismaService, useValue: prisma },
          {
            provide: EntitlementsService,
            useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
          },
          { provide: RouteFlowGateway, useValue: anyMethod },
          { provide: NumberingService, useValue: numbering },
        ],
      }).compile();
      const systemConfig = new SystemConfigService(
        prisma,
        new EncryptionService({ get: () => undefined } as any),
      );
      quoteService = new InlineReturnsQuoteService(prisma, systemConfig);
      inline = Object.assign(Object.create(InlineReturnsService.prototype), {
        prisma,
        gateway: anyMethod,
        ledger: mod.get(RegulatedLedgerService),
        creditNotes: mod.get(CreditNotesService),
        numbering,
        addonService: { hasAddon: async () => true },
        quoteService,
        idempotency: new IdempotencyService(),
      });
    }, 120_000);

    afterAll(async () => {
      const swallow = () => undefined; // a failed cleanup must never mask a test's result
      for (const tenantId of tenantIds) {
        const where = { where: { tenantId } };
        await prisma.orderCreditNote.deleteMany(where).catch(swallow);
        await prisma.returnItem.deleteMany(where).catch(swallow);
        await prisma.return.deleteMany(where).catch(swallow);
        await prisma.creditNoteItem.deleteMany(where).catch(swallow);
        await prisma.creditNote.deleteMany(where).catch(swallow);
        await prisma.invoicePayment.deleteMany(where).catch(swallow);
        await prisma.invoiceItem.deleteMany(where).catch(swallow);
        await prisma.invoice.deleteMany(where).catch(swallow);
        await prisma.orderItem.deleteMany(where).catch(swallow);
        await prisma.order.deleteMany(where).catch(swallow);
        await prisma.routeRunStop.deleteMany(where).catch(swallow);
        await prisma.routeRun.deleteMany(where).catch(swallow);
        await prisma.routeStop.deleteMany(where).catch(swallow);
        await prisma.route.deleteMany(where).catch(swallow);
        await prisma.driver.deleteMany(where).catch(swallow);
        await prisma.stockMovement.deleteMany({ where: { product: { tenantId } } }).catch(swallow);
        await prisma.product.deleteMany(where).catch(swallow);
        await prisma.customer.deleteMany(where).catch(swallow);
        await prisma.user.deleteMany(where).catch(swallow);
        await prisma.auditLog.deleteMany(where).catch(swallow);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
      await prisma?.$disconnect();
    }, 120_000);

    /**
     * A named customer with one DELIVERED sale of P: delivered 10, billed 8 at 10.00 on a SENT invoice (80.00). The order rides
     * an IN_PROGRESS run of a driver whose stop is this customer's, so the same seed serves an office and a driver captor.
     */
    async function seed(
      label: string,
      o: {
        pack?: number;
        dropped?: { billed: number; left: number };
        cut?: { billed: number; delivered: number; price: number };
      } = {},
    ) {
      // pack 12: the line is 1 box billed of 2 delivered at 120.00 a box; else 8 pieces billed of 10 at 10.00
      const pack = o.pack ?? null;
      // B1531b: a product dropped from the draft: its line is CANCELLED (qty 0), an invoice item still names it for `billed`
      // pieces, and `left` pieces went out of stock on the order's SALE rows
      const dropped = o.dropped;
      const billedQty = dropped ? dropped.billed : (o.cut?.billed ?? (pack ? 1 : 8));
      const deliveredQty = dropped ? 0 : (o.cut?.delivered ?? (pack ? 2 : 10));
      const unitPrice = o.cut?.price ?? (pack ? 120 : 10);
      const total = billedQty * unitPrice;
      seq += 1;
      const slug = assertTestTenant(
        `qa-f8nb-${RUN}-${seq}-${label}`,
        "inline-returns-never-billed.db.spec.ts",
      );
      const tenant = await prisma.tenant.create({ data: { slug, name: `f8 ${slug}` } });
      tenantIds.push(tenant.id);
      const tenantId = tenant.id;
      const operator = await prisma.user.create({
        data: {
          email: `${slug}-op@example.invalid`,
          username: `${slug}-op`,
          role: "OPERATOR",
          tenantId,
        },
      });
      const driverUser = await prisma.user.create({
        data: {
          email: `${slug}-dr@example.invalid`,
          username: `${slug}-dr`,
          role: "DRIVER",
          tenantId,
        },
      });
      const driver = await prisma.driver.create({
        data: { userId: driverUser.id, tenantId } as any,
      });
      const buyer = await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
      });
      const customer = await prisma.customer.create({
        data: {
          userId: buyer.id,
          businessName: `acme store ${label}`,
          contactName: `acme buyer ${label}`,
          tenantId,
        } as any,
      });
      const route = await prisma.route.create({
        data: { name: `acme route ${slug}`, tenantId } as any,
      });
      const routeStop = await prisma.routeStop.create({
        data: { routeId: route.id, stopNumber: 1, tenantId } as any,
      });
      const routeRun = await prisma.routeRun.create({
        data: {
          routeId: route.id,
          driverId: driver.id,
          status: "IN_PROGRESS",
          scheduledDate: new Date(),
          tenantId,
        } as any,
      });
      const routeRunStop = await prisma.routeRunStop.create({
        data: {
          routeRunId: routeRun.id,
          routeStopId: routeStop.id,
          customerId: customer.id,
          stopNumber: 1,
          status: "IN_PROGRESS",
          podPhotoUrls: [],
          tenantId,
        } as any,
      });
      const product = await prisma.product.create({
        data: {
          tenantId,
          name: `acme widget ${slug}`,
          unit: "each",
          pricePerUnit: 10,
          currentStock: 0,
          unitsPerBox: pack,
        } as any,
      });
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderNumber: `ORD-F8-${RUN}-${seq}`,
          subtotal: total,
          tax: 0,
          total,
          status: "DELIVERED",
          routeRunId: routeRun.id,
        } as any,
      });
      const line = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          name: product.name,
          qty: dropped ? 0 : billedQty,
          deliveredQty,
          status: dropped ? "CANCELLED" : "DELIVERED",
          unitPrice,
          subtotal: total,
          unitsPerBox: pack,
        } as any,
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-F8-${RUN}-${seq}`,
          status: "SENT",
          subtotal: total,
          taxAmount: 0,
          total,
          issueDate: new Date(),
        } as any,
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          orderItemId: line.id,
          productId: product.id,
          description: "Widget",
          // a boxed sale's invoice line carries its split (qty in pieces): the order's pack is proven from it
          ...(pack
            ? { qty: billedQty * pack, boxes: billedQty, pieces: 0, unitsPerBox: pack }
            : { qty: billedQty }),
          unitPrice,
          subtotal: total,
        } as any,
      });
      if (dropped)
        await prisma.stockMovement.create({
          data: {
            tenantId,
            productId: product.id,
            type: "SALE",
            quantity: -dropped.left,
            reference: orderStockReference(order.id),
            notes: "CREATE",
          } as any,
        });
      return {
        tenantId,
        operatorId: operator.id,
        driverUserId: driverUser.id,
        routeRunStopId: routeRunStop.id,
        customerId: customer.id,
        productId: product.id,
        orderId: order.id,
        lineId: line.id,
      };
    }
    type Seed = Awaited<ReturnType<typeof seed>>;
    type Captor = "OPERATOR" | "DRIVER";

    const userOf = (s: Seed, role: Captor) => ({
      sub: role === "DRIVER" ? s.driverUserId : s.operatorId,
      username: role.toLowerCase(),
      role: role as any,
      status: "ACTIVE" as any,
      forcePasswordChange: false,
      tenantId: s.tenantId,
      tenantSlug: "x",
    });
    const stopOf = (s: Seed, role: Captor) =>
      role === "DRIVER" ? { routeRunStopId: s.routeRunStopId } : {};
    const inTenant = (s: Seed, fn: () => Promise<any>): Promise<any> =>
      tenantCtx.run(s.tenantId, fn) as Promise<any>;
    const quote = (s: Seed, pieces: number, role: Captor = "OPERATOR") =>
      inTenant(s, () =>
        quoteService.quote(
          {
            customerId: s.customerId,
            items: [{ productId: s.productId, boxes: 0, pieces }],
            ...stopOf(s, role),
          } as any,
          userOf(s, role) as any,
        ),
      );
    const capture = (s: Seed, pieces: number, role: Captor = "OPERATOR") =>
      inTenant(s, () =>
        inline.capture(
          {
            customerId: s.customerId,
            orderId: s.orderId,
            items: [{ productId: s.productId, qty: pieces, boxes: 0, pieces }],
            returnKey: `f8-${RUN}-${++keySeq}`,
            resolution: "STORE_CREDIT",
            ...stopOf(s, role),
          },
          userOf(s, role),
        ),
      );
    const stockOf = async (s: Seed) =>
      Number((await prisma.product.findUniqueOrThrow({ where: { id: s.productId } })).currentStock);
    const frozenOf = async (returnId: string) =>
      (await prisma.returnItem.findMany({ where: { returnId } })).reduce(
        (n, i) => n + Number(i.neverBilledQty ?? 0),
        0,
      );
    const retOf = (r: any) => r?.ret ?? r;
    const creditOf = (r: any) => Number(retOf(r)?.creditSubtotal);

    it("NB-1 delivered 10, billed 8, inline return 10 (office captor): 80.00 (never 100.00), stock +10, 2 frozen", async () => {
      const s = await seed("ten");
      const q = await quote(s, 10);
      expect(q.total).toBe(80);
      const r = await capture(s, 10);
      expect(creditOf(r)).toBe(80);
      expect(await stockOf(s)).toBe(10);
      expect(await frozenOf(retOf(r).id)).toBe(2);
    }, 60_000);

    it("NB-1d the same return by a driver at its own stop: 80.00, stock +10, 2 frozen", async () => {
      const s = await seed("tendr");
      const q = await quote(s, 10, "DRIVER");
      expect(q.total).toBe(80);
      const r = await capture(s, 10, "DRIVER");
      expect(creditOf(r)).toBe(80);
      expect(await stockOf(s)).toBe(10);
      expect(await frozenOf(retOf(r).id)).toBe(2);
    }, 60_000);

    it("NB-2 a driver returns 2: never-billed first, 0.00, neverBilledQty 2, stock +2", async () => {
      const s = await seed("dr2");
      const q = await quote(s, 2, "DRIVER");
      expect(q.total).toBe(0);
      const r = await capture(s, 2, "DRIVER");
      expect(creditOf(r)).toBe(0);
      expect(await frozenOf(retOf(r).id)).toBe(2);
      expect(await stockOf(s)).toBe(2);
    }, 60_000);

    it("NB-3 an office captor returns 2: billed first, credits 20.00, nothing frozen, stock +2", async () => {
      const s = await seed("op2");
      const q = await quote(s, 2);
      expect(q.total).toBe(20);
      const r = await capture(s, 2);
      expect(creditOf(r)).toBe(20);
      expect(await frozenOf(retOf(r).id)).toBe(0);
      expect(await stockOf(s)).toBe(2);
    }, 60_000);

    it("W-3157 T6: 40 handed over, 6 billed at 2.00, an office Record return of 34: 0.00, 34 frozen, shelf +34; saved twice is one return", async () => {
      const s = await seed("w3157", { cut: { billed: 6, delivered: 40, price: 2 } });
      expect((await quote(s, 34)).total).toBe(0);
      const dto = {
        customerId: s.customerId,
        orderId: s.orderId,
        items: [{ productId: s.productId, qty: 34, boxes: 0, pieces: 34 }],
        returnKey: `f8-${RUN}-w3157`,
        resolution: "STORE_CREDIT",
      };
      const save = () => inTenant(s, () => inline.capture(dto, userOf(s, "OPERATOR")));
      const r = await save();
      await save();
      expect(creditOf(r)).toBe(0);
      expect(await frozenOf(retOf(r).id)).toBe(34);
      expect(await stockOf(s)).toBe(34);
      expect(await prisma.return.count({ where: { tenantId: s.tenantId } })).toBe(1);
    }, 60_000);

    it("W-3157 R-4740: a paid sale sent as a cash refund: all never billed saves with nothing to pay; part billed refunds that part", async () => {
      for (const [back, credit, pending] of [
        [34, 0, false],
        [40, 12, true],
      ] as const) {
        const s = await seed(`cash${back}`, { cut: { billed: 6, delivered: 40, price: 2 } });
        await prisma.invoice.updateMany({
          where: { orderId: s.orderId },
          data: { status: "PAID" },
        });
        const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId: s.orderId } });
        await prisma.invoicePayment.create({
          data: { tenantId: s.tenantId, invoiceId: invoice.id, amount: 12, method: "CASH" } as any,
        });
        const r = await inTenant(s, () =>
          inline.capture(
            {
              customerId: s.customerId,
              orderId: s.orderId,
              items: [{ productId: s.productId, qty: back, boxes: 0, pieces: back }],
              returnKey: `f8-${RUN}-cash${back}`,
              resolution: "REFUND",
            },
            userOf(s, "OPERATOR"),
          ),
        );
        expect([creditOf(r), retOf(r).refundPending, await stockOf(s)]).toEqual([
          credit,
          pending,
          back,
        ]);
        expect(await prisma.creditNote.count({ where: { tenantId: s.tenantId } })).toBe(0);
      }
    }, 60_000);

    it("NB-4 two driver captures of 2 share ONE gap: the first is 0.00, the second credits 20.00", async () => {
      const s = await seed("twice");
      const first = await capture(s, 2, "DRIVER");
      expect(creditOf(first)).toBe(0);
      const second = await capture(s, 2, "DRIVER");
      expect(creditOf(second)).toBe(20);
      expect(await frozenOf(retOf(second).id)).toBe(0);
      expect(await stockOf(s)).toBe(4);
    }, 60_000);

    it("NB-5 a truck receive after an inline capture took the gap reads the same gap and freezes 0", async () => {
      const s = await seed("truck");
      await capture(s, 2, "DRIVER");
      const frozen = await inTenant(s, async () => {
        const gap = await readNeverBilledGap(prisma, s.orderId);
        return freezeNeverBilled(
          [{ id: "truck", productId: s.productId, qty: 2, sourceOrderItemId: s.lineId }],
          gap.lines,
          gap.basis,
          gap.others,
          gap.invoiced,
          gap.offLine,
        ).get("truck");
      });
      expect(frozen ?? 0).toBe(0);
    }, 60_000);

    it("NB-6 Amendment 2 guard: an INLINE row with neverBilledQty on the order never enters the never-invoiced pool", async () => {
      const s = await seed("amend2");
      const r = await capture(s, 10);
      expect(await frozenOf(retOf(r).id)).toBe(2);
      // the INLINE row matches every refund arm but its kind: on this order, REFUNDED, refundedAt set
      const ret = await prisma.return.update({
        where: { id: retOf(r).id },
        data: { status: "REFUNDED", refundedAt: new Date() },
      });
      expect(ret.kind).toBe("INLINE");
      expect(ret.orderId).toBe(s.orderId);
      // the positive control: a STANDARD refunded return of 1 piece on the same order
      await prisma.return.create({
        data: {
          tenantId: s.tenantId,
          orderId: s.orderId,
          customerId: s.customerId,
          reason: "DAMAGED",
          kind: "STANDARD",
          status: "REFUNDED",
          refundedAt: new Date(),
          items: {
            create: [
              {
                tenantId: s.tenantId,
                productId: s.productId,
                sourceOrderItemId: s.lineId,
                qty: 1,
              },
            ],
          },
        } as any,
      });
      const prior = await inTenant(s, () => priorBilledOnOrder(prisma as any, s.orderId));
      expect(prior.refunded).toHaveLength(1);
      expect(prior.refunded[0].map((i: any) => Number(i.qty))).toEqual([1]);
    }, 60_000);

    it("NB-7 boxed (pack 12), delivered 2 boxes, billed 1 at 120.00: a driver's 1 piece is 0.00, then an office 12 pieces is 120.00", async () => {
      const s = await seed("boxed", { pack: 12 });
      const first = await capture(s, 1, "DRIVER");
      expect(creditOf(first)).toBe(0);
      expect(await frozenOf(retOf(first).id)).toBe(1);
      const q = await quote(s, 12);
      expect(q.total).toBe(120);
      // every chunk names its invoice line or is the never-billed take: nothing priced off the books
      expect(q.chunks.filter((c: any) => !c.sourceInvoiceItemId && !c.neverBilled)).toEqual([]);
      const second = await capture(s, 12);
      expect(creditOf(second)).toBe(120);
      expect(await frozenOf(retOf(second).id)).toBe(0);
      expect(await stockOf(s)).toBe(13);
    }, 60_000);

    // #4943 (SA ruling 2026-12-05): the INLINE door reads master's B1531b rule through the one reader.
    it("NB-9 inline T8b: a product dropped from the draft, 4 billed on a cancelled line and 10 left the shelf: a driver's 10 are 4 at the invoice price and 6 at 0.00", async () => {
      const s = await seed("t8b", { dropped: { billed: 4, left: 10 } });
      const q = await quote(s, 10, "DRIVER");
      expect(q.total).toBe(40); // red on a pool that ignores what the invoice charged: all 10 never billed, total 0
      const r = await capture(s, 10, "DRIVER");
      expect(creditOf(r)).toBe(40);
      expect(await frozenOf(retOf(r).id)).toBe(6); // red: 10
      expect(await stockOf(s)).toBe(10);
    }, 60_000);

    it("NB-10 an INLINE split on a dropped product comes off the pool an office STANDARD freeze reads: nothing is left to freeze", async () => {
      const s = await seed("t8b-std", { dropped: { billed: 4, left: 10 } });
      const r = await capture(s, 6, "DRIVER");
      expect(await frozenOf(retOf(r).id)).toBe(6);
      const frozen = await inTenant(s, async () => {
        const gap = await readNeverBilledGap(prisma, s.orderId, { excludeReturnId: "none" });
        // the receive's office freeze (droppedOnly keeps only the product's own shelf gap): INLINE rows are in `others`
        return freezeFromGap(gap, [{ id: "std", productId: s.productId, qty: 6 }]).get("std");
      });
      expect(frozen ?? 0).toBe(0); // red: 6 (the INLINE split was not read, so the same 6 pieces froze twice)
    }, 60_000);

    // #4943 R-1357 (SA conformance note): on packs 48 and 60 a whole-piece request froze a fraction of a piece (4 -> 3.984,
    // 2 -> 1.98, 20 -> 19.98) and the rest of that piece was credited.
    it.each([
      [48, 4],
      [60, 2],
      [60, 20],
    ])(
      "NB-8 boxed (pack %i), 1 box never billed: a driver's %i pieces are 0.00 and freeze as whole pieces",
      async (pack, pieces) => {
        const s = await seed("boxed", { pack });
        const ret = await capture(s, pieces, "DRIVER");
        expect(creditOf(ret)).toBe(0);
        const frozen = await frozenOf(retOf(ret).id);
        expect(frozen).toBe(pieces);
        expect(Number.isInteger(frozen)).toBe(true);
      },
      60_000,
    );
  },
);
