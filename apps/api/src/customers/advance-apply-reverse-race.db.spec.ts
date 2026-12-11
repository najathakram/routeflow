/**
 * W-1556 (SA-1552 "found, not fixed", the mirror of W-1554), real Postgres: an advance apply must not draw on an
 * advance that a run reversal has just zeroed.
 *
 * The race at READ COMMITTED: the apply (`customers.service` applyAdvancePaymentToInvoiceLocked) reads the advance with
 * no row lock (balance 100), books the InvoicePayment, then decrements. A run reversal (`reverseRunAdvancesInTx`:
 * `balance: 0`, `:REVERSED`) commits in between. Before W-1556 the decrement was relative and unconditional, so it
 * landed on the reversed row: balance -40.00 and a $40 application hanging off a reversed advance.
 *
 * The interleave is driven by the database, not a clock: a holder connection runs the reversal's write and keeps its
 * transaction open; the apply starts; `awaitBlockedWrite` waits until Postgres reports the apply blocked behind the
 * holder; the holder commits. The tenant is a throwaway `qa-1556-<run>` slug approved by `assertTestTenant`, and
 * `afterAll` deletes exactly what it created.
 */
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client, Pool } from "pg";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { awaitBlockedWrite } from "../common/testing/await-blocked-write";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CustomersService } from "./customers.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const ZONE = "America/New_York";

