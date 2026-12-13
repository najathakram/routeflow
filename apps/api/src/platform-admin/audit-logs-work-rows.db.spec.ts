/**
 * W-2006 PR-1: the counter pickup's work row (an AuditLog row whose action is PICKUP_CLAIM_ACTION) is not an audit
 * entry. The back office list and its count leave it out, also when the action filter asks for it by name.
 * Wrong values today: 2 (then 1) where this spec expects 1 (then 0). Throwaway `qa-w2006wr-*` tenant. DB lane.
 */
import { randomUUID } from "crypto";
import { Pool } from "pg";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PICKUP_CLAIM_ACTION } from "../audit/audit-actions.constant";
import { PlatformAdminService } from "./platform-admin.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-2006 back office audit list leaves out pickup work rows (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let svc: PlatformAdminService;
  let tenantId: string;
  const auditIds: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    const deps: unknown[] = Array.from({ length: 40 }, () => ({}));
    deps[0] = prisma;
    svc = new (PlatformAdminService as any)(...deps);
    const slug = assertTestTenant(
      `qa-w2006wr-${randomUUID().slice(0, 8)}`,
      "audit-logs-work-rows.db.spec.ts",
    );
    tenantId = (await prisma.tenant.create({ data: { slug, name: "Acme Work Rows" } })).id;
  });

  afterAll(async () => {
    try {
      await prisma.auditLog.deleteMany({ where: { id: { in: auditIds } } });
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await prisma?.$disconnect();
      await pool?.end();
    }
  });

  it("pickup work rows are on no audit list and in no count", async () => {
    const claim = await prisma.auditLog.create({
      data: {
        tenantId,
        action: PICKUP_CLAIM_ACTION,
        entityType: "Order",
        entityId: "acme-order-1",
        meta: { idempotencyKey: "k1" },
      },
    });
    const ordinary = await prisma.auditLog.create({
      data: { tenantId, action: "INVOICE_EMAILED", entityType: "Invoice", entityId: "acme-inv-1" },
    });
    auditIds.push(claim.id, ordinary.id);

    const all = await svc.getAuditLogs({ tenantId }, 1, 50);
    expect(all.meta.total).toBe(1); // wrong value today: 2
    expect(all.data.map((r) => r.id)).toEqual([ordinary.id]);

    // The action filter must not replace the exclusion (naive: `where.action` overwrites it, and the count is 1).
    const filtered = await svc.getAuditLogs({ tenantId, action: PICKUP_CLAIM_ACTION }, 1, 50);
    expect(filtered.meta.total).toBe(0); // wrong value today: 1
    expect(filtered.data).toEqual([]);
  });
});
