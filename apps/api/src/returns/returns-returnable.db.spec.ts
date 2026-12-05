/**
 * B1531b PR 1a, NEW-CODE GUARD T7 (decision 2026-12-01): `GET /returns/returnable?orderId=` lists each product of the order
 * that has NO live line (dropped from the draft) with the pieces that may still come back, built from the same figures the
 * create cap reads: booked out by the order's SALE rows, less prior returns, less pieces charged on a creditable invoice.
 *
 * One order, four products: P1 dropped (a factor-1 unit line "Tray", 10 booked out), P2 dropped with no SALE row, P3 dropped
 * boxed (snapshot 12, 24 booked out, no proof of the pack left), P4 on a live line. A throwaway `qa-b1531b-<run>-<n>` tenant
 * per case (`assertTestTenant`), deleted in FK order. Collected only by `jest.db.config.js`.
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

describeDb("B1531b T7 the returnable read for products with no live line (real Postgres)", () => {
  const run = randomUUID().slice(0, 8);
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let returns: ReturnsService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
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
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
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

  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-b1531b-${run}-${seq}-${label}`,
      "returns-returnable.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `b1531b ${slug}` } });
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
    const operator = await mkUser("OPERATOR");
    const customer = await prisma.customer.create({
      data: { userId: buyer.id, businessName: `acme ${label}`, contactName: "acme", tenantId },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-1531B-${run}-${seq}`,
        subtotal: 25,
        total: 25,
        status: "DELIVERED",
      } as any,
    });
    const product = async (
      name: string,
      line: Record<string, unknown>,
      left: number,
      pack?: number,
    ) => {
      const p = await prisma.product.create({
        data: {
          tenantId,
          name,
          unit: "each",
          pricePerUnit: 5,
          currentStock: 50,
          ...(pack ? { unitsPerBox: pack } : {}),
        } as any,
      });
      await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: p.id,
          unitPrice: 5,
          subtotal: 0,
          ...line,
        } as any,
      });
      if (left > 0)
        await prisma.stockMovement.create({
          data: {
            tenantId,
            productId: p.id,
            type: "SALE",
            quantity: -left,
            reference: orderStockReference(order.id),
            notes: "CREATE",
          } as any,
        });
      return p.id;
    };
    const cancelled = { qty: 0, status: "CANCELLED" };
    const p1 = await product("Acme tray", { ...cancelled, unitLabel: "Tray", unitsPerBox: 1 }, 10);
    const p2 = await product("Acme untracked", cancelled, 0);
    const p3 = await product("Acme boxed", { ...cancelled, unitsPerBox: 12 }, 24, 12);
    const p4 = await product("Acme live", { qty: 5, status: "DELIVERED" }, 5);
    return { tenantId, orderId: order.id, operatorId: operator.id, p1, p2, p3, p4 };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;
  const read = (s: Seed, orderId = s.orderId) =>
    tenantCtx.run(s.tenantId, () => returns.returnable(orderId)) as Promise<any[]>;

  it("lists each dropped product with its returnable pieces, its line's pack, or the reason it has none", async () => {
    const s = await seed("list");
    const rows = await read(s);
    const by = new Map(rows.map((r) => [r.productId, r]));
    expect(by.has(s.p4)).toBe(false); // a product with a live line is not listed
    expect(by.get(s.p1)).toEqual({
      productId: s.p1,
      name: "Acme tray",
      returnablePieces: 10,
      packSnapshot: { unitsPerBox: 1, unitLabel: "Tray" },
      unresolvedReason: null,
    });
    expect(by.get(s.p2)).toMatchObject({
      returnablePieces: 0,
      unresolvedReason: "NO_STOCK_RECORD",
    });
    expect(by.get(s.p3)).toMatchObject({
      returnablePieces: 0,
      packSnapshot: { unitsPerBox: 12, unitLabel: null },
      unresolvedReason: "UNIT_NOT_STORED",
    });
    expect(rows).toHaveLength(3);
  }, 60_000);

  it("takes prior returns off: 6 after a return of 4", async () => {
    const s = await seed("after");
    await tenantCtx.run(s.tenantId, () =>
      returns.create(
        {
          orderId: s.orderId,
          reason: "EXCESS_ORDER",
          items: [{ productId: s.p1, qty: 4, unit: "PIECES" }],
        },
        s.operatorId,
        "OPERATOR",
      ),
    );
    const rows = await read(s);
    expect(rows.find((r) => r.productId === s.p1)?.returnablePieces).toBe(6);
  }, 60_000);

  it("an order of another tenant returns nothing", async () => {
    const a = await seed("tenant-a");
    const b = await seed("tenant-b");
    expect(await read(b, a.orderId)).toEqual([]);
  }, 60_000);
});
