/**
 * W-1888 — real-Postgres race pins for the commission statement writers (architect panel 2026-12-09, red on
 * master 96a6507605). Runs only under the DB lane (jest.db.config.js), serially, on throwaway `qa-w1888-*` tenants
 * approved by `assertTestTenant`, deleted in afterAll.
 *
 * Deterministic interleave: a side `pg` session holds `LOCK TABLE "Expense" IN SHARE MODE`, so every recordPayout
 * stops at its expense insert. Without a statement lock BOTH calls have already read the statement and its payouts
 * when they stop there (two blocked sessions). With the lock, the second call stops on the statement row instead,
 * before it reads anything (still two blocked sessions). The side session then commits and both calls finish.
 */

import { randomUUID } from "crypto";
import { Client } from "pg";
import { IdempotencyService } from "../common/idempotency.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CommissionStatementsService } from "./commission-statements.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "W-1888 commission statement writers serialise on the statement row (real Postgres)",
  () => {
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let svc: CommissionStatementsService;
    let side: Client;
    const tenantIds: string[] = [];
    let seq = 0;

    beforeAll(async () => {
      const url = requireLocalDatabaseUrl();
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      svc = new CommissionStatementsService(prisma);
      side = new Client({ connectionString: url });
      await side.connect();
    });

    afterAll(async () => {
      const swallow = () => undefined;
      for (const tenantId of tenantIds) {
        const where = { tenantId };
        await prisma.commissionPayout.deleteMany({ where }).catch(swallow);
        await prisma.expense.deleteMany({ where }).catch(swallow);
        await prisma.expenseCategory.deleteMany({ where }).catch(swallow);
        await prisma.commissionStatement.deleteMany({ where }).catch(swallow);
        await prisma.salesAgent.deleteMany({ where }).catch(swallow);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
      await side?.end().catch(swallow);
      await prisma?.$disconnect();
    });

    const inTenant = <T>(tenantId: string, fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);

    // Warm the pool and the code path with two parallel un-raced payouts, so no raced transaction spends its 5 s
    // interactive-tx budget on a cold connection (that surfaced as P2028 "expired transaction", not as the race).
    beforeAll(async () => {
      const a = await fixture("APPROVED", 100);
      const b = await fixture("APPROVED", 100);
      await Promise.all([
        inTenant(a.tenantId, () =>
          svc.recordPayout(a.statementId, { amount: 10, method: "CASH" } as any),
        ),
        inTenant(b.tenantId, () =>
          svc.recordPayout(b.statementId, { amount: 10, method: "CASH" } as any),
        ),
      ]);
    });

    async function addStatement(
      tenantId: string,
      agentId: string,
      status: "APPROVED" | "PENDING" | "VOID",
      total: number,
    ) {
      seq += 1;
      const statement = await prisma.commissionStatement.create({
        data: {
          statementNumber: `CST-2026-${String(seq).padStart(4, "0")}`,
          agentId,
          status,
          totalAmount: total,
          approvedAt: status === "APPROVED" ? new Date() : null,
          tenantId,
        },
      });
      return statement.id;
    }

    async function fixture(
      status: "APPROVED" | "PENDING" | "VOID",
      total: number,
      withCategory = true,
    ) {
      seq += 1;
      const slug = assertTestTenant(`qa-w1888-${RUN}-${seq}`);
      const tenant = await prisma.tenant.create({ data: { slug, name: `W-1888 ${slug}` } });
      tenantIds.push(tenant.id);
      const agent = await prisma.salesAgent.create({
        data: { name: "acme agent", tenantId: tenant.id },
      });
      // Pre-created so the first-payout ExpenseCategory create race (a separate defect) cannot muddy the other pins.
      if (withCategory) {
        await prisma.expenseCategory.create({
          data: {
            name: "Commissions and Fees",
            code: "COMMISSIONS_AND_FEES",
            isCustom: false,
            tenantId: tenant.id,
          },
        });
      }
      const statementId = await addStatement(tenant.id, agent.id, status, total);
      return { tenantId: tenant.id, agentId: agent.id, statementId };
    }

    async function waitForWaiters(n: number) {
      for (let tries = 0; tries < 200; tries += 1) {
        const { rows } = await side.query(
          `SELECT pg_stat_clear_snapshot(), (SELECT count(*)::int FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()) AS waiting`,
        );
        if (rows[0].waiting >= n) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`fewer than ${n} sessions reached a lock: this race row proved nothing`);
    }

    async function racePayouts(tenantId: string, statementId: string, a: number, b: number) {
      await side.query("BEGIN");
      await side.query(`LOCK TABLE "Expense" IN SHARE MODE`);
      const pay = (amount: number) =>
        inTenant(tenantId, () => svc.recordPayout(statementId, { amount, method: "CASH" } as any));
      const p1 = pay(a);
      const p2 = pay(b);
      try {
        await waitForWaiters(2);
      } finally {
        await side.query("COMMIT");
      }
      const settled = await Promise.allSettled([p1, p2]);
      const payouts = await prisma.commissionPayout.findMany({ where: { statementId } });
      const expenses = await prisma.expense.findMany({ where: { tenantId } });
      const st = await prisma.commissionStatement.findUnique({ where: { id: statementId } });
      return {
        fulfilled: settled.filter((s) => s.status === "fulfilled").length,
        rejected: settled
          .filter((s) => s.status === "rejected")
          .map((s: any) => String(s.reason?.message)),
        payoutSum: payouts.reduce((s, p) => s + Number(p.amount), 0),
        payoutRows: payouts.length,
        expenseSum: expenses.reduce((s, e) => s + Number(e.amount), 0),
        paidAmount: Number(st!.paidAmount),
        status: st!.status,
      };
    }

    it("two concurrent full payouts of 1200 on a 1200 APPROVED statement: one commits, the other is refused", async () => {
      const { tenantId, statementId } = await fixture("APPROVED", 1200);
      const r = await racePayouts(tenantId, statementId, 1200, 1200);
      expect({
        rows: r.payoutRows,
        payoutSum: r.payoutSum,
        expenseSum: r.expenseSum,
        fulfilled: r.fulfilled,
      }).toEqual({
        rows: 1,
        payoutSum: 1200,
        expenseSum: 1200,
        fulfilled: 1,
      });
      expect(r.paidAmount).toBe(1200);
      expect(r.status).toBe("PAID");
      expect(r.rejected[0]).toMatch(/APPROVED|exceeds the remaining balance/);
    });

    it("two concurrent 700 payouts on 1200: the second is capped at the remaining 500", async () => {
      const { tenantId, statementId } = await fixture("APPROVED", 1200);
      const r = await racePayouts(tenantId, statementId, 700, 700);
      expect({
        rows: r.payoutRows,
        payoutSum: r.payoutSum,
        expenseSum: r.expenseSum,
        paid: r.paidAmount,
      }).toEqual({
        rows: 1,
        payoutSum: 700,
        expenseSum: 700,
        paid: 700,
      });
      expect(r.rejected).toEqual([expect.stringMatching(/remaining balance of 500\.00/)]);
    });

    it("two concurrent legal 500 payouts on 1200 both commit and paidAmount is their sum (no lost update)", async () => {
      const { tenantId, statementId } = await fixture("APPROVED", 1200);
      const r = await racePayouts(tenantId, statementId, 500, 500);
      expect({
        fulfilled: r.fulfilled,
        payoutSum: r.payoutSum,
        paid: r.paidAmount,
        status: r.status,
      }).toEqual({
        fulfilled: 2,
        payoutSum: 1000,
        paid: 1000,
        status: "APPROVED",
      });
    });

    it("W-3715: one key pressed twice at once pays once, and both presses answer the same payout", async () => {
      const { tenantId, statementId } = await fixture("APPROVED", 1200);
      const keyed = new CommissionStatementsService(prisma, new IdempotencyService());
      const dto = { amount: 500, method: "CASH" } as any;
      const pay = (key: string) =>
        inTenant(tenantId, () => keyed.recordPayoutOnce(statementId, dto, key));
      const key = randomUUID();
      await side.query("BEGIN");
      await side.query(`LOCK TABLE "Expense" IN SHARE MODE`);
      const presses = [pay(key), pay(key)];
      try {
        await waitForWaiters(2);
      } finally {
        await side.query("COMMIT");
      }
      const answers = await Promise.all(presses);
      expect(answers[0].id).toBe(answers[1].id);
      expect(answers.filter((p) => p.replayed)).toHaveLength(1);
      expect(await prisma.commissionPayout.count({ where: { statementId } })).toBe(1);
      expect(await prisma.expense.count({ where: { tenantId } })).toBe(1);

      expect((await pay(randomUUID())).replayed).toBeUndefined(); // the same amount again, on purpose
      expect(await prisma.commissionPayout.count({ where: { statementId } })).toBe(2);
    });

    it("a void that starts while an approve of the same statement is uncommitted gets 409 once the approve commits", async () => {
      const { tenantId, statementId } = await fixture("PENDING", 1200);
      await side.query("BEGIN");
      await side.query(
        `UPDATE "CommissionStatement" SET status = 'APPROVED', "approvedAt" = now() WHERE id = $1`,
        [statementId],
      );
      const v = inTenant(tenantId, () => svc.voidStatement(statementId));
      try {
        await waitForWaiters(1);
      } finally {
        await side.query("COMMIT");
      }
      const [res] = await Promise.allSettled([v]);
      const st = await prisma.commissionStatement.findUnique({ where: { id: statementId } });
      expect({ voidRejected: res.status === "rejected", status: st!.status }).toEqual({
        voidRejected: true,
        status: "APPROVED",
      });
    });

    // Test 10: a pin, already green on master (the Serializable approve conflicts); records the 503 path.
    it("an approve that starts while a void of the same statement is uncommitted is refused and the statement stays VOID", async () => {
      const { tenantId, statementId } = await fixture("PENDING", 1200);
      await side.query("BEGIN");
      await side.query(`UPDATE "CommissionStatement" SET status = 'VOID' WHERE id = $1`, [
        statementId,
      ]);
      const a = inTenant(tenantId, () => svc.approve(statementId));
      try {
        await waitForWaiters(1);
      } finally {
        await side.query("COMMIT");
      }
      const [res] = await Promise.allSettled([a]);
      const st = await prisma.commissionStatement.findUnique({ where: { id: statementId } });
      expect({ approveRejected: res.status === "rejected", status: st!.status }).toEqual({
        approveRejected: true,
        status: "VOID",
      });
    });

    // Test 11 (rider): first payouts on two statements of one tenant that has no commission category yet.
    it("two first payouts on two statements of a tenant with no commission category both commit", async () => {
      const f = await fixture("APPROVED", 100, false);
      const second = await addStatement(f.tenantId, f.agentId, "APPROVED", 100);
      await side.query("BEGIN");
      await side.query(`LOCK TABLE "ExpenseCategory" IN SHARE MODE`);
      const pay = (id: string) =>
        inTenant(f.tenantId, () => svc.recordPayout(id, { amount: 100, method: "CASH" } as any));
      const p1 = pay(f.statementId);
      const p2 = pay(second);
      try {
        await waitForWaiters(2);
      } finally {
        await side.query("COMMIT");
      }
      const settled = await Promise.allSettled([p1, p2]);
      const categories = await prisma.expenseCategory.findMany({ where: { tenantId: f.tenantId } });
      const payouts = await prisma.commissionPayout.findMany({
        where: { statementId: { in: [f.statementId, second] } },
      });
      const expenses = await prisma.expense.findMany({ where: { tenantId: f.tenantId } });
      expect({
        fulfilled: settled.filter((x) => x.status === "fulfilled").length,
        categories: categories.length,
        payouts: payouts.length,
        expenses: expenses.length,
      }).toEqual({ fulfilled: 2, categories: 1, payouts: 2, expenses: 2 });
    });

    // W-1894: ExpenseCategory is unique on name AND code; a business's own category with the system name
    // under another code must be reused, not refused with 409 "Commission expense category is unavailable."
    it("a business with its own 'Commissions and Fees' (code CUSTOM_CF) can record a payout", async () => {
      const f = await fixture("APPROVED", 100, false);
      const own = await prisma.expenseCategory.create({
        data: {
          name: "Commissions and Fees",
          code: "CUSTOM_CF",
          isCustom: true,
          tenantId: f.tenantId,
        },
      });
      await inTenant(f.tenantId, () =>
        svc.recordPayout(f.statementId, { amount: 100, method: "CASH" } as any),
      );
      const categories = await prisma.expenseCategory.findMany({ where: { tenantId: f.tenantId } });
      const expenses = await prisma.expense.findMany({ where: { tenantId: f.tenantId } });
      expect({
        categories: categories.map((c) => c.id),
        expenseCategoryIds: expenses.map((e) => e.categoryId),
      }).toEqual({ categories: [own.id], expenseCategoryIds: [own.id] });
    });
  },
);
