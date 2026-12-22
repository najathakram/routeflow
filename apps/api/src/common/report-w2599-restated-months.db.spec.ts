/**
 * DB-lane spec for scripts/report-w2599-restated-months.mjs (W-2599). Each case seeds its OWN test tenants and runs the
 * exported SQL with the "test" class narrowed to exactly them (the class pattern is the query's $2), so every total is
 * exact on a shared lane database. One case runs the real script as a child process.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client, Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.join(API_DIR, "scripts/report-w2599-restated-months.mjs");

type Name = "money_received" | "returned_cost";
type Row = Record<string, unknown> & { tenant_class: string };

describeDb("report-w2599-restated-months (db)", () => {
  const url = requireLocalDatabaseUrl();
  const prisma = new PrismaClient({ adapter: new PrismaPg(new Pool({ connectionString: url })) });
  const db = prisma as any;
  const run = randomUUID().slice(0, 8);
  const sql = {} as Record<Name, string>;
  const tenantIds: string[] = [];
  const pg = new Client({ connectionString: url });
  let seq = 0;

  const script = () => {
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: url };
    for (const k of Object.keys(env)) {
      if (k.startsWith("RAILWAY_") || k.startsWith("POSTGRES_")) delete env[k];
    }
    return spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env });
  };

  beforeAll(async () => {
    await pg.connect();
    // jest cannot import() the .mjs without --experimental-vm-modules: ask node for the SQL it exports
    const res = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});
         console.log(JSON.stringify({ money_received: m.MONEY_RECEIVED_SQL, returned_cost: m.RETURNED_COST_SQL }));`,
      ],
      { encoding: "utf8" },
    );
    expect(res.stderr).toBe("");
    Object.assign(sql, JSON.parse(res.stdout));
  });

  afterAll(async () => {
    const where = { tenantId: { in: tenantIds } };
    for (const model of [
      "returnItem",
      "return",
      "stockMovement",
      "invoicePayment",
      "advancePayment",
      "creditNote",
      "invoiceItem",
      "invoice",
      "order",
      "product",
      "customer",
      "user",
      "tenantConfig",
    ]) {
      await db[model].deleteMany({ where });
    }
    await db.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.$disconnect();
    await pg.end();
  });

  /** One business with a customer and an order; `add` stamps the tenant id on every row. */
  async function business(name: string, i: number, zone?: string) {
    const slug = assertTestTenant(
      `qa-w2599-${run}-${name}-${i}`,
      "report-w2599-restated-months.db.spec.ts",
    );
    const tenantId: string = (await db.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(tenantId);
    const add = (model: string, data: Record<string, unknown>) =>
      db[model].create({ data: { tenantId, ...data } });
    if (zone) await add("tenantConfig", { timezone: zone });
    const user = await add("user", {
      email: `${slug}@example.invalid`,
      username: slug,
      role: "CUSTOMER",
    });
    const customerId: string = (
      await add("customer", { userId: user.id, businessName: "acme", contactName: "acme" })
    ).id;
    const orderId: string = (await add("order", { customerId })).id;
    const invoice = (status = "SENT", extra: Record<string, unknown> = {}) =>
      add("invoice", {
        customerId,
        orderId,
        invoiceNumber: `INV-${++seq}`,
        status,
        subtotal: 100,
        total: 100,
        issueDate: new Date("2026-03-05T00:00:00Z"),
        ...extra,
      });
    return { add, invoice, customerId, orderId };
  }
  type Biz = Awaited<ReturnType<typeof business>>;

  /** Seeds `n` identical businesses and returns the report's "test" row over exactly them. */
  async function report(
    query: Name,
    name: string,
    seed: (b: Biz) => Promise<unknown>,
    { n = 3, zone }: { n?: number; zone?: string } = {},
  ): Promise<Row> {
    for (let i = 0; i < n; i += 1) await seed(await business(name, i, zone));
    const { rows } = await pg.query(sql[query], [[], `^qa-w2599-${run}-${name}-`]);
    return rows.find((r: Row) => r.tenant_class === "test") as Row;
  }

  // ── money received ──────────────────────────────────────────────────────
  type Figure = number | "withheld";
  const likely = (businesses = 0, credits = 0, months = 0, amount: Figure = "withheld") => ({
    businesses,
    credits,
    business_months: months,
    amount,
  });
  const money = (
    businesses: number,
    months: number,
    amounts: [Figure, Figure] | "withheld",
    extra: Record<string, unknown> = {},
  ) => ({
    tenant_class: "test",
    businesses: String(businesses),
    business_months: String(months),
    door_credits_without_payment_link: "0",
    amounts: amounts === "withheld" ? "withheld" : { added: amounts[0], taken_away: amounts[1] },
    likely_no_link: likely(),
    ...extra,
  });

  async function payment(b: Biz, at: string, extra: Record<string, unknown> = {}) {
    const inv = await b.invoice();
    return b.add("invoicePayment", {
      invoiceId: inv.id,
      amount: 80,
      method: "CASH",
      paidAt: new Date(at),
      ...extra,
    });
  }
  const credit = (b: Biz, sourcePaymentId: string | null, extra: Record<string, unknown> = {}) =>
    b.add("advancePayment", {
      customerId: b.customerId,
      amount: 20,
      balance: 20,
      method: "CASH",
      sourcePaymentId,
      ...extra,
    });
  const use = (b: Biz, advancePaymentId: string, amount: number, at: string) =>
    payment(b, at, { method: "ADVANCE", advancePaymentId, amount });

  it("adds a credit at its first amount on the payment's own day", async () => {
    const row = await report("money_received", "kept", async (b) => {
      const p = await payment(b, "2026-03-10T12:00:00Z");
      await credit(b, p.id, { balance: 0 });
    });
    expect(row).toEqual(money(3, 3, [60, 0]));
  });

  it("a credit used later, partly or fully, still counts once, on the payment day", async () => {
    const row = await report("money_received", "used", async (b) => {
      const p = await payment(b, "2026-03-10T12:00:00Z");
      const a = await credit(b, p.id, { balance: 15 });
      await use(b, a.id, 5, "2026-04-02T12:00:00Z");
    });
    expect(row).toEqual(money(3, 6, [60, 15]));
  });

  it("months are UTC, as cash flow windows them, and settledAt wins over paidAt", async () => {
    const row = await report(
      "money_received",
      "bounds",
      async (b) => {
        const p = await payment(b, "2026-04-10T12:00:00Z", {
          settledAt: new Date("2026-05-01T00:30:00Z"),
        });
        const a = await credit(b, p.id);
        await use(b, a.id, 20, "2026-04-30T23:30:00Z");
      },
      { zone: "America/Chicago" },
    );
    expect(row).toEqual(money(3, 6, [60, 60]));
  });

  it("a voided, deleted or bounced-group source payment adds nothing; a misapplied one still stands", async () => {
    const gone = await report("money_received", "gone", async (b) => {
      const voided = await payment(b, "2026-03-10T12:00:00Z", { status: "VOID" });
      await credit(b, voided.id);
      await credit(b, randomUUID()); // the source row was deleted
      const group = randomUUID();
      const first = await payment(b, "2026-03-10T12:00:00Z", { paymentGroupId: group });
      await payment(b, "2026-03-10T12:00:00Z", { paymentGroupId: group, status: "VOID" });
      await credit(b, first.id);
    });
    expect(gone).toEqual(money(0, 0, "withheld"));
    const misapplied = await report("money_received", "misapplied", async (b) => {
      const p = await payment(b, "2026-03-10T12:00:00Z", {
        status: "VOID",
        voidReason: "MISAPPLIED",
      });
      await credit(b, p.id);
    });
    expect(misapplied).toEqual(money(3, 3, [60, 0]));
  });

  it("a reversed credit does not count", async () => {
    const row = await report("money_received", "reversed", async (b) => {
      const p = await payment(b, "2026-03-10T12:00:00Z");
      await credit(b, p.id, { balance: 0, reference: "chk:REVERSED" });
    });
    expect(row).toEqual(money(0, 0, "withheld"));
  });

  it("a plain deposit and its later use are not a change; an unlinked door credit is counted apart", async () => {
    const row = await report("money_received", "deposit", async (b) => {
      const receivedAt = new Date("2026-03-10T12:00:00Z");
      const a = await credit(b, null, { receivedAt });
      await use(b, a.id, 20, "2026-04-02T12:00:00Z");
      await credit(b, null, { reference: "RUN:r:STOP:s", receivedAt });
    });
    expect(row).toEqual(money(0, 0, "withheld", { door_credits_without_payment_link: "3" }));
  });

  it("an old office overpayment saved without its link is counted apart as likely", async () => {
    const row = await report("money_received", "likely", async (b) => {
      const at = "2026-05-04T10:00:00.123Z";
      const receivedAt = new Date(at);
      await payment(b, at);
      const a = await credit(b, null, { receivedAt });
      await use(b, a.id, 20, "2026-06-02T12:00:00Z");
      // none of these is one: other method, other moment, reversed, opening credit, voided payment
      await credit(b, null, { receivedAt, method: "CHECK" });
      await credit(b, null, { receivedAt: new Date("2026-05-04T10:00:01Z") });
      await credit(b, null, { receivedAt, reference: "x:REVERSED" });
      await credit(b, null, { receivedAt, legacyDocumentId: randomUUID() });
      const later = "2026-07-01T09:00:00Z";
      await payment(b, later, { status: "VOID" });
      await credit(b, null, { receivedAt: new Date(later) });
    });
    expect(row).toEqual(money(0, 0, "withheld", { likely_no_link: likely(3, 3, 3, 60) }));
  });

  it("withholds one figure when fewer than 3 businesses make it up", async () => {
    let i = 0;
    const row = await report("money_received", "onedown", async (b) => {
      const p = await payment(b, "2026-03-10T12:00:00Z");
      const a = await credit(b, p.id);
      if (i++ === 0) await use(b, a.id, 5, "2026-04-02T12:00:00Z");
    });
    expect(row).toEqual(money(3, 4, [60, "withheld"]));
  });

  it("leaves out the current month and any later one", async () => {
    const row = await report(
      "money_received",
      "open",
      async (b) => {
        const next = new Date(Date.now() + 400 * 86400000);
        for (const at of [new Date(), next]) {
          const p = await payment(b, at.toISOString());
          await credit(b, p.id);
          await credit(b, null, { receivedAt: at });
          await credit(b, null, { receivedAt: at, reference: "RUN:r:STOP:s" });
        }
      },
      { zone: "America/Chicago" },
    );
    expect(row).toEqual(money(0, 0, "withheld"));
  });

  it("withholds the amounts when fewer than 3 businesses are affected", async () => {
    const row = await report(
      "money_received",
      "two",
      async (b) => {
        const p = await payment(b, "2026-03-10T12:00:00Z");
        await credit(b, p.id);
      },
      { n: 2 },
    );
    expect(row).toEqual(money(2, 2, "withheld"));
  });

  // ── returned cost ───────────────────────────────────────────────────────
  const cost = (businesses: number, months: number, removed: number | "withheld", without = 0) => ({
    tenant_class: "test",
    businesses: String(businesses),
    business_months: String(months),
    lines_without_cost: String(without),
    amounts: removed === "withheld" ? "withheld" : { cost_removed: removed },
  });

  async function product(b: Biz, avgCost: number | null, unitsPerBox: number | null = null) {
    const p = await b.add("product", {
      name: `acme-${++seq}`,
      pricePerUnit: 10,
      unit: "piece",
      unitsPerBox,
      averageCost: 99, // never read while a snapshot exists
    });
    if (avgCost === null) {
      await db.product.update({ where: { id: p.id }, data: { averageCost: null } });
      return p.id as string;
    }
    await b.add("stockMovement", {
      productId: p.id,
      type: "PURCHASE",
      quantity: 100,
      avgCostAfter: avgCost,
      effectiveAt: new Date("2026-03-01T00:00:00Z"),
    });
    return p.id as string;
  }
  async function sold(
    b: Biz,
    productId: string,
    line: Record<string, unknown>,
    status = "SENT",
    extra: Record<string, unknown> = {},
  ) {
    const inv = await b.invoice(status, extra);
    return b.add("invoiceItem", {
      invoiceId: inv.id,
      productId,
      description: "acme",
      unitPrice: 10,
      subtotal: 100,
      ...line,
    });
  }
  /** A received return; `shelf` is the pieces its RET movement booked (0 = nothing went back). */
  async function returned(
    b: Biz,
    productId: string,
    shelf: number,
    {
      item = {},
      memo = {},
      status = "REFUNDED",
      noMemo = false,
    }: {
      item?: Record<string, unknown>;
      memo?: Record<string, unknown>;
      status?: string;
      noMemo?: boolean;
    } = {},
  ) {
    const note = noMemo
      ? null
      : await b.add("creditNote", {
          customerId: b.customerId,
          creditNoteNumber: `CN-${++seq}`,
          amount: 10,
          createdAt: new Date("2026-03-15T12:00:00Z"),
          ...memo,
        });
    const ret = await b.add("return", {
      orderId: b.orderId,
      customerId: b.customerId,
      reason: "EXCESS_ORDER",
      status,
      creditNoteId: note?.id ?? null,
      items: {
        create: [
          {
            tenantId: (await db.customer.findUnique({ where: { id: b.customerId } })).tenantId,
            productId,
            qty: shelf || 4,
            restock: shelf > 0,
            ...item,
          },
        ],
      },
    });
    if (shelf > 0) {
      await b.add("stockMovement", {
        productId,
        type: "RETURN",
        quantity: shelf,
        reference: `RET-${ret.id.slice(0, 8)}`,
        effectiveAt: new Date("2026-03-15T12:00:00Z"),
      });
    }
  }

  it("removes the returned pieces at the cost the invoice line used", async () => {
    const row = await report("returned_cost", "unit", async (b) => {
      const p = await product(b, 3);
      await sold(b, p, { qty: 10 });
      await returned(b, p, 4);
    });
    expect(row).toEqual(cost(3, 3, 36));
  });

  it("boxed: a split line is per piece; an unsplit boxed line gives back the share it was charged", async () => {
    const row = await report("returned_cost", "boxed", async (b) => {
      const split = await product(b, 0.5, 12);
      await sold(b, split, { qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12 });
      await returned(b, split, 12); // 12 x 0.5 = 6
      const unsplit = await product(b, 0.5, 12);
      await sold(b, unsplit, { qty: 2 }); // the report charges 2 x 0.5 = 1
      await returned(b, unsplit, 12); // one of the two boxes = 0.5
    });
    expect(row).toEqual(cost(3, 3, 19.5));
  });

  it("uses the pinned sale line, and the order's lines when the pinned one is gone", async () => {
    const row = await report("returned_cost", "pinned", async (b) => {
      const p = await product(b, 2);
      const line = await sold(b, p, { qty: 10 });
      await b.add("stockMovement", {
        productId: p,
        type: "PURCHASE",
        quantity: 1,
        avgCostAfter: 4,
        effectiveAt: new Date("2026-03-08T00:00:00Z"),
      });
      await sold(b, p, { qty: 10 }, "SENT", { issueDate: new Date("2026-03-09T00:00:00Z") });
      await returned(b, p, 1, { item: { sourceInvoiceItemId: line.id } }); // 2
      await returned(b, p, 1, { item: { sourceInvoiceItemId: randomUUID() } }); // average of 2 and 4 = 3
    });
    expect(row).toEqual(cost(3, 3, 15));
  });

  it("damaged, voided memo, cancelled return, no memo, more than sold, never billed", async () => {
    const none = await report("returned_cost", "none", async (b) => {
      const p = await product(b, 3);
      await sold(b, p, { qty: 10 });
      await returned(b, p, 0); // damaged: not back on the shelf
      await returned(b, p, 4, { memo: { status: "VOID" } });
      await returned(b, p, 4, { status: "CANCELLED" });
      await returned(b, p, 4, { noMemo: true }); // a void sale or a cash refund is not a credit memo
    });
    expect(none).toEqual(cost(0, 0, "withheld"));
    const capped = await report("returned_cost", "capped", async (b) => {
      const p = await product(b, 3);
      await sold(b, p, { qty: 2 });
      await returned(b, p, 5); // never more than the line charged: 6
      const q = await product(b, 3);
      await sold(b, q, { qty: 10 });
      await returned(b, q, 4, { item: { neverBilledQty: 1 } }); // 3 billed pieces: 9
    });
    expect(capped).toEqual(cost(3, 3, 45));
    const twice = await report("returned_cost", "twice", async (b) => {
      const p = await product(b, 3);
      await sold(b, p, { qty: 10 });
      await returned(b, p, 6);
      await returned(b, p, 6); // two returns of one line never exceed it: 30, not 36
    });
    expect(twice).toEqual(cost(3, 3, 90));
  });

  it("a line with no stored cost, or no billed sale line, is counted apart", async () => {
    const row = await report("returned_cost", "nocost", async (b) => {
      const free = await product(b, null);
      await sold(b, free, { qty: 10 });
      await returned(b, free, 4);
      const unbilled = await product(b, 3);
      await sold(b, unbilled, { qty: 10 }, "VOID");
      await returned(b, unbilled, 4);
    });
    expect(row).toEqual(cost(0, 0, "withheld", 6));
  });

  it("the month is the credit memo's, in the business's own time zone", async () => {
    const row = await report(
      "returned_cost",
      "zone",
      async (b) => {
        const p = await product(b, 3);
        await sold(b, p, { qty: 10 });
        await returned(b, p, 1);
        await returned(b, p, 1, { memo: { createdAt: new Date("2026-04-01T02:00:00Z") } });
      },
      { zone: "America/Chicago" },
    );
    expect(row).toEqual(cost(3, 3, 18));
  });

  it("leaves out a memo of the current month or later", async () => {
    const row = await report("returned_cost", "openmemo", async (b) => {
      const p = await product(b, 3);
      await sold(b, p, { qty: 10 });
      await returned(b, p, 1, { memo: { createdAt: new Date() } });
      await returned(b, p, 1, { memo: { createdAt: new Date(Date.now() + 400 * 86400000) } });
    });
    expect(row).toEqual(cost(0, 0, "withheld"));
  });

  // ── the script itself ───────────────────────────────────────────────────
  it("runs read only, prints totals only, and prints the same thing twice", async () => {
    const first = script();
    expect(first.status).toBe(0);
    expect(first.stderr).toContain("(READ ONLY)");
    const out = JSON.parse(first.stdout) as Record<Name, Row[]> & { notes: { note: string }[] };
    expect(Object.keys(out)).toEqual(["money_received", "returned_cost", "notes"]);
    expect(out.notes.map((n) => n.note)).toEqual([
      "Net changes per business per month, finished months only. If fewer than 3 businesses are affected, the amounts are not shown.",
      "Some older overpayments have no link to their payment. They are counted apart and can't be corrected, so the money received change is a minimum.",
      "Returned cost is an estimate, placed in the month of the credit memo, for goods that went back on the shelf on a credit memo. It reads low for full-box returns before 22 September.",
    ]);
    expect(out.money_received.map((r) => r.tenant_class)).toEqual(["other", "test"]);
    expect(first.stdout).not.toMatch(/qa-w2599|INV-|CN-|acme/);
    for (const id of tenantIds) expect(first.stdout).not.toContain(id);
    expect(script().stdout).toBe(first.stdout);
  });
});
