/**
 * W-1554 (SA-1552 "found, not fixed"), real Postgres: `reverseRunAdvancesInTx` must not reverse a driver's at-door
 * advance that a concurrent writer has just drawn on.
 *
 * The race at READ COMMITTED: the reversal reads `balance == amount` (100 == 100) with no lock while an advance apply
 * (`customers.service` applyAdvancePaymentToInvoice: a relative `balance - 40`) is in flight on the same row. The apply
 * commits; the reversal's write then lands on the new row and sets `balance: 0`, `:REVERSED`. The guard "an applied
 * advance is never reversed" is bypassed and the $40 application now hangs off a reversed advance (balance 0, not 60).
 *
 * The interleave is driven by the database, not a clock: a holder connection runs the apply's decrement and keeps its
 * transaction open; the reversal starts; `awaitBlockedWrite` waits until Postgres reports the reversal blocked behind
 * the holder; the holder commits. The tenant is a throwaway `qa-1554-<run>` slug approved by `assertTestTenant`, and
 * `afterAll` deletes exactly what it created.
 */
import { randomUUID } from "crypto";
import { BadRequestException } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client, Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { awaitBlockedWrite } from "../common/testing/await-blocked-write";
import { InvoicesService } from "./invoices.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const reverse = InvoicesService.prototype.reverseRunAdvancesInTx;

describeDb(
  "W-1554: a run-advance reversal never lands on an advance drawn on meanwhile (real Postgres)",
  () => {
    let pool: Pool;
    let prisma: PrismaClient;
    let obs: Client;
    let holder: Client;
    let tenantId: string;
    let customerId: string;
    let seq = 0;

    beforeAll(async () => {
      const url = requireLocalDatabaseUrl();
      pool = new Pool({ connectionString: url });
      prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
      obs = new Client({ connectionString: url });
      await obs.connect();
      holder = new Client({ connectionString: url });
      await holder.connect();

      const slug = assertTestTenant(`qa-1554-${RUN}`, "run-advance-reverse-race.db.spec.ts");
      tenantId = (await prisma.tenant.create({ data: { slug, name: `1554 ${slug}` } })).id;
      const user = await prisma.user.create({
        data: {
          email: `c1554-${RUN}@example.invalid`,
          username: `c1554-${RUN}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      customerId = (
        await prisma.customer.create({
          data: { userId: user.id, businessName: "1554 door cash", contactName: "1554", tenantId },
        })
      ).id;
    });

    afterAll(async () => {
      if (tenantId) {
        await prisma.advancePayment.deleteMany({ where: { tenantId } });
        await prisma.customer.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.deleteMany({ where: { id: tenantId } });
      }
      await holder?.end();
      await obs?.end();
      await prisma?.$disconnect();
      await pool?.end();
    });

    /** A $100.00 door-cash advance on a fresh run stop; returns its id and the stop's run/stop ids. */
    async function doorAdvance(balance = 100) {
      seq += 1;
      const runId = `run-${RUN}-${seq}`;
      const stopId = `stop-${RUN}-${seq}`;
      const advance = await prisma.advancePayment.create({
        data: {
          tenantId,
          customerId,
          amount: 100,
          balance,
          method: "CASH",
          reference: `RUN:${runId}:STOP:${stopId}`,
          notes: "Driver at-door over-collection",
        },
      });
      return { id: advance.id, runId, stopId };
    }

    const reverseInTx = (runId: string, stopId: string) =>
      prisma.$transaction(
        (tx) =>
          reverse.call(undefined as unknown as InvoicesService, tx, {
            runId,
            stopId,
            reason: "door payments voided",
          }),
        { timeout: 60_000 },
      );

    const row = (id: string) =>
      obs
        .query(`SELECT balance::text AS balance, reference FROM "AdvancePayment" WHERE id = $1`, [
          id,
        ])
        .then((r) => r.rows[0] as { balance: string; reference: string });

    it("REG-W1554 an apply that commits while the reversal waits: the reversal is refused and the balance stays 60.00", async () => {
      const a = await doorAdvance();
      await holder.query("BEGIN");
      // The apply's write (customers.service applyAdvancePaymentToInvoice): a relative decrement, uncommitted.
      await holder.query(`UPDATE "AdvancePayment" SET balance = balance - 40 WHERE id = $1`, [
        a.id,
      ]);

      const reversal = reverseInTx(a.runId, a.stopId);
      const settled = reversal.then(
        (n) => ({ ok: true as const, n }),
        (e) => ({ ok: false as const, e }),
      );
      await awaitBlockedWrite(obs, reversal);
      await holder.query("COMMIT");
      const outcome = await settled;

      // The wrong value first: before the fix the reversal overwrites the applied balance with 0.
      expect((await row(a.id)).balance).toBe("60.00");
      expect((await row(a.id)).reference).toBe(`RUN:${a.runId}:STOP:${a.stopId}`);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.e).toBeInstanceOf(BadRequestException);
        expect(String((outcome.e as Error).message)).toMatch(/advance.*applied/i);
      }
    });

    it("REG-W1554-L1 a note committed while the reversal waits is kept: the REVERSED line is appended, not overwritten", async () => {
      const a = await doorAdvance();
      await holder.query("BEGIN");
      // A notes-only edit: balance and reference untouched, so the reversal still goes through.
      await holder.query(
        `UPDATE "AdvancePayment" SET notes = notes || E'\\nstaff note 1554' WHERE id = $1`,
        [a.id],
      );

      const reversal = reverseInTx(a.runId, a.stopId);
      const settled = reversal.then(
        (n) => ({ ok: true as const, n }),
        (e) => ({ ok: false as const, e }),
      );
      await awaitBlockedWrite(obs, reversal);
      await holder.query("COMMIT");
      expect(await settled).toEqual({ ok: true, n: 1 });

      const notes = (await obs.query(`SELECT notes FROM "AdvancePayment" WHERE id = $1`, [a.id]))
        .rows[0].notes as string;
      // The wrong value first: before the fix the note was rebuilt from the stale read, losing this line.
      expect(notes).toContain("staff note 1554");
      expect(notes.split("\n")).toEqual([
        "Driver at-door over-collection",
        "staff note 1554",
        expect.stringMatching(/^REVERSED .*: door payments voided$/),
      ]);
    });

    it("an untouched advance is still reversed: balance 0.00, reference :REVERSED, one row", async () => {
      const a = await doorAdvance();
      await expect(reverseInTx(a.runId, a.stopId)).resolves.toBe(1);
      expect(await row(a.id)).toEqual({
        balance: "0.00",
        reference: `RUN:${a.runId}:STOP:${a.stopId}:REVERSED`,
      });
    });

    it("an advance applied before the reversal is still refused and left as it was", async () => {
      const a = await doorAdvance(70);
      await expect(reverseInTx(a.runId, a.stopId)).rejects.toThrow(/advance.*applied/i);
      expect(await row(a.id)).toEqual({
        balance: "70.00",
        reference: `RUN:${a.runId}:STOP:${a.stopId}`,
      });
    });
  },
);
