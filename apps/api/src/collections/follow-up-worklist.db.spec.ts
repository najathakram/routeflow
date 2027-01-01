/**
 * W-1490 PR-A1 (decision O2): the Follow up worklist reader and the B1513 Due soon predicate, against real rows.
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). SAFETY: every tenant is a throwaway
 * `qa-w1490-<run>-<n>-<label>` slug approved by `assertTestTenant`; `afterAll` deletes exactly the tenants THIS run
 * created. Each test seeds its own tenant.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { dueWindowInvoiceIds } from "../invoices/invoice-balance-sql";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { receivablesSql } from "../receivables/receivables-reader";
import { followUpWorklist } from "./follow-up-worklist";

const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs"); // eslint-disable-line @typescript-eslint/no-var-requires

const RUN = randomUUID().slice(0, 8);
const NOW = new Date("2026-12-05T15:00:00.000Z"); // the tenant day is 2026-12-05 (UTC)
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const policies = { resolve: async () => 10 as never };
let seq = 0;

describeDb(
  "follow-up worklist and Due soon balance predicate (W-1490 PR-A1), real Postgres",
  () => {
    let prisma: PrismaService;
    const tenantIds: string[] = [];

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      prisma = new PrismaService(new TenantContextService());
      await prisma.$connect();
    });

    afterAll(async () => {
      await [...tenantIds]
        .reverse()
        .reduce(
          (prev, tenantId) =>
            prev.then(() =>
              cleanup(tenantId).catch((e) =>
                console.warn(`follow-up-worklist.db.spec: cleanup of ${tenantId} failed: ${e}`),
              ),
            ),
          Promise.resolve(),
        );
      await prisma?.$disconnect();
    });

    async function cleanup(tenantId: string): Promise<void> {
      await prisma.collectionEntry.deleteMany({ where: { tenantId } });
      await prisma.invoiceFollowUpState.deleteMany({ where: { tenantId } });
      await prisma.invoicePayment.deleteMany({ where: { tenantId } });
      await prisma.invoice.deleteMany({ where: { tenantId } });
      await prisma.customer.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }

    async function seedTenant(label: string) {
      seq += 1;
      const slug = assertTestTenant(
        `qa-w1490-${RUN}-${seq}-${label}`,
        "follow-up-worklist.db.spec.ts",
      );
      const tenant = await prisma.tenant.create({ data: { slug, name: `W1490 ${slug}` } });
      tenantIds.push(tenant.id);
      const user = await prisma.user.create({
        data: {
          email: `${slug}@example.invalid`,
          username: slug,
          role: "CUSTOMER",
          tenantId: tenant.id,
        },
      });
      const customer = await prisma.customer.create({
        data: {
          userId: user.id,
          businessName: `W1490 ${label}`,
          contactName: label,
          tenantId: tenant.id,
        },
      });
      return { tenantId: tenant.id, customerId: customer.id };
    }

    async function seedInvoice(
      s: { tenantId: string; customerId: string },
      f: {
        key: string;
        total: number;
        due: string;
        paid?: number;
        status?: "SENT" | "PARTIAL" | "PAID";
      },
    ) {
      const inv = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceNumber: `INV-W1490-${RUN}-${f.key}`,
          status: f.status ?? "SENT",
          subtotal: f.total,
          total: f.total,
          dueDate: day(f.due),
        },
      });
      if (f.paid)
        await prisma.invoicePayment.create({
          data: {
            tenantId: s.tenantId,
            invoiceId: inv.id,
            amount: f.paid,
            method: "CASH",
            status: "PAID",
          },
        });
      return inv.id;
    }

    /** One statement: through createMany, C1's 50,000 rows took nearly all of its time. `amount` and `due` may read n. */
    const fillInvoices = (
      s: { tenantId: string; customerId: string },
      key: string,
      count: number,
      status: "SENT" | "PAID",
      amount: Prisma.Sql,
      due: Prisma.Sql,
    ) =>
      prisma.$executeRaw(Prisma.sql`
        INSERT INTO "Invoice" ("id", "tenantId", "customerId", "invoiceNumber", "status", "subtotal", "total", "dueDate", "updatedAt")
        SELECT gen_random_uuid()::text, ${s.tenantId}, ${s.customerId}, ${`INV-W1490-${RUN}-${key}-`} || n,
               ${status}::"InvoiceStatus", ${amount}, ${amount}, ${due}, now()
        FROM generate_series(0, ${count - 1}::int) AS n`);

    it("rows carry confirmed balance and server overdue days", async () => {
      const s = await seedTenant("balance");
      const id = await seedInvoice(s, { key: "part", total: 100, paid: 40, due: "2026-11-25" });
      const page = await followUpWorklist(
        { db: prisma, policies, tenantContext: null },
        s.tenantId,
        { now: NOW },
      );
      expect(page.rows).toHaveLength(1);
      expect(page.rows[0]).toMatchObject({ invoiceId: id, balanceDue: 60, daysOverdue: 10 });
      expect(page.batch).toBe(10);
      expect(page.hasMore).toBe(false);
    });

    it("W-1986: the row carries the latest CONTACT (when, who, channel); another tenant's contact and no contact read null", async () => {
      const s = await seedTenant("lastcontact");
      const other = await seedTenant("lastcontact-other");
      await seedInvoice(s, { key: "lc", total: 100, due: "2026-11-25" });
      const user = await prisma.user.findFirstOrThrow({ where: { tenantId: s.tenantId } });
      const entry = (
        t: { tenantId: string; customerId: string },
        channel: "CALL" | "EMAIL",
        at: string,
      ) =>
        prisma.collectionEntry.create({
          data: {
            tenantId: t.tenantId,
            customerId: t.customerId,
            kind: "CONTACT",
            channel,
            userId: user.id,
            createdAt: new Date(at),
          },
        });
      const read = () =>
        followUpWorklist({ db: prisma, policies, tenantContext: null }, s.tenantId, { now: NOW });
      expect((await read()).rows[0].lastContact).toBeNull();
      // A stray entry stamped with ANOTHER tenant's id on THIS tenant's customer must not count (the tenantId filter).
      await entry(
        { tenantId: other.tenantId, customerId: s.customerId },
        "CALL",
        "2026-12-04T09:00:00.000Z",
      );
      expect((await read()).rows[0].lastContact).toBeNull();
      await entry(s, "CALL", "2026-12-01T09:00:00.000Z");
      await entry(s, "EMAIL", "2026-12-04T09:00:00.000Z");
      expect((await read()).rows[0].lastContact).toEqual({
        at: "2026-12-04T09:00:00.000Z",
        by: user.username,
        byId: user.id,
        invoiceId: null,
        channel: "EMAIL",
      });
      // Same instant: the larger id wins, so a re-read never flips.
      const a = await entry(s, "CALL", "2026-12-05T09:00:00.000Z");
      const b = await entry(s, "EMAIL", "2026-12-05T09:00:00.000Z");
      const winner = a.id > b.id ? a : b;
      expect((await read()).rows[0].lastContact?.channel).toBe(winner.channel);
    });

    it("priority: 90+ before 31-60, then higher balance, then dueDate, then id", async () => {
      const s = await seedTenant("priority");
      const old = await seedInvoice(s, { key: "old", total: 50, due: "2026-08-01" }); // 126 days, small balance
      const mid = await seedInvoice(s, { key: "mid", total: 900, due: "2026-10-20" }); // 46 days, big balance
      const bigA = await seedInvoice(s, { key: "bigA", total: 300, due: "2026-11-20" }); // 15 days
      const bigB = await seedInvoice(s, { key: "bigB", total: 300, due: "2026-11-10" }); // 25 days, same balance, older
      const small = await seedInvoice(s, { key: "small", total: 100, due: "2026-11-30" }); // 5 days
      const page = await followUpWorklist(
        { db: prisma, policies, tenantContext: null },
        s.tenantId,
        { now: NOW },
      );
      expect(page.rows.map((r) => r.invoiceId)).toEqual([old, mid, bigB, bigA, small]);
    });

    it("the 90-day edge: 91 days is the top bucket, 90 and 89 are in 61-90 and order by balance", async () => {
      const s = await seedTenant("edge90");
      const d89 = await seedInvoice(s, { key: "d89", total: 300, due: "2026-09-07" });
      const d90 = await seedInvoice(s, { key: "d90", total: 500, due: "2026-09-06" });
      const d91 = await seedInvoice(s, { key: "d91", total: 100, due: "2026-09-05" });
      const page = await followUpWorklist(
        { db: prisma, policies, tenantContext: null },
        s.tenantId,
        { now: NOW },
      );
      expect(page.rows.map((r) => r.invoiceId)).toEqual([d91, d90, d89]);
    });

    it("C1: the worklist read at 5,000 open invoices on a qa tenant (plan recorded, page bounded)", async () => {
      const s = await seedTenant("scale");
      const dueDate = Prisma.sql`timestamp '2026-12-04' - (n % 200) * interval '1 day'`;
      await fillInvoices(s, "scale", 5000, "SENT", Prisma.sql`100 + n % 50`, dueDate);
      // Other tenants' paid rows, so this tenant is a real minority of the table and the tenantId index is selective
      const noise = await seedTenant("noise");
      const paidDue = Prisma.sql`timestamp '2026-11-01'`;
      await fillInvoices(noise, "noise", 45_000, "PAID", Prisma.sql`10`, paidDue);
      await prisma.$executeRaw`ANALYZE "Invoice", "Customer", "InvoicePayment"`;
      // The plan of the ONE receivables statement the worklist reads through (recorded in the CI log)
      const plan = (await prisma.$queryRaw(
        Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${receivablesSql(s.tenantId)}`,
      )) as Array<{ "QUERY PLAN": string }>;
      console.log(
        `W-1490 C1 EXPLAIN of receivablesSql at 5,000 open invoices (qa tenant):\n${plan.map((p) => p["QUERY PLAN"]).join("\n")}`,
      );
      // And the worklist itself: read, ordered in memory and paged, at 5,000 open rows
      const started = Date.now();
      const page = await followUpWorklist(
        { db: prisma, policies, tenantContext: null },
        s.tenantId,
        {
          now: NOW,
        },
      );
      const ms = Date.now() - started;
      console.log(`W-1490 C1 followUpWorklist at 5,000 open invoices: ${ms} ms`);
      expect(ms).toBeLessThan(3000);
      expect(page.rows).toHaveLength(10);
      expect(page.hasMore).toBe(true);
    }, 120_000);

    // W-2355: Review later (the hold), the review order and the lens precedence, on real rows.
    const read = (tenantId: string, now: Date, extra: Record<string, unknown> = {}) =>
      followUpWorklist({ db: prisma, policies, tenantContext: null }, tenantId, { now, ...extra });
    const ids = (page: { rows: Array<{ invoiceId: string }> }) => page.rows.map((r) => r.invoiceId);
    async function review(
      s: { tenantId: string; customerId: string },
      invoiceId: string,
      kind: "ANSWER" | "CONTACT" | "SNOOZE_CLEARED" | "PROMISE_CLEARED",
      at: string,
      over: Record<string, unknown> = {},
    ) {
      return prisma.collectionEntry.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId,
          kind,
          createdAt: new Date(at),
          ...over,
        },
      });
    }
    const hold = (
      tenantId: string,
      invoiceId: string,
      through: string,
      lastAt = "2026-12-04T10:00:00.000Z",
    ) =>
      prisma.invoiceFollowUpState.create({
        data: {
          tenantId,
          invoiceId,
          lastOutcome: "REVIEW_LATER",
          lastAt: new Date(lastAt),
          snoozedThrough: day(through),
        },
      });

    it("Review later hides the invoice from Overdue until backOn", async () => {
      const s = await seedTenant("snooze");
      const id = await seedInvoice(s, { key: "sn", total: 100, due: "2026-11-25" });
      await review(s, id, "ANSWER", "2026-12-04T10:00:00.000Z", { outcome: "REVIEW_LATER" });
      await hold(s.tenantId, id, "2026-12-07"); // back on 12-08
      expect(ids(await read(s.tenantId, NOW))).toEqual([]);
      const later = await read(s.tenantId, NOW, { snoozed: true });
      expect(later.rows).toHaveLength(1);
      expect(later.rows[0]).toMatchObject({ invoiceId: id, snooze: { backOn: "2026-12-08" } });
      const lastDay = await read(s.tenantId, new Date("2026-12-07T15:00:00.000Z"));
      expect(ids(lastDay)).toEqual([]);
      const back = await read(s.tenantId, new Date("2026-12-08T15:00:00.000Z"));
      expect(back.rows[0]).toMatchObject({ invoiceId: id, backToday: true, snooze: null });
    });

    it("a state row with only snoozedThrough is hidden", async () => {
      const s = await seedTenant("snoozeonly");
      const id = await seedInvoice(s, { key: "so", total: 100, due: "2026-11-25" });
      await prisma.invoiceFollowUpState.create({
        data: { tenantId: s.tenantId, invoiceId: id, snoozedThrough: day("2026-12-09") },
      });
      expect(ids(await read(s.tenantId, NOW))).toEqual([]);
    });

    it("dispute beats promise beats snooze", async () => {
      const s = await seedTenant("lenses");
      const dis = await seedInvoice(s, { key: "dis", total: 100, due: "2026-11-25" });
      const pro = await seedInvoice(s, { key: "pro", total: 100, due: "2026-11-25" });
      await prisma.invoiceFollowUpState.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: dis,
          snoozedThrough: day("2026-12-09"),
          disputeOpenedAt: new Date("2026-12-04T10:00:00.000Z"),
          disputeReason: "wrong price",
        },
      });
      await prisma.invoiceFollowUpState.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: pro,
          snoozedThrough: day("2026-12-09"),
          promiseAmount: 100,
          promiseDate: day("2026-12-10"),
        },
      });
      expect(ids(await read(s.tenantId, NOW, { disputed: true }))).toEqual([dis]);
      expect(ids(await read(s.tenantId, NOW, { promised: true }))).toEqual([pro]);
      expect(ids(await read(s.tenantId, NOW, { snoozed: true }))).toEqual([]);
      expect(ids(await read(s.tenantId, NOW))).toEqual([]);
    });

    it("tenant isolation of the review read", async () => {
      const a = await seedTenant("iso-a");
      const b = await seedTenant("iso-b");
      const small = await seedInvoice(a, { key: "iso-small", total: 100, due: "2026-11-25" });
      const big = await seedInvoice(a, { key: "iso-big", total: 500, due: "2026-11-25" });
      const bInv = await seedInvoice(b, { key: "iso-b", total: 100, due: "2026-11-25" });
      await review(b, bInv, "ANSWER", "2026-12-04T10:00:00.000Z", { outcome: "NOT_RECEIVED" });
      // A stray entry stamped with ANOTHER tenant's id on A's invoice must not count.
      await review(b, big, "CONTACT", "2026-12-04T10:00:00.000Z");
      const page = await read(a.tenantId, NOW);
      expect(ids(page)).toEqual([big, small]);
      expect(page.rows.map((r) => r.lastReview)).toEqual([null, null]);
    });

    it("lastReview is the tenant-local day, and undo kinds and account-level contacts are not checks", async () => {
      const s = await seedTenant("lastreview");
      const id = await seedInvoice(s, { key: "lr", total: 100, due: "2026-11-25" });
      const user = await prisma.user.findFirstOrThrow({ where: { tenantId: s.tenantId } });
      await review(s, id, "SNOOZE_CLEARED", "2026-12-03T10:00:00.000Z");
      await review(s, id, "PROMISE_CLEARED", "2026-12-03T11:00:00.000Z");
      await prisma.collectionEntry.create({
        data: { tenantId: s.tenantId, customerId: s.customerId, kind: "CONTACT", channel: "CALL" },
      });
      expect((await read(s.tenantId, NOW)).rows[0].lastReview).toBeNull();
      // 23:30 on 4 Dec in a UTC-5 zone is 04:30 UTC on 5 Dec
      await review(s, id, "CONTACT", "2026-12-05T04:30:00.000Z", {
        userId: user.id,
        channel: "CALL",
      });
      const row = (await read(s.tenantId, NOW, { timeZone: "America/Bogota" })).rows[0];
      expect(row.lastReview).toEqual({
        on: "2026-12-04",
        kind: "CONTACT",
        outcome: null,
        by: user.username,
      });
    });

    it("the review order reads the log: back today, never checked, oldest check first", async () => {
      const s = await seedTenant("order");
      const never = await seedInvoice(s, { key: "o-never", total: 100, due: "2026-11-25" });
      const old = await seedInvoice(s, { key: "o-old", total: 500, due: "2026-11-25" });
      const recent = await seedInvoice(s, { key: "o-recent", total: 900, due: "2026-11-25" });
      const back = await seedInvoice(s, { key: "o-back", total: 50, due: "2026-11-25" });
      await review(s, old, "CONTACT", "2026-12-02T10:00:00.000Z");
      await review(s, recent, "ANSWER", "2026-12-04T10:00:00.000Z", { outcome: "NOT_RECEIVED" });
      await review(s, back, "ANSWER", "2026-12-04T10:00:00.000Z", { outcome: "REVIEW_LATER" });
      await hold(s.tenantId, back, "2026-12-04"); // same-day set and bring back
      expect(ids(await read(s.tenantId, NOW))).toEqual([back, never, old, recent]);
    });

    it("C1: the review read is one query, never per row", async () => {
      const s = await seedTenant("c1review");
      for (let n = 0; n < 12; n += 1)
        await seedInvoice(s, { key: `c1r${n}`, total: 100 + n, due: "2026-11-25" });
      const seen: string[] = [];
      const counting = new Proxy(prisma, {
        get: (t, k, r) =>
          k === "$queryRaw"
            ? (q: Prisma.Sql) => {
                seen.push(q.sql);
                return t.$queryRaw(q);
              }
            : Reflect.get(t, k, r),
      });
      await followUpWorklist({ db: counting, policies, tenantContext: null }, s.tenantId, {
        now: NOW,
        limit: 50,
      });
      expect(seen.filter((q) => q.includes("::text IN") && q.includes("DISTINCT ON"))).toHaveLength(
        1,
      );
    });

    it("Due soon excludes paid invoices (B1513): a covered invoice with a stale status is not in the window", async () => {
      const s = await seedTenant("duesoon");
      const owes = await seedInvoice(s, {
        key: "owes",
        total: 100,
        paid: 30,
        due: "2026-12-08",
        status: "PARTIAL",
      });
      await seedInvoice(s, { key: "covered", total: 100, paid: 100, due: "2026-12-08" }); // status not yet PAID
      const ids = await dueWindowInvoiceIds(
        prisma,
        s.tenantId,
        day("2026-12-05"),
        day("2026-12-12"),
        {
          statuses: [...OPEN_INVOICE_STATUSES],
        },
      );
      expect(ids).toEqual([owes]);
    });
  },
);
