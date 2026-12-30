/**
 * W-1854 amendment 2 (lead ruling b), real Postgres with the REAL SellingRestrictionsService: the move judges the new
 * customer's selling restrictions ONCE, before the lock, as a duplicate does, and does NOT recheck under the lock.
 *   Row A  an acknowledged move whose lines carry the OLD customer's stamps moves without a second warning
 *          (the wrong value, if someone adds `restriction.recheck(held)` under the lock: 409 RESTRICTION_WARNING, customer A)
 *   Row B  an edit that commits between the judgement and the lock is refused STALE on the locked row (stamp 0 calls)
 * World: `seedOverrideWorld` (a TX customer A, a CA customer B, a CA ban on two labelled products). Throwaway `qa-r510-*`.
 */
import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { ProductLabelsService } from "../product-labels/product-labels.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import {
  purgeOverrideWorld,
  seedOverrideWorld,
  staffPayload,
  type OverrideWorld,
} from "../../test/restriction-override-fixture";
import { InvoiceCustomerMove } from "./invoice-customer-move";

const RUN = randomUUID().slice(0, 8);
const REASON = "Licensed buyer, paperwork on file";

describeDb(
  "W-1854: the move's restriction judgement is single, before the lock (real stack)",
  () => {
    let pool: Pool;
    let raw: PrismaClient;
    let dbPrisma: PrismaService;
    let tenantCtx: TenantContextService;
    let restrictions: SellingRestrictionsService;
    let mover: InvoiceCustomerMove;
    let w: OverrideWorld;
    let seq = 0;

    beforeAll(async () => {
      pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
      raw = new PrismaClient({ adapter: new PrismaPg(pool) });
      tenantCtx = new TenantContextService();
      dbPrisma = new PrismaService(tenantCtx);
      await dbPrisma.$connect();
      const mod = await Test.createTestingModule({
        providers: [
          SellingRestrictionsService,
          ProductLabelsService,
          { provide: PrismaService, useValue: dbPrisma },
        ],
      }).compile();
      restrictions = mod.get(SellingRestrictionsService);
      mover = new InvoiceCustomerMove(
        dbPrisma,
        { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) } as never,
        restrictions,
        { can: async () => false } as never,
        { assertAuthorizedOrThrow: async () => undefined } as never,
      );
      w = await seedOverrideWorld(raw, RUN, "invoice-customer-move.restriction.db.spec.ts");
      await warmLockPool("order-merge", 2);
    }, 120_000);

    afterAll(async () => {
      if (w?.tenantId) await purgeOverrideWorld(pool, w.tenantId);
      await dbPrisma?.$disconnect();
      await raw?.$disconnect();
      await pool?.end();
    }, 120_000);

    const as = <T>(fn: () => Promise<T>) => tenantCtx.run(w.tenantId, fn);
    const errOf = async (p: Promise<unknown>): Promise<any> => {
      try {
        await p;
      } catch (e) {
        return e;
      }
      throw new Error("expected a rejection");
    };
    const bodyOf = (e: any) => e.getResponse() as any;
    const OLD_STAMP = () => ({
      restrictionOverrideReason: "earlier reason for customer A",
      restrictionOverrideBy: w.adminId,
      restrictionOverrideAt: new Date("2026-10-01T00:00:00Z"),
      restrictionOverrideRuleIds: [`${w.ruleId}:CA`],
    });

    /** A DRAFT invoice of the TX customer (A): P1 stamped for A, P2 unstamped, both under the CA ban at the CA customer (B). */
    async function seedDraft() {
      seq += 1;
      const inv = await raw.invoice.create({
        data: {
          tenantId: w.tenantId,
          customerId: w.txCustomerId,
          invoiceNumber: `INV-W1854-${RUN}-${seq}`,
          status: "DRAFT",
          subtotal: 40,
          taxAmount: 0,
          total: 40,
          items: {
            create: [
              { productId: w.banned, stamped: true },
              { productId: w.banned2, stamped: false },
            ].map((l, i) => ({
              tenantId: w.tenantId,
              productId: l.productId,
              description: `line ${i}`,
              position: i,
              qty: 2,
              unitPrice: 10,
              discount: 0,
              taxRate: 0,
              subtotal: 20,
              ...(l.stamped ? OLD_STAMP() : {}),
            })),
          },
        },
        include: { items: { orderBy: { position: "asc" } } },
      });
      return inv;
    }
    const move = async (invoiceId: string, extra: Record<string, unknown> = {}) =>
      as(async () => {
        const row = await raw.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
        return mover.move(
          invoiceId,
          {
            customerId: w.caCustomerId,
            expectedUpdatedAt: row.updatedAt.toISOString(),
            ...extra,
          } as never,
          staffPayload(w),
        );
      });

    it("Row A: an acknowledged move whose lines carry the old customer's stamps moves without a second warning", async () => {
      const inv = await seedDraft();
      const e = await errOf(move(inv.id));
      expect(bodyOf(e).code).toBe("RESTRICTION_WARNING");
      const rows = bodyOf(e).lines as Array<{ lineKey: string }>;
      expect(rows).toHaveLength(2); // the judgement holds no stamps: both lines warn, P1's old stamp covers nothing
      const ack = {
        warningHash: bodyOf(e).warningHash as string,
        restrictionOverrides: rows.map((r) => ({ lineKey: r.lineKey, reason: REASON })),
      };
      const out: any = await move(inv.id, ack);
      expect(out.customerId).toBe(w.caCustomerId);
      const items = await raw.invoiceItem.findMany({
        where: { invoiceId: inv.id },
        orderBy: { position: "asc" },
      });
      // observed: what the mover's stamp does to P1's existing stamp from customer A, and to unstamped P2
      expect(
        items.map((i) => ({
          reason: i.restrictionOverrideReason,
          by: i.restrictionOverrideBy,
          rules: i.restrictionOverrideRuleIds,
        })),
      ).toEqual([
        { reason: REASON, by: w.operatorId, rules: [`${w.ruleId}:CA`] },
        { reason: REASON, by: w.operatorId, rules: [`${w.ruleId}:CA`] },
      ]);
    });

    it("Row B: an edit that commits between the restriction judgement and the lock is refused STALE (stamp 0 calls)", async () => {
      const inv = await seedDraft();
      const e = await errOf(move(inv.id));
      const ack = {
        warningHash: bodyOf(e).warningHash as string,
        restrictionOverrides: (bodyOf(e).lines as Array<{ lineKey: string }>).map((r) => ({
          lineKey: r.lineKey,
          reason: REASON,
        })),
      };
      const stamp = jest.fn();
      const real = restrictions.assertLinesSellable.bind(restrictions);
      const spy = jest
        .spyOn(restrictions, "assertLinesSellable")
        .mockImplementationOnce(async (...args: Parameters<typeof real>) => {
          const decision: any = await real(...args);
          // the judgement is done and the pre-lock refusal passed: an edit commits now, before the move takes its lock
          await new Promise((r) => setTimeout(r, 15));
          await raw.invoice.update({ where: { id: inv.id }, data: { notes: "edited elsewhere" } });
          return decision && { ...decision, stamp: stamp.mockImplementation(decision.stamp) };
        });
      try {
        await expect(move(inv.id, ack)).rejects.toMatchObject({
          response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "STALE" },
        });
      } finally {
        spy.mockRestore();
      }
      expect(stamp).toHaveBeenCalledTimes(0);
      expect((await raw.invoice.findUniqueOrThrow({ where: { id: inv.id } })).customerId).toBe(
        w.txCustomerId,
      );
    });
  },
);
