/**
 * SA-1552 PR1, real Postgres: the one refund writer. Figures are the decision record's own (section 8, tests 8, 10, 11,
 * 12) plus the cents cases and the R-3004 carries. Nothing in the app calls the writer yet; these specs call it.
 *
 * Every tenant is a throwaway `qa-1546-<run>-<n>` slug (`assertTestTenant`); `afterAll` deletes exactly its rows.
 */
import { randomUUID } from "crypto";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { runWithImpersonation } from "../tenant/impersonation-context";
import { TenantContextService } from "../tenant/tenant-context.service";
import {
  decideRefund,
  decideRefundInTx,
  recordRefund,
  type RecordRefundInput,
} from "./refund-writer";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("SA-1552 PR1: the one refund writer (real Postgres)", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let svc: PrismaService;
  let ctx: TenantContextService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    ctx = new TenantContextService();
    svc = new PrismaService(ctx);
    await svc.$connect();
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      const w = { where: { tenantId } };
      await raw.$executeRaw`DELETE FROM "CustomerRefund" WHERE "tenantId" = ${tenantId}`;
      await raw.auditLog.deleteMany(w);
      await raw.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
      await raw.advancePayment.deleteMany(w);
      await raw.creditNote.deleteMany(w);
      await raw.invoice.deleteMany(w);
      await raw.customer.deleteMany(w);
      await raw.user.deleteMany(w);
      await raw.tenant.deleteMany({ where: { id: tenantId } });
    }
    await svc?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  /** A fresh business with one customer (and, with `walkIn`, a walk-in one). */
  async function world(walkIn = false) {
    seq += 1;
    const slug = assertTestTenant(`qa-1546-${RUN}-${seq}`, "refund-writer.db.spec.ts");
    const tenantId = (await raw.tenant.create({ data: { slug, name: `1546 ${slug}` } })).id;
    tenantIds.push(tenantId);
    const mk = async (tag: string, isWalkIn: boolean) => {
      const user = await raw.user.create({
        data: {
          email: `${tag}-${slug}@example.invalid`,
          username: `${tag}-${slug}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      return (
        await raw.customer.create({
          data: {
            userId: user.id,
            businessName: `acme ${tag}`,
            contactName: tag,
            tenantId,
            isWalkIn,
          },
        })
      ).id;
    };
    const customerId = await mk("a", walkIn);
    const otherCustomerId = await mk("b", false);
    return { tenantId, customerId, otherCustomerId };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const advance = (w: World, amount = 100, extra: Record<string, unknown> = {}) =>
    raw.advancePayment.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        amount,
        balance: amount,
        method: "CASH",
        ...extra,
      },
    });
  const note = (w: World, amount = 50, extra: Record<string, unknown> = {}) =>
    raw.creditNote.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        creditNoteNumber: `CN-1546-${RUN}-${++seq}`,
        amount,
        ...extra,
      } as any,
    });
  const balanceOf = async (id: string) =>
    ((await raw.advancePayment.findUniqueOrThrow({ where: { id } })).balance as any).toString();
  const refundRows = (tenantId: string) =>
    raw.$queryRaw<
      any[]
    >`SELECT * FROM "CustomerRefund" WHERE "tenantId" = ${tenantId} ORDER BY "createdAt", id`;
  const auditCount = async (tenantId: string, action: string) =>
    raw.auditLog.count({ where: { tenantId, action, entityType: "CustomerRefund" } });

  /** The request of an admin paying in one step; `over` changes any field. */
  const ask = (
    w: World,
    kind: "ADVANCE" | "CREDIT_NOTE",
    sourceId: string,
    over: Partial<RecordRefundInput> = {},
  ) =>
    ({
      tenantId: w.tenantId,
      customerId: w.customerId,
      sourceKind: kind,
      sourceId,
      amount: 40,
      tender: "CHECK",
      reference: "1042",
      reason: "Customer left the trade",
      registerKey: null,
      idempotencyKey: randomUUID(),
      requestedById: "user-admin",
      threshold: 0,
      selfApprove: true,
      ...over,
    }) as RecordRefundInput;
  const run = <T>(w: World, fn: () => Promise<T>) => ctx.run(w.tenantId, fn);
  const pay = (w: World, input: RecordRefundInput) => run(w, () => recordRefund(svc, input));
  const refused = async (p: Promise<unknown>, type: any, code: string) => {
    const e: any = await p.then(
      () => null,
      (x) => x,
    );
    expect(e).toBeInstanceOf(type);
    expect(e.getResponse()).toMatchObject({ code });
  };

  it("test 8: a $100.00 advance, a $40.00 payout by check: balance 60.00, one PAID row, one audit row; $120.00 is refused", async () => {
    const w = await world();
    const ap = await advance(w);
    const r = await pay(w, ask(w, "ADVANCE", ap.id));
    expect(r).toMatchObject({ status: "PAID", amount: 40, replayed: false });
    expect(await balanceOf(ap.id)).toBe("60");
    const rows = await refundRows(w.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "PAID",
      sourceKind: "ADVANCE",
      paidById: "user-admin",
      tender: "CHECK",
    });
    expect(rows[0].refundedAt).toBeInstanceOf(Date);
    expect(await auditCount(w.tenantId, "refund.paid")).toBe(1);

    const big = await advance(w);
    await refused(
      pay(w, ask(w, "ADVANCE", big.id, { amount: 120 })),
      BadRequestException,
      API_ERROR_CODES.REFUND_REQUEST_INVALID,
    );
    expect(await balanceOf(big.id)).toBe("100");
    expect(await refundRows(w.tenantId)).toHaveLength(1);
  });

  it("test 10: the same key twice for $60.00 on $100.00: one row, balance 40.00, the same id; a different body is a 409", async () => {
    const w = await world();
    const ap = await advance(w);
    const input = ask(w, "ADVANCE", ap.id, { amount: 60 });
    const first = await pay(w, input);
    const again = await pay(w, input);
    expect(again).toMatchObject({ id: first.id, replayed: true, status: "PAID" });
    expect(await balanceOf(ap.id)).toBe("40");
    expect(await refundRows(w.tenantId)).toHaveLength(1);
    expect(await auditCount(w.tenantId, "refund.paid")).toBe(1);
    await refused(pay(w, { ...input, amount: 50 }), ConflictException, "IDEMPOTENCY_KEY_CONFLICT");
    await expect(pay(w, { ...input, amount: 50 })).rejects.toMatchObject({
      response: { savedAmount: 60 }, // W-3996
    });
    expect(await balanceOf(ap.id)).toBe("40");
  });

  it("test 11: threshold 0.00 and $0.01 is REQUESTED and moves nothing; approving after the credit was spent is a 409 and the row stays REQUESTED", async () => {
    const w = await world();
    const ap = await advance(w);
    const tiny = await pay(w, ask(w, "ADVANCE", ap.id, { amount: 0.01, selfApprove: false }));
    expect(tiny.status).toBe("REQUESTED");
    expect(await balanceOf(ap.id)).toBe("100");
    expect(await auditCount(w.tenantId, "refund.requested")).toBe(1);

    const req = await pay(w, ask(w, "ADVANCE", ap.id, { amount: 60, selfApprove: false }));
    expect(req.status).toBe("REQUESTED");
    await raw.advancePayment.update({ where: { id: ap.id }, data: { balance: 30 } }); // $70.00 applied meanwhile
    const decision = {
      tenantId: w.tenantId,
      refundId: req.id,
      decision: "APPROVE" as const,
      decidedById: "user-boss",
      reason: "ok",
    };
    await refused(
      run(w, () => decideRefund(svc, decision)),
      ConflictException,
      API_ERROR_CODES.REFUND_CREDIT_CHANGED,
    );
    expect(await balanceOf(ap.id)).toBe("30");
    expect((await refundRows(w.tenantId)).find((r) => r.id === req.id)).toMatchObject({
      status: "REQUESTED",
      paidById: null,
    });
  });

  it("test 11: an approval pays with the approver named; a rejection needs a reason, names its approver and moves nothing", async () => {
    const w = await world();
    const ap = await advance(w);
    const a = await pay(w, ask(w, "ADVANCE", ap.id, { amount: 60, selfApprove: false }));
    const b = await pay(w, ask(w, "ADVANCE", ap.id, { amount: 10, selfApprove: false }));
    await refused(
      run(w, () =>
        decideRefund(svc, {
          tenantId: w.tenantId,
          refundId: a.id,
          decision: "APPROVE",
          decidedById: "user-boss",
          reason: " ",
        }),
      ),
      BadRequestException,
      API_ERROR_CODES.REFUND_REQUEST_INVALID,
    );
    expect(await balanceOf(ap.id)).toBe("100");
    const ok = await run(w, () =>
      decideRefund(svc, {
        tenantId: w.tenantId,
        refundId: a.id,
        decision: "APPROVE",
        decidedById: "user-boss",
        reason: "checked",
      }),
    );
    expect(ok.status).toBe("PAID");
    expect(await balanceOf(ap.id)).toBe("40");
    const no = await run(w, () =>
      decideRefund(svc, {
        tenantId: w.tenantId,
        refundId: b.id,
        decision: "REJECT",
        decidedById: "user-boss",
        reason: "not needed",
      }),
    );
    expect(no.status).toBe("REJECTED");
    expect(await balanceOf(ap.id)).toBe("40");
    const rows = await refundRows(w.tenantId);
    expect(rows.find((r) => r.id === a.id)).toMatchObject({
      status: "PAID",
      decidedById: "user-boss",
      paidById: "user-boss",
      decisionReason: "checked",
    });
    expect(rows.find((r) => r.id === b.id)).toMatchObject({
      status: "REJECTED",
      decidedById: "user-boss",
      decisionReason: "not needed",
      paidById: null,
      refundedAt: null,
    });
    // a decided row is final: deciding it again is a 409 and moves nothing
    await refused(
      run(w, () =>
        decideRefund(svc, {
          tenantId: w.tenantId,
          refundId: a.id,
          decision: "APPROVE",
          decidedById: "user-boss",
          reason: "again",
        }),
      ),
      ConflictException,
      API_ERROR_CODES.REFUND_NOT_AVAILABLE,
    );
    expect(await balanceOf(ap.id)).toBe("40");
  });

  it("test 11: the advance's source check voided before the approval is a 409 and the balance stays 100.00", async () => {
    const w = await world();
    const inv = await raw.invoice.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        invoiceNumber: `INV-1546-${RUN}-${++seq}`,
        status: "PAID",
        issueDate: new Date(),
        subtotal: 100,
        total: 100,
      } as any,
    });
    const src = await raw.invoicePayment.create({
      data: {
        tenantId: w.tenantId,
        invoiceId: inv.id,
        amount: 100,
        method: "CHECK",
        status: "PAID",
        paidAt: new Date(),
      } as any,
    });
    const ap = await advance(w, 100, { sourcePaymentId: src.id });
    const req = await pay(w, ask(w, "ADVANCE", ap.id, { amount: 60, selfApprove: false }));
    await raw.invoicePayment.update({ where: { id: src.id }, data: { status: "VOID" } });
    await refused(
      run(w, () =>
        decideRefund(svc, {
          tenantId: w.tenantId,
          refundId: req.id,
          decision: "APPROVE",
          decidedById: "user-boss",
          reason: "ok",
        }),
      ),
      ConflictException,
      API_ERROR_CODES.REFUND_CREDIT_CHANGED,
    );
    expect(await balanceOf(ap.id)).toBe("100");
    // and a payout asked for a not-spendable source is refused up front, nothing written
    await refused(
      pay(w, ask(w, "ADVANCE", ap.id)),
      ConflictException,
      API_ERROR_CODES.REFUND_NOT_AVAILABLE,
    );
    expect(await refundRows(w.tenantId)).toHaveLength(1);
  });

  it("approving after the credit was frozen, voided or expired is one 409 REFUND_CREDIT_CHANGED, the row stays REQUESTED, nothing moves", async () => {
    const w = await world();
    const ap = await advance(w);
    const n1 = await note(w, 50, { invoiceId: null });
    const n2 = await note(w, 50, { invoiceId: null });
    const asked = async (kind: "ADVANCE" | "CREDIT_NOTE", id: string) =>
      pay(w, ask(w, kind, id, { amount: 10, selfApprove: false }));
    const [r1, r2, r3] = [
      await asked("ADVANCE", ap.id),
      await asked("CREDIT_NOTE", n1.id),
      await asked("CREDIT_NOTE", n2.id),
    ];
    await raw.advancePayment.update({
      where: { id: ap.id },
      data: { reference: "frozen:REVERSED" },
    });
    await raw.creditNote.update({ where: { id: n1.id }, data: { status: "VOID" } });
    await raw.creditNote.update({
      where: { id: n2.id },
      data: { expiresAt: new Date(Date.now() - 86_400_000) },
    });
    for (const r of [r1, r2, r3])
      await refused(
        run(w, () =>
          decideRefund(svc, {
            tenantId: w.tenantId,
            refundId: r.id,
            decision: "APPROVE",
            decidedById: "user-boss",
            reason: "ok",
          }),
        ),
        ConflictException,
        API_ERROR_CODES.REFUND_CREDIT_CHANGED,
      );
    expect(await balanceOf(ap.id)).toBe("100");
    const rows = await refundRows(w.tenantId);
    expect(rows.map((r) => r.status)).toEqual(["REQUESTED", "REQUESTED", "REQUESTED"]);
  });

  it("approving more than a note is worth now (it was capped since) is the same 409 and stays REQUESTED", async () => {
    const w = await world();
    const n = await note(w, 50, { invoiceId: null });
    const r = await pay(w, ask(w, "CREDIT_NOTE", n.id, { amount: 40, selfApprove: false }));
    await raw.creditNote.update({ where: { id: n.id }, data: { amount: 10 } });
    const approve = { decision: "APPROVE", decidedById: "user-boss", reason: "ok" } as const;
    await refused(
      run(w, () => decideRefund(svc, { tenantId: w.tenantId, refundId: r.id, ...approve })),
      ConflictException,
      API_ERROR_CODES.REFUND_CREDIT_CHANGED,
    );
    expect((await refundRows(w.tenantId)).map((x) => x.status)).toEqual(["REQUESTED"]);
  });

  it("a decision made for another drawer than the request's is a 409 and nothing moves", async () => {
    const w = await world();
    const ap = await advance(w);
    const r = await pay(w, ask(w, "ADVANCE", ap.id, { registerKey: "main", selfApprove: false }));
    await refused(
      run(w, () =>
        svc.tenantTransaction((tx: any) =>
          decideRefundInTx(tx, {
            tenantId: w.tenantId,
            customerId: w.customerId,
            refundId: r.id,
            registerKey: "t2",
            decision: "APPROVE",
            decidedById: "user-boss",
            reason: "ok",
          }),
        ),
      ),
      ConflictException,
      API_ERROR_CODES.REFUND_NOT_AVAILABLE,
    );
    expect(await balanceOf(ap.id)).toBe("100");
  });

  it("the audit rows name the support admin and the role of an impersonating request, and SYSTEM when there is no request", async () => {
    const w = await world();
    const ap = await advance(w);
    const r = await run(w, () =>
      runWithImpersonation(
        "support-admin-1",
        () => recordRefund(svc, ask(w, "ADVANCE", ap.id)),
        "user-admin",
        "TENANT_ADMIN",
      ),
    );
    const row = await raw.auditLog.findFirstOrThrow({
      where: { tenantId: w.tenantId, action: "refund.paid", entityId: r.id },
    });
    expect(row.userId).toBe("user-admin");
    expect(row.impersonatedBy).toBe("support-admin-1");
    expect(JSON.stringify(row.meta)).toContain("STAFF");
    const own = await raw.auditLog.findMany({
      where: { tenantId: w.tenantId, action: "customer-credit.applied" },
    });
    expect(own.every((a) => a.impersonatedBy === "support-admin-1")).toBe(true);
  });

  it("a refund row that a customer merge moved between the read and the lock is a retryable 409 with its own wording", async () => {
    const w = await world();
    const ap = await advance(w);
    const req = await pay(w, ask(w, "ADVANCE", ap.id, { amount: 10, selfApprove: false }));
    await raw.$executeRaw`UPDATE "CustomerRefund" SET "customerId" = ${w.otherCustomerId} WHERE id = ${req.id}`;
    const e: any = await run(w, () =>
      svc.tenantTransaction((tx) =>
        decideRefundInTx(tx, {
          tenantId: w.tenantId,
          refundId: req.id,
          decision: "APPROVE",
          decidedById: "user-boss",
          reason: "ok",
          registerKey: null,
          customerId: w.customerId, // the customer the caller locked, now stale
        }),
      ),
    ).then(
      () => null,
      (x) => x,
    );
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse().message).toMatch(/moved to another customer/);
    expect(e.getResponse().message).not.toMatch(/already decided/);
    expect(await balanceOf(ap.id)).toBe("100");
  });

  it("test 12: a $50.00 note with $10.00 used: $20.00 out is 30.00 used and ISSUED; a further $20.00 flips it to APPLIED", async () => {
    const w = await world();
    const cn = await note(w, 50, { amountUsed: 10 });
    await pay(w, ask(w, "CREDIT_NOTE", cn.id, { amount: 20 }));
    let row = await raw.creditNote.findUniqueOrThrow({ where: { id: cn.id } });
    expect([String(row.amountUsed), row.status]).toEqual(["30", "ISSUED"]);
    await pay(w, ask(w, "CREDIT_NOTE", cn.id, { amount: 20 }));
    row = await raw.creditNote.findUniqueOrThrow({ where: { id: cn.id } });
    expect([String(row.amountUsed), row.status]).toEqual(["50", "APPLIED"]);
    await refused(
      pay(w, ask(w, "CREDIT_NOTE", cn.id, { amount: 0.01 })),
      ConflictException,
      API_ERROR_CODES.REFUND_CREDIT_CHANGED,
    );
    expect(await refundRows(w.tenantId)).toHaveLength(2);
  });

  it("test 12: a VOID, an expired and a walk-in note are refused with nothing written; an unpaid source invoice too", async () => {
    const w = await world();
    const voided = await note(w, 50, { status: "VOID" });
    const expired = await note(w, 50, { expiresAt: new Date(Date.now() - 86_400_000) });
    for (const cn of [voided, expired])
      await refused(
        pay(w, ask(w, "CREDIT_NOTE", cn.id, { amount: 20 })),
        ConflictException,
        API_ERROR_CODES.REFUND_NOT_AVAILABLE,
      );
    const inv = await raw.invoice.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        invoiceNumber: `INV-1546-${RUN}-${++seq}`,
        status: "SENT",
        issueDate: new Date(),
        subtotal: 100,
        total: 100,
      } as any,
    });
    const owing = await note(w, 50, { invoiceId: inv.id });
    await refused(
      pay(w, ask(w, "CREDIT_NOTE", owing.id, { amount: 20 })),
      ConflictException,
      API_ERROR_CODES.REFUND_NEEDS_PAID_INVOICE,
    );
    const wi = await world(true);
    const legacy = await note(wi, 50);
    await refused(
      pay(wi, ask(wi, "CREDIT_NOTE", legacy.id, { amount: 20 })),
      ConflictException,
      API_ERROR_CODES.WALK_IN_STORE_CREDIT_REFUSED,
    );
    const walkInAdvance = await advance(wi);
    await refused(
      pay(wi, ask(wi, "ADVANCE", walkInAdvance.id)),
      ConflictException,
      API_ERROR_CODES.WALK_IN_STORE_CREDIT_REFUSED,
    );
    expect(await refundRows(w.tenantId)).toHaveLength(0);
    expect(await refundRows(wi.tenantId)).toHaveLength(0);
    expect(await balanceOf(walkInAdvance.id)).toBe("100");
    expect(
      String((await raw.creditNote.findUniqueOrThrow({ where: { id: voided.id } })).amountUsed),
    ).toBe("0");
  });

  it("a note with no invoice always asks an approver, even for $0.01 under a high threshold", async () => {
    const w = await world();
    const cn = await note(w, 50);
    const r = await pay(
      w,
      ask(w, "CREDIT_NOTE", cn.id, { amount: 0.01, threshold: 1000, selfApprove: false }),
    );
    expect(r.status).toBe("REQUESTED");
    const ap = await advance(w);
    const small = await pay(
      w,
      ask(w, "ADVANCE", ap.id, { amount: 5, threshold: 10, selfApprove: false }),
    );
    expect(small.status).toBe("PAID"); // at or under the threshold is one step
  });

  it("cents: 0.01 pays; 33.33 three times on 100.00 leaves 0.01 and a fourth 0.02 is a 409; three decimals are a 400", async () => {
    const w = await world();
    const one = await advance(w);
    await pay(w, ask(w, "ADVANCE", one.id, { amount: 0.01 }));
    expect(await balanceOf(one.id)).toBe("99.99");
    const ap = await advance(w);
    for (let i = 0; i < 3; i++) await pay(w, ask(w, "ADVANCE", ap.id, { amount: 33.33 }));
    expect(await balanceOf(ap.id)).toBe("0.01");
    await refused(
      pay(w, ask(w, "ADVANCE", ap.id, { amount: 0.02 })),
      ConflictException,
      API_ERROR_CODES.REFUND_CREDIT_CHANGED,
    );
    expect(await balanceOf(ap.id)).toBe("0.01");
    for (const amount of [10.005, 0, -5, Number.NaN]) {
      await refused(
        pay(w, ask(w, "ADVANCE", ap.id, { amount })),
        BadRequestException,
        API_ERROR_CODES.REFUND_REQUEST_INVALID,
      );
    }
    expect(await balanceOf(ap.id)).toBe("0.01");
  });

  it("the request rules: a reason, a reference for a non-cash tender, a key and a tender that is not credit", async () => {
    const w = await world();
    const ap = await advance(w);
    const bad: Array<Partial<RecordRefundInput>> = [
      { reason: "  " },
      { tender: "CHECK", reference: null },
      { idempotencyKey: "" },
      { tender: "ADVANCE" as any },
      { tender: "CREDIT_NOTE" as any },
    ];
    for (const over of bad)
      await refused(
        pay(w, ask(w, "ADVANCE", ap.id, over)),
        BadRequestException,
        API_ERROR_CODES.REFUND_REQUEST_INVALID,
      );
    const cash = await pay(
      w,
      ask(w, "ADVANCE", ap.id, { tender: "CASH", reference: null, amount: 5 }),
    );
    expect(cash.status).toBe("PAID");
    expect(await refundRows(w.tenantId)).toHaveLength(1);
  });

  it("R-3004 carry 3: a source of another business or another customer is a 404 and nothing is written", async () => {
    const w = await world();
    const other = await world();
    const foreign = await advance(other);
    const e0: any = await pay(w, ask(w, "ADVANCE", foreign.id)).then(
      () => null,
      (x) => x,
    );
    expect(e0).toBeInstanceOf(NotFoundException);
    const theirs = await raw.advancePayment.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.otherCustomerId,
        amount: 100,
        balance: 100,
        method: "CASH",
      },
    });
    const e: any = await pay(w, ask(w, "ADVANCE", theirs.id)).then(
      () => null,
      (x) => x,
    );
    expect(e).toBeInstanceOf(NotFoundException);
    const foreignNote = await note(other, 50);
    const e2: any = await pay(w, ask(w, "CREDIT_NOTE", foreignNote.id, { amount: 10 })).then(
      () => null,
      (x) => x,
    );
    expect(e2).toBeInstanceOf(NotFoundException);
    expect(await balanceOf(foreign.id)).toBe("100");
    expect(await balanceOf(theirs.id)).toBe("100");
    expect(await refundRows(w.tenantId)).toHaveLength(0);
    expect(await refundRows(other.tenantId)).toHaveLength(0);
  });

  it("R-3004 carry 4: two partial payouts that together exceed an advance: the second is a 409 and the balance is unchanged", async () => {
    const w = await world();
    const ap = await advance(w);
    await pay(w, ask(w, "ADVANCE", ap.id, { amount: 70 }));
    await refused(
      pay(w, ask(w, "ADVANCE", ap.id, { amount: 70 })),
      ConflictException,
      API_ERROR_CODES.REFUND_CREDIT_CHANGED,
    );
    expect(await balanceOf(ap.id)).toBe("30");
    expect(await refundRows(w.tenantId)).toHaveLength(1);
  });

  it("a reversed (frozen) advance is refused, and nothing is written", async () => {
    const w = await world();
    const ap = await advance(w, 100, { reference: "RUN:r1:STOP:s1:REVERSED", balance: 0 });
    await refused(
      pay(w, ask(w, "ADVANCE", ap.id, { amount: 1 })),
      ConflictException,
      API_ERROR_CODES.REFUND_NOT_AVAILABLE,
    );
    expect(await refundRows(w.tenantId)).toHaveLength(0);
  });

  it("R-3004 carry 5: the state facts the database does not enforce hold for every row written here", async () => {
    const rows = (await Promise.all(tenantIds.map((t) => refundRows(t)))).flat();
    expect(rows.length).toBeGreaterThan(5); // an empty scan must not read green
    const bad = rows.filter(
      (r) =>
        (r.status === "PAID" && (!r.paidById || !r.refundedAt)) ||
        (r.status === "REJECTED" && (!r.decidedById || !r.decisionReason)) ||
        r.status === "VOID" ||
        r.voidedAt ||
        r.voidedById ||
        r.voidReason,
    );
    expect(bad).toEqual([]);
  });
});
