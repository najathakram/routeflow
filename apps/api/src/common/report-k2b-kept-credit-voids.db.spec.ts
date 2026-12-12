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

  it.each([
    ["nothing voided", null, {}, { noReason: 0, opens: 0, opensUnproven: 0 }],
    ["a void with no stored reason", "none", {}, { noReason: 1, opens: 0, opensUnproven: 0 }],
    ["a bounce with no stored reason", "bounce", {}, { noReason: 0, opens: 0, opensUnproven: 0 }],
    ["MISAPPLIED on a paid row", "misapplied", {}, { noReason: 0, opens: 1, opensUnproven: 0 }],
    [
      "MISAPPLIED, one leg",
      "misapplied",
      { leg: true },
      { noReason: 0, opens: 1, opensUnproven: 0 },
    ],
    ["MISAPPLIED, never cleared", "unproven", {}, { noReason: 0, opens: 1, opensUnproven: 1 }],
  ] as const)(
    "%s",
    async (_label, how, opts: { leg?: boolean }, expected) => {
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
      if (how === "none") await set({});
      if (how === "bounce") await set({ checkStatus: "BOUNCED" });
      if (how === "misapplied") await s.voidRow(s.invA, s.rowA, "MISAPPLIED");
      if (how === "unproven") {
        await set({ voidReason: "MISAPPLIED" });
        await prisma.auditLog.create({
          data: {
            tenantId: s.tenantId,
            action: "payment.voided",
            entityType: "payment",
            entityId: s.rowA.id,
            meta: {
              reason: "MISAPPLIED",
              before: { status: "PENDING" },
              after: { status: "VOID" },
            },
          },
        });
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
