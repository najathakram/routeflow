/**
 * SA-1552 PR0 (real Postgres, a replayed throwaway database): the CustomerRefund invariants live in the database as CHECKs,
 * unique keys and RESTRICT FKs, so no later writer (PR1 on) can break them. Every rejection names the constraint that fired,
 * so a spec that passes because some OTHER constraint caught the row cannot hide a missing one.
 *
 * Runs only under `npm run local:test:db`. The tenant is a throwaway `qa-crf-<run>` slug (`assertTestTenant`).
 */
import { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "SA-1552 PR0: CustomerRefund CHECKs, unique keys and foreign keys (real Postgres)",
  () => {
    let prisma: PrismaService;
    let tenantId = "";
    let userId = "";
    let customerId = "";
    let advanceId = "";
    let orderId = "";
    let returnId = "";

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      prisma = new PrismaService(new TenantContextService());
      await prisma.$connect();
      const slug = assertTestTenant(`qa-crf-${RUN}`, "customer-refund-constraints.db.spec.ts");
      tenantId = (await prisma.tenant.create({ data: { slug, name: `crf ${slug}` } })).id;
      userId = (
        await prisma.user.create({
          data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
        })
      ).id;
      customerId = (
        await prisma.customer.create({
          data: { userId, businessName: "acme", contactName: "acme", tenantId } as any,
        })
      ).id;
      advanceId = (
        await prisma.advancePayment.create({
          data: { customerId, amount: 100, balance: 100, method: "CASH", tenantId },
        })
      ).id;
      orderId = (
        await prisma.order.create({
          data: {
            tenantId,
            customerId,
            orderNumber: `ORD-CRF-${RUN}`,
            total: 0,
            status: "DELIVERED",
          },
        })
      ).id;
      returnId = (
        await prisma.return.create({
          data: {
            tenantId,
            customerId,
            orderId,
            returnNumber: `RET-CRF-${RUN}`,
            reason: "DAMAGED",
          },
        })
      ).id;
    });

    afterAll(async () => {
      const swallow = () => undefined;
      await prisma.customerRefund.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.advancePayment.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.return.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.order.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.customer.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.user.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      await prisma?.$disconnect();
    });

    /** A valid PAID advance payout by check; `over` replaces any field. */
    const row = (over: Record<string, unknown> = {}) => ({
      tenantId,
      customerId,
      sourceKind: "ADVANCE" as const,
      advancePaymentId: advanceId,
      amount: new Prisma.Decimal("40.00"),
      tender: "CHECK" as const,
      reference: "1042",
      status: "PAID" as const,
      reason: "overpayment returned",
      requestedById: userId,
      requestedAt: new Date(),
      refundedAt: new Date(),
      ...over,
    });

    async function rejects(over: Record<string, unknown>, constraint: string) {
      await expect(prisma.customerRefund.create({ data: row(over) as any })).rejects.toThrow(
        new RegExp(constraint),
      );
    }

    it("accepts a valid PAID advance payout (wrong value: rejected)", async () => {
      const r = await prisma.customerRefund.create({
        data: row({ idempotencyKey: `ok-${RUN}` }) as any,
      });
      expect(r.amount.toFixed(2)).toBe("40.00");
    });

    /** NaN goes in as raw SQL: the client may refuse a NaN Decimal before Postgres ever sees it. */
    async function setNaN(column: "amount" | "thresholdAtRequest", constraint: string) {
      await expect(
        prisma.$executeRawUnsafe(
          `UPDATE "CustomerRefund" SET "${column}" = 'NaN'::numeric WHERE "tenantId" = $1 AND "idempotencyKey" = $2`,
          tenantId,
          `ok-${RUN}`,
        ),
      ).rejects.toThrow(new RegExp(constraint));
    }

    it("rejects a zero and a negative amount", async () => {
      await rejects({ amount: new Prisma.Decimal("0") }, "CustomerRefund_amount_positive_chk");
      await rejects({ amount: new Prisma.Decimal("-1.00") }, "CustomerRefund_amount_positive_chk");
    });

    it("refuses a NaN amount by its own CHECK, CustomerRefund_amount_not_nan (R-628)", async () => {
      await setNaN("amount", "CustomerRefund_amount_not_nan");
    });

    it("rejects a NaN threshold", async () => {
      await setNaN("thresholdAtRequest", "CustomerRefund_threshold_not_nan_chk");
    });

    it("rejects a source id that does not match sourceKind", async () => {
      await rejects({ advancePaymentId: null }, "CustomerRefund_source_matches_kind_chk");
      await rejects({ sourceKind: "CREDIT_NOTE" }, "CustomerRefund_source_matches_kind_chk");
    });

    /** A RETURN refund: its return id only; `over` replaces any field. */
    const returnRow = (over: Record<string, unknown> = {}) =>
      row({ sourceKind: "RETURN", advancePaymentId: null, returnId, ...over });

    it("rejects the RETURN branch of the source rule: no return id, or a second source id beside it", async () => {
      await rejects(returnRow({ returnId: null }), "CustomerRefund_source_matches_kind_chk");
      await rejects(
        returnRow({ advancePaymentId: advanceId }),
        "CustomerRefund_source_matches_kind_chk",
      );
    });

    it("accepts a RETURN refund whose tender is not known yet (null tender)", async () => {
      const r = await prisma.customerRefund.create({
        data: returnRow({ tender: null, idempotencyKey: `ret-${RUN}` }) as any,
      });
      expect([r.sourceKind, r.returnId, r.tender]).toEqual(["RETURN", returnId, null]);
    });

    it("rejects a CREDIT_NOTE or ADVANCE tender, and an unknown tender outside a RETURN refund", async () => {
      await rejects({ tender: "CREDIT_NOTE" }, "CustomerRefund_tender_not_credit_chk");
      await rejects({ tender: "ADVANCE" }, "CustomerRefund_tender_not_credit_chk");
      await rejects({ tender: null }, "CustomerRefund_tender_known_chk");
    });

    it("rejects PAID without refundedAt, and accepts REQUESTED without it", async () => {
      await rejects({ refundedAt: null }, "CustomerRefund_paid_has_date_chk");
      const r = await prisma.customerRefund.create({
        data: row({ status: "REQUESTED", refundedAt: null }) as any,
      });
      expect(r.status).toBe("REQUESTED");
    });

    it("refuses a second row with the same idempotency key in the tenant", async () => {
      await expect(
        prisma.customerRefund.create({ data: row({ idempotencyKey: `ok-${RUN}` }) as any }),
      ).rejects.toMatchObject({ code: "P2002" });
    });

    it("refuses to delete the advance a refund points at (RESTRICT)", async () => {
      await expect(prisma.advancePayment.delete({ where: { id: advanceId } })).rejects.toThrow(
        /CustomerRefund_advancePaymentId_fkey|P2003|Foreign key constraint/,
      );
    });
  },
);
