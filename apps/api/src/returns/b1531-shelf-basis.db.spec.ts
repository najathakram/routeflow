/**
 * B1531 on REAL Postgres: a draft invoice saved before a truck return lowers the order line to what was billed (the
 * invoice-to-order back-sync, `recomputeOrderFromInvoices`), while the order's SALE rows still show every piece that left
 * the shelf. The return cap and the never-billed gap both read the line's qty, so the return of the goods that came back on
 * the truck was refused, or its never-delivered pieces froze as billed and were refunded.
 *
 * Fixture (one tenant per case): a product at $5, ONE order with one line, an office evidence row for what the customer
 * kept, ONE invoice for what was billed, and the order's SALE row for the 10 that left the shelf
 * (`reference = orderStockReference(orderId)`). `lineQty` is the line as the save leaves it (lowered to the bill); the
 * "unsaved" twins keep it at 10, as an order looks when nobody saved its draft.
 *
 *   REG-B1531 refused  10 left, 0 kept, billed 0, line 0: a driver's return of 10 (named line) is taken: stock +10,
 *                      neverBilledQty 10, refund 0.00.        master: refused "Return qty exceeds what is left on this line: 0."
 *   REG-B1531 short    10 left, 6 kept, billed 6, line 6: a driver's return of 4 (pooled, and named line) freezes 4 never
 *                      billed, refund 0.00.                   master: neverBilledQty null, refund 20.00
 *   pin  unsaved       the same short order with its line still 10: 4 frozen, refund 0.00 (today's behaviour)
 *   pin  mirror        10 left, 10 kept, billed 10, line 10: a driver's return of 10 freezes 0 and refunds 50.00
 *   pin  office        the short order, saved and unsaved, an OPERATOR's return of 4 (billed first): the same refund both ways
 *   pin  no SALE rows  an order whose SALE rows are absent (an untracked product, an old reference) keeps today's line basis
 *                      (the known residual: with no stock truth there is nothing to read the shelf from)
 *   REG-B1531 two lines  one product on TWO lines of the same pack (6 kept and billed on A, 4 never delivered on B), saved
 *                      (B lowered to 0), 10 left: a driver's return of 4 freezes 4 never billed, refund 0.00
 *                                                         master: neverBilledQty null, refund 20.00
 *   pin  mixed packs   a product on a split line and a box-unaware line (different packs): today's 409 stands
 *   REG-B1531 unresolved  a legacy box-unaware line whose pack nothing proves (SA-161 line unit), with SALE rows: a
 *                      driver's return is refused 409 RETURN_BASIS_UNRESOLVED.  master: taken, priced as billed
 *   pin  unresolved office  the same order, an OPERATOR's return only refuses (2 over the line's 1) or caps (1 is taken,
 *                      billed first): no never-billed split, refund no more than the 5.00 billed
 *   REG-B1531 dropped  refused at the door after delivery, dropped from the draft (the recompute CANCELS its line: qty 0, no
 *                      invoice line), 10 left: a driver's return of 10 is taken, stock +10, neverBilledQty 10, refund 0.00;
 *                      an office return of 10 is taken too, stock +10.   master: 400 "was not in the original order"
 *
 * A throwaway `qa-b1531-<run>-<n>` tenant per case (`assertTestTenant`), deleted in FK order. Collected only by
 * `jest.db.config.js`; run with `npm run local:test:db`.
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
import { orderStockReference } from "../orders/order-stock";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb(
  "B1531 a draft saved before a truck return keeps the shelf basis (real Postgres)",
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
              reserveNext: jest.fn().mockImplementation(async () => `CN-1531-${run}-${++cnSeq}`),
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
        await prisma.customer.deleteMany(where).catch(swallow);
        await prisma.user.deleteMany(where).catch(swallow);
        await prisma.auditLog.deleteMany(where).catch(swallow);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
      await prisma?.$disconnect();
    }, 120_000);

    /**
     * left: the pieces the order's SALE row booked out (0 = no SALE row); kept: the office evidence figure; billed: the
     * invoice line's qty; lineQty: the order line's qty (lowered to `billed` by a saved draft, else still the ordered 10).
     */
    async function seed(
      label: string,
      o: { left: number; kept: number; billed: number; lineQty: number; orderStatus?: string },
    ) {
      return seedOrder(label, {
        left: o.left,
        orderStatus: o.orderStatus,
        lines: [{ qty: o.lineQty, kept: o.kept, billed: o.billed }],
      });
    }

    /**
     * One order, one product, any number of lines. A line may carry a pack shape: `boxes`/`pieces` (a split line, which
     * counts pieces), `unitsPerBox` (the sale-time snapshot), and `linkInvoice: false` for an invoice item that names no line.
     */
    interface LineSpec {
      qty: number;
      kept: number;
      billed: number;
      boxes?: number;
      pieces?: number;
      unitsPerBox?: number;
      linkInvoice?: boolean;
      /** dropped from the draft: the recompute CANCELS the line (qty 0, split cleared) and bills no invoice line for it */
      dropped?: boolean;
      /** B1531b: what left on the line (`OrderItem.deliveredQty`) */
      deliveredQty?: number;
      /** R-920 MINOR 2: a catalog line stores no name of its own */
      noName?: boolean;
    }
    interface OrderSpec {
      left: number;
      lines: LineSpec[];
      orderStatus?: string;
      productPack?: number;
      /** B1531b: the order's one invoice (default PAID when it bills money, else SENT) */
      invoiceStatus?: "DRAFT" | "SENT" | "PAID";
      /** B1531b: a second product on the same order and invoice */
      second?: { left: number; lines: LineSpec[] };
    }
    async function seedOrder(label: string, o: OrderSpec) {
      seq += 1;
      const slug = assertTestTenant(
        `qa-b1531-${run}-${seq}-${label}`,
        "b1531-shelf-basis.db.spec.ts",
      );
      const tenant = await prisma.tenant.create({ data: { slug, name: `b1531 ${slug}` } });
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
      const mkProduct = (name: string, pack?: number) =>
        prisma.product.create({
          data: {
            tenantId,
            name,
            unit: "each",
            pricePerUnit: 5,
            currentStock: 90,
            ...(pack ? { unitsPerBox: pack } : {}),
          } as any,
        });
      const product = await mkProduct("B1531 product", o.productPack);
      const product2 = o.second ? await mkProduct("B1531 acme second") : null;
      const groups = [
        { product, left: o.left, lines: o.lines },
        ...(o.second && product2
          ? [{ product: product2, left: o.second.left, lines: o.second.lines }]
          : []),
      ];
      const billedTotal = groups.flatMap((g) => g.lines).reduce((n, l) => n + l.billed, 0);
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderNumber: `ORD-1531-${run}-${seq}`,
          subtotal: billedTotal * 5,
          total: billedTotal * 5,
          status: o.orderStatus ?? "DELIVERED",
        } as any,
      });
      const lineIdsOf: string[][] = [];
      let position = 0;
      for (const g of groups) {
        const ids: string[] = [];
        for (const l of g.lines) {
          const line = await prisma.orderItem.create({
            data: {
              tenantId,
              orderId: order.id,
              productId: g.product.id,
              ...(l.noName ? {} : { name: g.product.name }),
              position: position++,
              status: l.dropped ? "CANCELLED" : l.qty > 0 ? "DELIVERED" : "PENDING",
              qty: l.qty,
              unitPrice: 5,
              subtotal: l.qty * 5,
              ...(l.boxes != null ? { boxes: l.boxes } : {}),
              ...(l.pieces != null ? { pieces: l.pieces } : {}),
              ...(l.unitsPerBox != null ? { unitsPerBox: l.unitsPerBox } : {}),
              ...(l.deliveredQty != null ? { deliveredQty: l.deliveredQty } : {}),
            } as any,
          });
          ids.push(line.id);
          await prisma.deliveryMutation.create({
            data: {
              orderId: order.id,
              orderItemId: line.id,
              productId: g.product.id,
              type: "DELIVERED",
              quantityDelivered: l.kept,
              tenantId,
            },
          });
        }
        lineIdsOf.push(ids);
      }
      const lineIds = lineIdsOf[0];
      const amount = billedTotal * 5;
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-1531-${run}-${seq}`,
          status: o.invoiceStatus ?? (amount > 0 ? "PAID" : "SENT"),
          subtotal: amount,
          taxAmount: 0,
          discount: 0,
          total: amount,
        },
      });
      if (amount > 0 && (o.invoiceStatus ?? "PAID") === "PAID")
        await prisma.invoicePayment.create({
          data: { tenantId, invoiceId: invoice.id, amount, method: "CASH", status: "PAID" },
        });
      for (const [gi, g] of groups.entries()) {
        // a dropped line bills nothing, unless the fixture bills it (linked to the cancelled line, or on no line)
        for (const [i, l] of g.lines.entries())
          if (!l.dropped || l.billed > 0)
            await prisma.invoiceItem.create({
              data: {
                tenantId,
                invoiceId: invoice.id,
                ...(l.linkInvoice === false ? {} : { orderItemId: lineIdsOf[gi][i] }),
                productId: g.product.id,
                description: g.product.name,
                qty: l.billed,
                unitPrice: 5,
                subtotal: l.billed * 5,
              } as any,
            });
        if (g.left > 0)
          await prisma.stockMovement.create({
            data: {
              tenantId,
              productId: g.product.id,
              type: "SALE",
              quantity: -g.left,
              reference: orderStockReference(order.id),
              notes: "CREATE",
            } as any,
          });
      }
      return {
        tenantId,
        orderId: order.id,
        invoiceId: invoice.id,
        productId: product.id,
        productId2: product2?.id ?? "",
        lineId: lineIds[0],
        lineIds,
        users: { CUSTOMER: buyer.id, DRIVER: driver.id, OPERATOR: operator.id } as Record<
          string,
          string
        >,
      };
    }
    type Seed = Awaited<ReturnType<typeof seed>>;

    const inTenant = <T>(s: Seed, fn: () => Promise<T>) => tenantCtx.run(s.tenantId, fn);

    /** create as `role` (pooled, or naming the line), approve, receive as the OPERATOR, refund as store credit. */
    async function returnOf(s: Seed, role: string, qty: number, named = false) {
      const created: any = await inTenant(s, () =>
        returns.create(
          {
            orderId: s.orderId,
            reason: "EXCESS_ORDER",
            items: [{ productId: s.productId, qty, ...(named ? { orderItemId: s.lineId } : {}) }],
          },
          s.users[role],
          role,
        ),
      );
      await inTenant(s, () => returns.approve(created.id));
      await inTenant(s, () => returns.receive(created.id, s.users.OPERATOR));
      await inTenant(s, () =>
        returns.processRefund(
          created.id,
          { method: "CREDIT_NOTE" } as any,
          {
            sub: s.users.OPERATOR,
            role: "OPERATOR",
          } as any,
        ),
      );
      const item: any = await prisma.returnItem.findFirstOrThrow({
        where: { returnId: created.id },
      });
      const row = await prisma.return.findUniqueOrThrow({ where: { id: created.id } });
      return {
        neverBilled: item.neverBilledQty == null ? null : Number(item.neverBilledQty),
        refund: Number(row.refundAmount ?? 0),
      };
    }
    const stockOf = async (s: Seed) =>
      Number((await prisma.product.findUniqueOrThrow({ where: { id: s.productId } })).currentStock);

    it("REG-B1531 refused: 10 left, 0 kept, billed 0, draft saved (line 0): a driver's return of 10 is taken, never billed, refund 0.00", async () => {
      const s = await seed("refused", {
        left: 10,
        kept: 0,
        billed: 0,
        lineQty: 0,
        orderStatus: "REFUSED",
      });
      const before = await stockOf(s);
      const r = await returnOf(s, "DRIVER", 10, true); // master: 400 "Return qty exceeds what is left on this line: 0."
      expect(r).toEqual({ neverBilled: 10, refund: 0 });
      expect((await stockOf(s)) - before).toBe(10);
    }, 60_000);

    it.each([
      ["pooled", false],
      ["named line", true],
    ])(
      "REG-B1531 short (%s): 10 left, 6 kept, billed 6, draft saved (line 6): a driver's return of 4 freezes 4 never billed, refund 0.00",
      async (_label, named) => {
        const s = await seed("short", { left: 10, kept: 6, billed: 6, lineQty: 6 });
        const before = await stockOf(s);
        const r = await returnOf(s, "DRIVER", 4, named as boolean);
        expect(r).toEqual({ neverBilled: 4, refund: 0 }); // master: { neverBilled: null, refund: 20 }
        expect((await stockOf(s)) - before).toBe(4);
      },
      60_000,
    );

    it("pin (unsaved): the same short order with its line still 10 freezes 4 and refunds 0.00", async () => {
      const s = await seed("unsaved", { left: 10, kept: 6, billed: 6, lineQty: 10 });
      expect(await returnOf(s, "DRIVER", 4)).toEqual({ neverBilled: 4, refund: 0 });
    }, 60_000);

    it("pin (mirror): 10 left, 10 kept, billed 10: a driver's return of 10 is all billed and refunds 50.00", async () => {
      const s = await seed("mirror", { left: 10, kept: 10, billed: 10, lineQty: 10 });
      expect(await returnOf(s, "DRIVER", 10)).toEqual({ neverBilled: null, refund: 50 });
    }, 60_000);

    it("pin (office): an OPERATOR's return of 4 on the short order refunds the same, saved or not", async () => {
      const saved = await seed("office-saved", { left: 10, kept: 6, billed: 6, lineQty: 6 });
      const unsaved = await seed("office-unsaved", { left: 10, kept: 6, billed: 6, lineQty: 10 });
      const a = await returnOf(saved, "OPERATOR", 4);
      const b = await returnOf(unsaved, "OPERATOR", 4);
      expect(a).toEqual(b);
      expect(a.neverBilled).toBeNull(); // an office return is billed first (SA-1328)
    }, 60_000);

    it("pin (no SALE rows): with nothing booked out, the line's own qty stays the basis (the return of 4 on line 0 is refused)", async () => {
      const s = await seed("nosale", {
        left: 0,
        kept: 0,
        billed: 0,
        lineQty: 0,
        orderStatus: "REFUSED",
      });
      await expect(returnOf(s, "DRIVER", 4, true)).rejects.toThrow(
        "Return qty exceeds what is left on this line: 0.",
      );
    }, 60_000);

    it("REG-B1531 two lines (same pack): 6 kept and billed on A, 4 never delivered on B, saved (B 0), 10 left: a driver's return of 4 freezes 4 never billed, refund 0.00", async () => {
      const s = await seedOrder("twolines", {
        left: 10,
        lines: [
          { qty: 6, kept: 6, billed: 6 },
          { qty: 0, kept: 0, billed: 0 },
        ],
      });
      expect(await returnOf(s, "DRIVER", 4)).toEqual({ neverBilled: 4, refund: 0 }); // master: { neverBilled: null, refund: 20 }
    }, 60_000);

    it("pin (mixed packs): a product on a split line and a box-unaware line keeps today's 409 (no single pack)", async () => {
      const s = await seedOrder("mixed", {
        left: 12,
        productPack: 6,
        lines: [
          { qty: 6, kept: 6, billed: 6, boxes: 1, pieces: 0, unitsPerBox: 6 },
          { qty: 1, kept: 1, billed: 1, unitsPerBox: 6 },
        ],
      });
      await expect(returnOf(s, "DRIVER", 1)).rejects.toMatchObject({ status: 409 });
    }, 60_000);

    it("REG-B1531 unresolved: a legacy box-unaware line no evidence sizes (line unit), with SALE rows: a driver's return is refused 409 RETURN_BASIS_UNRESOLVED", async () => {
      const s = await seedOrder("unresolved", {
        left: 12,
        productPack: 6,
        lines: [{ qty: 1, kept: 1, billed: 1, unitsPerBox: 6, linkInvoice: false }],
      });
      const before = await stockOf(s);
      const err: any = await returnOf(s, "DRIVER", 1).then(
        () => "taken",
        (e) => e,
      ); // master: "taken", priced as billed
      expect(err?.response?.code).toBe("RETURN_BASIS_UNRESOLVED");
      expect(err?.response?.message).toMatch(/^B1531 product: /); // the line's name, not the product id
      expect(err?.status).toBe(409);
      expect(await stockOf(s)).toBe(before);
    }, 60_000);

    it.each([["DRIVER"], ["OPERATOR"]])(
      "REG-B1531 dropped (%s): refused at the door after delivery and dropped from the draft (line CANCELLED, qty 0, no invoice line), 10 left: the return of 10 is taken and restocks 10",
      async (role) => {
        const s = await seedOrder(`dropped-${role.toLowerCase()}`, {
          left: 10,
          lines: [{ qty: 0, kept: 0, billed: 0, dropped: true }],
        });
        const before = await stockOf(s);
        const created: any = await inTenant(s, () =>
          returns.create(
            {
              orderId: s.orderId,
              reason: "EXCESS_ORDER",
              items: [{ productId: s.productId, qty: 10, unit: "PIECES" }],
            },
            s.users[role],
            role,
          ),
        ); // master: 400 "Product <id> was not in the original order"
        await inTenant(s, () => returns.approve(created.id));
        await inTenant(s, () => returns.receive(created.id, s.users.OPERATOR));
        expect((await stockOf(s)) - before).toBe(10);
        const item: any = await prisma.returnItem.findFirstOrThrow({
          where: { returnId: created.id },
        });
        const refund = () =>
          inTenant(s, () =>
            returns.processRefund(
              created.id,
              { method: "CREDIT_NOTE" } as any,
              {
                sub: s.users.OPERATOR,
                role: "OPERATOR",
              } as any,
            ),
          );
        // B1531b ruling 3: a product with no live line is frozen never billed for every role (was: the office item stayed
        // billed first and its refund was refused RETURN_NOTHING_BILLED, the stuck return)
        expect(Number(item.neverBilledQty)).toBe(10); // never billed, all of it
        await refund(); // credits 0.00
        const row = await prisma.return.findUniqueOrThrow({ where: { id: created.id } });
        expect(Number(row.refundAmount ?? 0)).toBe(0);
      },
      60_000,
    );

    it("pin (unresolved office): on the same legacy order an OPERATOR's return can only refuse or cap: never a never-billed split, never above billed", async () => {
      const s = await seedOrder("unresolved-office", {
        left: 12,
        productPack: 6,
        lines: [{ qty: 1, kept: 1, billed: 1, unitsPerBox: 6, linkInvoice: false }],
      });
      // 2 against the line's 1 is refused on today's line-unit cap, and nothing is written
      await expect(returnOf(s, "OPERATOR", 2)).rejects.toThrow(/exceeds remaining returnable qty/);
      expect(await prisma.return.count({ where: { tenantId: s.tenantId } })).toBe(0);
      // what it takes freezes nothing as never billed and pays no more than was billed (1 x 5.00)
      const r = await returnOf(s, "OPERATOR", 1);
      expect(r.neverBilled).toBeNull();
      expect(r.refund).toBeLessThanOrEqual(5);
    }, 60_000);

    // ── B1531b PR 1a: returns of products dropped from the draft (decision 2026-12-01, box-2 option A words) ──────────

    /** The refusal a call ends in (its status, code and message), or "taken". */
    const outcome = async (p: Promise<unknown>) =>
      p.then(
        () => "taken" as const,
        (e: any) => ({
          status: e?.status,
          code: e?.response?.code,
          message: String(e?.response?.message ?? e?.message ?? ""),
        }),
      );
    const createAs = (s: Seed, role: string, items: any[]) =>
      inTenant(s, () =>
        returns.create({ orderId: s.orderId, reason: "EXCESS_ORDER", items }, s.users[role], role),
      ) as Promise<any>;
    const dropped = (o: Partial<LineSpec> = {}): LineSpec => ({
      qty: 0,
      kept: 0,
      billed: 0,
      dropped: true,
      ...o,
    });
    const receiveAndRefund = async (s: Seed, id: string) => {
      await inTenant(s, () => returns.approve(id));
      await inTenant(s, () => returns.receive(id, s.users.OPERATOR));
      return inTenant(s, () =>
        returns.processRefund(
          id,
          { method: "CREDIT_NOTE" } as any,
          {
            sub: s.users.OPERATOR,
            role: "OPERATOR",
          } as any,
        ),
      ) as Promise<any>;
    };
    const itemsOf = (id: string) =>
      prisma.returnItem.findMany({ where: { returnId: id }, orderBy: { productId: "asc" } });
    const reversalsOf = (id: string) =>
      prisma.regulatedSalesLedger.count({ where: { returnId: id, entryType: "REVERSAL" } as any });

    it("R-920 MINOR 2: the basis refusal names a catalog line (no name of its own) by its product, never its id", async () => {
      const s = await seedOrder("minor2", {
        left: 12,
        productPack: 6,
        lines: [{ qty: 1, kept: 1, billed: 1, unitsPerBox: 6, linkInvoice: false, noName: true }],
      });
      const got: any = await outcome(createAs(s, "DRIVER", [{ productId: s.productId, qty: 1 }]));
      expect(got.code).toBe("RETURN_BASIS_UNRESOLVED");
      expect(got.message).toMatch(/^B1531 product: /);
      expect(got.message).not.toContain(s.productId);
    }, 60_000);

    it("REG-B1531b T3 office mixed return: the dropped product is frozen never billed, the live product stays billed first", async () => {
      const s = await seedOrder("t3-mixed", {
        left: 10,
        lines: [dropped()],
        second: { left: 10, lines: [{ qty: 10, kept: 6, billed: 6, deliveredQty: 10 }] },
      });
      const created = await createAs(s, "OPERATOR", [
        { productId: s.productId, qty: 10, unit: "PIECES" },
        { productId: s.productId2, qty: 4 },
      ]);
      const refund = await receiveAndRefund(s, created.id);
      const items = await itemsOf(created.id);
      const p = items.find((i: any) => i.productId === s.productId)!;
      const q = items.find((i: any) => i.productId === s.productId2)!;
      expect(p.neverBilledQty == null ? null : Number(p.neverBilledQty)).toBe(10); // today: null
      expect(q.neverBilledQty).toBeNull(); // a build that lifts the role gate for every product freezes Q's 4
      const row = await prisma.return.findUniqueOrThrow({ where: { id: created.id } });
      expect(Number(row.refundAmount)).toBe(20); // Q's 4 at 5.00; P refunds 0.00
      expect((refund?.unbilledItems ?? []).map((u: any) => u.productId)).toContain(s.productId);
    }, 60_000);

    it("REG-B1531b T4 a pooled item for a product with no live line must state its unit", async () => {
      const s = await seedOrder("t4-unit", {
        left: 10,
        lines: [dropped()],
        second: { left: 5, lines: [{ qty: 5, kept: 5, billed: 5 }] },
      });
      const bare: any = await outcome(
        createAs(s, "OPERATOR", [{ productId: s.productId, qty: 10 }]),
      );
      expect(bare).toMatchObject({ status: 409, code: "RETURN_UNIT_REQUIRED" }); // today: taken (201)
      expect(await prisma.return.count({ where: { tenantId: s.tenantId } })).toBe(0);
      const live: any = await outcome(
        createAs(s, "OPERATOR", [{ productId: s.productId2, qty: 1, unit: "PIECES" }]),
      );
      expect(live).toMatchObject({ status: 409, code: "RETURN_UNIT_REQUIRED" }); // today: taken
      expect(await prisma.return.count({ where: { tenantId: s.tenantId } })).toBe(0);
      expect(
        await outcome(
          createAs(s, "OPERATOR", [{ productId: s.productId, qty: 10, unit: "PIECES" }]),
        ),
      ).toBe("taken");
    }, 60_000);

    it("REG-B1531b T5 a boxed dropped product is refused by name until its unit is stored (snapshot 12, 24 booked out)", async () => {
      const s = await seedOrder("t5-boxed", {
        left: 24,
        productPack: 12,
        lines: [dropped({ unitsPerBox: 12 })],
      });
      const before = await stockOf(s);
      const got: any = await outcome(
        createAs(s, "OPERATOR", [{ productId: s.productId, qty: 24, unit: "PIECES" }]),
      ); // today: 400 "Product <id> was not in the original order"
      expect(got).toMatchObject({ status: 409, code: "RETURN_BASIS_UNRESOLVED" });
      expect(got.message).toBe(
        "B1531 product: Can't be returned here. This product is sold in boxes, and the order no longer shows how it was counted.",
      );
      expect(await stockOf(s)).toBe(before);
    }, 60_000);

    it("REG-B1531b T8 pieces billed on an unlinked invoice line are not returnable here", async () => {
      const s = await seedOrder("t8-unlinked", {
        left: 10,
        lines: [dropped({ billed: 4, linkInvoice: false })],
      });
      const over: any = await outcome(
        createAs(s, "OPERATOR", [{ productId: s.productId, qty: 10, unit: "PIECES" }]),
      ); // today: taken (201)
      expect(over).toMatchObject({ status: 409, code: "RETURN_DROPPED_PART_BILLED" });
      expect(over.message).toBe(
        "B1531 product: 4 of these were billed. Record them with a credit note.",
      );
      // the unlinked 4 come off once: a build that takes both the unlinked figure and the charged figure allows 2, not 6
      const created = await createAs(s, "OPERATOR", [
        { productId: s.productId, qty: 6, unit: "PIECES" },
      ]);
      await receiveAndRefund(s, created.id);
      const [item] = await itemsOf(created.id);
      expect(Number(item.neverBilledQty)).toBe(6);
      const row = await prisma.return.findUniqueOrThrow({ where: { id: created.id } });
      expect(Number(row.refundAmount ?? 0)).toBe(0);
      expect(await reversalsOf(created.id)).toBe(0);
    }, 60_000);

    it("REG-B1531b T8b pieces billed on an invoice item that names the CANCELLED line are billed, not never billed", async () => {
      const s = await seedOrder("t8b-linked", {
        left: 10,
        invoiceStatus: "DRAFT",
        lines: [dropped({ billed: 4 })],
      });
      const over: any = await outcome(
        createAs(s, "OPERATOR", [{ productId: s.productId, qty: 10, unit: "PIECES" }]),
      ); // today: taken, and its receive freezes 10
      expect(over).toMatchObject({ status: 409, code: "RETURN_DROPPED_PART_BILLED" });
      expect(over.message).toContain("4 of these were billed");
      expect(
        await outcome(
          createAs(s, "OPERATOR", [{ productId: s.productId, qty: 6, unit: "PIECES" }]),
        ),
      ).toBe("taken");
    }, 60_000);

    it("REG-B1531b T8b a product re-added on the draft before the order recompute ran: the receive is refused, nothing moves", async () => {
      const s = await seedOrder("t8b-readd", {
        left: 10,
        invoiceStatus: "DRAFT",
        lines: [dropped()],
      });
      const created = await createAs(s, "OPERATOR", [
        { productId: s.productId, qty: 10, unit: "PIECES" },
      ]);
      await inTenant(s, () => returns.approve(created.id));
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.invoiceId,
          productId: s.productId,
          description: "B1531 product",
          qty: 10,
          unitPrice: 15,
          subtotal: 150,
        } as any,
      });
      const before = await stockOf(s);
      const got: any = await outcome(
        inTenant(s, () => returns.receive(created.id, s.users.OPERATOR)),
      ); // today: RECEIVED, neverBilledQty 10 (a refund priced 0.00 for goods billed 150.00)
      expect(got).toMatchObject({ status: 409, code: "RETURN_BASIS_UNRESOLVED" });
      expect(got.message).toMatch(/^B1531 product: /);
      const row = await prisma.return.findUniqueOrThrow({ where: { id: created.id } });
      expect(row.status).toBe("APPROVED");
      expect(await stockOf(s)).toBe(before);
      const [item] = await itemsOf(created.id);
      expect(item.neverBilledQty).toBeNull();
    }, 60_000);

    it.each([
      ["restocked", true],
      ["not restocked", false],
    ])(
      "REG-B1531b T10 the nothing-billed refusal of a STANDARD return never advises a cancel once goods were restocked (%s)",
      async (_label, restock) => {
        const s = await seed(`t10-${restock ? "in" : "out"}`, {
          left: 10,
          kept: 10,
          billed: 0,
          lineQty: 10,
        });
        const created = await createAs(s, "OPERATOR", [{ productId: s.productId, qty: 4 }]);
        await inTenant(s, () => returns.approve(created.id));
        await inTenant(s, () =>
          returns.receive(created.id, s.users.OPERATOR, restock ? undefined : { restock: false }),
        );
        const got: any = await outcome(
          inTenant(s, () =>
            returns.processRefund(
              created.id,
              { method: "CREDIT_NOTE" } as any,
              {
                sub: s.users.OPERATOR,
                role: "OPERATOR",
              } as any,
            ),
          ),
        );
        expect(got.code).toBe("RETURN_NOTHING_BILLED");
        expect(got.message).toBe(
          restock
            ? "None of the returned items were billed on this order, so there is nothing to refund. The goods are back in stock. Cancelling this return would take them out again."
            : "None of the returned items were billed on this order, so there is nothing to refund. Leave the return as received: the goods stay in stock and nothing more is owed.",
        );
      },
      60_000,
    );

    it("GUARD G3 two office creates of 10 against a returnable 10 give one 201 and one 400", async () => {
      const s = await seedOrder("g3-race", { left: 10, lines: [dropped()] });
      const item = [{ productId: s.productId, qty: 10, unit: "PIECES" }];
      const got = await Promise.all([
        outcome(createAs(s, "OPERATOR", item)),
        outcome(createAs(s, "OPERATOR", item)),
      ]);
      expect(got.filter((g) => g === "taken")).toHaveLength(1);
      expect(got.find((g) => g !== "taken")).toMatchObject({ status: 400 });
    }, 60_000);

    it("GUARD B1168 a return of a dropped product is capped by the pieces its SALE rows booked out, not by the line's qty or delivered count", async () => {
      const s = await seedOrder("b1168", { left: 8, lines: [dropped({ deliveredQty: 12 })] });
      const over: any = await outcome(
        createAs(s, "OPERATOR", [{ productId: s.productId, qty: 9, unit: "PIECES" }]),
      );
      expect(over).toMatchObject({ status: 400 });
      expect(over.message).toBe(
        "B1531 product: you can return up to 8 pcs. That is what left on this order and has not come back yet.",
      );
      expect(
        await outcome(
          createAs(s, "OPERATOR", [{ productId: s.productId, qty: 8, unit: "PIECES" }]),
        ),
      ).toBe("taken");
    }, 60_000);
  },
);
