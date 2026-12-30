jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { describeDb } from "../common/testing/db-spec";
import { creditCountedOf } from "../orders/credit-sites";
import { PolicyService } from "../policy/policy.service";
import { InvoiceCustomerMove } from "./invoice-customer-move";
import { issuedEditDbHarness } from "./testing/issued-edit-db-harness";

/**
 * W-1963 C2, real Postgres: a customer move (a correction site: the move always lands) that takes the new customer over their
 * credit limit records one CREDIT_LIMIT_WATCH row under Watch and Block, none when unset or off. Throwaway `qa-w1963mv-*`
 * tenants (assertTestTenant in the harness), dummy data.
 */
describeDb("W-1963 C2: a customer move records an over-limit take - real Postgres", () => {
  const h = issuedEditDbHarness("w1963mv", "invoice-customer-move.credit.db.spec.ts", {
    extraCleanup: async (p, tenantId) => {
      await p.policyValue.deleteMany({ where: { tenantId } });
    },
  });
  let n = 0;

  const setup = async (
    mode: "watch" | "block" | null,
    opts: {
      limit?: number;
      alreadyOwes?: number;
      status?: string;
      withOrder?: boolean;
      paid?: boolean;
      extraDto?: Record<string, unknown>;
    } = {},
  ) => {
    const { prisma } = h.ctx;
    const s = await h.seed("mv", {
      status: opts.status ?? "DRAFT",
      withOrder: opts.withOrder ?? true,
      lines: [{ qty: 2, unitPrice: 50, subtotal: 100 }],
    });
    n += 1;
    const user = await prisma.user.create({
      data: {
        email: `w1963mv-${n}-${s.tenantId}@example.invalid`,
        username: `w1963mv-${n}-${s.tenantId}`,
        role: "CUSTOMER",
        tenantId: s.tenantId,
      },
    });
    const target = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `acme target ${n}`,
        contactName: "t",
        tenantId: s.tenantId,
        creditLimit: opts.limit ?? 10,
      },
    });
    // An open order the target already owes before the move arrives.
    if (opts.alreadyOwes)
      await prisma.order.create({
        data: {
          customerId: target.id,
          tenantId: s.tenantId,
          status: "CONFIRMED",
          subtotal: String(opts.alreadyOwes),
          total: String(opts.alreadyOwes),
        },
      });
    // A PAID invoice carries its one cash payment (the paid-move spec's recipe).
    if (opts.paid)
      await prisma.invoicePayment.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.inv.id,
          amount: 100,
          method: "CASH",
          status: "PAID",
        } as never,
      });
    if (mode)
      await prisma.policyValue.create({
        data: {
          tenantId: s.tenantId,
          key: "credit.limitMode",
          scopeType: "TENANT",
          value: mode,
          reason: "W-1963 C2 spec",
        },
      });
    const mover = new InvoiceCustomerMove(
      prisma,
      h.ctx.commission as never,
      { assertLinesSellable: jest.fn().mockResolvedValue(undefined) } as never,
      { can: async () => false } as never,
      { assertAuthorizedOrThrow: async () => undefined } as never,
      undefined, // featureConfig (6th): absent reads as the switch on
      new PolicyService(prisma as never),
      { hasFlag: async () => true } as never,
    );
    const move = async () =>
      h.run(s.tenantId, async () =>
        mover.move(
          s.inv.id,
          {
            customerId: target.id,
            expectedUpdatedAt: await h.token(s.inv.id),
            ...opts.extraDto,
          } as never,
          s.actor("TENANT_ADMIN"),
        ),
      );
    const rows = () =>
      prisma.auditLog.findMany({ where: { tenantId: s.tenantId, action: "credit-limit.watch" } });
    // The target's counted exposure, through the same helper the judge reads.
    const counted = () => h.run(s.tenantId, () => creditCountedOf(prisma.forTenant(), target.id));
    return { s, target, move, rows, counted };
  };

  it("moving an order onto a customer it takes over the limit records one row for that customer", async () => {
    const { s, target, move, rows } = await setup("watch");
    await move();
    expect(
      (await h.ctx.prisma.order.findUniqueOrThrow({ where: { id: s.orderId! } })).customerId,
    ).toBe(target.id);
    const got = await rows();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ entityType: "Order", entityId: s.orderId });
    expect(got[0].meta).toMatchObject({ site: "order.rehome", customerId: target.id, limit: 10 });
  });

  it("under block the move still lands and records; unset records nothing", async () => {
    const b = await setup("block");
    await b.move();
    expect(await b.rows()).toHaveLength(1);
    const u = await setup(null);
    await u.move();
    expect(await u.rows()).toHaveLength(0);
  });

  it("a customer already over the limit before the move is judged: more arrived beyond the limit", async () => {
    const o = await setup("watch", { alreadyOwes: 50 }); // owes 50 > 10 before; 100 more arrives
    await o.move();
    expect(await o.rows()).toHaveLength(1);
  });

  it("a move that keeps the target under the limit records nothing", async () => {
    const u = await setup("watch", { limit: 1000 });
    await u.move();
    expect(await u.rows()).toHaveLength(0);
  });

  it("under watch a failing audit insert never fails the move: the savepoint keeps the transaction usable", async () => {
    const f = await setup("watch");
    const trig = `w1963_fail_${f.s.tenantId.replace(/-/g, "")}`;
    // A trigger that refuses only this tenant's watch rows, so the insert fails inside real Postgres (25P02 without a savepoint).
    await h.ctx.prisma.$executeRawUnsafe(
      `CREATE FUNCTION ${trig}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'w1963 test refusal'; END $$`,
    );
    await h.ctx.prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${trig} BEFORE INSERT ON "AuditLog" FOR EACH ROW WHEN (NEW."action" = 'credit-limit.watch' AND NEW."tenantId" = '${f.s.tenantId}') EXECUTE FUNCTION ${trig}()`,
    );
    try {
      await f.move();
    } finally {
      await h.ctx.prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trig} ON "AuditLog"`);
      await h.ctx.prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${trig}()`);
    }
    const order = await h.ctx.prisma.order.findUniqueOrThrow({ where: { id: f.s.orderId! } });
    expect(order.customerId).toBe(f.target.id); // the move committed
    expect(await f.rows()).toHaveLength(0); // only the record was lost
    // The move's own audit row is there.
    expect(
      await h.ctx.prisma.auditLog.count({
        where: { tenantId: f.s.tenantId, action: "invoice.customer-changed" },
      }),
    ).toBe(1);
  });

  it("a VOID invoice adds no exposure: moved onto an over-limit customer it records nothing", async () => {
    const v = await setup("watch", { status: "VOID", withOrder: false, alreadyOwes: 50 });
    await v.move();
    expect(
      (await h.ctx.prisma.invoice.findUniqueOrThrow({ where: { id: v.s.inv.id } })).customerId,
    ).toBe(v.target.id); // the move landed
    expect(await v.rows()).toHaveLength(0);
  });

  it("exposure after the move exactly equal to the limit is not over: nothing recorded", async () => {
    const e = await setup("watch", { limit: 100 }); // the moved sale is 100
    await e.move();
    expect(await e.rows()).toHaveLength(0);
  });

  it("one cent over the limit records", async () => {
    const e = await setup("watch", { limit: 99.99 });
    await e.move();
    expect(await e.rows()).toHaveLength(1);
  });

  /** A move that adds no exposure onto an ALREADY-OVER target: it lands, counted is the same before and after, and 0 rows. */
  const addsNothing = async (o: Awaited<ReturnType<typeof setup>>, invoiceId: string) => {
    const before = await o.counted();
    expect(before).toBeGreaterThan(10); // already over the limit of 10
    await o.move();
    expect(
      (await h.ctx.prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).customerId,
    ).toBe(o.target.id); // the move landed
    expect(await o.counted()).toBe(before); // added = 0: the zero is not a skipped judge
    expect(await o.rows()).toHaveLength(0);
  };

  it("an invoice-only DRAFT (no order) moved onto an over-limit customer adds nothing and records nothing", async () => {
    const o = await setup("watch", { withOrder: false, alreadyOwes: 50 });
    await addsNothing(o, o.s.inv.id);
  });

  it("a SENT invoice the one-step move turns back to DRAFT adds nothing and records nothing", async () => {
    const o = await setup("watch", {
      status: "SENT",
      withOrder: false,
      alreadyOwes: 50,
      extraDto: { reason: "wrong account" },
    });
    await addsNothing(o, o.s.inv.id);
    expect(
      (await h.ctx.prisma.invoice.findUniqueOrThrow({ where: { id: o.s.inv.id } })).status,
    ).toBe("DRAFT"); // reopened by the move
  });

  it("a PAID invoice (the new customer paid) adds nothing and records nothing", async () => {
    const o = await setup("watch", {
      status: "PAID",
      withOrder: false,
      paid: true,
      alreadyOwes: 50,
      extraDto: { reason: "wrong account", paidBy: "NEW_CUSTOMER" },
    });
    await addsNothing(o, o.s.inv.id);
    expect(
      (await h.ctx.prisma.invoice.findUniqueOrThrow({ where: { id: o.s.inv.id } })).status,
    ).toBe("PAID");
  });
});
