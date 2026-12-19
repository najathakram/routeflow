/**
 * DB-lane spec for scripts/report-b1522-l2-standalone-methods.mjs (W-2357): the real script runs as a child process
 * against the lane's database; its stdout JSON is compared before and after seeding test-tenant rows (the shared lane
 * database may hold other rows, so every assertion is a delta).
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.join(API_DIR, "scripts/report-b1522-l2-standalone-methods.mjs");

type Row = { bucket: string; method: string; tenant_class: string; payments: string };

describeDb("report-b1522-l2-standalone-methods (db)", () => {
  const url = requireLocalDatabaseUrl();
  const prisma = new PrismaClient({ adapter: new PrismaPg(new Pool({ connectionString: url })) });
  const run = randomUUID().slice(0, 8);
  let tenantId = "";
  let slug = "";

  function report() {
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: url };
    for (const k of Object.keys(env)) {
      if (k.startsWith("RAILWAY_") || k.startsWith("POSTGRES_")) delete env[k];
    }
    const res = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env });
    expect(res.status).toBe(0);
    return {
      stderr: res.stderr,
      stdout: res.stdout,
      rows: (JSON.parse(res.stdout) as { b1522_l2: Row[] }).b1522_l2,
    };
  }
  const n = (rows: Row[], bucket: string, method: string, cls: string) =>
    Number(
      rows.find((r) => r.bucket === bucket && r.method === method && r.tenant_class === cls)
        ?.payments ?? 0,
    );

  beforeAll(async () => {
    slug = assertTestTenant(`qa-w2357-b1522-${run}`, "report-b1522-l2.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
  });

  afterAll(async () => {
    await prisma.invoicePayment.deleteMany({ where: { tenantId } });
    await prisma.creditNote.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  it("counts a pre-12-02 CREDIT_NOTE payment with both source ids null on a test tenant; ignores VOID, linked, and post-fix rows; prints no slug", async () => {
    const before = report().rows;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "W2357", contactName: "W2357", tenantId },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-W2357-${run}`,
        status: "SENT",
        subtotal: 10,
        total: 10,
        dueDate: new Date(Date.UTC(2026, 11, 20)),
      },
    });
    const creditNote = await prisma.creditNote.create({
      data: {
        tenantId,
        customerId: customer.id,
        creditNoteNumber: `CN-W2357-${run}`,
        amount: 1,
      } as never,
    });
    const pay = (
      method: "CREDIT_NOTE" | "ADVANCE" | "CASH",
      createdAt: string,
      extra: Record<string, unknown> = {},
    ) =>
      prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: 1,
          method,
          createdAt: new Date(createdAt),
          ...extra,
        } as never,
      });
    await pay("CREDIT_NOTE", "2026-11-20T10:00:00Z"); // counted: before
    await pay("ADVANCE", "2026-12-01T23:59:59Z"); // counted: before (last second)
    await pay("CREDIT_NOTE", "2026-12-02T00:00:00Z"); // counted: fix day (first second)
    await pay("ADVANCE", "2026-12-02T23:59:59Z"); // counted: fix day
    await pay("CREDIT_NOTE", "2026-11-20T10:00:00Z", { status: "VOID" }); // ignored: VOID
    await pay("CREDIT_NOTE", "2026-11-20T10:00:00Z", { creditNoteId: creditNote.id }); // ignored: linked
    await pay("CASH", "2026-11-20T10:00:00Z"); // ignored: other method
    await pay("CREDIT_NOTE", "2026-12-03T00:00:00Z"); // ignored: after the fix day

    const out = report();
    const d = (bucket: string, method: string) =>
      n(out.rows, bucket, method, "test") - n(before, bucket, method, "test");
    expect(d("before_2026-12-02", "CREDIT_NOTE")).toBe(1);
    expect(d("before_2026-12-02", "ADVANCE")).toBe(1);
    expect(d("on_2026-12-02", "CREDIT_NOTE")).toBe(1);
    expect(d("on_2026-12-02", "ADVANCE")).toBe(1);
    // Nothing identifying: no slug, tenant id, invoice number, or amount key in the output.
    expect(out.stdout + out.stderr).not.toContain(slug);
    expect(out.stdout + out.stderr).not.toContain(tenantId);
    expect(out.stdout).not.toMatch(/amount|invoiceNumber|INV-/);
    expect(out.stderr).toContain("(READ ONLY)");
  });
});
