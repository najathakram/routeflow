/**
 * W-1503 K2b: the owner-run, read-only count of receipts whose kept credit a voided payment freezes, run for real as a
 * child process on the local database. Throwaway `qa-w1899-*` tenants only.
 */
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { InvoicesService } from "../invoices/invoices.service";
import {
  buildInvoicesService,
  cleanupTenant,
  seedKeptCredit,
} from "../invoices/testing/kept-credit-db-fixture";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { _resetLockPoolForTests } from "./db-locks";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

const API_DIR = path.resolve(__dirname, "../..");
const REPORT = path.resolve(API_DIR, "scripts/report-k2b-kept-credit-voids.mjs");

describeDb("report-k2b-kept-credit-voids — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
  let url: string;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    url = requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    invoices = await buildInvoicesService(prisma, tenantCtx, jest.fn());
  });
  afterAll(async () => {
    for (const id of tenantIds) await cleanupTenant(prisma, id).catch(() => undefined);
    await prisma?.$disconnect();
    await _resetLockPoolForTests();
  });

  const count = (tenantId: string) => {
    const res = spawnSync(process.execPath, [REPORT, "--tenant", tenantId], {
      encoding: "utf8",
      cwd: API_DIR,
      env: {
        ...process.env,
        DATABASE_URL: url,
        RAILWAY_TCP_PROXY_DOMAIN: "",
      },
    });
    expect([res.status, res.status ? res.stderr : ""]).toEqual([0, ""]);
    return JSON.parse(res.stdout).test;
  };

  const voidLog = (s: { tenantId: string; rowA: { id: string } }, before: string, at: Date) =>
    prisma.auditLog.create({
      data: {
        tenantId: s.tenantId,
        action: "payment.voided",
        entityType: "payment",
        entityId: s.rowA.id,
        createdAt: at,
        meta: { reason: "MISAPPLIED", before: { status: before }, after: { status: "VOID" } },
      },
    });
  const counts = (noReason: number, opens: number, opensUnproven: number, opensUncleared = 0) => ({
    noReason,
    opens,
    opensUnproven,
    opensUncleared,
  });

  it.each([
    ["nothing voided", null, {}, counts(0, 0, 0)],
    ["a void with no stored reason", "none", {}, counts(1, 0, 0)],
    ["a bounce with no stored reason", "bounce", {}, counts(0, 0, 0)],
    ["MISAPPLIED on a paid row", "misapplied", {}, counts(0, 1, 0)],
    ["MISAPPLIED, one leg", "misapplied", { leg: true }, counts(0, 1, 0)],
    ["MISAPPLIED, never cleared", "unproven", {}, counts(0, 1, 1)],
    [
      "MISAPPLIED when paid, then reopened and voided again unpaid",
      "revoided",
      {},
      counts(0, 1, 1),
    ],
    ["MISAPPLIED, never cleared, credit all spent", "unproven", { spent: true }, counts(0, 0, 1)],
    [
      "MISAPPLIED on a check that never cleared",
      "unproven",
      { check: "RECORDED" },
      counts(0, 1, 1, 1),
    ],
    ["MISAPPLIED on a cleared check", "misapplied", { check: "CLEARED" }, counts(0, 1, 0)],
  ] as const)(
    "%s",
    async (
      _label,
      how,
      opts: { leg?: boolean; spent?: boolean; check?: "RECORDED" | "CLEARED" },
      expected,
    ) => {
      const s = await seedKeptCredit(
        { prisma, tenantCtx, invoices, tenantIds },
        `rep${tenantIds.length}`,
        opts.leg ? { receipt: 180, extraLeg: { total: 30, amount: 30 } } : {},
      );
      const set = (data: any) =>
        prisma.invoicePayment.update({
          where: { id: s.rowA.id },
          data: { status: "VOID", ...data },
        });
      if (opts.check)
        await prisma.invoicePayment.update({
          where: { id: s.rowA.id },
          data: { method: "CHECK", checkStatus: opts.check },
        });
      if (how === "none") await set({});
      if (how === "bounce") await set({ checkStatus: "BOUNCED" });
      if (how === "misapplied") await s.voidRow(s.invA, s.rowA, "MISAPPLIED");
      if (how === "unproven") {
        await set({ voidReason: "MISAPPLIED" });
        await voidLog(s, opts.check ? "PAID" : "PENDING", new Date());
      }
      if (how === "revoided") {
        await set({ voidReason: "MISAPPLIED" });
        await voidLog(s, "PAID", new Date(Date.now() - 60_000));
        await voidLog(s, "PENDING", new Date());
      }
      if (opts.spent) {
        const spent = await prisma.advancePayment.updateMany({
          where: { tenantId: s.tenantId },
          data: { balance: 0 },
        });
        expect(spent.count).toBeGreaterThan(0);
      }
      expect(count(s.tenantId)).toEqual(expected);
    },
    60_000,
  );

  it("is read-only before its one read, holds no write statement and prints no slug", () => {
    const code = fs.readFileSync(REPORT, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const readOnly = code.indexOf("SET default_transaction_read_only = on");
    expect(readOnly).toBeGreaterThan(-1);
    expect(readOnly).toBeLessThan(code.indexOf("client.query(SQL"));
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE)\b/);
    expect(code).not.toMatch(/push\(\{[^}]*slug/);
  });
});
