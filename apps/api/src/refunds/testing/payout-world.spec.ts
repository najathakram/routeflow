import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import type { PrismaService } from "../../prisma/prisma.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

/**
 * SA-1552 R1 DB specs: one throwaway `qa-*` tenant with a customer, an advance and a credit memo, and PAID payout rows
 * seeded directly (no route writes them yet). Acme figures only. `cleanup` deletes exactly these rows.
 */
export async function payoutWorld(prisma: PrismaService, spec: string, tag: string) {
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-${tag}-${run}`, spec);
  const tenantId = (await prisma.tenant.create({ data: { slug, name: `ACME ${slug}` } })).id;
  const userId = (
    await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "CUSTOMER",
        tenantId,
      },
    })
  ).id;
  const customerId = (
    await prisma.customer.create({
      data: { userId, businessName: "Acme Deli", contactName: "Sample", tenantId },
    })
  ).id;
  const advanceId = (
    await prisma.advancePayment.create({
      data: { tenantId, customerId, amount: 100, balance: 100, method: "CASH" },
    })
  ).id;
  const creditNoteId = (
    await prisma.creditNote.create({
      data: { tenantId, customerId, creditNoteNumber: `CM-${run}`, amount: 50 } as any,
    })
  ).id;
  const refundedAt = new Date("2026-10-08T16:00:00.000Z");
  const w = { tenantId, customerId, userId, advanceId, creditNoteId, refundedAt, run };
  return {
    ...w,
    /** A PAID credit payout; `over` replaces any field (tender, amount, registerKey, status, sourceKind...). */
    payout: (over: Record<string, unknown> = {}) => {
      const kind = (over.sourceKind as string) ?? "CREDIT_NOTE";
      return prisma.customerRefund.create({
        data: {
          tenantId: w.tenantId,
          customerId: w.customerId,
          sourceKind: kind,
          advancePaymentId: kind === "ADVANCE" ? w.advanceId : null,
          creditNoteId: kind === "CREDIT_NOTE" ? w.creditNoteId : null,
          amount: new Prisma.Decimal("40.00"),
          tender: "CHECK",
          reference: "1042",
          status: "PAID",
          reason: "credit paid out",
          requestedById: w.userId,
          requestedAt: w.refundedAt,
          refundedAt: w.refundedAt,
          ...over,
        } as any,
      });
    },
    async cleanup() {
      const swallow = () => undefined;
      const where = { tenantId };
      await prisma.customerRefund.deleteMany({ where }).catch(swallow);
      await prisma.advancePayment.deleteMany({ where }).catch(swallow);
      await prisma.creditNote.deleteMany({ where }).catch(swallow);
      await prisma.customer.deleteMany({ where }).catch(swallow);
      await prisma.user.deleteMany({ where }).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    },
  };
}

// Named `.spec.ts` so the source-scanning censuses skip this seeding fixture; jest needs one test in the file.
it.todo("fixture only: seeds PAID payout rows for the SA-1552 R1 DB specs");
