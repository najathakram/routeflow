/**
 * SA-1552 PR1 (section 8, test 9), real Postgres, two real connections and no sleeps: a $100.00 advance with $40.00
 * applied (balance 60.00); two payouts with different keys ask $60.00 at once. One is PAID, the other is a 409, and the
 * balance is 0.00, never -60.00. The interleave is driven by the database: a holder connection keeps the source row
 * locked, both writers start, `waitUntilBlocked` sees both waiting (one on the row, one on the customer's lock), then the
 * holder commits. The same shape proves a refund racing a credit apply on an advance and on a credit note.
 */
import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client, Pool } from "pg";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { waitUntilBlocked } from "../common/testing/blocked-wait";
import { debitAdvanceBalanceInTx } from "../customers/advance-balance-write";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { counterCloseKeyOf } from "../returns/counter-close-lock";
import { decideRefund, recordRefund, type RecordRefundInput } from "./refund-writer";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "SA-1552 PR1: a refund racing another spender of the same credit (real Postgres)",
  () => {
    let pool: Pool;
    let raw: PrismaClient;
    let svc: PrismaService;
    let ctx: TenantContextService;
    let obs: Client;
    let holder: Client;
    let tenantId: string;
    let customerId: string;
    let seq = 0;

    beforeAll(async () => {
      const url = requireLocalDatabaseUrl();
      pool = new Pool({ connectionString: url });
      raw = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
      obs = new Client({ connectionString: url });
      holder = new Client({ connectionString: url });
      await Promise.all([obs.connect(), holder.connect()]);
      const slug = assertTestTenant(`qa-1546r-${RUN}`, "refund-writer-race.db.spec.ts");
      tenantId = (await raw.tenant.create({ data: { slug, name: `1546r ${slug}` } })).id;
      const user = await raw.user.create({
        data: {
          email: `c-${slug}@example.invalid`,
          username: `c-${slug}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      customerId = (
        await raw.customer.create({
          data: { userId: user.id, businessName: "acme race", contactName: "race", tenantId },
        })
      ).id;
      ctx = new TenantContextService();
      svc = new PrismaService(ctx);
      await svc.$connect();
    }, 120_000);

    afterEach(async () => {
      await holder?.query("ROLLBACK").catch(() => undefined);
    });

    afterAll(async () => {
      if (tenantId) {
        const w = { where: { tenantId } };
        await raw.$executeRaw`DELETE FROM "CustomerRefund" WHERE "tenantId" = ${tenantId}`;
        await raw.auditLog.deleteMany(w);
        await raw.advancePayment.deleteMany(w);
        await raw.creditNote.deleteMany(w);
        await raw.customer.deleteMany(w);
        await raw.user.deleteMany(w);
        await raw.tenant.deleteMany({ where: { id: tenantId } });
      }
      await holder?.end();
      await obs?.end();
      await svc?.$disconnect();
      await raw?.$disconnect();
      await pool?.end();
    }, 120_000);

    const ask = (
      kind: "ADVANCE" | "CREDIT_NOTE",
      sourceId: string,
      amount: number,
    ): RecordRefundInput => ({
      tenantId,
      customerId,
      sourceKind: kind,
      sourceId,
      amount,
      tender: "CHECK",
      reference: "1042",
      reason: "Customer left the trade",
      registerKey: null,
      idempotencyKey: randomUUID(),
      requestedById: "user-admin",
      threshold: 0,
      selfApprove: true,
    });
    const go = (input: RecordRefundInput) => ctx.run(tenantId, () => recordRefund(svc, input));
    const settle = (p: Promise<unknown>) =>
      p.then(
        (v) => ({ ok: v }),
        (e) => ({ err: e }),
      );
    const advance = (balance: number) =>
      raw.advancePayment.create({
        data: { tenantId, customerId, amount: 100, balance, method: "CASH" },
      });
    const bal = async (id: string) =>
      String((await raw.advancePayment.findUniqueOrThrow({ where: { id } })).balance);
    /** waitUntilBlocked returns short on a timeout, so the count is asserted: a writer that takes no lock fails here. */
    const inFlight = async (atLeast: number) =>
      expect(
        (await waitUntilBlocked(obs, { atLeast, timeoutMs: 20_000 })).length,
      ).toBeGreaterThanOrEqual(atLeast);
    const noRefund = (a: any) => {
      expect(a.err).toBeInstanceOf(ConflictException);
      expect(a.err.getResponse()).toMatchObject({ code: API_ERROR_CODES.REFUND_CREDIT_CHANGED });
    };

    it("test 9: two different keys ask $60.00 of a $60.00 balance at once: one PAID, one 409, balance 0.00", async () => {
      seq += 1;
      const ap = await advance(60);
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM "AdvancePayment" WHERE id = $1 FOR UPDATE`, [ap.id]);
      const a = settle(go(ask("ADVANCE", ap.id, 60)));
      const b = settle(go(ask("ADVANCE", ap.id, 60)));
      // one waits on the row, the other on the customer's lock behind it: both are genuinely in flight
      await inFlight(2);
      await holder.query("COMMIT");
      const results = await Promise.all([a, b]);
      expect(results.filter((r: any) => "ok" in r)).toHaveLength(1);
      noRefund(results.find((r: any) => "err" in r));
      expect(await bal(ap.id)).toBe("0");
      const paid = await raw.$queryRaw<
        any[]
      >`SELECT status FROM "CustomerRefund" WHERE "advancePaymentId" = ${ap.id}`;
      expect(paid.map((r) => r.status)).toEqual(["PAID"]);
    }, 60_000);

    it("a credit apply that commits first: the refund re-checks under the row lock and is a 409, balance 30.00", async () => {
      const ap = await advance(100);
      await holder.query("BEGIN");
      await holder.query(`UPDATE "AdvancePayment" SET balance = balance - 70 WHERE id = $1`, [
        ap.id,
      ]);
      const r = settle(go(ask("ADVANCE", ap.id, 60)));
      await inFlight(1);
      await holder.query("COMMIT");
      noRefund(await r);
      expect(await bal(ap.id)).toBe("30");
      expect(
        await raw.$queryRaw<
          any[]
        >`SELECT id FROM "CustomerRefund" WHERE "advancePaymentId" = ${ap.id}`,
      ).toHaveLength(0);
    }, 60_000);

    it("a till being closed holds back a payout from that drawer, and then its approval, until the close commits", async () => {
      const ap = await advance(100);
      const closing = async () => {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT pg_advisory_xact_lock(hashtext('counter-close'), hashtext($1))",
          [counterCloseKeyOf(tenantId, "till-1")],
        );
      };
      await closing();
      const till = { ...ask("ADVANCE", ap.id, 30), registerKey: "till-1" };
      const paid = go(till);
      await inFlight(1);
      expect(await bal(ap.id)).toBe("100");
      await holder.query("COMMIT");
      expect(await paid).toMatchObject({ status: "PAID" });
      const { id: refundId } = await go({
        ...till,
        idempotencyKey: randomUUID(),
        selfApprove: false,
      });

      await closing();
      const approved = ctx.run(tenantId, () =>
        decideRefund(svc, {
          tenantId,
          refundId,
          decision: "APPROVE",
          decidedById: "user-boss",
          reason: "ok",
        }),
      );
      await inFlight(1);
      expect(await bal(ap.id)).toBe("70");
      await holder.query("COMMIT");
      expect(await approved).toMatchObject({ status: "PAID" });
      expect(await bal(ap.id)).toBe("40");
    }, 60_000);

    it("a refund that commits first: the credit apply's conditional debit matches nothing (ADVANCE_BALANCE_CHANGED)", async () => {
      const ap = await advance(100);
      await go(ask("ADVANCE", ap.id, 70));
      const e: any = await ctx
        .run(tenantId, () =>
          svc.tenantTransaction((tx) => debitAdvanceBalanceInTx(tx, ap.id, 40, { refs: [] })),
        )
        .then(
          () => null,
          (x) => x,
        );
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.ADVANCE_BALANCE_CHANGED });
      expect(await bal(ap.id)).toBe("30");
    }, 60_000);

    it("a credit-note spend that commits first: the refund waits on the note lock, re-checks and is a 409", async () => {
      const cn = await raw.creditNote.create({
        data: { tenantId, customerId, creditNoteNumber: `CN-1546r-${RUN}`, amount: 50 } as any,
      });
      await holder.query("BEGIN");
      await holder.query(`UPDATE "CreditNote" SET "amountUsed" = 40 WHERE id = $1`, [cn.id]);
      const r = settle(go(ask("CREDIT_NOTE", cn.id, 20)));
      await inFlight(1);
      await holder.query("COMMIT");
      noRefund(await r);
      const row = await raw.creditNote.findUniqueOrThrow({ where: { id: cn.id } });
      expect([String(row.amountUsed), row.status]).toEqual(["40", "ISSUED"]);
    }, 60_000);

    it("the same Idempotency-Key sent twice at once on two connections gives one payout", async () => {
      const ap = await advance(100);
      const input = ask("ADVANCE", ap.id, 40);
      const [a, b] = await Promise.all([settle(go(input)), settle(go({ ...input }))]);
      const [x, y] = [a, b].map((r: any) => r.ok);
      expect(x && y).toBeTruthy();
      expect(x.id).toBe(y.id);
      expect([x.replayed, y.replayed].sort()).toEqual([false, true]);
      expect(await bal(ap.id)).toBe("60");
      const rows = await raw.$queryRaw<
        any[]
      >`SELECT status FROM "CustomerRefund" WHERE "advancePaymentId" = ${ap.id}`;
      expect(rows).toEqual([{ status: "PAID" }]);
    }, 60_000);

    it("a credit note payout racing a credit apply never takes amountUsed above amount", async () => {
      const cn = await raw.creditNote.create({
        data: { tenantId, customerId, creditNoteNumber: `CN-1546r-${RUN}-b`, amount: 50 } as any,
      });
      await holder.query("BEGIN");
      await holder.query(`UPDATE "CreditNote" SET "amountUsed" = 30 WHERE id = $1`, [cn.id]); // the apply, uncommitted
      const r = settle(go(ask("CREDIT_NOTE", cn.id, 30)));
      await inFlight(1);
      await holder.query("COMMIT");
      noRefund(await r);
      const row = await raw.creditNote.findUniqueOrThrow({ where: { id: cn.id } });
      expect([String(row.amountUsed), row.status]).toEqual(["30", "ISSUED"]);
      const over = await raw.$queryRaw<
        any[]
      >`SELECT id FROM "CreditNote" WHERE "tenantId" = ${tenantId} AND "amountUsed" > amount`;
      expect(over).toEqual([]);
    }, 60_000);
  },
);
