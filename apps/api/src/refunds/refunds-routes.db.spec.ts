/**
 * SA-1552 PR3a, real Postgres: the pay-out and cancel routes (controller + service + the one writer). Owner 12-14, Q1: a
 * holder of REFUND_MONEY pays at once (no REQUESTED row left behind) and every admin is emailed after the commit.
 * Every tenant is a throwaway `qa-1552-<run>-<n>` slug (`assertTestTenant`); `afterAll` deletes exactly its rows.
 */
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RefundsController } from "./refunds.controller";
import { RefundsService } from "./refunds.service";
import { cancelRefundInTx, decideRefund } from "./refund-writer";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const HOUR = 3_600_000;

describeDb("SA-1552 PR3a: pay out and cancel routes (real Postgres)", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let svc: PrismaService;
  let ctx: TenantContextService;
  let send: jest.Mock;
  let controller: RefundsController;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    ctx = new TenantContextService();
    svc = new PrismaService(ctx);
    await svc.$connect();
  }, 120_000);

  beforeEach(() => {
    send = jest.fn(sends(true));
    controller = new RefundsController(new RefundsService(svc, { send } as any), svc);
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      const w = { where: { tenantId } };
      await raw.$executeRaw`DELETE FROM "CustomerRefund" WHERE "tenantId" = ${tenantId}`;
      await raw.auditLog.deleteMany(w);
      await raw.counterDayClose.deleteMany(w);
      await raw.counterDrawerEvent.deleteMany(w);
      await raw.order.deleteMany(w);
      await raw.advancePayment.deleteMany(w);
      await raw.creditNote.deleteMany(w);
      await raw.customer.deleteMany(w);
      await raw.user.deleteMany(w);
      await raw.tenant.deleteMany({ where: { id: tenantId } });
    }
    await svc?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  /** The real EmailService writes one EmailDelivery row per send (SENT or FAILED); the mock does the same. */
  const sends = (delivered: boolean) => async (p: any) => {
    await raw.emailDelivery.create({
      data: {
        tenantId: p.delivery.tenantId,
        kind: p.delivery.kind,
        toAddress: p.to,
        entityType: p.delivery.entityType,
        entityId: p.delivery.entityId,
        status: delivered ? "SENT" : "FAILED",
      },
    });
    return { delivered };
  };

  async function world() {
    seq += 1;
    const slug = assertTestTenant(`qa-1552-${RUN}-${seq}`, "refunds-routes.db.spec.ts");
    const tenantId = (await raw.tenant.create({ data: { slug, name: `1552 ${slug}` } })).id;
    tenantIds.push(tenantId);
    const mkUser = (tag: string, role: any) =>
      raw.user.create({
        data: {
          email: `${tag}-${slug}@example.com`,
          username: `${tag}-${slug}`,
          role,
          tenantId,
        },
      });
    const admin1 = await mkUser("admin1", "TENANT_ADMIN");
    await mkUser("admin2", "TENANT_ADMIN");
    const operator = await mkUser("op", "OPERATOR");
    const driver = await mkUser("drv", "DRIVER");
    const cu = await mkUser("cust", "CUSTOMER");
    const customerId = (
      await raw.customer.create({
        data: { userId: cu.id, businessName: "acme foods", contactName: "a", tenantId },
      })
    ).id;
    const as = (u: { id: string; role: any; username: string }) =>
      ({ sub: u.id, role: u.role, username: u.username, tenantId }) as any;
    return {
      tenantId,
      customerId,
      admin: as(admin1),
      operator: as(operator),
      driver: as(driver),
    };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const advance = (w: World, amount = 100) =>
    raw.advancePayment.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        amount,
        balance: amount,
        method: "CASH",
      },
    });
  const memo = (w: World, amount = 50) =>
    raw.creditNote.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        creditNoteNumber: `CM-1552-${RUN}-${++seq}`,
        amount,
      } as any,
    });
  const close = (tenantId: string, registerKey: string) =>
    raw.counterDayClose.create({
      data: {
        tenantId,
        registerKey,
        day: new Date(),
        zone: "UTC",
        windowStart: new Date(Date.now() - HOUR),
        windowEnd: new Date(Date.now() + HOUR),
        closedAt: new Date(),
        expectedCash: 0,
        countedCash: 0,
        variance: 0,
        denominations: [],
        totals: {},
      },
    });
  const rows = (tenantId: string) =>
    raw.$queryRaw<any[]>`SELECT * FROM "CustomerRefund" WHERE "tenantId" = ${tenantId}`;
  const body = (w: World, sourceId: string, over: Record<string, unknown> = {}) => ({
    sourceKind: "ADVANCE" as const,
    sourceId,
    customerId: w.customerId,
    amount: 40,
    tender: "CHECK" as const,
    reference: "1042",
    ...over,
  });
  const payAs = (w: World, user: any, dto: any, key: string = randomUUID()) =>
    ctx.run(w.tenantId, () => controller.payOut(user, dto, key));
  const status = async (p: Promise<unknown>) =>
    ((await p.then(
      () => null,
      (e) => e,
    )) as any) ?? { getStatus: () => 200, getResponse: () => ({}) };

  it("an OPERATOR holding REFUND_MONEY pays $0.01 at once: PAID, no REQUESTED row left behind", async () => {
    const w = await world();
    const ap = await advance(w);
    const r = await payAs(w, w.operator, body(w, ap.id, { amount: 0.01 }));
    expect(r).toMatchObject({ status: "PAID", amount: 0.01, replayed: false });
    const all = await rows(w.tenantId);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: "PAID", paidById: w.operator.sub });
    expect(all.filter((x) => x.status === "REQUESTED")).toHaveLength(0);
  });

  it("a DRIVER gets 403 and nothing is written or sent", async () => {
    const w = await world();
    const ap = await advance(w);
    const e = await status(payAs(w, w.driver, body(w, ap.id)));
    expect(e.getStatus()).toBe(403);
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.REFUND_NOT_PERMITTED });
    expect(await rows(w.tenantId)).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("an advance payout audit row is customer-credit.refunded, not applied", async () => {
    const w = await world();
    const ap = await advance(w);
    await payAs(w, w.admin, body(w, ap.id));
    const acts = (
      await raw.auditLog.findMany({ where: { tenantId: w.tenantId, entityId: ap.id } })
    ).map((a: any) => a.action);
    expect(acts).toContain("customer-credit.refunded");
    expect(acts).not.toContain("customer-credit.applied");
  });

  it("each payout sends exactly one email per tenant admin after commit; a refused payout sends none; a replay sends none", async () => {
    const w = await world();
    const m = await memo(w);
    const key = randomUUID();
    const dto = body(w, m.id, { sourceKind: "CREDIT_NOTE", amount: 40 });
    await payAs(w, w.operator, dto, key);
    expect(send).toHaveBeenCalledTimes(2);
    const mail = send.mock.calls[0][0];
    expect(mail.text).toMatch(
      /paid \$40\.00 to acme foods from credit memo CM-1552-[0-9a-f]{8}-\d+.* Paid by: Check 1042\. When: .+ \(.+\)\./,
    );
    expect(mail.delivery).toMatchObject({
      kind: "REFUND_PAID_NOTICE",
      entityType: "CustomerRefund",
    });
    expect(new Set(send.mock.calls.map((c) => c[0].to)).size).toBe(2);
    const again = await payAs(w, w.operator, dto, key);
    expect(again.replayed).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    await status(payAs(w, w.operator, body(w, m.id, { sourceKind: "CREDIT_NOTE", amount: 500 })));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a replay whose first notice never went out sends it once", async () => {
    const w = await world();
    const ap = await advance(w);
    const key = randomUUID();
    const dto = body(w, ap.id);
    send.mockImplementation(sends(false));
    const first = await payAs(w, w.operator, dto, key);
    expect(send).toHaveBeenCalledTimes(2);
    send.mockImplementation(sends(true));
    const again = await payAs(w, w.operator, dto, key);
    expect(again).toMatchObject({ id: first.id, replayed: true });
    expect(send).toHaveBeenCalledTimes(4);
    const third = await payAs(w, w.operator, dto, key);
    expect(third.replayed).toBe(true);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("a replay after a delivered notice sends nothing", async () => {
    const w = await world();
    const ap = await advance(w);
    const key = randomUUID();
    const dto = body(w, ap.id);
    await payAs(w, w.operator, dto, key);
    await payAs(w, w.operator, dto, key);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("the notice names the payer when the payer made the credit memo today", async () => {
    const w = await world();
    const m = await memo(w);
    await raw.auditLog.create({
      data: {
        tenantId: w.tenantId,
        userId: w.operator.sub,
        action: "credit-note.created",
        entityType: "CreditNote",
        entityId: m.id,
      },
    });
    await payAs(w, w.operator, body(w, m.id, { sourceKind: "CREDIT_NOTE" }));
    expect(send.mock.calls[0][0].text).toContain("made by the same person today");
    send.mockClear();
    const other = await memo(w);
    await payAs(w, w.operator, body(w, other.id, { sourceKind: "CREDIT_NOTE" }));
    expect(send.mock.calls[0][0].text).not.toContain("same person");
  });

  it("a late replay by another user reports the payout's own time and payer, and keeps the memo line", async () => {
    const w = await world();
    const m = await memo(w);
    const then = new Date(Date.now() - 2 * 24 * HOUR);
    await raw.auditLog.create({
      data: {
        tenantId: w.tenantId,
        userId: w.operator.sub,
        action: "credit-note.created",
        entityType: "CreditNote",
        entityId: m.id,
        createdAt: then,
      },
    });
    const key = randomUUID();
    const dto = body(w, m.id, { sourceKind: "CREDIT_NOTE" });
    send.mockImplementation(sends(false));
    await payAs(w, w.operator, dto, key);
    await raw.$executeRaw`UPDATE "CustomerRefund" SET "refundedAt" = ${then} WHERE "tenantId" = ${w.tenantId}`;
    send.mockClear();
    send.mockImplementation(sends(true));
    await payAs(w, w.admin, dto, key);
    const text: string = send.mock.calls[0][0].text;
    const year = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      dateStyle: "medium",
    }).format(then);
    expect(text).toContain(`${w.operator.username} paid`);
    expect(text).toContain(`When: ${year}`);
    expect(text).toContain("made by the same person today");
  });

  it("a send failure never undoes the payout", async () => {
    const w = await world();
    const ap = await advance(w);
    send.mockRejectedValue(new Error("smtp down"));
    const r = await payAs(w, w.admin, body(w, ap.id));
    expect(r.status).toBe("PAID");
    expect(await rows(w.tenantId)).toHaveLength(1);
  });

  it("a register in a closed window is refused 409 COUNTER_SALE_DAY_CLOSED and nothing moves", async () => {
    const w = await world();
    const ap = await advance(w);
    await close(w.tenantId, "main");
    const e = await status(
      payAs(w, w.admin, body(w, ap.id, { tender: "CASH", registerKey: "main" })),
    );
    expect(e.getStatus()).toBe(409);
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED });
    expect(await rows(w.tenantId)).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("a register of another business is 400 REFUND_REGISTER_UNKNOWN; an open known register pays", async () => {
    const w = await world();
    const other = await world();
    await close(other.tenantId, "till-other");
    const ap = await advance(w);
    const e = await status(
      payAs(w, w.admin, body(w, ap.id, { tender: "CASH", registerKey: "till-other" })),
    );
    expect(e.getStatus()).toBe(400);
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.REFUND_REGISTER_UNKNOWN });
    const ok = await payAs(w, w.admin, body(w, ap.id, { tender: "CASH", registerKey: "main" }));
    expect(ok.status).toBe("PAID");
    expect((await rows(w.tenantId))[0]).toMatchObject({ registerKey: "main", tender: "CASH" });
  });

  it("a retry with the same key after the day closed replays the stored PAID row: no 409, no second email", async () => {
    const w = await world();
    const ap = await advance(w);
    const key = randomUUID();
    const dto = body(w, ap.id, { tender: "CASH", registerKey: "main" });
    const first = await payAs(w, w.admin, dto, key);
    expect(send).toHaveBeenCalledTimes(2);
    await close(w.tenantId, "main");
    const again = await payAs(w, w.admin, dto, key);
    expect(again).toMatchObject({ id: first.id, status: "PAID", replayed: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(await rows(w.tenantId)).toHaveLength(1);
  });

  it("a register is known from a past close, from a sale, or from an opening float only; an unknown key is 400", async () => {
    const w = await world();
    const ap = await advance(w, 100);
    await close(w.tenantId, "till-close");
    await raw.counterDrawerEvent.create({
      data: {
        tenantId: w.tenantId,
        registerKey: "till-float",
        windowStart: new Date(),
        kind: "OPENING_FLOAT",
        amount: 50,
        byId: w.admin.sub,
      },
    });
    const cu = await raw.customer.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    await raw.order.create({
      data: {
        tenantId: w.tenantId,
        customerId: cu.id,
        status: "DELIVERED",
        counterSale: true,
        registerKey: "till-sale",
        subtotal: 1,
        tax: 0,
        total: 1,
      } as any,
    });
    // a closed window refuses, so the close-known till is proven by its 409 (known) rather than a 400 (unknown)
    const closed = await status(
      payAs(w, w.admin, body(w, ap.id, { tender: "CASH", registerKey: "till-close", amount: 1 })),
    );
    expect(closed.getResponse()).toMatchObject({ code: API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED });
    for (const registerKey of ["till-float", "till-sale"])
      expect(
        (await payAs(w, w.admin, body(w, ap.id, { tender: "CASH", registerKey, amount: 1 })))
          .status,
      ).toBe("PAID");
    const e = await status(
      payAs(w, w.admin, body(w, ap.id, { tender: "CASH", registerKey: "nope", amount: 1 })),
    );
    expect(e.getStatus()).toBe(400);
  });

  it("deciding an approval for a register whose day closed is 409 and the row stays REQUESTED", async () => {
    const w = await world();
    const ap = await advance(w);
    const id = randomUUID();
    await raw.$executeRaw`INSERT INTO "CustomerRefund" (id, "tenantId", "customerId", "updatedAt", "sourceKind", "advancePaymentId", amount, tender, status, reason, "requestedById", "requestedAt", "registerKey")
      VALUES (${id}, ${w.tenantId}, ${w.customerId}, now(), 'ADVANCE', ${ap.id}, 40, 'CASH', 'REQUESTED', 'seed', 'u', now(), 'main')`;
    await close(w.tenantId, "main");
    const e: any = await decideRefund(svc, {
      tenantId: w.tenantId,
      refundId: id,
      decision: "APPROVE",
      decidedById: "boss",
      reason: "ok",
    }).then(
      () => null,
      (x) => x,
    );
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED });
    expect((await rows(w.tenantId))[0].status).toBe("REQUESTED");
  });

  it("a SUPER_ADMIN platform token (no tenant) gets 403 REFUND_NOT_PERMITTED", async () => {
    const w = await world();
    const ap = await advance(w);
    const root = { sub: "root", role: "SUPER_ADMIN", username: "root", tenantId: null } as any;
    const e = await status(payAs(w, root, body(w, ap.id)));
    expect(e.getStatus()).toBe(403);
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.REFUND_NOT_PERMITTED });
    expect(await rows(w.tenantId)).toHaveLength(0);
  });

  it("two staff paying the same credit at once: one wins, the other is 409, the balance is right", async () => {
    const w = await world();
    const ap = await advance(w, 100);
    const [a, b] = await Promise.all([
      status(payAs(w, w.admin, body(w, ap.id, { amount: 70 }))),
      status(payAs(w, w.operator, body(w, ap.id, { amount: 70 }))),
    ]);
    expect([a.getStatus(), b.getStatus()].sort()).toEqual([200, 409]);
    expect(
      (
        (await raw.advancePayment.findUniqueOrThrow({ where: { id: ap.id } })).balance as any
      ).toString(),
    ).toBe("30");
  });

  /** A REQUESTED row is a seam only (no route makes one): seeded straight, then cancelled through the route. */
  async function requested(w: World, sourceId: string, requestedById: string) {
    const id = randomUUID();
    await raw.$executeRaw`INSERT INTO "CustomerRefund" (id, "tenantId", "customerId", "updatedAt", "sourceKind", "advancePaymentId", amount, tender, reference, status, reason, "requestedById", "requestedAt")
      VALUES (${id}, ${w.tenantId}, ${w.customerId}, now(), 'ADVANCE', ${sourceId}, 40, 'CHECK', '1', 'REQUESTED', 'seed', ${requestedById}, now())`;
    return id;
  }

  it("cancel moves REQUESTED to CANCELLED and moves no money; after that it is refused", async () => {
    const w = await world();
    const ap = await advance(w);
    const id = await requested(w, ap.id, w.operator.sub);
    const r = await ctx.run(w.tenantId, () => controller.cancel(w.operator, id));
    expect(r.status).toBe("CANCELLED");
    expect((await rows(w.tenantId))[0].status).toBe("CANCELLED");
    expect(
      (
        (await raw.advancePayment.findUniqueOrThrow({ where: { id: ap.id } })).balance as any
      ).toString(),
    ).toBe("100");
    expect(
      await raw.auditLog.count({ where: { tenantId: w.tenantId, action: "refund.cancelled" } }),
    ).toBe(1);
    const e = await status(ctx.run(w.tenantId, () => controller.cancel(w.admin, id)));
    expect(e.getStatus()).toBe(409);
  });

  it("cancel after PAID is refused, and a non-requester non-admin cannot cancel", async () => {
    const w = await world();
    const ap = await advance(w);
    const paid = await payAs(w, w.admin, body(w, ap.id));
    const e = await status(ctx.run(w.tenantId, () => controller.cancel(w.admin, paid.id)));
    expect(e.getStatus()).toBe(409);
    const id = await requested(w, ap.id, w.admin.sub);
    const e2 = await status(
      ctx.run(w.tenantId, () => svcCancel(w, { ...w.operator, role: "OPERATOR" }, id)),
    );
    expect(e2.getStatus()).toBe(403);
  });

  /** The writer's own check (the route's capability gate is not the subject here). */
  const svcCancel = (w: World, user: any, id: string) =>
    svc.tenantTransaction((tx) =>
      cancelRefundInTx(tx, {
        tenantId: w.tenantId,
        refundId: id,
        cancelledById: user.sub,
        isAdmin: false,
      }),
    );

  it("a refund id of another business is 404 on cancel", async () => {
    const w = await world();
    const other = await world();
    const ap = await advance(other);
    const id = await requested(other, ap.id, other.admin.sub);
    const e = await status(ctx.run(w.tenantId, () => controller.cancel(w.admin, id)));
    expect(e.getStatus()).toBe(404);
    expect((await rows(other.tenantId))[0].status).toBe("REQUESTED");
  });
});
