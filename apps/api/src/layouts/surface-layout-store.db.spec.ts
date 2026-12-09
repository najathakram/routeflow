/**
 * W-1497 PR-A, real Postgres: the saved-layout store's compare-and-set against the real unique key, the real
 * `updateMany` row lock and the real audit table (migration 20261201000100 as it stands; no schema change here).
 * Rows: impersonated save, create writes 1, a pre-reset version never matches, a two-save race, a lost-response retry.
 *
 * Runs only under `npm run local:test:db`. A throwaway `qa-*` tenant, acme names.
 */
import { randomUUID } from "crypto";
import { HttpException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import {
  describeDb,
  requireLocalDatabaseUrl,
  waitForBlockedSession,
} from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { SurfaceLayoutStore, type LayoutWriter } from "./surface-layout-store";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const DOC_A = { widgets: ["pipeline", "ar-aging"], hidden: ["low-stock"] };
const DOC_B = { widgets: ["ar-aging", "pipeline"], hidden: [] };

describeDb("SurfaceLayoutStore — real Postgres (W-1497 PR-A)", () => {
  let ctx: TenantContextService;
  let prisma: PrismaService;
  let store: SurfaceLayoutStore;
  let tenantId: string;
  const userIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    store = new SurfaceLayoutStore(prisma);
    const slug = assertTestTenant(`qa-layouts-${RUN}`, "surface-layout-store.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: `Acme layouts ${slug}` } })).id;
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await prisma.surfaceLayout.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    await prisma?.$disconnect();
  });

  const person = async (tag: string): Promise<LayoutWriter> => {
    const u = await prisma.user.create({
      data: {
        tenantId,
        role: UserRole.OPERATOR,
        username: `layouts-${tag}-${RUN}`,
        email: `layouts-${tag}-${RUN}@example.test`,
      },
    });
    userIds.push(u.id);
    return { tenantId, userId: u.id, role: UserRole.OPERATOR };
  };
  const save = (who: LayoutWriter, doc: unknown, expectedVersion: number) =>
    ctx.run(tenantId, () => store.saveOwnDashboard(who, { doc, expectedVersion }));
  const read = (who: LayoutWriter) => ctx.run(tenantId, () => store.readDashboard(who));
  const audits = (userId: string) =>
    prisma.auditLog.findMany({
      where: { tenantId, userId, action: { startsWith: "layout.dashboard." } },
    });
  const status = async (p: Promise<unknown>) => {
    try {
      await p;
      return 200;
    } catch (e) {
      return (e as HttpException).getStatus();
    }
  };

  it("1: an impersonated save returns the row, writes the person's USER row, one audit row naming support, and a marker", async () => {
    const who = await person("imp");
    const saved = await save({ ...who, impersonatedBy: "sa-support1" }, DOC_A, 0);
    expect(saved.changedBySupportAt).not.toBeNull();
    const rows = await prisma.surfaceLayout.findMany({ where: { tenantId } });
    expect(rows.filter((r) => r.scopeId === who.userId)).toHaveLength(1);
    expect(rows.some((r) => r.scopeId === "sa-support1")).toBe(false);
    const log = await audits(who.userId);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      impersonatedBy: "sa-support1",
      action: "layout.dashboard.update",
    });
    expect((await read(who)).user?.changedBySupportAt).toBe(saved.changedBySupportAt);
  });

  it("2: create writes version 1; a second expected-0 save gets 409", async () => {
    const who = await person("create");
    expect((await save(who, DOC_A, 0)).version).toBe(1);
    expect(await status(save(who, DOC_B, 0))).toBe(409);
  });

  it("3: a version read before a reset never matches after reset + a new save", async () => {
    const who = await person("reset");
    await save(who, DOC_A, 0); // v1
    expect((await save(who, null, 1)).version).toBe(2); // reset keeps the row
    await save(who, DOC_B, 2); // v3
    expect(await status(save(who, DOC_A, 1))).toBe(409);
    expect(await status(save(who, DOC_A, 2))).toBe(409);
    expect(await prisma.surfaceLayout.count({ where: { tenantId, scopeId: who.userId } })).toBe(1);
  });

  it("4: two saves on version 3 at once: exactly one 200, one 409, one audit row for them", async () => {
    const who = await person("race");
    await save(who, DOC_A, 0);
    await save(who, DOC_B, 1);
    await save(who, DOC_A, 2); // version 3
    const before = (await audits(who.userId)).length;
    // Hold the row's lock so both saves read version 3, then both queue on it: the overlap is real, not assumed.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "SurfaceLayout" WHERE "tenantId" = ${tenantId} AND "scopeId" = ${who.userId} FOR UPDATE`;
        locked();
        await gate;
      },
      { timeout: 60_000 },
    );
    await held;
    const racers = Promise.all([
      status(save(who, { widgets: ["pipeline"], hidden: [] }, 3)),
      status(save(who, { widgets: ["route-runs"], hidden: [] }, 3)),
    ]);
    await waitForBlockedSession(prisma);
    release();
    await holder;
    expect((await racers).sort()).toEqual([200, 409]);
    expect((await audits(who.userId)).length - before).toBe(1);
  });

  it("5: a retried identical save after a lost response returns 200 and writes nothing more", async () => {
    const who = await person("retry");
    await save(who, DOC_A, 0);
    const first = await save(who, DOC_B, 1);
    const logged = (await audits(who.userId)).length;
    const retry = await save(who, DOC_B, 1);
    expect(retry.version).toBe(first.version);
    expect((await audits(who.userId)).length).toBe(logged);
  });
});
