/**
 * W-1473 PR-A, real Postgres: loadAvailableCredit splits notes by a LIVE return (not CANCELLED or REJECTED) and
 * never reads another tenant's returns.
 */
import { randomUUID } from "crypto";
import { describeDb } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { loadAvailableCredit } from "./available-credit";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "available-credit-return-bucket.db.spec";
const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-1473 PR-A return credit bucket (real Postgres)", () => {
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
        await prisma.return.deleteMany({ where: { customer: { tenantId } } });
        await prisma.creditNote.deleteMany({ where: { tenantId } });
        await prisma.order.deleteMany({ where: { tenantId } });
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
    const slug = assertTestTenant(`qa-pra-${RUN}-${seq}-${label}`, SPEC);
    const tenant = await prisma.tenant.create({ data: { slug, name: `PRA ${slug}` } });
    tenants.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "acme-pra", contactName: "acme-pra", tenantId },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-${randomUUID().slice(0, 8)}`,
      } as any,
    });
    const note = (amount: number) =>
      prisma.creditNote.create({
        data: {
          tenantId,
          customerId: customer.id,
          creditNoteNumber: `CN-${randomUUID().slice(0, 8)}`,
          amount,
        },
      });
    const ret = (creditNoteId: string, status: string) =>
      prisma.return.create({
        data: {
          tenantId,
          orderId: order.id,
          customerId: customer.id,
          reason: "DAMAGED",
          status: status as any,
          creditNoteId,
        },
      });
    const credit = () =>
      ctx.run(tenantId, () => loadAvailableCredit(prisma.forTenant() as any, customer.id));
    return { note, ret, credit };
  }

  it("a live return's note is return credit; cancelled, rejected and unlinked notes are other adjustments", async () => {
    const w = await world("a");
    const live = await w.note(40);
    const cancelled = await w.note(10);
    const rejected = await w.note(5);
    await w.note(2.5);
    await w.ret(live.id, "APPROVED");
    await w.ret(cancelled.id, "CANCELLED");
    await w.ret(rejected.id, "REJECTED");
    const c = await w.credit();
    expect([c.noteReturnCredit, c.noteOtherAdjustments, c.notes, c.total]).toEqual([
      40, 17.5, 57.5, 57.5,
    ]);
  });

  it("another tenant's live return on a note never reaches this tenant's tile", async () => {
    const a = await world("xa");
    const b = await world("xb");
    const mine = await a.note(30);
    const theirs = await b.note(20);
    await b.ret(theirs.id, "APPROVED");
    // a return of tenant B that (invalid data) points at tenant A's note must not count for A either
    await b.ret(mine.id, "APPROVED");
    const c = await a.credit();
    expect([c.noteReturnCredit, c.noteOtherAdjustments]).toEqual([0, 30]);
    const d = await b.credit();
    expect([d.noteReturnCredit, d.noteOtherAdjustments]).toEqual([20, 0]);
  });
});
