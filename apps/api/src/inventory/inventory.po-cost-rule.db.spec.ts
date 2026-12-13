/**
 * Purchase order writes follow the shared cost rule (real Postgres). A caller who may not see cost cannot change a
 * purchase order's items (403, nothing written: stored line costs, total and stock cost basis are byte-identical),
 * can still change the header, and a caller with cost rights is unchanged.
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). SAFETY: every tenant is a throwaway
 * `qa-po-cost-<run>-<n>-<label>` slug approved by `assertTestTenant`; `afterAll` deletes exactly what this run made.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { InventoryController } from "./inventory.controller";
import { InventoryMovementsExportService } from "./inventory-movements-export.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("PO writes follow the shared cost rule — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let service: InventoryService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    service = module.get(InventoryService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    const pos = await prisma.purchaseOrder.findMany({ where: { tenantId }, select: { id: true } });
    await prisma.purchaseOrderItem.deleteMany({ where: { poId: { in: pos.map((p) => p.id) } } });
    await prisma.purchaseOrder.deleteMany({ where: { tenantId } });
    await prisma.stockLot.deleteMany({ where: { tenantId } });
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.supplier.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedWorld(label: string) {
    tenantSeq += 1;
    const slug = assertTestTenant(
      `qa-po-cost-${RUN_SUFFIX}-${tenantSeq}-${label}`,
      "inventory.po-cost-rule.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `PO cost ${slug}` } });
    createdTenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "OPERATOR",
        tenantId: tenant.id,
      },
    });
    const supplier = await prisma.supplier.create({
      data: { name: `Supplier ${slug}`, tenantId: tenant.id },
    });
    const other = await prisma.supplier.create({
      data: { name: `Other ${slug}`, tenantId: tenant.id },
    });
    const product = await prisma.product.create({
      data: {
        name: `Widget ${slug}`,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 20,
        averageCost: 2,
        costingMethod: "AVCO",
        tenantId: tenant.id,
      },
    });
    return {
      tenantId: tenant.id,
      userId: user.id,
      supplierId: supplier.id,
      otherSupplierId: other.id,
      productId: product.id,
    };
  }
  type World = Awaited<ReturnType<typeof seedWorld>>;
  const inTenant = <T>(w: World, fn: () => Promise<T>) => tenantCtx.run(w.tenantId, fn);

  /** The stored money of the order and the stock cost basis, as plain strings (byte comparison). */
  const snapshot = async (w: World, poId: string) => {
    const po = await prisma.purchaseOrder.findUniqueOrThrow({
      where: { id: poId },
      include: { items: true },
    });
    const product = await prisma.product.findUniqueOrThrow({ where: { id: w.productId } });
    const movements = await prisma.stockMovement.findMany({
      where: { tenantId: w.tenantId },
      orderBy: { id: "asc" },
    });
    return JSON.stringify({
      status: po.status,
      supplierId: po.supplierId,
      notes: po.notes,
      totalAmount: po.totalAmount.toString(),
      items: po.items
        .map((i) => [i.id, i.qtyOrdered.toString(), i.unitCost.toString(), i.totalCost.toString()])
        .sort(),
      stock: product.currentStock.toString(),
      averageCost: product.averageCost?.toString(),
      movements: movements.map((m) => [m.id, m.quantity.toString(), m.unitCost?.toString()]),
    });
  };

  async function order(w: World, receive: boolean) {
    const created = await inTenant(w, () =>
      service.createPurchaseOrder(
        { supplierId: w.supplierId, items: [{ productId: w.productId, qty: 20, unitCost: 4 }] },
        w.userId,
      ),
    );
    if (receive) {
      await inTenant(w, () => service.sendPurchaseOrder(created.id));
      await inTenant(w, () =>
        service.receivePurchaseOrder(
          created.id,
          { items: [{ itemId: created.items[0].id, receivedQty: 20 }] },
          w.userId,
        ),
      );
    }
    return inTenant(w, () => service.getPurchaseOrder(created.id));
  }

  const changeCost = (w: World, po: Awaited<ReturnType<typeof order>>, extra: object = {}) => ({
    items: [{ id: po.items[0].id, productId: w.productId, qtyOrdered: 20, unitCost: 9 }],
    ...extra,
  });

  it("an items change without cost rights is a 403 and the stored costs, total and stock basis are byte-identical", async () => {
    const w = await seedWorld("items");
    const po = await order(w, false);
    const before = await snapshot(w, po.id);
    await expect(
      inTenant(w, () =>
        service.updatePurchaseOrder(po.id, changeCost(w, po) as never, w.userId, false),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(await snapshot(w, po.id)).toBe(before);
  });

  it("the same on a received order: refused, nothing re-applied, stock and average cost untouched", async () => {
    const w = await seedWorld("received");
    const po = await order(w, true);
    const before = await snapshot(w, po.id);
    await expect(
      inTenant(w, () =>
        service.updatePurchaseOrder(
          po.id,
          changeCost(w, po, { reapplyInventory: true }) as never,
          w.userId,
          false,
        ),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(await snapshot(w, po.id)).toBe(before);
  });

  it("a header-only change is allowed without cost rights and leaves every cost alone", async () => {
    const w = await seedWorld("header");
    const po = await order(w, true);
    const before = JSON.parse(await snapshot(w, po.id));
    await inTenant(w, () =>
      service.updatePurchaseOrder(po.id, { notes: "Dock 4" } as never, w.userId, false),
    );
    const after = JSON.parse(await snapshot(w, po.id));
    expect(after.notes).toBe("Dock 4");
    expect({ ...after, notes: before.notes }).toEqual(before);
  });

  it("a new supplier on a received order would re-post stock: refused without cost rights, nothing written", async () => {
    const w = await seedWorld("supplier");
    const po = await order(w, true);
    const before = await snapshot(w, po.id);
    await expect(
      inTenant(w, () =>
        service.updatePurchaseOrder(
          po.id,
          { supplierId: w.otherSupplierId, reapplyInventory: true } as never,
          w.userId,
          false,
        ),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(await snapshot(w, po.id)).toBe(before);
  });

  it("a new supplier on a draft is only a header change and is allowed without cost rights", async () => {
    const w = await seedWorld("draftsupplier");
    const po = await order(w, false);
    await inTenant(w, () =>
      service.updatePurchaseOrder(
        po.id,
        { supplierId: w.otherSupplierId } as never,
        w.userId,
        false,
      ),
    );
    expect(
      (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).supplierId,
    ).toBe(w.otherSupplierId);
  });

  it("with cost rights (or an internal caller) the item change is unchanged", async () => {
    const w = await seedWorld("rights");
    const po = await order(w, false);
    await inTenant(w, () =>
      service.updatePurchaseOrder(po.id, changeCost(w, po) as never, w.userId, true),
    );
    const stored = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { poId: po.id } });
    expect(stored.unitCost.toString()).toBe("9");
    const w2 = await seedWorld("internal");
    const po2 = await order(w2, false);
    await inTenant(w2, () =>
      service.updatePurchaseOrder(po2.id, changeCost(w2, po2) as never, w2.userId),
    );
    const stored2 = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { poId: po2.id } });
    expect(stored2.unitCost.toString()).toBe("9");
  });
  describe("reads: every surface follows the one rule, whatever the permissions mode", () => {
    const viewerOf = (w: World, role: string) =>
      ({ sub: w.userId, id: w.userId, tenantId: w.tenantId, role }) as never;
    const controllerOf = () =>
      new InventoryController(
        service,
        new InventoryMovementsExportService(prisma, { log: jest.fn() } as never),
        {} as never,
        {} as never,
      );
    const cases: [string, string, string[], boolean, boolean][] = [
      // label, role, denied groups, deny list unreadable, cost visible
      ["admin", "TENANT_ADMIN", [], false, true],
      ["operator with PRICING", "OPERATOR", ["FINANCE"], false, true],
      ["operator without PRICING", "OPERATOR", ["PRICING"], false, false],
      ["operator whose deny list cannot be read", "OPERATOR", [], true, false],
      ["driver", "DRIVER", [], false, false],
    ];

    it.each(cases)("%s", async (label, role, denied, unreadable, visible) => {
      const w = await seedWorld(`read${label.replace(/\W/g, "").slice(0, 8).toLowerCase()}`);
      const po = await order(w, true);
      await prisma.user.update({
        where: { id: w.userId },
        data: { deniedPermissionGroups: denied as never },
      });
      const viewer = viewerOf(w, role);
      const c = controllerOf();
      const spy = unreadable
        ? jest
            .spyOn(OperatorPermissionsService.prototype, "effective")
            .mockRejectedValue(new Error("db down"))
        : null;
      try {
        const detail: any = await inTenant(w, () => c.getPO(po.id, viewer));
        const list: any = await inTenant(w, () => c.listPOs({} as never, viewer));
        const moves: any = await inTenant(w, () => c.listMovements({} as never, viewer));
        const hide = (v: unknown) => (visible ? v !== null : v === null);
        expect(detail.costVisible).toBe(visible);
        expect(hide(detail.totalAmount)).toBe(true);
        expect(hide(detail.items[0].unitCost)).toBe(true);
        expect(detail.items[0].qtyOrdered).toBeDefined();
        expect(list.costVisible).toBe(visible);
        expect(hide(list.data[0].totalAmount)).toBe(true);
        expect(moves.costVisible).toBe(visible);
        const costed = moves.data.filter((m: any) => m.type === "PURCHASE");
        expect(costed.length).toBeGreaterThan(0);
        for (const m of costed) expect(hide(m.unitCost)).toBe(true);
        const csv = await inTenant(w, async () => {
          const { csv: rows } = await new InventoryMovementsExportService(prisma, {
            log: jest.fn(),
          } as never).prepare({}, { userId: w.userId, ip: "127.0.0.1", costVisible: visible });
          let out = "";
          for await (const chunk of rows) out += chunk;
          return out;
        });
        const line = csv.split("\r\n").filter((r) => r.includes("PURCHASE"))[0];
        expect(line.split(",")[6] === "").toBe(!visible);
      } finally {
        spy?.mockRestore();
      }
    });
  });
});
