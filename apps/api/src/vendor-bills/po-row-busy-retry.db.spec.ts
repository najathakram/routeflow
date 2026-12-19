/**
 * W-2427: a purchase order's row held by another save for more than the 5 s lock timeout.
 * `InventoryService.cancelPurchaseOrder` and `VendorBillsService.create` (with a purchase order) must retry like the
 * other PO writers (3 attempts through `retryStockTx`), and when the row is never freed answer the coded 503
 * LOCK_UNAVAILABLE with the one plain sentence, writing nothing.
 *
 * Technique of `orders/orders-lock-timeout.db.spec.ts`: a second `pg` connection holds the `PurchaseOrder` row FOR UPDATE and
 * `waitUntilBlockedBy` observes the wait (observed, never assumed). The holder is always released in `finally`.
 *
 *  1-2  the holder frees the row while attempt 2 waits: the cancel / the linked bill succeeds.
 *  3-4  the holder never frees: the 503 and the sentence, nothing written.
 *  5-6  the double-draw guard. Cases 1-4 fail BEFORE any credit is drawn, so they cannot catch a double draw. Here the
 *       real `tenantTransaction` is wrapped so that, after the body has finished and still INSIDE the transaction, it
 *       throws a 40001; Postgres really rolls that attempt back. 5: attempt 1 only, the credit is drawn once.
 *       6: every attempt, the credit is not drawn at all. The balance is asserted BEFORE the outcome.
 *
 * Collected only by `jest.db.config.js`; `requireLocalDatabaseUrl()` refuses a non-local host. Tenants are throwaway
 * `qa-w2427-<run>` slugs approved by `assertTestTenant`. The sentence is typed out in full, never imported.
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

import { randomUUID } from "crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { Logger } from "@nestjs/common";
import { Pool, type PoolClient } from "pg";
import { VendorBillsService } from "./vendor-bills.service";
import { InventoryService } from "../inventory/inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { ProductAliasService } from "../import/product-alias.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { waitUntilBlockedBy } from "../common/testing/blocked-wait";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SENTENCE =
  "Someone else is updating this purchase order. Nothing was saved. Try again in a moment.";
const RUN = randomUUID().slice(0, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb(
  "W-2427: a busy purchase order row is retried, then said plainly (real Postgres)",
  () => {
    let pool: Pool;
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let bills: VendorBillsService;
    let inventory: InventoryService;
    const tenantIds: string[] = [];
    const holders: PoolClient[] = [];
    let seq = 0;

    beforeAll(async () => {
      pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          VendorBillsService,
          InventoryService,
          { provide: PrismaService, useValue: prisma },
          {
            provide: StockAlertService,
            useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
          },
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
        ],
      }).compile();
      bills = module.get(VendorBillsService);
      inventory = module.get(InventoryService);
    }, 120_000);

    afterEach(async () => {
      jest.restoreAllMocks();
      for (const h of holders.splice(0)) {
        // eslint-disable-next-line no-await-in-loop
        await h.query("ROLLBACK").catch(() => undefined);
        h.release();
      }
    });

    afterAll(async () => {
      for (const tenantId of tenantIds) {
        /* eslint-disable no-await-in-loop */
        const billIds = (
          await prisma.vendorBill.findMany({ where: { tenantId }, select: { id: true } })
        ).map((b) => b.id);
        const poIds = (
          await prisma.purchaseOrder.findMany({ where: { tenantId }, select: { id: true } })
        ).map((p) => p.id);
        for (const del of [
          () => prisma.billPayment.deleteMany({ where: { vendorBillId: { in: billIds } } }),
          () => prisma.vendorBillItem.deleteMany({ where: { vendorBillId: { in: billIds } } }),
          () => prisma.vendorBill.deleteMany({ where: { tenantId } }),
          () => prisma.supplierCredit.deleteMany({ where: { tenantId } }),
          () => prisma.auditLog.deleteMany({ where: { tenantId } }),
          () => prisma.purchaseOrderItem.deleteMany({ where: { poId: { in: poIds } } }),
          () => prisma.purchaseOrder.deleteMany({ where: { tenantId } }),
          () => prisma.stockMovement.deleteMany({ where: { tenantId } }),
          () => prisma.stockLot.deleteMany({ where: { tenantId } }),
          () => prisma.product.deleteMany({ where: { tenantId } }),
          () => prisma.supplier.deleteMany({ where: { tenantId } }),
          () => prisma.user.deleteMany({ where: { tenantId } }),
          () => prisma.tenant.deleteMany({ where: { id: tenantId } }),
        ]) {
          await del().catch((e: unknown) => {
            // eslint-disable-next-line no-console
            console.error(`W-2427 spec cleanup failed for tenant ${tenantId}:`, e);
          });
        }
        /* eslint-enable no-await-in-loop */
      }
      await prisma?.$disconnect();
      await pool?.end();
    }, 120_000);

    /** A SENT PO for 24 pieces @ $1.25 (one case of 24 @ $30), a supplier and, optionally, a $100.50 on-account credit. */
    async function seedWorld(label: string, opts: { credit?: boolean } = {}) {
      seq += 1;
      const slug = assertTestTenant(
        `qa-w2427-${RUN}-${seq}-${label}`,
        "po-row-busy-retry.db.spec.ts",
      );
      const tenant = await prisma.tenant.create({ data: { slug, name: `W-2427 ${slug}` } });
      tenantIds.push(tenant.id);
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
      const product = await prisma.product.create({
        data: {
          name: `Widget ${slug}`,
          unit: "ea",
          pricePerUnit: 10,
          currentStock: 0,
          averageCost: 0,
          costingMethod: "AVCO",
          tenantId: tenant.id,
        },
      });
      const po = await prisma.purchaseOrder.create({
        data: {
          poNumber: `PO-W2427-${seq}`,
          supplierId: supplier.id,
          status: "SENT",
          totalAmount: 30,
          tenantId: tenant.id,
          items: {
            create: [
              {
                productId: product.id,
                qtyOrdered: 24,
                unitCost: 1.25,
                totalCost: 30,
                packSize: 24,
                tenantId: tenant.id,
              },
            ],
          },
        },
      });
      let creditId = "";
      if (opts.credit) {
        creditId = (
          await prisma.supplierCredit.create({
            data: {
              supplierId: supplier.id,
              amount: "100.50",
              balance: "100.50",
              method: "CASH",
              tenantId: tenant.id,
            },
          })
        ).id;
      }
      return {
        tenantId: tenant.id,
        userId: user.id,
        supplierId: supplier.id,
        productId: product.id,
        poId: po.id,
        creditId,
      };
    }
    type World = Awaited<ReturnType<typeof seedWorld>>;

    /** A separate connection that holds the PurchaseOrder row FOR UPDATE until `release`. */
    async function holdPo(w: World) {
      const holder = await pool.connect();
      holders.push(holder);
      await holder.query("BEGIN");
      await holder.query('SELECT id FROM "PurchaseOrder" WHERE id = $1 FOR UPDATE', [w.poId]);
      const pid = Number((await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      return {
        pid,
        release: async () => {
          await holder.query("ROLLBACK");
        },
      };
    }

    const cancel = (w: World) =>
      tenantCtx.run(w.tenantId, () => inventory.cancelPurchaseOrder(w.poId));
    const linkedBill = (w: World) =>
      tenantCtx.run(
        w.tenantId,
        () =>
          bills.create(
            {
              supplierId: w.supplierId,
              purchaseOrderId: w.poId,
              billDate: "2026-09-01",
              items: [
                {
                  productId: w.productId,
                  description: "Widget 24pk",
                  qty: 1,
                  unitCost: 30,
                  packSize: 24,
                  sku: "W-24",
                },
              ],
            } as never,
            w.userId,
          ) as Promise<any>,
      );
    const settle = (p: Promise<unknown>) =>
      p.then(
        (v) => ({ v }) as { v?: any; err?: any },
        (err) => ({ err }) as { v?: any; err?: any },
      );

    /** Records the retry log lines of `retryOnTxConflict` ("... retry 2/3"). */
    function watchRetryLogs() {
      const lines: string[] = [];
      const warn = Logger.prototype.warn as unknown as (m: unknown) => void;
      jest.spyOn(Logger.prototype, "warn").mockImplementation(function (this: unknown, m: unknown) {
        lines.push(String(m));
        return warn.call(this, m);
      } as never);
      return lines;
    }

    /**
     * Holds the row until attempt 1 has given up (5 s lock timeout) and attempt 2 is waiting behind the holder, then frees it.
     * On the unchanged code there is no attempt 2: the action settles with the raw lock error and the holder is freed at once.
     */
    async function freeWhenAttempt2Waits(
      holder: { pid: number; release: () => Promise<void> },
      logs: string[],
      settled: { done: boolean },
    ) {
      expect(await waitUntilBlockedBy(pool, holder.pid, { timeoutMs: 10_000 })).toBe(true);
      const until = Date.now() + 12_000;
      while (!settled.done && !logs.some((m) => /retry 2\/3/.test(m)) && Date.now() < until) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(100);
      }
      if (!settled.done) {
        await sleep(400); // past the 100 ms backoff, so attempt 2 is the one waiting
        await waitUntilBlockedBy(pool, holder.pid, { timeoutMs: 5_000 });
      }
      await holder.release();
    }

    const poRow = (w: World) => prisma.purchaseOrder.findUniqueOrThrow({ where: { id: w.poId } });
    const billCount = (w: World) => prisma.vendorBill.count({ where: { tenantId: w.tenantId } });
    const billLineCount = (w: World) =>
      prisma.vendorBillItem.count({ where: { vendorBill: { tenantId: w.tenantId } } });
    const paymentCount = (w: World) =>
      prisma.billPayment.count({ where: { tenantId: w.tenantId } });
    const creditAudit = (w: World) =>
      prisma.auditLog.count({ where: { tenantId: w.tenantId, action: "supplier-credit.applied" } });
    const creditBalance = async (w: World) =>
      (
        await prisma.supplierCredit.findUniqueOrThrow({ where: { id: w.creditId } })
      ).balance.toFixed(2);

    it("(1) cancel: the holder frees the row while attempt 2 waits: the PO is CANCELLED with cancelledAt set", async () => {
      const w = await seedWorld("cancel-frees");
      const logs = watchRetryLogs();
      const holder = await holdPo(w);
      const settled = { done: false };
      try {
        const outcome = settle(cancel(w)).then((o) => {
          settled.done = true;
          return o;
        });
        await freeWhenAttempt2Waits(holder, logs, settled);
        const res = await outcome;
        expect(res.err).toBeUndefined();
        expect(res.v?.status).toBe("CANCELLED");
        expect(logs.some((m) => /retry 2\/3/.test(m))).toBe(true); // it DID retry
        expect((await poRow(w)).status).toBe("CANCELLED");
        expect((await poRow(w)).cancelledAt).not.toBeNull();
      } finally {
        await holder.release().catch(() => undefined);
      }
    }, 90_000);

    it("(2) linked bill: the holder frees the row while attempt 2 waits: exactly one bill, linked to the PO", async () => {
      const w = await seedWorld("bill-frees");
      const logs = watchRetryLogs();
      const holder = await holdPo(w);
      const settled = { done: false };
      try {
        const outcome = settle(linkedBill(w)).then((o) => {
          settled.done = true;
          return o;
        });
        await freeWhenAttempt2Waits(holder, logs, settled);
        const res = await outcome;
        expect(res.err).toBeUndefined();
        expect(await billCount(w)).toBe(1);
        const stored = await prisma.vendorBill.findFirstOrThrow({
          where: { tenantId: w.tenantId },
        });
        expect(stored.purchaseOrderId).toBe(w.poId);
        expect(logs.some((m) => /retry 2\/3/.test(m))).toBe(true); // it DID retry
      } finally {
        await holder.release().catch(() => undefined);
      }
    }, 90_000);

    it("(3) cancel: the holder never frees: the coded 503 with the plain sentence, and the PO row is unchanged", async () => {
      const w = await seedWorld("cancel-never");
      const holder = await holdPo(w);
      try {
        const outcome = settle(cancel(w));
        expect(await waitUntilBlockedBy(pool, holder.pid, { timeoutMs: 10_000 })).toBe(true);
        const res = await outcome; // about 3 x 5 s
        await holder.release();
        expect(res.v).toBeUndefined();
        expect(res.err?.getStatus?.()).toBe(503);
        expect(res.err?.getResponse?.()).toMatchObject({
          code: "LOCK_UNAVAILABLE",
          message: SENTENCE,
        });
        const row = await poRow(w);
        expect(row.status).toBe("SENT");
        expect(row.cancelledAt).toBeNull();
      } finally {
        await holder.release().catch(() => undefined);
      }
    }, 90_000);

    it("(4) linked bill: the holder never frees: the same 503; no bill, no bill lines, no credit drawn", async () => {
      const w = await seedWorld("bill-never", { credit: true });
      const holder = await holdPo(w);
      try {
        const outcome = settle(linkedBill(w));
        expect(await waitUntilBlockedBy(pool, holder.pid, { timeoutMs: 10_000 })).toBe(true);
        const res = await outcome;
        await holder.release();
        expect(res.v).toBeUndefined();
        expect(res.err?.getStatus?.()).toBe(503);
        expect(res.err?.getResponse?.()).toMatchObject({
          code: "LOCK_UNAVAILABLE",
          message: SENTENCE,
        });
        expect(await billCount(w)).toBe(0);
        expect(await billLineCount(w)).toBe(0);
        expect(await paymentCount(w)).toBe(0);
        expect(await creditBalance(w)).toBe("100.50");
      } finally {
        await holder.release().catch(() => undefined);
      }
    }, 90_000);

    /**
     * Wraps the real `tenantTransaction`: after the body has finished, still INSIDE the transaction, it throws a
     * serialization failure (40001) on the attempts `failOn` accepts, so Postgres genuinely rolls the attempt back.
     */
    function failAfterBody(failOn: (attempt: number) => boolean) {
      const p = prisma as unknown as {
        tenantTransaction: (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => unknown;
      };
      const original = p.tenantTransaction.bind(p);
      let attempt = 0;
      jest.spyOn(p, "tenantTransaction").mockImplementation(((
        fn: (tx: unknown) => Promise<unknown>,
        ...rest: unknown[]
      ) => {
        attempt += 1;
        const mine = attempt;
        return original(
          async (tx: unknown) => {
            const out = await fn(tx);
            if (failOn(mine)) throw Object.assign(new Error("serialization"), { code: "40001" });
            return out;
          },
          ...rest,
        );
      }) as never);
      return () => attempt;
    }

    it("(5) linked bill, attempt 1 fails after the credit draw: the credit is drawn ONCE (one payment, one audit row, one bill)", async () => {
      const w = await seedWorld("draw-once", { credit: true });
      const attempts = failAfterBody((n) => n === 1);
      const res = await settle(linkedBill(w));
      // the balance first: the wrong value on the unchanged code is the full, undrawn credit
      expect(await creditBalance(w)).toBe("70.50");
      expect(res.err).toBeUndefined();
      expect(attempts()).toBe(2);
      const payments = await prisma.billPayment.findMany({ where: { tenantId: w.tenantId } });
      expect(payments).toHaveLength(1);
      expect(payments[0].method).toBe("CREDIT_NOTE");
      expect(payments[0].supplierCreditId).toBe(w.creditId);
      expect(await creditAudit(w)).toBe(1);
      expect(await billCount(w)).toBe(1);
    }, 60_000);

    it("(6) linked bill, every attempt fails after the credit draw: nothing is drawn; then the 503 and the sentence", async () => {
      const w = await seedWorld("draw-never", { credit: true });
      const attempts = failAfterBody(() => true);
      const res = await settle(linkedBill(w));
      // the balance first
      expect(await creditBalance(w)).toBe("100.50");
      expect(await paymentCount(w)).toBe(0);
      expect(await creditAudit(w)).toBe(0);
      expect(await billCount(w)).toBe(0);
      expect(attempts()).toBe(3);
      expect(res.v).toBeUndefined();
      expect(res.err?.getStatus?.()).toBe(503);
      expect(res.err?.getResponse?.()).toMatchObject({
        code: "LOCK_UNAVAILABLE",
        message: SENTENCE,
      });
    }, 60_000);
  },
);
