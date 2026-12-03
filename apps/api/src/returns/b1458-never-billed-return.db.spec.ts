/**
 * B1458 (W-1447 PR-A) on REAL Postgres: a return of pieces that were never delivered (so never billed) is neither refunded nor
 * reversed in the tax ledger, and the split is frozen at receive.
 *
 * Fixture (one tenant per case): a regulated product at $5, ONE DELIVERED order with a line ordered 12, an office evidence row
 * of 10 (delivered 10), ONE PAID invoice billing 10 x $5 = $50, and the SALE ledger row for the 10.
 *   T1   a driver's STANDARD return of 2, received by an OPERATOR (SA-1328 1b): stock +2, neverBilledQty 2, no REVERSAL row,
 *        preview $0.00, refund $0.00 with the never-delivered line and no credit note.   master: refund 10.00, REVERSAL -2
 *   T1a  the STANDARD create stores the creating user and role: DRIVER / OPERATOR / CUSTOMER.  master: null
 *   T1c  a driver's return from BEFORE PR-A (role null on the row): billed first, refund 10.00 (master's behaviour, a pin)
 *   T2   a buyer's return of 2: billed first, refund 10.00, REVERSAL -2 (a pin)
 *   T4   an order with no evidence rows (billed 12 of 12), a driver's return of 4: never-billed 0, refund 20.00 (a pin)
 *   T5   a delivered correction 12 -> 10 through the real `restateLineEvidence`, then a driver's return of 2: refund 0.00, no
 *        REVERSAL                                                                                   master: refund 10.00
 *   T6   the split is FROZEN: receive the driver's return (2 never billed), then the line is delivered and billed in full (12),
 *        then refund: still 0.00                                                       master: 10.00 (and a live derive: 10.00)
 *   T10  SA-1420 (a): an invoice SENT for 12, evidence 10, a truck return of 2: 10.00 and a REVERSAL of 2 (B-1)
 *   T11  SA-1420 (c): invoiced 11, evidence 10, a return of 2: 1 never billed, 1 refunded at 5.00
 *        (SA-1420 (b), invoiced 10 and delivered 10, is T1)
 *   T9   a cash refund of a wholly never-billed return records 0.00 with the line, unpaid invoice or not
 *   T8   the CHECKs: a split above qty, below 0, or NaN is refused by the database
 *   T7   the remaining cap: driver's returns of 2 then 1 on 10/12; the first freezes 2, the second freezes 0 and refunds 5.00
 *                                                                                               master: the first refunds 10.00
 * Each money assert names the amount. A throwaway `qa-b1458-<run>-<n>` tenant per case (`assertTestTenant`), deleted in FK
 * order. Collected only by `jest.db.config.js`; run with `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { ReturnsService } from "./returns.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { restateLineEvidence } from "../orders/delivered-line-correction";
import { readNeverBilledGap, takeNeverBilledPieces } from "./never-billed-gap";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const NEVER_DELIVERED_LINE =
  "2 pieces of B1458 product were never delivered, so there's nothing to refund for them. They're back in stock.";

describeDb(
  "B1458 a return of never-delivered pieces is not refunded or reversed (real Postgres)",
  () => {
    const run = randomUUID().slice(0, 8);
    let tenantCtx: TenantContextService;
    let prisma: PrismaService;
    let returns: ReturnsService;
    const tenantIds: string[] = [];
    let seq = 0;
    let cnSeq = 0;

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
      const mod = await Test.createTestingModule({
        providers: [
          CreditNotesService,
          ReturnsService,
          RegulatedLedgerService,
          CommissionEngineService,
          AuditService,
          { provide: PrismaService, useValue: prisma },
          {
            provide: EntitlementsService,
            useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
          },
          { provide: RouteFlowGateway, useValue: anyMethod },
          {
            provide: NumberingService,
            useValue: {
              reserveNext: jest.fn().mockImplementation(async () => `CN-1458-${run}-${++cnSeq}`),
            },
          },
        ],
      }).compile();
      returns = mod.get(ReturnsService);
    }, 120_000);

    afterAll(async () => {
      const swallow = () => undefined;
      for (const tenantId of tenantIds) {
        const where = { where: { tenantId } };
        await prisma.regulatedSalesLedger.deleteMany(where).catch(swallow);
        await prisma.stockMovement.deleteMany(where).catch(swallow);
        await prisma.returnItem.deleteMany(where).catch(swallow);
        await prisma.return.deleteMany(where).catch(swallow);
        await prisma.creditNoteItem.deleteMany(where).catch(swallow);
        await prisma.orderCreditNote.deleteMany(where).catch(swallow);
        await prisma.creditNote.deleteMany(where).catch(swallow);
        await prisma.invoicePayment.deleteMany(where).catch(swallow);
        await prisma.invoiceItem.deleteMany(where).catch(swallow);
        await prisma.invoice.deleteMany(where).catch(swallow);
        await prisma.deliveryMutation.deleteMany(where).catch(swallow);
        await prisma.orderItem.deleteMany(where).catch(swallow);
        await prisma.order.deleteMany(where).catch(swallow);
        await prisma.product.deleteMany(where).catch(swallow);
        await prisma.trackedCategory.deleteMany(where).catch(swallow);
        await prisma.customer.deleteMany(where).catch(swallow);
        await prisma.user.deleteMany(where).catch(swallow);
        await prisma.auditLog.deleteMany(where).catch(swallow);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
      await prisma?.$disconnect();
    }, 120_000);

    /** delivered: the office evidence row's figure (null = no evidence row at all); billed: the invoice line's qty. */
    async function seed(
      label: string,
      opts: {
        delivered: number | null;
        billed: number;
        paid?: boolean;
        /** REG-F8R3 9: a box-count line (this pack on the line, no split) */
        linePack?: number;
        /** REG-F8R3 9: the invoice's items for the line (default one item of `billed`) */
        billedItems?: number[];
      },
    ) {
      seq += 1;
      const slug = assertTestTenant(
        `qa-b1458-${run}-${seq}-${label}`,
        "b1458-never-billed-return.db.spec.ts",
      );
      const tenant = await prisma.tenant.create({ data: { slug, name: `b1458 ${slug}` } });
      tenantIds.push(tenant.id);
      const tenantId = tenant.id;
      const mkUser = (role: string) =>
        prisma.user.create({
          data: {
            email: `${role.toLowerCase()}-${slug}@example.invalid`,
            username: `${role}-${slug}`,
            role,
            tenantId,
          } as any,
        });
      const buyer = await mkUser("CUSTOMER");
      const driver = await mkUser("DRIVER");
      const operator = await mkUser("OPERATOR");
      const customer = await prisma.customer.create({
        data: { userId: buyer.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
      });
      const category = await prisma.trackedCategory.create({
        data: { name: `Regulated ${slug}`, taxType: "NONE", tenantId } as any,
      });
      const product = await prisma.product.create({
        data: {
          tenantId,
          name: "B1458 product",
          unit: "each",
          pricePerUnit: 5,
          trackedCategoryId: category.id,
          currentStock: 100,
        } as any,
      });
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderNumber: `ORD-1458-${run}-${seq}`,
          subtotal: opts.billed * 5,
          total: opts.billed * 5,
          status: "DELIVERED",
        } as any,
      });
      const line = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          name: product.name,
          position: 0,
          status: "DELIVERED",
          qty: 12,
          unitPrice: 5,
          subtotal: 60,
          trackedCategoryId: category.id,
          ...(opts.linePack ? { qty: 10, subtotal: 50, unitsPerBox: opts.linePack } : {}),
        } as any,
      });
      const evidence =
        opts.delivered == null
          ? null
          : await prisma.deliveryMutation.create({
              data: {
                orderId: order.id,
                orderItemId: line.id,
                productId: product.id,
                type: "DELIVERED",
                quantityDelivered: opts.delivered,
                tenantId,
              },
            });
      const amount = opts.billed * 5;
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-1458-${run}-${seq}`,
          status: opts.paid === false ? "SENT" : "PAID",
          subtotal: amount,
          taxAmount: 0,
          discount: 0,
          total: amount,
        },
      });
      if (opts.paid !== false)
        await prisma.invoicePayment.create({
          data: { tenantId, invoiceId: invoice.id, amount, method: "CASH", status: "PAID" },
        });
      const itemQtys = opts.billedItems ?? [opts.billed];
      let invoiceItem: { id: string } | undefined;
      for (const q of itemQtys) {
        const created = await prisma.invoiceItem.create({
          data: {
            tenantId,
            invoiceId: invoice.id,
            orderItemId: line.id,
            productId: product.id,
            description: "B1458 product",
            qty: q,
            unitPrice: 5,
            subtotal: q * 5,
            trackedCategoryId: category.id,
          } as any,
        });
        invoiceItem ??= created;
      }
      if (!invoiceItem) throw new Error("seed: no invoice item");
      await prisma.regulatedSalesLedger.create({
        data: {
          tenantId,
          trackedCategoryId: category.id,
          entryType: "SALE",
          orderId: order.id,
          orderItemId: line.id,
          invoiceId: invoice.id,
          invoiceItemId: invoiceItem.id,
          qty: opts.billed,
          unitBasisQty: opts.billed,
          netSales: amount,
          categoryTax: 0,
          soldAt: new Date(),
          periodBucket: new Date().toISOString().slice(0, 7),
        },
      });
      return {
        tenantId,
        orderId: order.id,
        productId: product.id,
        lineId: line.id,
        invoiceId: invoice.id,
        invoiceItemId: invoiceItem.id,
        evidenceId: evidence?.id ?? null,
        users: { CUSTOMER: buyer.id, DRIVER: driver.id, OPERATOR: operator.id } as Record<
          string,
          string
        >,
      };
    }
    type Seed = Awaited<ReturnType<typeof seed>>;

    const inTenant = <T>(s: Seed, fn: () => Promise<T>) => tenantCtx.run(s.tenantId, fn);
    const operator = (s: Seed) => ({ sub: s.users.OPERATOR, role: "OPERATOR" }) as any;

    /** create as `role`, approve, receive as the OPERATOR (the receiver's role is never the origin, SA-1328 1b). */
    async function createAndReceive(s: Seed, role: string, qty: number) {
      const created: any = await inTenant(s, () =>
        returns.create(
          { orderId: s.orderId, reason: "EXCESS_ORDER", items: [{ productId: s.productId, qty }] },
          s.users[role],
          role,
        ),
      );
      await inTenant(s, () => returns.approve(created.id));
      await inTenant(s, () => returns.receive(created.id, s.users.OPERATOR));
      return created.id as string;
    }

    async function refund(s: Seed, returnId: string) {
      const res: any = await inTenant(s, () =>
        returns.processRefund(returnId, { method: "CREDIT_NOTE" } as any, operator(s)),
      );
      const row = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
      return {
        res,
        amount: Number(row.refundAmount ?? 0),
        status: row.status,
        creditNoteId: row.creditNoteId,
      };
    }

    const reversals = (returnId: string) =>
      prisma.regulatedSalesLedger.findMany({ where: { returnId, entryType: "REVERSAL" } as any });
    const itemOf = async (returnId: string) =>
      (await prisma.returnItem.findFirstOrThrow({ where: { returnId } })) as any;
    const stockOf = async (s: Seed) =>
      Number((await prisma.product.findUniqueOrThrow({ where: { id: s.productId } })).currentStock);
    const estimateOf = async (s: Seed, returnId: string) =>
      Number(((await inTenant(s, () => returns.findOne(returnId))) as any).refundEstimate);

    it("T1: a driver's return of 2 never-delivered pieces: stock +2, nothing reversed, preview and refund 0.00", async () => {
      const s = await seed("t1", { delivered: 10, billed: 10 });
      const before = await stockOf(s);
      const id = await createAndReceive(s, "DRIVER", 2);

      expect((await stockOf(s)) - before).toBe(2); // the pieces really came back
      expect(Number((await itemOf(id)).neverBilledQty)).toBe(2); // master: undefined (no column)
      expect(await reversals(id)).toHaveLength(0); // master: 1 row of -2
      expect(await estimateOf(s, id)).toBe(0); // master: 10

      const r = await refund(s, id);
      expect(r.amount).toBe(0); // master: 10.00
      expect(r.creditNoteId).toBeNull();
      expect(r.status).toBe("REFUNDED");
      expect((r.res.unbilledItems ?? []).map((u: any) => u.message)).toEqual([
        NEVER_DELIVERED_LINE,
      ]);
    }, 60_000);

    it("T1a: the STANDARD create stores who created the return and in which role", async () => {
      const s = await seed("t1a", { delivered: 10, billed: 10 });
      for (const role of ["DRIVER", "OPERATOR", "CUSTOMER"]) {
        const created: any = await inTenant(s, () =>
          returns.create(
            {
              orderId: s.orderId,
              reason: "EXCESS_ORDER",
              items: [{ productId: s.productId, qty: 1 }],
            },
            s.users[role],
            role,
          ),
        );
        const row: any = await prisma.return.findUniqueOrThrow({ where: { id: created.id } });
        expect({ by: row.capturedById, role: row.capturedRole }).toEqual({
          by: s.users[role],
          role,
        }); // master: nulls
      }
    }, 60_000);

    it("T1c: a driver's return from before PR-A (no stored role) stays billed first: refund 10.00", async () => {
      const s = await seed("t1c", { delivered: 10, billed: 10 });
      const created: any = await inTenant(s, () =>
        returns.create(
          {
            orderId: s.orderId,
            reason: "EXCESS_ORDER",
            items: [{ productId: s.productId, qty: 2 }],
          },
          s.users.DRIVER,
          "DRIVER",
        ),
      );
      await prisma.return.update({
        where: { id: created.id },
        data: { capturedById: null, capturedRole: null },
      });
      await inTenant(s, () => returns.approve(created.id));
      await inTenant(s, () => returns.receive(created.id, s.users.OPERATOR));

      expect(Number((await itemOf(created.id)).neverBilledQty ?? 0)).toBe(0);
      expect((await reversals(created.id)).map((r: any) => Number(r.qty))).toEqual([-2]);
      expect((await refund(s, created.id)).amount).toBe(10);
    }, 60_000);

    it("T2: a buyer's return of 2 is billed first: refund 10.00, REVERSAL -2", async () => {
      const s = await seed("t2", { delivered: 10, billed: 10 });
      const id = await createAndReceive(s, "CUSTOMER", 2);
      expect(Number((await itemOf(id)).neverBilledQty ?? 0)).toBe(0);
      expect((await reversals(id)).map((r: any) => Number(r.qty))).toEqual([-2]);
      expect((await refund(s, id)).amount).toBe(10);
    }, 60_000);

    it("T4: an order with no evidence rows bills in full: a driver's return of 4 refunds 20.00", async () => {
      const s = await seed("t4", { delivered: null, billed: 12 });
      const id = await createAndReceive(s, "DRIVER", 4);
      expect(Number((await itemOf(id)).neverBilledQty ?? 0)).toBe(0);
      expect((await refund(s, id)).amount).toBe(20);
    }, 60_000);

    it("T5: after a delivered correction 12 -> 10, a driver's return of 2 refunds 0.00 and reverses nothing", async () => {
      const s = await seed("t5", { delivered: 12, billed: 10 });
      const rows = await prisma.deliveryMutation.findMany({ where: { orderId: s.orderId } });
      await prisma.$transaction((tx) =>
        restateLineEvidence(
          tx,
          { orderId: s.orderId, tenantId: s.tenantId, evidence: rows as any },
          { id: s.lineId, productId: s.productId },
          10,
          "OFFICE",
          12,
        ),
      );
      expect(
        Number(
          (await prisma.deliveryMutation.findFirstOrThrow({ where: { orderId: s.orderId } }))
            .quantityDelivered,
        ),
      ).toBe(10);

      const id = await createAndReceive(s, "DRIVER", 2);
      expect(await reversals(id)).toHaveLength(0); // master: 1 row of -2
      expect((await refund(s, id)).amount).toBe(0); // master: 10.00
    }, 60_000);

    it("T6: the split is frozen at receive: billing the line in full afterwards does not move it (refund 0.00)", async () => {
      const s = await seed("t6", { delivered: 10, billed: 10 });
      const id = await createAndReceive(s, "DRIVER", 2);
      // the line is later delivered and billed in full: a live derive would now find nothing never billed
      await prisma.deliveryMutation.update({
        where: { id: s.evidenceId! },
        data: { quantityDelivered: 12 },
      });
      await prisma.invoiceItem.update({
        where: { id: s.invoiceItemId },
        data: { qty: 12, subtotal: 60 } as any,
      });
      await prisma.invoice.update({
        where: { id: s.invoiceId },
        data: { subtotal: 60, total: 60 },
      });

      expect(Number((await itemOf(id)).neverBilledQty)).toBe(2);
      expect((await refund(s, id)).amount).toBe(0); // master and a live derive: 10.00
    }, 60_000);

    it("T7: the remaining cap: driver's returns of 2 then 1 freeze 2 then 0; the second refunds 5.00", async () => {
      const s = await seed("t7", { delivered: 10, billed: 10 });
      const first = await createAndReceive(s, "DRIVER", 2);
      const second = await createAndReceive(s, "DRIVER", 1);
      expect(Number((await itemOf(first)).neverBilledQty)).toBe(2);
      expect(Number((await itemOf(second)).neverBilledQty ?? 0)).toBe(0);
      expect((await refund(s, first)).amount).toBe(0); // master: 10.00
      expect((await refund(s, second)).amount).toBe(5);
      expect((await reversals(second)).map((r: any) => Number(r.qty))).toEqual([-1]);
    }, 60_000);

    it("T8: the CHECKs refuse a split above qty or below 0, and a NaN (SA-B 7253541476)", async () => {
      const s = await seed("t8", { delivered: 10, billed: 10 });
      const id = await createAndReceive(s, "DRIVER", 2);
      const item = await itemOf(id);
      await expect(
        prisma.returnItem.update({ where: { id: item.id }, data: { neverBilledQty: 3 } as any }),
      ).rejects.toThrow(/ReturnItem_neverBilledQty_range/); // master: accepted (no column, no CHECK)
      await expect(
        prisma.returnItem.update({ where: { id: item.id }, data: { neverBilledQty: -1 } as any }),
      ).rejects.toThrow(/ReturnItem_neverBilledQty_range/);
      await expect(
        prisma.$executeRawUnsafe(
          `UPDATE "ReturnItem" SET "neverBilledQty" = 'NaN'::numeric WHERE id = $1`,
          item.id,
        ),
      ).rejects.toThrow(/ReturnItem_neverBilledQty_not_nan/);
      expect(Number((await itemOf(id)).neverBilledQty)).toBe(2);
    }, 60_000);

    it("T9: a cash refund of a wholly never-billed truck return records 0.00 with the line, even on an unpaid invoice (R-404 MINOR 4)", async () => {
      const s = await seed("t9", { delivered: 10, billed: 10, paid: false });
      const id = await createAndReceive(s, "DRIVER", 2);
      const res: any = await inTenant(s, () =>
        returns.processRefund(
          id,
          { method: "EXTERNAL_REFUND", tender: "CASH" } as any,
          operator(s),
        ),
      ); // master: refused (the invoice is not paid in full) for a 10.00 refund
      const row = await prisma.return.findUniqueOrThrow({ where: { id } });
      expect(Number(row.refundAmount ?? 0)).toBe(0);
      expect(row.status).toBe("REFUNDED");
      expect((res.unbilledItems ?? []).map((u: any) => u.message)).toEqual([NEVER_DELIVERED_LINE]);
    }, 60_000);

    it("T10 SA-1420 (a): an invoice SENT for 12 before a short delivery of 10, a truck return of 2: a 10.00 credit and a REVERSAL of 2", async () => {
      const s = await seed("t10", { delivered: 10, billed: 12, paid: false });
      const id = await createAndReceive(s, "DRIVER", 2);
      expect(Number((await itemOf(id)).neverBilledQty ?? 0)).toBe(0); // evidence-only head: 2
      expect((await reversals(id)).map((r: any) => Number(r.qty))).toEqual([-2]); // head: none
      const r = await refund(s, id);
      expect(r.amount).toBe(10); // head: 0.00
      expect(r.creditNoteId).not.toBeNull();
    }, 60_000);

    it("T11 SA-1420 (c): invoiced 11, delivered 10, a truck return of 2: 1 piece never billed, 1 refunded at 5.00", async () => {
      const s = await seed("t11", { delivered: 10, billed: 11 });
      const id = await createAndReceive(s, "DRIVER", 2);
      expect(Number((await itemOf(id)).neverBilledQty)).toBe(1);
      expect((await reversals(id)).map((r: any) => Number(r.qty))).toEqual([-1]);
      const r = await refund(s, id);
      expect(r.amount).toBe(5);
      expect((r.res.unbilledItems ?? []).map((u: any) => u.message)).toEqual([
        "1 piece of B1458 product was never delivered, so there's nothing to refund for it. It's back in stock.",
      ]);
    }, 60_000);

    it("REG-F8R3 9: a single-unit unknown pack (box-count line billed across 2 items), line of 10, 6 delivered and charged: a driver's STANDARD return of 4 freezes 4; the INLINE take is 0", async () => {
      // SA plan-w1475 amendment 05:25Z (R-1380 at 41429a0f23): the pack basis comes from the real standardPackBases.
      const s = await seed("f8r3-9", {
        delivered: 6, // 10 left, 6 delivered and charged: 4 never charged
        billed: 6,
        linePack: 12,
        billedItems: [3, 3],
      });
      const gap = await inTenant(s, () => readNeverBilledGap(prisma as any, s.orderId));
      expect(gap.packBases.get(s.productId)).toMatchObject({ unknown: true, singleUnit: true });
      expect(takeNeverBilledPieces(gap, s.productId, 4)).toBe(0); // the INLINE door never guesses (pin)
      const id = await createAndReceive(s, "DRIVER", 4);
      expect(Number((await itemOf(id)).neverBilledQty)).toBe(4); // head 41429a0f23: 0
    }, 60_000);
  },
);