describeDb(
  "W-1556: an advance apply never draws on an advance reversed meanwhile (real Postgres)",
  () => {
    let pool: Pool;
    let prisma: PrismaClient;
    /** The real tenant transaction (stamps tenantId on new rows, sets the RLS session value), as the service runs it. */
    let svcPrisma: PrismaService;
    let tenantCtx: TenantContextService;
    let obs: Client;
    let holder: Client;
    let tenantId: string;
    let customerId: string;
    let seq = 0;
    /** The private apply, bound to a minimal service: the real tx body, a plain Prisma transaction, no commission. */
    let apply: (advanceId: string, dto: { invoiceId: string; amount?: number }) => Promise<any>;

    beforeAll(async () => {
      const url = requireLocalDatabaseUrl();
      pool = new Pool({ connectionString: url });
      prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
      obs = new Client({ connectionString: url });
      await obs.connect();
      holder = new Client({ connectionString: url });
      await holder.connect();

      const slug = assertTestTenant(`qa-1556-${RUN}`, "advance-apply-reverse-race.db.spec.ts");
      tenantId = (await prisma.tenant.create({ data: { slug, name: `1556 ${slug}` } })).id;
      const user = await prisma.user.create({
        data: {
          email: `c1556-${RUN}@example.invalid`,
          username: `c1556-${RUN}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      customerId = (
        await prisma.customer.create({
          data: { userId: user.id, businessName: "1556 wallet", contactName: "1556", tenantId },
        })
      ).id;

      tenantCtx = new TenantContextService();
      svcPrisma = new PrismaService(tenantCtx);
      await svcPrisma.$connect();
      const self = {
        prisma: svcPrisma,
        commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
      };
      const locked = (CustomersService.prototype as any).applyAdvancePaymentToInvoiceLocked;
      apply = (advanceId, dto) =>
        tenantCtx.run(tenantId, () => locked.call(self, advanceId, dto, ZONE, TEST_RECORDER));
    });

    // A test that fails before its COMMIT must not leave the holder's row lock behind (it would hang afterAll).
    afterEach(async () => {
      await holder?.query("ROLLBACK").catch(() => undefined);
    });

    afterAll(async () => {
      if (tenantId) {
        await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
        await prisma.invoice.deleteMany({ where: { tenantId } });
        await prisma.advancePayment.deleteMany({ where: { tenantId } });
        await prisma.customer.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.deleteMany({ where: { id: tenantId } });
      }
      await holder?.end();
      await obs?.end();
      await svcPrisma?.$disconnect();
      await prisma?.$disconnect();
      await pool?.end();
    });

    /** A $100.00 door-cash advance on a fresh run stop, and a SENT $40.00 invoice of the same customer. */
    async function fixture() {
      seq += 1;
      const reference = `RUN:run-${RUN}-${seq}:STOP:stop-${RUN}-${seq}`;
      const advance = await prisma.advancePayment.create({
        data: { tenantId, customerId, amount: 100, balance: 100, method: "CASH", reference },
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          invoiceNumber: `INV-1556-${RUN}-${seq}`,
          status: "SENT",
          issueDate: new Date(),
          subtotal: 40,
          total: 40,
        } as any,
      });
      return { advanceId: advance.id, invoiceId: invoice.id, reference };
    }

    const row = (id: string) =>
      obs
        .query(`SELECT balance::text AS balance, reference FROM "AdvancePayment" WHERE id = $1`, [
          id,
        ])
        .then((r) => r.rows[0] as { balance: string; reference: string });
    const applications = (invoiceId: string) =>
      obs
        .query(`SELECT count(*)::int AS n FROM "InvoicePayment" WHERE "invoiceId" = $1`, [
          invoiceId,
        ])
        .then((r) => r.rows[0].n as number);

    it("REG-W1556 a reversal that commits while the apply waits: the apply is refused (409) and the balance stays 0.00", async () => {
      const f = await fixture();
      await holder.query("BEGIN");
      // The reversal's write (invoices.service reverseRunAdvancesInTx), uncommitted.
      await holder.query(
        `UPDATE "AdvancePayment" SET balance = 0, reference = reference || ':REVERSED' WHERE id = $1`,
        [f.advanceId],
      );

      const applying = apply(f.advanceId, { invoiceId: f.invoiceId, amount: 40 });
      const settled = applying.then(
        (v) => ({ ok: true as const, v }),
        (e) => ({ ok: false as const, e }),
      );
      await awaitBlockedWrite(obs, applying);
      await holder.query("COMMIT");
      const outcome = await settled;

      // The wrong value first: before the fix the relative decrement lands on the reversed row (-40.00).
      expect(await row(f.advanceId)).toEqual({
        balance: "0.00",
        reference: `${f.reference}:REVERSED`,
      });
      // The refusal rolls the whole apply back: no application hangs off the reversed advance.
      expect(await applications(f.invoiceId)).toBe(0);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.e).toBeInstanceOf(ConflictException);
        expect((outcome.e as ConflictException).getResponse()).toMatchObject({
          code: API_ERROR_CODES.ADVANCE_BALANCE_CHANGED,
        });
      }
    });

    it("an apply that another apply drew down meanwhile never takes the balance below zero", async () => {
      const f = await fixture();
      await holder.query("BEGIN");
      // A concurrent draw of 80 (the advance now holds 20), uncommitted.
      await holder.query(`UPDATE "AdvancePayment" SET balance = balance - 80 WHERE id = $1`, [
        f.advanceId,
      ]);

      const applying = apply(f.advanceId, { invoiceId: f.invoiceId, amount: 40 });
      const settled = applying.then(
        (v) => ({ ok: true as const, v }),
        (e) => ({ ok: false as const, e }),
      );
      await awaitBlockedWrite(obs, applying);
      await holder.query("COMMIT");
      const outcome = await settled;

      expect((await row(f.advanceId)).balance).toBe("20.00");
      expect(await applications(f.invoiceId)).toBe(0);
      expect(outcome.ok).toBe(false);
    });

    it("an untouched advance still applies: 40.00 drawn, 60.00 left, one application", async () => {
      const f = await fixture();
      const res = await apply(f.advanceId, { invoiceId: f.invoiceId, amount: 40 });
      expect(res.appliedAmount).toBe(40);
      expect(await row(f.advanceId)).toEqual({ balance: "60.00", reference: f.reference });
      expect(await applications(f.invoiceId)).toBe(1);
    });
  },
);
