import { HttpException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { SURFACE_LAYOUT_RESET_DOC } from "@routeflow/types";
import {
  assertMayWriteOwnLayout,
  LAYOUT_RESET_DOC,
  pickLayoutRow,
  SurfaceLayoutStore,
  type LayoutWriter,
} from "./surface-layout-store";

/**
 * W-1497 PR-A: the one writer of SurfaceLayout, its compare-and-set rules (A1-A3, A7) and the support marker, with the
 * database replaced by an in-memory stand-in that keeps Postgres' contract: a unique key, a version-guarded
 * `updateMany`, and `createMany` that skips a duplicate. The real-Postgres twin is surface-layout-store.db.spec.ts.
 * Tenants and people are placeholders (`acme`).
 */
type Row = {
  id: string;
  tenantId: string;
  surface: string;
  scope: string;
  scopeId: string;
  doc: unknown;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};
type Key = { tenantId: string; surface: string; scope: string; scopeId: string };

function fakeDb() {
  const rows: Row[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const staffLinks = new Map<string, string | null>(); // userId -> staffRoleId
  const staffRoles = new Set<string>();
  const find = (k: Key) =>
    rows.find(
      (r) =>
        r.tenantId === k.tenantId &&
        r.surface === k.surface &&
        r.scope === k.scope &&
        r.scopeId === k.scopeId,
    );
  const later = () => Promise.resolve(); // yields, so two saves really interleave
  const surfaceLayout = {
    findUnique: jest.fn(async (a: { where: { tenantId_surface_scope_scopeId: Key } }) => {
      await later();
      const r = find(a.where.tenantId_surface_scope_scopeId);
      return r ? { ...r } : null;
    }),
    findMany: jest.fn(
      async (a: { where: { tenantId: string; surface: string; OR: Array<Partial<Key>> } }) => {
        await later();
        return rows
          .filter(
            (r) =>
              r.tenantId === a.where.tenantId &&
              r.surface === a.where.surface &&
              a.where.OR.some((o) => o.scope === r.scope && o.scopeId === r.scopeId),
          )
          .map((r) => ({ ...r }));
      },
    ),
    createMany: jest.fn(async (a: { data: Array<Key & { doc: unknown; version: number }> }) => {
      await later();
      let count = 0;
      for (const d of a.data) {
        if (find(d)) continue; // skipDuplicates
        rows.push({
          ...d,
          id: `row-${rows.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        count += 1;
      }
      return { count };
    }),
    updateMany: jest.fn(
      async (a: { where: Key & { version: number }; data: { doc: unknown; version: number } }) => {
        await later();
        const r = find(a.where);
        if (!r || r.version !== a.where.version) return { count: 0 };
        Object.assign(r, a.data, { updatedAt: new Date() });
        return { count: 1 };
      },
    ),
  };
  const db = {
    surfaceLayout,
    auditLog: {
      create: jest.fn(async (a: { data: Record<string, unknown> }) => void audits.push(a.data)),
    },
    user: {
      findFirst: jest.fn(async (a: { where: { id: string } }) =>
        staffLinks.has(a.where.id) ? { staffRoleId: staffLinks.get(a.where.id) } : null,
      ),
    },
    staffRole: {
      findFirst: jest.fn(async (a: { where: { id: string } }) =>
        staffRoles.has(a.where.id) ? { id: a.where.id } : null,
      ),
    },
    forTenant: () => db,
    tenantTransaction: <T>(fn: (tx: typeof db) => Promise<T>) => fn(db),
    getTenantId: () => "acme",
  };
  return { db, rows, audits, staffLinks, staffRoles };
}

const code = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return (e as HttpException).getResponse();
  }
};
const message = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    const r = (e as HttpException).getResponse() as { message?: string } | string;
    return typeof r === "string" ? r : (r.message ?? "");
  }
};
const status = async (p: Promise<unknown>): Promise<number | string> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return (e as HttpException).getStatus();
  }
};

describe("SurfaceLayoutStore (W-1497 PR-A)", () => {
  let store: SurfaceLayoutStore;
  let f: ReturnType<typeof fakeDb>;
  const op: LayoutWriter = { tenantId: "acme", userId: "u-op1", role: UserRole.OPERATOR };
  const save = (doc: unknown, expectedVersion: number, who: LayoutWriter = op) =>
    store.saveOwnDashboard(who, { doc, expectedVersion });
  const docA = { widgets: ["pipeline", "ar-aging"], hidden: ["low-stock"] };
  const docB = { widgets: ["ar-aging", "pipeline"], hidden: [] };

  beforeEach(async () => {
    f = fakeDb();
    const mod = await Test.createTestingModule({
      providers: [SurfaceLayoutStore, { provide: PrismaService, useValue: f.db }],
    }).compile();
    store = mod.get(SurfaceLayoutStore);
  });

  it("an unknown widget id is stored (200); GET returns it raw with its version and updatedAt", async () => {
    const doc = { widgets: ["pipeline", "not-a-widget"], hidden: [], future: { a: 1 } };
    const saved = await save(doc, 0);
    expect(saved).toMatchObject({ doc, version: 1, changedBySupportAt: null });
    const got = await store.readDashboard(op);
    expect(got.source).toBe("USER");
    expect(got.user).toMatchObject({ scopeId: "u-op1", doc, version: 1 });
    expect(got.user?.updatedAt).toEqual(expect.stringMatching(/^\d{4}-\d\d-\d\dT/));
  });

  it("A1: create writes version 1; a second expected-0 save gets 409 and writes nothing", async () => {
    await save(docA, 0);
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]?.version).toBe(1);
    expect(await code(save(docB, 0))).toMatchObject({ code: "LAYOUT_VERSION_CONFLICT" });
    expect(await status(save(docB, 0))).toBe(409);
    expect(f.rows[0]?.doc).toEqual(docA);
  });

  it("A2: reset keeps the row, stores the tombstone and bumps the version; a version read before it never matches again", async () => {
    await save(docA, 0); // v1
    const reset = await save(null, 1); // v2, tombstone
    expect(f.rows).toHaveLength(1);
    expect(reset).toMatchObject({ doc: { reset: true }, version: 2 });
    await save(docB, 2); // v3: a new save after the reset
    expect(await code(save(docA, 1))).toMatchObject({ code: "LAYOUT_VERSION_CONFLICT" });
    expect(await code(save(docA, 2))).toMatchObject({ code: "LAYOUT_VERSION_CONFLICT" });
    expect(f.rows[0]).toMatchObject({ doc: docB, version: 3 });
  });

  it("two saves on version 3: exactly one 200, one 409, one new audit row", async () => {
    await save(docA, 0);
    await save(docB, 1);
    await save(docA, 2); // now at version 3
    const auditsBefore = f.audits.length;
    const results = await Promise.allSettled([
      save({ widgets: ["pipeline"], hidden: [] }, 3),
      save({ widgets: ["route-runs"], hidden: [] }, 3),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((lost.reason as HttpException).getStatus()).toBe(409);
    expect(f.rows[0]?.version).toBe(4);
    expect(f.audits.length - auditsBefore).toBe(1);
  });

  it("A3: a retried identical save after a lost response returns 200 with the row and no second audit row", async () => {
    await save(docA, 0);
    const first = await save(docB, 1);
    const audits = f.audits.length;
    const retry = await save(docB, 1); // the response was lost; the client sends the same request again
    expect(retry).toMatchObject({ doc: docB, version: first.version });
    expect(f.rows[0]?.version).toBe(2);
    expect(f.audits.length).toBe(audits);
    // a different doc on the same stale version is a real conflict, not a replay
    expect(await code(save(docA, 1))).toMatchObject({ code: "LAYOUT_VERSION_CONFLICT" });
  });

  it("an impersonated save writes the person's own row, one audit row naming support, and a marker GET shows", async () => {
    const support: LayoutWriter = { ...op, impersonatedBy: "sa-support1" };
    const saved = await save(docA, 0, support);
    expect(saved.changedBySupportAt).toEqual(expect.stringMatching(/^\d{4}-\d\d-\d\dT/));
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]).toMatchObject({ scope: "USER", scopeId: "u-op1", tenantId: "acme" });
    expect(f.audits).toHaveLength(1);
    expect(f.audits[0]).toMatchObject({
      action: "layout.dashboard.update",
      entityType: "SurfaceLayout",
      userId: "u-op1",
      impersonatedBy: "sa-support1",
    });
    const got = await store.readDashboard(op);
    expect(got.user?.changedBySupportAt).toBe(saved.changedBySupportAt);
    expect(got.user?.doc).toEqual(docA); // the marker is not part of the doc the client resolves
    // the person's own next save clears it, and a client cannot forge it
    const own = await save({ ...docB, changedBySupportAt: "2020-01-01T00:00:00.000Z" }, 1);
    expect(own.changedBySupportAt).toBeNull();
    expect(own.doc).toEqual(docB);
  });

  it("A7: the role slot is the person's StaffRole when it exists, else builtin:<role>", async () => {
    expect((await store.readDashboard(op)).roleScopeId).toBe("builtin:OPERATOR");
    f.staffLinks.set("u-op1", "role-gone"); // linked to a role that no longer exists
    expect((await store.readDashboard(op)).roleScopeId).toBe("builtin:OPERATOR");
    f.staffRoles.add("role-gone");
    expect((await store.readDashboard(op)).roleScopeId).toBe("role-gone");
    expect(
      (await store.readDashboard({ ...op, userId: "u-adm", role: UserRole.TENANT_ADMIN }))
        .roleScopeId,
    ).toBe("builtin:TENANT_ADMIN");
  });

  it("A4/A8: GET names the winner: USER, else ROLE, else the built-in default", async () => {
    expect(await store.readDashboard(op)).toMatchObject({
      source: "BUILT_IN",
      user: null,
      role: null,
    });
    f.rows.push({
      id: "r-role",
      tenantId: "acme",
      surface: "DASHBOARD",
      scope: "ROLE",
      scopeId: "builtin:OPERATOR",
      doc: docB,
      version: 4,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(await store.readDashboard(op)).toMatchObject({
      source: "ROLE",
      user: null,
      role: { doc: docB, version: 4 },
    });
    await save(docA, 0);
    expect(await store.readDashboard(op)).toMatchObject({ source: "USER", user: { version: 1 } });
  });

  it("A5/A6: no business is LAYOUT_NO_TENANT; a driver or buyer is LAYOUT_ROLE_NOT_ALLOWED; both 403", async () => {
    expect(
      await code(Promise.resolve().then(() => assertMayWriteOwnLayout(null, UserRole.OPERATOR))),
    ).toMatchObject({
      code: "LAYOUT_NO_TENANT",
    });
    for (const role of [UserRole.DRIVER, UserRole.CUSTOMER, UserRole.SUPER_ADMIN]) {
      const p = save(docA, 0, { ...op, role });
      expect(await status(p)).toBe(403);
      expect(await code(save(docA, 0, { ...op, role }))).toMatchObject({
        code: "LAYOUT_ROLE_NOT_ALLOWED",
      });
    }
    expect(f.rows).toHaveLength(0);
  });

  it("a bad body is a 400 and nothing is written", async () => {
    for (const [doc, v] of [
      [["pipeline"], 0],
      ["text", 0],
      [{ widgets: "x".repeat(40_000) }, 0],
      [docA, -1],
      [docA, 1.5],
    ] as const) {
      expect(await status(save(doc, v))).toBe(400);
    }
    expect(await status(store.saveOwnDashboard(op, { expectedVersion: 0 }))).toBe(400); // no doc at all
    expect(f.rows).toHaveLength(0);
  });
  it("G4: write() is generic: a ROLE key gets version 1, the tombstone reset, the replay-200, the 409 and one audit row", async () => {
    const role = {
      tenantId: "acme",
      surface: "DASHBOARD" as const,
      scope: "ROLE" as const,
      scopeId: "builtin:OPERATOR",
      actor: { userId: "u-adm1" },
      audit: { update: "layout.dashboard.update", reset: "layout.dashboard.reset" } as const,
    };
    const w = (doc: unknown, expectedVersion: number) =>
      store.write({ ...role, doc, expectedVersion });
    expect(await w(docA, 0)).toMatchObject({ scopeId: "builtin:OPERATOR", version: 1 });
    expect(f.rows[0]).toMatchObject({ scope: "ROLE", scopeId: "builtin:OPERATOR" });
    expect(await code(w(docB, 0))).toMatchObject({ code: "LAYOUT_VERSION_CONFLICT" });
    expect(await w(null, 1)).toMatchObject({ doc: { reset: true }, version: 2 });
    expect(await w(null, 1)).toMatchObject({ version: 2 }); // the lost-response retry
    expect(f.rows).toHaveLength(1);
    expect(f.audits.map((a) => a.action)).toEqual([
      "layout.dashboard.update",
      "layout.dashboard.reset",
    ]);
    expect(f.audits[0]).toMatchObject({ userId: "u-adm1", entityType: "SurfaceLayout" });
  });

  it("the picker passes over a reset (tombstone) row: GET after a USER reset names the next source", async () => {
    expect(pickLayoutRow({ doc: LAYOUT_RESET_DOC }, { doc: docB }, null).source).toBe("ROLE");
    expect(pickLayoutRow({ doc: LAYOUT_RESET_DOC }, null, null)).toEqual({
      source: "BUILT_IN",
      row: null,
    });
    await save(docA, 0);
    await save(null, 1); // reset: the row stays (version 2) but no longer wins
    expect(await store.readDashboard(op)).toMatchObject({
      source: "BUILT_IN",
      user: { version: 2, doc: { reset: true } },
    });
    f.rows.push({
      id: "r-role",
      tenantId: "acme",
      surface: "DASHBOARD",
      scope: "ROLE",
      scopeId: "builtin:OPERATOR",
      doc: docB,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect((await store.readDashboard(op)).source).toBe("ROLE");
  });

  it("the API's reset marker literal equals the shared-types copy", () => {
    expect(LAYOUT_RESET_DOC).toEqual(SURFACE_LAYOUT_RESET_DOC);
    expect(JSON.stringify(LAYOUT_RESET_DOC)).toBe('{"reset":true}');
  });

  describe("G6 doc limits: 4096 bytes, 32 widget ids, 64 characters an id (each a 400, nothing written)", () => {
    const ids = (n: number, len = 8) =>
      Array.from({ length: n }, (_, i) => `w${i}`.padEnd(len, "x"));
    it("more than 4096 bytes serialized", async () => {
      expect(await status(save({ note: "x".repeat(4096) }, 0))).toBe(400);
      expect(await message(save({ note: "x".repeat(4096) }, 0))).toMatch(/4096 bytes/);
      expect(f.rows).toHaveLength(0);
    });
    it("more than 32 widget ids across the lists", async () => {
      const over = { widgets: ids(17), hidden: ids(16) }; // 33
      expect(await status(save(over, 0))).toBe(400);
      expect(await message(save(over, 0))).toMatch(/at most 32/);
      expect(f.rows).toHaveLength(0);
    });
    it("an id longer than 64 characters", async () => {
      const long = { widgets: ["x".repeat(65)], hidden: [] };
      expect(await status(save(long, 0))).toBe(400);
      expect(await message(save(long, 0))).toMatch(/64 characters/);
      expect(f.rows).toHaveLength(0);
    });
    it("the limits themselves are accepted: 32 ids of 64 characters, under 4096 bytes", async () => {
      const edge = { widgets: ids(20, 64), hidden: ids(12, 64) };
      expect(Buffer.byteLength(JSON.stringify(edge))).toBeLessThanOrEqual(4096);
      expect(await save(edge, 0)).toMatchObject({ version: 1 });
    });
  });

  it("write() refuses a target row that belongs to another business, for a personal and a role key, before any write", async () => {
    const foreign = {
      id: "r-x",
      tenantId: "globex",
      surface: "DASHBOARD",
      scope: "USER",
      scopeId: "u-op1",
      doc: docA,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    for (const [scope, scopeId] of [
      ["USER", "u-op1"],
      ["ROLE", "builtin:OPERATOR"],
    ] as const) {
      // a client that lost its tenant filter hands back the other business's row
      f.db.surfaceLayout.findUnique.mockResolvedValueOnce({ ...foreign, scope, scopeId });
      const err = store.write({
        tenantId: "acme",
        surface: "DASHBOARD" as never,
        scope: scope as never,
        scopeId,
        doc: docB,
        expectedVersion: 1,
        actor: { userId: "u-op1" },
        audit: { update: "layout.dashboard.update", reset: "layout.dashboard.reset" },
      });
      expect(await status(err)).toBe(404);
    }
    expect(f.db.surfaceLayout.updateMany).not.toHaveBeenCalled();
    expect(f.db.surfaceLayout.createMany).not.toHaveBeenCalled();
    expect(f.audits).toHaveLength(0);
  });

  it("write() refuses a tenant that is not the request's, on the create and the update path, before any query", async () => {
    for (const expectedVersion of [0, 1]) {
      const err = store.write({
        tenantId: "globex",
        surface: "DASHBOARD" as never,
        scope: "ROLE" as never,
        scopeId: "builtin:OPERATOR",
        doc: docB,
        expectedVersion,
        actor: { userId: "u-op1" },
        audit: { update: "layout.dashboard.update", reset: "layout.dashboard.reset" },
      });
      expect(await status(err)).toBe(404);
    }
    expect(f.db.surfaceLayout.findUnique).not.toHaveBeenCalled();
    expect(f.db.surfaceLayout.createMany).not.toHaveBeenCalled();
    expect(f.db.surfaceLayout.updateMany).not.toHaveBeenCalled();
    expect(f.rows).toHaveLength(0);
    expect(f.audits).toHaveLength(0);
  });
});
