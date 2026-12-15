/**
 * W-2009 (W-1963 C3, Q5): the `invoice.raise` site holds the `customer-credit` lock, real Postgres. Under `block`, two raises of
 * two issued plain invoices of one customer that each pass the limit alone must not both land: the second waits on the lock
 * (taken BEFORE the Invoice row lock), then judges what the first committed. Covers both write paths: the edit
 * (`InvoicesService.update`) and the retroactive price change (`applyPriceAdjustment`). Collected only by jest.db.config.js;
 * throwaway `qa-w2009-*` tenants, test data only.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { blockedBackends, waitUntilBlockedBy } from "../common/testing/blocked-wait";
import { PolicyService } from "../policy/policy.service";
import { issuedEditDbHarness } from "./testing/issued-edit-db-harness";

const outcome = async (p: Promise<unknown>) => {
  try {
    return { ok: true as const, value: await p };
  } catch (e: any) {
    if (typeof e?.getStatus !== "function") throw e;
    return { ok: false as const, status: e.getStatus(), body: e.getResponse() };
  }
};

describeDb("W-2009: an issued invoice raise holds the customer-credit lock, real Postgres", () => {
  const h = issuedEditDbHarness("w2009", "invoice-raise-credit.race.db.spec.ts");
  const { seed, run, save, screen } = h;
  let pool: Pool;
  let policies: PolicyService;
  beforeAll(() => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    // the harness builds no policy store: give the service the real one, so the stored mode is read
    policies = new PolicyService(h.ctx.prisma);
    Object.assign(h.ctx.invoicesService, { policies });
  });
  afterAll(async () => {
    await pool?.end();
  });

  const lockKey = (s: { tenantId: string; customerId: string }) => `${s.tenantId}:${s.customerId}`;
  const lock = (s: { tenantId: string; customerId: string }, fn: "lock" | "unlock") =>
    `SELECT pg_advisory_${fn}(hashtext('customer-credit'), hashtext($1))`;

  /** Two issued 20.00 plain invoices of one customer, limit 100.00, mode block: raising each by 60.00 fits alone, not twice. */
  async function twoInvoices(label: string) {
    const a = await seed(label, { lines: [{ qty: 2, unitPrice: 10, subtotal: 20 }] });
    await h.ctx.prisma.customer.update({
      where: { id: a.customerId },
      data: { creditLimit: "100.00" },
    });
    await h.ctx.prisma.policyValue.create({
      data: {
        tenantId: a.tenantId,
        key: "credit.limitMode",
        scopeType: "TENANT",
        value: "block",
        reason: "invoice-raise-credit.race.db.spec",
      },
    });
    policies.invalidate(a.tenantId);
    const inv = await h.ctx.prisma.invoice.create({
      data: {
        tenantId: a.tenantId,
        customerId: a.customerId,
        invoiceNumber: `${a.inv.invoiceNumber}-B`,
        status: "SENT",
        subtotal: 20,
        taxAmount: 0,
        total: 20,
      },
    });
    const row = await h.ctx.prisma.invoiceItem.create({
      data: {
        tenantId: a.tenantId,
        invoiceId: inv.id,
        productId: a.product.id,
        description: "widget b",
        position: 0,
        qty: 2,
        unitPrice: 10,
        subtotal: 20,
      },
    });
    return { a, b: { ...a, inv, rows: [row] } };
  }
  /** Holds the customer's credit lock on its own connection (another write in flight). */
  async function holdLock(s: { tenantId: string; customerId: string }) {
    const holder = await pool.connect();
    await holder.query(lock(s, "lock"), [lockKey(s)]);
    const { rows } = await holder.query("SELECT pg_backend_pid() AS pid");
    return {
      pid: Number(rows[0].pid),
      release: async () => {
        await holder.query(lock(s, "unlock"), [lockKey(s)]).catch(() => undefined);
        holder.release();
      },
    };
  }
  const total = async (id: string) =>
    Number((await h.ctx.prisma.invoice.findUniqueOrThrow({ where: { id } })).total);

  it("block: two concurrent raises of two issued plain invoices, limit 100.00, each raising by 60.00", async () => {
    const { a, b } = await twoInvoices("race");
    // Both judged, neither committed: the commission sync runs inside the edit's tx, after the judge.
    let arrived = 0;
    let open: () => void = () => undefined;
    const both = new Promise<void>((r) => (open = r));
    h.ctx.commission.syncInvoiceCommissionSafe.mockImplementation(async () => {
      arrived += 1;
      if (arrived >= 2) open();
      let stop = false;
      const queued = (async () => {
        while (!stop) {
          if ((await blockedBackends(pool)).length > 0) return;
          await new Promise((r) => setTimeout(r, 25));
        }
      })();
      await Promise.race([both, queued]);
      stop = true;
    });
    try {
      const [x, y] = await Promise.all(
        [a, b].map((s) => outcome(save(s, { items: screen(s, { qty: 8 }) }))),
      );
      const refused = [x, y].filter((r) => !r.ok);
      expect([x, y].filter((r) => r.ok)).toHaveLength(1); // one 200 ...
      expect(refused).toHaveLength(1); // ... and one 409
      expect(refused[0]).toMatchObject({ status: 409, body: { code: "CREDIT_LIMIT_REFUSED" } });
    } finally {
      h.ctx.commission.syncInvoiceCommissionSafe.mockReset().mockResolvedValue(undefined);
    }
    expect((await total(a.inv.id)) + (await total(b.inv.id))).toBe(100); // 80 + 20, never 80 + 80
  }, 60_000);

  it("a raise lock wait past 5 s answers the coded retryable 503 and saves nothing", async () => {
    const { a } = await twoInvoices("busy");
    const holder = await holdLock(a);
    try {
      const r = await outcome(save(a, { items: screen(a, { qty: 8 }) }));
      expect(r).toMatchObject({ ok: false, status: 503, body: { code: "LOCK_UNAVAILABLE" } });
    } finally {
      await holder.release();
    }
    expect(await total(a.inv.id)).toBe(20);
  }, 60_000);

  it("a price change waits on the customer-credit lock before it takes the Invoice row lock", async () => {
    const { a } = await twoInvoices("price");
    const holder = await holdLock(a);
    const dto = {
      scope: "SINGLE",
      items: [{ itemId: a.rows[0].id, newUnitPrice: 40 }], // 2 x 40 = 80: a raise of 60.00
    };
    const first = outcome(
      run(a.tenantId, () => h.ctx.invoicesService.applyPriceAdjustment(a.inv.id, dto)),
    );
    try {
      expect(await waitUntilBlockedBy(pool, holder.pid)).toBe(true);
      const probe = await pool.connect(); // the Invoice row is still free: the credit lock came first
      try {
        await probe.query("BEGIN");
        await probe.query('SELECT id FROM "Invoice" WHERE id = $1 FOR UPDATE NOWAIT', [a.inv.id]);
        await probe.query("ROLLBACK");
      } finally {
        probe.release();
      }
    } finally {
      await holder.release();
    }
    expect((await first).ok).toBe(true);
    expect(await total(a.inv.id)).toBe(80);
  }, 60_000);
});
