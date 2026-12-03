/**
 * W-1473 (trail pick), real Postgres: `isFrozenByBouncedCheck` reads the source group on the tenant client.
 *  F1  a reversed advance whose source's group holds a BOUNCED row is frozen; a sibling that bounced counts.
 *  F2  an ungrouped source that is not BOUNCED, and a RUN: reversal, are not frozen.
 *  F3  a source payment of ANOTHER tenant is never read (invalid data): not frozen.
 */
import { randomUUID } from "crypto";
import { describeDb } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { isFrozenByBouncedCheck } from "./advance-balance-write";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "advance-frozen-by-bounce.db.spec";
const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-1473 frozen by a bounced check (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  const tenants: string[] = [];

  beforeAll(async () => {
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenants) {
      try {
        await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
        await prisma.invoice.deleteMany({ where: { tenantId } });
        await prisma.customer.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      } catch (e) {
        console.error(`${SPEC} cleanup failed for tenant ${tenantId}:`, e);
      }
    }
    await prisma.$disconnect();
  });

  async function world(label: string) {
    seq += 1;
    const slug = assertTestTenant(`qa-c5-${RUN}-${seq}-${label}`, SPEC);
    const tenant = await prisma.tenant.create({ data: { slug, name: `C5 ${slug}` } });
    tenants.push(tenant.id);
    const tenantId = tenant.id;
    const buyer = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: buyer.id, businessName: "acme-c5", contactName: "acme-c5", tenantId },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-C5-${randomUUID().slice(0, 8)}`,
        status: "SENT" as any,
        subtotal: 100,
        total: 100,
      },
    });
    const payment = (over: Record<string, unknown>) =>
      prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: 50,
          method: "CHECK",
          reference: "CHK 1001",
          paidAt: new Date("2026-11-20T15:00:00Z"),
          status: "PAID",
          ...over,
        } as any,
      });
    const frozen = (advance: { reference: string | null; sourcePaymentId: string | null }) =>
      ctx.run(tenantId, () => isFrozenByBouncedCheck(prisma.forTenant() as any, advance));
    return { payment, frozen };
  }

  it("F1 a BOUNCED sibling in the source's group freezes the reversed advance", async () => {
    const w = await world("f1");
    const g = randomUUID();
    const src = await w.payment({ paymentGroupId: g, checkStatus: "DEPOSITED" });
    await w.payment({ paymentGroupId: g, checkStatus: "BOUNCED", status: "VOID" });
    expect(await w.frozen({ reference: "CHK 1001:REVERSED", sourcePaymentId: src.id })).toBe(true);
    expect(await w.frozen({ reference: "CHK 1001", sourcePaymentId: src.id })).toBe(false);
  });

  it("F2 an ungrouped source not BOUNCED, and a RUN: reversal, are not frozen", async () => {
    const w = await world("f2");
    const cleared = await w.payment({ paymentGroupId: null, checkStatus: "CLEARED" });
    expect(await w.frozen({ reference: ":REVERSED", sourcePaymentId: cleared.id })).toBe(false);
    const bounced = await w.payment({
      paymentGroupId: null,
      checkStatus: "BOUNCED",
      status: "VOID",
    });
    expect(await w.frozen({ reference: ":REVERSED", sourcePaymentId: bounced.id })).toBe(true);
    expect(
      await w.frozen({ reference: "RUN:r1:STOP:s1:REVERSED", sourcePaymentId: bounced.id }),
    ).toBe(false);
  });

  it("F3 another tenant's bounced payment is never read", async () => {
    const a = await world("f3a");
    const b = await world("f3b");
    const theirs = await b.payment({
      paymentGroupId: null,
      checkStatus: "BOUNCED",
      status: "VOID",
    });
    expect(await b.frozen({ reference: ":REVERSED", sourcePaymentId: theirs.id })).toBe(true);
    expect(await a.frozen({ reference: ":REVERSED", sourcePaymentId: theirs.id })).toBe(false);
  });
});
