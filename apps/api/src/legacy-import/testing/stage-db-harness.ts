/**
 * Test-only harness of the history-import staging DB specs (W-1437 A3). It opens the pool the specs share, makes
 * throwaway `qa-a3-<run>-*` tenants (`assertTestTenant` runs first, so only a test tenant is ever made), runs code in a
 * tenant's context and removes exactly what it made. Every row is synthetic (`acme`). Collected by no lane on its own:
 * only the `*.db.spec.ts` files that import it run.
 */
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { requireLocalDatabaseUrl } from "../../common/testing/db-spec";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs") as {
  assertTestTenant: (slug: string, context?: string) => string;
};

export interface StageHarness {
  /** A raw client: reads only (the guard refuses a write with no session tenant). */
  prisma: PrismaClient;
  svc: PrismaService;
  ctx: TenantContextService;
  /** A throwaway test tenant; returns its id. */
  tenant(tag: string, status?: "ACTIVE" | "SUSPENDED"): Promise<string>;
  /** Runs `fn` in tenant `tenantId`'s context, the way a request or a job does. */
  as<T>(tenantId: string, fn: () => Promise<T>): Promise<T>;
  seedBatch(
    tenantId: string,
    o?: { cutoverDate?: string; status?: string; token?: string | null },
  ): Promise<string>;
  seedFile(
    tenantId: string,
    batchId: string,
    o?: { name?: string; sha?: string; storageKey?: string | null },
  ): Promise<string>;
  count(sql: string, ...params: unknown[]): Promise<number>;
  dispose(): Promise<void>;
}

export async function makeStageHarness(label: string): Promise<StageHarness> {
  const url = requireLocalDatabaseUrl();
  const pool = new Pool({ connectionString: url });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
  const ctx = new TenantContextService();
  const svc = new PrismaService(ctx);
  await svc.$connect();
  const run = randomUUID().slice(0, 8);
  const tenants: string[] = [];
  const as = <T>(tenantId: string, fn: () => Promise<T>) => ctx.run(tenantId, fn);

  return {
    prisma,
    svc,
    ctx,
    as,
    async tenant(tag, status = "ACTIVE") {
      const slug = assertTestTenant(`qa-a3-${label}-${run}-${tag}`, "stage-db-harness");
      const t = await prisma.tenant.create({
        data: { slug, name: `A3 ${label} ${tag}`, status } as any,
      });
      tenants.push(t.id);
      return t.id;
    },
    async seedBatch(tenantId, o = {}) {
      return as(tenantId, () =>
        svc.tenantTransaction(async (tx: any) => {
          const b = await tx.legacyImportBatch.create({
            data: {
              source: "QUICKBOOKS",
              createdById: "acme-user",
              status: o.status ?? "UPLOADED",
              cutoverDate: o.cutoverDate ? new Date(`${o.cutoverDate}T00:00:00.000Z`) : null,
              jobTokenHash: o.token ?? null,
            },
          });
          return b.id as string;
        }),
      );
    },
    async seedFile(tenantId, batchId, o = {}) {
      return as(tenantId, () =>
        svc.tenantTransaction(async (tx: any) => {
          const f = await tx.legacyImportFile.create({
            data: {
              batchId,
              kind: "SALES_LINES",
              adapterKey: "desktop-sales-lines-sample",
              adapterVersion: 1,
              fileName: o.name ?? "acme-sales.csv",
              fileSha256: o.sha ?? randomUUID().replace(/-/g, ""),
              fileBytes: 1,
              storageKey: o.storageKey ?? null,
            },
          });
          return f.id as string;
        }),
      );
    },
    async count(sql, ...params) {
      const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(sql, ...params);
      return rows[0]!.n;
    },
    async dispose() {
      for (const id of tenants) {
        // eslint-disable-next-line no-await-in-loop
        await as(id, () =>
          svc.tenantTransaction(async (tx: any) => {
            await tx.sourceItemAlias.deleteMany({ where: { tenantId: id } });
            await tx.legacyImportBatch.deleteMany({ where: { tenantId: id } });
          }),
        ).catch(() => undefined);
      }
      await prisma.tenant.deleteMany({ where: { id: { in: tenants } } }).catch(() => undefined);
      await prisma.$disconnect();
      await svc.$disconnect();
      await pool.end().catch(() => undefined);
    },
  };
}
