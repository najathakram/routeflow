/**
 * W-1483 P4a-2: the ACTUAL charge writer on real Postgres (SA-1540 3.1-3.2, A1 9.4). A freight or duty bill becomes a PO
 * charge whose rows come from `allocatePoCharge` over the RECEIVED lines. Two throwaway tenants `qa-w1483-<run>` and
 * `qa-w1483f-<run>` (assertTestTenant), acme names; `afterAll` deletes what the run made. Collected only by `jest.db.config.js`.
 */
jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: jest.fn() } })),
}));
jest.mock("sharp", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    rotate: jest.fn().mockReturnThis(),
    jpeg: jest.fn().mockReturnThis(),
    toBuffer: jest.fn(),
  })),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { IdempotencyService } from "../common/idempotency.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { ProductAliasService } from "../import/product-alias.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-1483 P4a-2: the ACTUAL charge writer (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let inventory: InventoryService;
  let bills: VendorBillsService;
  let tenantId: string;
  let foreignTenantId: string;
  let userId: string;
  let supplierId: string;
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        VendorBillsService,
        IdempotencyService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: PlatformConfigService,
          useValue: {
            prepareAiCall: jest.fn(),
            requireAiTenant: jest.fn(),
            recordAiUsage: jest.fn(),
          },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: DuplicateMatchService,
          useValue: {
            normalizeNumber: (raw: string) => (raw ?? "").toUpperCase().replace(/\s+/g, ""),
            findVendorBillDuplicate: jest.fn().mockResolvedValue(null),
            findScanDuplicate: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        {
          provide: ProductAliasService,
          useValue: { resolveMany: jest.fn(), learn: jest.fn(), unlearn: jest.fn() },
        },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    inventory = module.get(InventoryService);
    bills = module.get(VendorBillsService);
    const slug = assertTestTenant(`qa-w1483-${RUN}`, "po-charge-actual.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: `W1483 ${slug}` } })).id;
    const fslug = assertTestTenant(`qa-w1483f-${RUN}`, "po-charge-actual.db.spec.ts");
    foreignTenantId = (
      await prisma.tenant.create({ data: { slug: fslug, name: `W1483F ${fslug}` } })
    ).id;
    userId = (
      await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
      })
    ).id;
    supplierId = (
      await prisma.supplier.create({ data: { name: `Acme Freight ${slug}`, tenantId } })
    ).id;
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    for (const id of [tenantId, foreignTenantId]) {
      if (!id) continue;
      const w = { where: { tenantId: id } };
      await prisma.purchaseOrderCharge.deleteMany(w).catch(swallow);
      await prisma.expense.deleteMany(w).catch(swallow);
      await prisma.vendorBill.deleteMany(w).catch(swallow);
      await prisma.purchaseOrder.deleteMany(w).catch(swallow);
      await prisma.product.deleteMany(w).catch(swallow);
      await prisma.supplier.deleteMany(w).catch(swallow);
      await prisma.user.deleteMany(w).catch(swallow);
      await prisma.tenant.delete({ where: { id } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  const mkProduct = async (tid = tenantId) =>
    (
      await prisma.product.create({
        data: {
          tenantId: tid,
          name: `Acme Widget ${RUN} ${++seq}`,
          unit: "ea",
          pricePerUnit: 10,
          currentStock: 0,
          averageCost: null,
          costingMethod: "AVCO",
        },
      })
    ).id;

  /** A PO with one line per [pieces ordered, pieces received, per-piece cost] triple. Returns the PO and its item ids, in id order. */
  async function po(lines: [number, number, number][], tid = tenantId) {
    seq += 1;
    const items: Prisma.PurchaseOrderItemUncheckedCreateWithoutPoInput[] = [];
    for (const [ordered, received, cost] of lines) {
      items.push({
        tenantId: tid,
        productId: await mkProduct(tid),
        qtyOrdered: ordered,
        qtyReceived: received,
        unitCost: cost,
        totalCost: ordered * cost,
      });
    }
    const row = await prisma.purchaseOrder.create({
      data: {
        tenantId: tid,
        poNumber: `PO-W1483-${RUN}-${seq}`,
        supplierId,
        status: "PARTIAL",
        totalAmount: 0,
        items: { create: items },
      },
      include: { items: { orderBy: { id: "asc" } } },
    });
    // item ids in the order the lines were given (the rows come back sorted by random uuid)
    const itemIds = items.map((i) => row.items.find((r) => r.productId === i.productId)!.id);
    return { id: row.id, itemIds };
  }
  /** The usual: line A 100 pieces at $70 = $7,000 and line B 50 at $60 = $3,000, all received. */
  const usualPo = () =>
    po([
      [100, 100, 70],
      [50, 50, 60],
    ]);

  async function bill(
    totalOwed: number,
    o: { tax?: number; status?: "DRAFT" | "RECEIVED" | "VOID"; poId?: string; tid?: string } = {},
  ) {
    seq += 1;
    return (
      await prisma.vendorBill.create({
        data: {
          tenantId: o.tid ?? tenantId,
          billNumber: `BILL-W1483-${RUN}-${seq}`,
          supplierId: (o.tid ?? tenantId) === tenantId ? supplierId : undefined,
          status: o.status ?? "RECEIVED",
          totalOwed,
          taxAmount: o.tax ?? 0,
          purchaseOrderId: o.poId ?? null,
        },
      })
    ).id;
  }

  const create = (poId: string, body: Record<string, unknown>) =>
    ctx.run(tenantId, () => inventory.createPoCharge(poId, body as never, userId, undefined));
  const voidCharge = (poId: string, chargeId: string) =>
    ctx.run(tenantId, () => inventory.voidPoCharge(poId, chargeId, userId));
  /** The charge's allocation rows, in the order of the PO's lines (`itemIds`, as given to `po`). */
  const rowsOf = async (chargeId: string, itemIds: string[]) => {
    const all = await prisma.purchaseOrderChargeAllocation.findMany({ where: { chargeId } });
    return itemIds.flatMap((item) => {
      const r = all.find((x) => x.purchaseOrderItemId === item);
      return r ? [{ item, amount: Number(r.amount) }] : [];
    });
  };

  it("R1: $1,500 by VALUE over received $7,000 / $3,000 writes 1050.00 and 450.00 (master writes no rows)", async () => {
    const p = await usualPo();
    const b = await bill(1500);
    const c = await create(p.id, { amount: 1500, vendorBillId: b });
    expect(c).toMatchObject({ kind: "ACTUAL", vendorBillId: b, amount: 1500, basis: "VALUE" });
    expect(await rowsOf(c.id, p.itemIds)).toEqual([
      { item: p.itemIds[0], amount: 1050 },
      { item: p.itemIds[1], amount: 450 },
    ]);
  }, 60_000);

  it("tax is stored on the charge and never allocated; the bill's before-tax figure bounds the amount", async () => {
    const p = await usualPo();
    const b = await bill(1600, { tax: 100 });
    const c = await create(p.id, { amount: 1500, taxAmount: 100, vendorBillId: b });
    expect(c).toMatchObject({ amount: 1500, taxAmount: 100 });
    expect((await rowsOf(c.id, p.itemIds)).reduce((s, r) => s + r.amount, 0)).toBe(1500);
    const p2 = await usualPo();
    await expect(create(p2.id, { amount: 0.01, vendorBillId: b })).rejects.toMatchObject({
      status: 409,
    });
  }, 60_000);

  it("QUANTITY spreads by received pieces (100 / 50 of $1,500)", async () => {
    const p = await usualPo();
    const c = await create(p.id, {
      amount: 1500,
      basis: "QUANTITY",
      vendorBillId: await bill(1500),
    });
    expect((await rowsOf(c.id, p.itemIds)).map((r) => r.amount)).toEqual([1000, 500]);
  }, 60_000);

  it("a line with nothing received carries no row, and a PO with nothing received is 400", async () => {
    const p = await po([
      [100, 100, 70],
      [50, 0, 60],
    ]);
    const c = await create(p.id, { amount: 90, vendorBillId: await bill(90) });
    expect(await rowsOf(c.id, p.itemIds)).toEqual([{ item: p.itemIds[0], amount: 90 }]);
    const none = await po([[10, 0, 5]]);
    await expect(create(none.id, { amount: 5, vendorBillId: await bill(5) })).rejects.toMatchObject(
      { status: 400 },
    );
  }, 60_000);

  it("R12: a $300 bill and two concurrent $200 charges on two POs leave one 201 and one 409", async () => {
    const [a, b] = [await usualPo(), await usualPo()];
    const billId = await bill(300);
    const out = await Promise.allSettled([
      create(a.id, { amount: 200, vendorBillId: billId }),
      create(b.id, { amount: 200, vendorBillId: billId }),
    ]);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const lost = out.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409 });
    expect(await prisma.purchaseOrderCharge.count({ where: { vendorBillId: billId } })).toBe(1);
  }, 60_000);

  it("one live charge per PO per bill (409); voiding it frees the room", async () => {
    const p = await usualPo();
    const b = await bill(500);
    const first = await create(p.id, { amount: 100, vendorBillId: b });
    await expect(create(p.id, { amount: 100, vendorBillId: b })).rejects.toMatchObject({
      status: 409,
    });
    await voidCharge(p.id, first.id);
    const again = await create(p.id, { amount: 500, vendorBillId: b });
    expect(again.amount).toBe(500);
    expect(await rowsOf(first.id, p.itemIds)).toHaveLength(2); // a voided charge keeps its rows
  }, 60_000);

  it("R13: a bill backed by an Expense is 409 and writes nothing", async () => {
    const p = await usualPo();
    const b = await bill(200);
    await prisma.expense.create({
      data: {
        tenantId,
        amount: 200,
        date: new Date(),
        vendorBillId: b,
        description: "Acme freight",
      },
    });
    await expect(create(p.id, { amount: 100, vendorBillId: b })).rejects.toMatchObject({
      status: 409,
    });
    expect(await prisma.purchaseOrderCharge.count({ where: { poId: p.id } })).toBe(0);
  }, 60_000);

  it("a PO merchandise bill (purchaseOrderId set) and a VOID bill cannot back a charge (409)", async () => {
    const p = await usualPo();
    const other = await usualPo();
    const merch = await bill(900, { poId: other.id });
    await expect(create(p.id, { amount: 100, vendorBillId: merch })).rejects.toMatchObject({
      status: 409,
    });
    const voided = await bill(900, { status: "VOID" });
    await expect(create(p.id, { amount: 100, vendorBillId: voided })).rejects.toMatchObject({
      status: 409,
    });
  }, 60_000);

  it("a foreign tenant's bill id is 404 (the lock and the read are tenant-scoped)", async () => {
    const p = await usualPo();
    const foreign = await bill(1000, { tid: foreignTenantId });
    await expect(create(p.id, { amount: 100, vendorBillId: foreign })).rejects.toMatchObject({
      status: 404,
    });
  }, 60_000);

  it("R20: MANUAL 119.99 for 120 is 400; a MANUAL amount on an unreceived line is 400; an exact split writes its rows", async () => {
    const p = await po([
      [100, 100, 70],
      [50, 50, 60],
      [10, 0, 5],
    ]);
    const b = await bill(1000);
    const m = (a: number, bb: number, c = 0) => ({
      amount: 120,
      basis: "MANUAL",
      vendorBillId: b,
      lines: [
        { purchaseOrderItemId: p.itemIds[0], amount: a },
        { purchaseOrderItemId: p.itemIds[1], amount: bb },
        ...(c ? [{ purchaseOrderItemId: p.itemIds[2], amount: c }] : []),
      ],
    });
    await expect(create(p.id, m(100, 19.99))).rejects.toMatchObject({ status: 400 });
    await expect(create(p.id, m(100, 10, 10))).rejects.toMatchObject({ status: 400 });
    expect(await prisma.purchaseOrderCharge.count({ where: { poId: p.id } })).toBe(0);
    const ok = await create(p.id, m(100, 20));
    expect(await rowsOf(ok.id, p.itemIds)).toEqual([
      { item: p.itemIds[0], amount: 100 },
      { item: p.itemIds[1], amount: 20 },
    ]);
  }, 60_000);

  it("an ACTUAL may name the ESTIMATE it replaces: that estimate is voided in the same transaction", async () => {
    const p = await usualPo();
    const est = await create(p.id, { amount: 1400 });
    const act = await create(p.id, {
      amount: 1500,
      vendorBillId: await bill(1500),
      replacesChargeId: est.id,
    });
    const after = await prisma.purchaseOrderCharge.findUnique({ where: { id: est.id } });
    expect(after?.voidedAt).not.toBeNull();
    expect(act.kind).toBe("ACTUAL");
    // a replace that cannot be applied writes nothing: an unknown estimate id is 404 and no ACTUAL row appears
    const q = await usualPo();
    await expect(
      create(q.id, { amount: 10, vendorBillId: await bill(10), replacesChargeId: randomUUID() }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await prisma.purchaseOrderCharge.count({ where: { poId: q.id } })).toBe(0);
  }, 60_000);

  it("a charge on a CANCELLED PO is 400", async () => {
    const p = await usualPo();
    await prisma.purchaseOrder.update({ where: { id: p.id }, data: { status: "CANCELLED" } });
    await expect(create(p.id, { amount: 10, vendorBillId: await bill(10) })).rejects.toMatchObject({
      status: 400,
    });
  }, 60_000);

  it("the linked-bill guard, on Postgres: a live charge blocks a void; voiding the charge frees it", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { assertBillHasNoLiveCharges } = require("../vendor-bills/bill-charge-guard");
    const p = await usualPo();
    const b = await bill(500);
    const c = await create(p.id, { amount: 100, vendorBillId: b });
    const check = () =>
      ctx.run(tenantId, () =>
        prisma.tenantTransaction((tx) => assertBillHasNoLiveCharges(tx, tenantId, b)),
      );
    await expect(check()).rejects.toMatchObject({ status: 409 });
    await voidCharge(p.id, c.id);
    await expect(check()).resolves.toBeUndefined();
  }, 60_000);

  it("fix row 1a: deleting a bill whose charge was voided is a coded 409, not a raw 500 (the charge row stays)", async () => {
    const p = await usualPo();
    const b = await bill(500, { status: "DRAFT" });
    const c = await create(p.id, { amount: 100, vendorBillId: b });
    await voidCharge(p.id, c.id);
    const err: any = await ctx.run(tenantId, () => bills.delete(b, userId)).catch((e) => e);
    expect(err?.status).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.BILL_HAS_PO_CHARGES });
    expect(await prisma.vendorBill.count({ where: { id: b } })).toBe(1);
  }, 60_000);

  it("fix round 2 row 2: the 409 copy gives void advice only while a charge is live", async () => {
    const del = (id: string) =>
      ctx.run(tenantId, () => bills.delete(id, userId)).catch((e) => e.getResponse().message);
    const advice = /once those charges are voided|can be voided/;
    const p = await usualPo();
    const live = await bill(500, { status: "DRAFT" });
    const c = await create(p.id, { amount: 100, vendorBillId: live });
    expect(await del(live)).toMatch(advice); // a live charge: today's text
    await voidCharge(p.id, c.id);
    const kept = await del(live); // every charge voided: nothing left to void
    expect(kept).not.toMatch(advice);
    expect(kept).toMatch(/kept for the record/);
    // a bill that is already VOID with a voided charge: the same plain copy
    await prisma.vendorBill.update({ where: { id: live }, data: { status: "VOID" } });
    const gone = await del(live);
    expect(gone).not.toMatch(advice);
    expect(gone).toMatch(/kept for the record/);
  }, 60_000);

  it("fix row 1b: bulkDelete skips a charged bill with its code and still deletes the plain one", async () => {
    const p = await usualPo();
    const charged = await bill(500, { status: "DRAFT" });
    await create(p.id, { amount: 100, vendorBillId: charged });
    const plain = await bill(50, { status: "DRAFT" });
    const out: any = await ctx.run(tenantId, () => bills.bulkDelete([charged, plain], userId));
    expect(out.skipped).toEqual([
      expect.objectContaining({ id: charged, code: API_ERROR_CODES.BILL_HAS_PO_CHARGES }),
    ]);
    expect(await prisma.vendorBill.count({ where: { id: { in: [charged, plain] } } })).toBe(1);
    expect(await prisma.vendorBill.count({ where: { id: plain } })).toBe(0);
  }, 60_000);
});
