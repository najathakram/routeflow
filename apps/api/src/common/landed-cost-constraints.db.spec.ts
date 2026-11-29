/**
 * W-1483 P2 (SA-1341, real Postgres, a replayed throwaway database): the landed-cost invariants live in the database as
 * CHECKs and FKs, so no later writer (P3, P4b) can break them. Every rejection names the constraint that fired, so a spec
 * that passes because some OTHER constraint caught the row cannot hide a missing one.
 *
 *   - a posting whose three parts do not sum to `allocated` is rejected
 *   - an EXPENSED posting with toStock 1.00 is rejected (an expensed mode books nothing to stock)
 *   - a LANDED_COST movement with a null costValue, and a PURCHASE with a costValue, are both rejected
 *   - a NaN is rejected (the sum CHECK lets NaN = NaN through)
 *   - deleting an allocation that has a posting is refused (RESTRICT), and so is deleting its PO (the cascade reaches it)
 *   - postedAt without postRequestedAt is rejected
 *
 * Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-lcc-<run>-<n>` slug (`assertTestTenant`).
 */
import { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-1483 P2: landed-cost CHECKs and foreign keys (real Postgres)", () => {
  let prisma: PrismaService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const po = { po: { tenantId } };
      await prisma.purchaseOrderChargePosting.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.stockMovement.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.purchaseOrderCharge.deleteMany({ where: po }).catch(swallow);
      await prisma.purchaseOrderItem.deleteMany({ where: po }).catch(swallow);
      await prisma.purchaseOrder.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.vendorBill.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.product.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.supplier.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A tenant with a supplier, a product, a PO with one line, one ACTUAL charge (with its vendor bill) and its one allocation. */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-lcc-${RUN}-${seq}-${label}`,
      "landed-cost-constraints.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `lcc ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const supplier = await prisma.supplier.create({ data: { name: `s ${slug}`, tenantId } });
    const product = await prisma.product.create({
      data: { name: `p ${slug}`, unit: "Box", pricePerUnit: 10, tenantId },
    });
    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber: `PO-LCC-${RUN}-${seq}`,
        supplierId: supplier.id,
        totalAmount: 100,
        tenantId,
        items: {
          create: [
            { productId: product.id, qtyOrdered: 10, unitCost: 10, totalCost: 100, tenantId },
          ],
        },
      },
      include: { items: true },
    });
    // only ACTUAL charges post (SA-1540 3.2), and ACTUAL means backed by a vendor bill
    const bill = await prisma.vendorBill.create({
      data: {
        billNumber: `BILL-LCC-${RUN}-${seq}`,
        supplierId: supplier.id,
        totalOwed: 50,
        tenantId,
      },
    });
    const charge = await prisma.purchaseOrderCharge.create({
      data: {
        tenantId,
        poId: po.id,
        vendorBillId: bill.id,
        kind: "ACTUAL",
        amount: 50,
        allocations: { create: [{ tenantId, purchaseOrderItemId: po.items[0].id, amount: 50 }] },
      },
      include: { allocations: true },
    });
    return {
      tenantId,
      productId: product.id,
      poId: po.id,
      chargeId: charge.id,
      allocationId: charge.allocations[0].id,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /** A valid CAPITALISED posting: 40 + 10 + 0 = 50. */
  const posting = (s: Seed, over: Record<string, unknown> = {}) => ({
    tenantId: s.tenantId,
    chargeAllocationId: s.allocationId,
    productId: s.productId,
    allocated: 50,
    toStock: 40,
    toOpenOrders: 10,
    toCogs: 0,
    received: 10,
    inStock: 8,
    openOrderPieces: 2,
    alreadyInvoiced: 0,
    mode: "CAPITALISED" as const,
    effectiveAt: new Date("2026-11-01T00:00:00Z"),
    ...over,
  });

  /** A raw posting row with `value` in one or more columns, for the NaN rows Prisma's decimal type refuses to build. */
  const rawPosting = (s: Seed, nan: string[]) => {
    const col = (name: string, fallback: string) =>
      nan.includes(name) ? Prisma.sql`'NaN'::numeric` : Prisma.raw(fallback);
    return prisma.$executeRaw`
      INSERT INTO "PurchaseOrderChargePosting"
        ("id", "tenantId", "chargeAllocationId", "productId", "allocated", "toStock", "toOpenOrders", "toCogs",
         "received", "inStock", "openOrderPieces", "alreadyInvoiced", "mode", "effectiveAt")
      VALUES (${randomUUID()}, ${s.tenantId}, ${s.allocationId}, ${s.productId},
        ${col("allocated", "0")}, ${col("toStock", "0")}, ${col("toOpenOrders", "0")}, ${col("toCogs", "0")},
        ${col("received", "0")}, ${col("inStock", "0")}, ${col("openOrderPieces", "0")}, ${col("alreadyInvoiced", "0")},
        'CAPITALISED', now())`;
  };

  const movement = (s: Seed, over: Record<string, unknown>) =>
    prisma.stockMovement.create({
      data: {
        tenantId: s.tenantId,
        productId: s.productId,
        type: "PURCHASE",
        quantity: 0,
        ...over,
      } as Prisma.StockMovementUncheckedCreateInput,
    });

  describe("PurchaseOrderChargePosting CHECKs", () => {
    it("accepts a posting whose parts sum to allocated, and an expensed one with no stock", async () => {
      const s = await seed("ok");
      await expect(
        prisma.purchaseOrderChargePosting.create({ data: posting(s) }),
      ).resolves.toBeDefined();
      const other = await seed("ok-expensed");
      await expect(
        prisma.purchaseOrderChargePosting.create({
          data: posting(other, {
            mode: "EXPENSED_STANDARD",
            toStock: 0,
            toOpenOrders: 0,
            toCogs: 50,
          }),
        }),
      ).resolves.toBeDefined();
    }, 60_000);

    // SA-1348: P4b's retry is idempotent only because the database refuses a second live posting of an allocation
    it("rejects a second forward posting on the same allocation (wrong value: accepted)", async () => {
      const s = await seed("twice");
      await rawPosting(s, []);
      await expect(rawPosting(s, [])).rejects.toThrow(
        /PurchaseOrderChargePosting_chargeAllocationId_live_key/,
      );
      expect(
        await prisma.purchaseOrderChargePosting.count({
          where: { chargeAllocationId: s.allocationId },
        }),
      ).toBe(1);
    }, 60_000);

    it("accepts a reversal on the same allocation, and a forward posting on a different allocation", async () => {
      const s = await seed("pair");
      const first = await prisma.purchaseOrderChargePosting.create({ data: posting(s) });
      await expect(
        prisma.purchaseOrderChargePosting.create({
          data: posting(s, { reversesPostingId: first.id }),
        }),
      ).resolves.toBeDefined();
      const other = await seed("pair-other");
      await expect(
        prisma.purchaseOrderChargePosting.create({ data: posting(other) }),
      ).resolves.toBeDefined();
    }, 60_000);

    it("rejects a posting whose three parts do not sum to allocated (wrong value: accepted)", async () => {
      const s = await seed("sum");
      await expect(
        prisma.purchaseOrderChargePosting.create({ data: posting(s, { toCogs: 0.01 }) }),
      ).rejects.toThrow(/PurchaseOrderChargePosting_parts_sum_allocated/);
    }, 60_000);

    it("rejects an EXPENSED posting that books 1.00 to stock, in every expensed mode (wrong value: accepted)", async () => {
      const s = await seed("exp");
      for (const mode of ["EXPENSED_STANDARD", "EXPENSED_NO_STOCK", "EXPENSED_LEDGER_GAP"]) {
        await expect(
          prisma.purchaseOrderChargePosting.create({
            data: posting(s, { mode, allocated: 1, toStock: 1, toOpenOrders: 0, toCogs: 0 }),
          }),
        ).rejects.toThrow(/PurchaseOrderChargePosting_expensed_no_stock/);
      }
    }, 60_000);

    it("rejects a NaN toCogs even where NaN = NaN lets the sum CHECK through (wrong value: accepted)", async () => {
      const s = await seed("nan");
      // allocated NaN, toStock 0, toOpenOrders 0, toCogs NaN: 0 + 0 + NaN = NaN and NaN = NaN is true in Postgres
      await expect(rawPosting(s, ["allocated", "toCogs"])).rejects.toThrow(
        /PurchaseOrderChargePosting_(allocated|toCogs)_not_nan/,
      );
      // a column the sum does not read has no other guard: only its own NaN CHECK can reject it
      await expect(rawPosting(s, ["received"])).rejects.toThrow(
        /PurchaseOrderChargePosting_received_not_nan/,
      );
      await expect(rawPosting(s, ["alreadyInvoiced"])).rejects.toThrow(
        /PurchaseOrderChargePosting_alreadyInvoiced_not_nan/,
      );
    }, 60_000);

    it("rejects a posting that reverses itself, and a second reversal of the same posting", async () => {
      const s = await seed("rev");
      const first = await prisma.purchaseOrderChargePosting.create({ data: posting(s) });
      await expect(
        prisma.purchaseOrderChargePosting.update({
          where: { id: first.id },
          data: { reversesPostingId: first.id },
        }),
      ).rejects.toThrow(/PurchaseOrderChargePosting_not_self/);
      await prisma.purchaseOrderChargePosting.create({
        data: posting(s, { reversesPostingId: first.id }),
      });
      await expect(
        prisma.purchaseOrderChargePosting.create({
          data: posting(s, { reversesPostingId: first.id }),
        }),
      ).rejects.toThrow(/reversesPostingId/);
    }, 60_000);
  });

  describe("StockMovement.costValue", () => {
    it("has both CHECKs enforced AND validated once the third folder has run (wrong value: still NOT VALID)", async () => {
      const rows = await prisma.$queryRaw<{ conname: string; convalidated: boolean }[]>`
        SELECT conname, convalidated FROM pg_constraint
        WHERE conrelid = '"StockMovement"'::regclass
          AND conname IN ('StockMovement_costValue_iff_landed', 'StockMovement_costValue_not_nan')
        ORDER BY conname`;
      expect(rows).toEqual([
        { conname: "StockMovement_costValue_iff_landed", convalidated: true },
        { conname: "StockMovement_costValue_not_nan", convalidated: true },
      ]);
    }, 60_000);

    it("rejects a LANDED_COST movement with a null costValue (wrong value: accepted)", async () => {
      const s = await seed("lc-null");
      await expect(movement(s, { type: "LANDED_COST" })).rejects.toThrow(
        /StockMovement_costValue_iff_landed/,
      );
    }, 60_000);

    it("rejects a PURCHASE movement that carries a costValue (wrong value: accepted)", async () => {
      const s = await seed("pu-val");
      await expect(movement(s, { type: "PURCHASE", costValue: 12.5 })).rejects.toThrow(
        /StockMovement_costValue_iff_landed/,
      );
    }, 60_000);

    it("accepts a LANDED_COST movement with a costValue and a PURCHASE without one", async () => {
      const s = await seed("lc-ok");
      const landed = await movement(s, { type: "LANDED_COST", costValue: 12.5 });
      expect(Number(landed.costValue)).toBe(12.5);
      const purchase = await movement(s, { type: "PURCHASE", quantity: 3, unitCost: 4 });
      expect(purchase.costValue).toBeNull();
    }, 60_000);

    it("rejects a NaN costValue on a LANDED_COST movement (wrong value: accepted)", async () => {
      const s = await seed("lc-nan");
      await expect(
        prisma.$executeRaw`
          INSERT INTO "StockMovement" ("id", "productId", "type", "quantity", "costValue", "tenantId")
          VALUES (${randomUUID()}, ${s.productId}, 'LANDED_COST', 0, 'NaN'::numeric, ${s.tenantId})`,
      ).rejects.toThrow(/StockMovement_costValue_not_nan/);
    }, 60_000);
  });

  describe("posted allocations are never deleted (RESTRICT)", () => {
    it("refuses to delete an allocation that has a posting (wrong value: cascaded)", async () => {
      const s = await seed("del-alloc");
      await prisma.purchaseOrderChargePosting.create({ data: posting(s) });
      await expect(
        prisma.purchaseOrderChargeAllocation.delete({ where: { id: s.allocationId } }),
      ).rejects.toThrow(/PurchaseOrderChargePosting_chargeAllocationId_fkey|foreign key/i);
      expect(
        await prisma.purchaseOrderChargeAllocation.count({ where: { id: s.allocationId } }),
      ).toBe(1);
    }, 60_000);

    it("refuses to delete the charge or the PO items while a posting hangs off its allocation", async () => {
      const s = await seed("del-po");
      await prisma.purchaseOrderChargePosting.create({ data: posting(s) });
      await expect(
        prisma.purchaseOrderCharge.delete({ where: { id: s.chargeId } }),
      ).rejects.toThrow(/PurchaseOrderChargePosting_chargeAllocationId_fkey|foreign key/i);
      await expect(
        prisma.purchaseOrderItem.deleteMany({ where: { poId: s.poId } }),
      ).rejects.toThrow(/PurchaseOrderChargePosting_chargeAllocationId_fkey|foreign key/i);
      expect(await prisma.purchaseOrderCharge.count({ where: { id: s.chargeId } })).toBe(1);
    }, 60_000);

    it("still cascades an UNposted allocation away with its charge (the unposted rebuild stays legal)", async () => {
      const s = await seed("del-free");
      await prisma.purchaseOrderCharge.delete({ where: { id: s.chargeId } });
      expect(
        await prisma.purchaseOrderChargeAllocation.count({ where: { id: s.allocationId } }),
      ).toBe(0);
    }, 60_000);

    it("refuses to delete a stock movement that a posting points at", async () => {
      const s = await seed("del-move");
      const landed = await movement(s, { type: "LANDED_COST", costValue: 50 });
      await prisma.purchaseOrderChargePosting.create({
        data: posting(s, { stockMovementId: landed.id }),
      });
      await expect(prisma.stockMovement.delete({ where: { id: landed.id } })).rejects.toThrow(
        /PurchaseOrderChargePosting_stockMovementId_fkey|foreign key/i,
      );
    }, 60_000);
  });

  describe("PurchaseOrderCharge.postRequestedAt / postedAt", () => {
    it("rejects postedAt without postRequestedAt (wrong value: accepted)", async () => {
      const s = await seed("posted");
      await expect(
        prisma.purchaseOrderCharge.update({
          where: { id: s.chargeId },
          data: { postedAt: new Date("2026-11-02T00:00:00Z") },
        }),
      ).rejects.toThrow(/PurchaseOrderCharge_posted_after_requested/);
    }, 60_000);

    it("accepts a charge that is neither queued nor posted, queued only, and queued then posted", async () => {
      const s = await seed("posted-ok");
      const where = { id: s.chargeId };
      const queued = new Date("2026-11-01T00:00:00Z");
      await prisma.purchaseOrderCharge.update({ where, data: { postRequestedAt: queued } });
      const posted = await prisma.purchaseOrderCharge.update({
        where,
        data: { postedAt: new Date("2026-11-02T00:00:00Z") },
      });
      expect(posted.postRequestedAt).toEqual(queued);
      expect(posted.postedAt).not.toBeNull();
    }, 60_000);
  });
});
