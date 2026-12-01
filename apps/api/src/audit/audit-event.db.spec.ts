/**
 * W-1504 PR-1 (R1; T3), real Postgres: `writeAuditEvent` runs inside the writer's transaction. When it refuses or its
 * insert fails, the writer's own change rolls back with it: no change survives without its audit row. When it succeeds,
 * the change and one v1 row commit together. Throwaway `qa-*` tenants. DB lane.
 */
import { randomUUID } from "crypto";
import { Pool } from "pg";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { writeAuditEvent, type AuditEvent } from "./audit-event";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("writeAuditEvent in the writer's transaction (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  });

  afterAll(async () => {
    if (tenantIds.length) {
      await prisma.auditLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    }
    await prisma.$disconnect();
    await pool.end();
  });

  async function tenant(tag: string): Promise<string> {
    const slug = assertTestTenant(`qa-audit-${tag}-${run}`, "audit-event.db.spec.ts");
    const t = await prisma.tenant.create({
      data: { slug, name: slug, class: TenantClass.PRODUCTION, status: TenantStatus.ACTIVE },
    });
    tenantIds.push(t.id);
    return t.id;
  }

  const event = (tenantId: string, over: Partial<AuditEvent> = {}): AuditEvent => ({
    tenantId,
    action: "settings.changed",
    entity: { type: "SystemConfig", id: "currency" },
    actor: { userId: null, impersonatedBy: null, via: "SYSTEM" },
    before: { value: "USD" },
    after: { value: "CAD" },
    refs: [],
    ...over,
  });

  /** The writer's own change (a settings value) and its audit row, in one transaction. */
  const change = (tenantId: string, ev: AuditEvent) =>
    prisma.$transaction(async (tx) => {
      await tx.systemConfig.create({ data: { tenantId, key: "currency", value: "CAD" } });
      await writeAuditEvent(tx, ev);
    });

  const state = async (tenantId: string) => ({
    configs: await prisma.systemConfig.count({ where: { tenantId } }),
    audits: await prisma.auditLog.findMany({ where: { tenantId } }),
  });

  it("commits the change and ONE v1 row together", async () => {
    const id = await tenant("ok");
    await change(id, event(id));
    const s = await state(id);
    expect(s.configs).toBe(1);
    expect(s.audits).toHaveLength(1);
    expect(s.audits[0]).toMatchObject({
      tenantId: id,
      userId: null,
      action: "settings.changed",
      entityType: "SystemConfig",
      entityId: "currency",
      meta: {
        v: 1,
        via: "SYSTEM",
        before: { value: "USD" },
        after: { value: "CAD" },
        reason: null,
        refs: [],
      },
    });
  });

  it("a refused event rolls the change back: no change, no row", async () => {
    const id = await tenant("refused");
    await expect(change(id, event(id, { action: "settings.vanished" as never }))).rejects.toThrow(
      /unregistered/,
    );
    expect(await state(id)).toEqual({ configs: 0, audits: [] });
  });

  it("a failed audit insert (Postgres refuses a NUL byte in text) rolls the change back too", async () => {
    const id = await tenant("insert-fails");
    await expect(
      change(id, event(id, { entity: { type: "SystemConfig", id: "currency\u0000" } })),
    ).rejects.toThrow();
    expect(await state(id)).toEqual({ configs: 0, audits: [] });
  });
});
