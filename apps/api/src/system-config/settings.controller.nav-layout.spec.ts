import { BadRequestException, Logger, type ExecutionContext } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import { EmailService } from "../email/email.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { LockTimeoutError, withAdvisoryLock } from "../common/db-locks";
import { NAV_LAYOUT_CONFIG_KEY } from "./nav-layout-settings";
import { QuickKeysRankCache } from "./quick-keys-rank.cache";
import { QuickKeysSettingsService } from "./quick-keys-settings.service";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";

// IF-7a 7a-2 R-2553: the writer runs under the per-tenant `nav-layout` advisory lock. The real one needs a pg pool, so
// this stand-in keeps its contract: one holder per (family, key) at a time, everyone else waits, then runs.
jest.mock("../common/db-locks", () => {
  const actual = jest.requireActual("../common/db-locks");
  const tails = new Map<string, Promise<unknown>>();
  return {
    ...actual,
    withAdvisoryLock: jest.fn(async (opts: { family: string; key: string }, fn: () => unknown) => {
      const id = `${opts.family}:${opts.key}`;
      const prev = tails.get(id) ?? Promise.resolve();
      let release!: () => void;
      tails.set(
        id,
        prev.then(() => new Promise<void>((r) => (release = r))),
      );
      await prev;
      try {
        return { acquired: true, value: await fn() };
      } finally {
        release();
      }
    }),
  };
});

/**
 * SA-1209 F-1: the sidebar layout through the real controller and the real roles guard. Only the config store (one
 * row per tenant and key) and prisma are stand-ins. Tenants are the placeholders `acme` and `test`.
 */
describe("SettingsController: navLayout (SA-1209 F-1)", () => {
  let controller: SettingsController;
  let tenant: string;
  let store: Map<string, string>;
  let prisma: ReturnType<typeof createMockPrisma>;
  let svcMock: { get: jest.Mock; set: jest.Mock };
  const k = (key: string) => `${tenant}:${key}`;

  beforeEach(async () => {
    tenant = "acme";
    store = new Map();
    prisma = createMockPrisma();
    (prisma as unknown as { getTenantId: () => string }).getTenantId = () => tenant;
    const svc = {
      get: jest.fn(async (key: string) => store.get(k(key)) ?? null),
      set: jest.fn(async (key: string, v: string) => void store.set(k(key), v)),
      getAll: jest.fn(async (prefix: string) =>
        Object.fromEntries(
          [...store.entries()]
            .filter(([sk]) => sk.startsWith(`${tenant}:${prefix}`))
            .map(([sk, v]) => [sk.slice(tenant.length + 1), v]),
        ),
      ),
    };
    svcMock = svc;
    const mod = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { send: jest.fn() } },
        QuickKeysSettingsService,
        QuickKeysRankCache,
      ],
    }).compile();
    controller = mod.get(SettingsController);
  });

  const layout = (pinned: string[] = [], order: string[] = [], hidden: string[] = []) => ({
    pinned,
    order,
    hidden,
  });

  it("an OPERATOR calling PATCH /settings/nav-layout is refused by the roles guard (403)", () => {
    const guard = new RolesGuard(new Reflector());
    const ctx = (role: UserRole) =>
      ({
        getHandler: () => SettingsController.prototype.updateNavLayout,
        getClass: () => SettingsController,
        switchToHttp: () => ({ getRequest: () => ({ user: { role, sub: "u1" } }) }),
      }) as unknown as ExecutionContext;
    expect(guard.canActivate(ctx(UserRole.OPERATOR))).toBe(false);
    expect(guard.canActivate(ctx(UserRole.TENANT_ADMIN))).toBe(true);
  });

  it("the generic PATCH /settings refuses navLayout and the stored value is unchanged", async () => {
    await controller.updateNavLayout(layout(["/invoices"]));
    const before = store.get(k(NAV_LAYOUT_CONFIG_KEY));
    await expect(controller.updateSettings({ navLayout: layout(["/customers"]) })).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      controller.updateSettings({
        [NAV_LAYOUT_CONFIG_KEY]: JSON.stringify(layout(["/customers"])),
      }),
    ).rejects.toThrow(BadRequestException);
    expect(store.get(k(NAV_LAYOUT_CONFIG_KEY))).toBe(before);
    expect((await controller.getSettings()).navLayout.pinned).toEqual(["/invoices"]);
  });

  it("tenant acme pinning /invoices leaves tenant test's read unchanged", async () => {
    await controller.updateNavLayout(layout(["/invoices"]));
    expect((await controller.getSettings()).navLayout.pinned).toEqual(["/invoices"]);
    tenant = "test";
    expect((await controller.getSettings()).navLayout).toEqual(layout());
  });

  it.each([["junk"], ["[1,2]"], ['{"pinned":"/invoices","order":[],"hidden":[]}'], ["{broken"]])(
    "a stored value of %s reads as the default layout, no error",
    async (raw) => {
      store.set(k(NAV_LAYOUT_CONFIG_KEY), raw);
      await expect(controller.getSettings()).resolves.toMatchObject({ navLayout: layout() });
    },
  );

  it("a bare array is refused by the writer (nothing legacy is accepted)", async () => {
    await expect(controller.updateNavLayout(["/invoices"])).rejects.toThrow(BadRequestException);
    expect(store.size).toBe(0);
  });

  it("pinned of 6 hrefs is a 400 and stores nothing; 5 is saved", async () => {
    const six = ["/a", "/b", "/c", "/d", "/e", "/f"];
    await expect(controller.updateNavLayout(layout(six))).rejects.toThrow(BadRequestException);
    expect(store.size).toBe(0);
    await expect(controller.updateNavLayout(layout(six.slice(0, 5)))).resolves.toEqual(
      layout(six.slice(0, 5)),
    );
  });

  it("an href that does not start with one slash is a 400", async () => {
    for (const bad of ["invoices", "//evil.example", ""]) {
      await expect(controller.updateNavLayout(layout([bad]))).rejects.toThrow(BadRequestException);
      await expect(controller.updateNavLayout(layout([], [], [bad]))).rejects.toThrow(
        BadRequestException,
      );
    }
  });

  // ── W-1499 S1 (item 34 S1): one audit row with before and after; a reset is its own action ─────────────
  // Only rows with a settings.navLayout.* action count: the global AuditInterceptor writes its own generic row.
  const navRows = () =>
    (prisma.auditLog.create as jest.Mock).mock.calls
      .map(([args]) => args.data)
      .filter((d) => String(d.action).startsWith("settings.navLayout."));
  const admin = { sub: "u1", tenantId: "acme", role: "TENANT_ADMIN" } as never;

  it("a PATCH that hides /finance/reports writes one audit row with the layout before and after", async () => {
    store.set(k(NAV_LAYOUT_CONFIG_KEY), JSON.stringify(layout(["/invoices"])));
    await controller.updateNavLayout(layout([], [], ["/finance/reports"]), admin);
    expect(navRows()).toEqual([
      {
        tenantId: "acme",
        userId: "u1",
        action: "settings.navLayout.update",
        entityType: "SystemConfig",
        entityId: NAV_LAYOUT_CONFIG_KEY,
        impersonatedBy: null,
        meta: { before: layout(["/invoices"]), after: layout([], [], ["/finance/reports"]) },
      },
    ]);
  });

  it("saving the empty layout over a saved one is recorded as a reset", async () => {
    store.set(k(NAV_LAYOUT_CONFIG_KEY), JSON.stringify(layout(["/invoices"], ["finance"])));
    await controller.updateNavLayout(layout(), admin);
    expect(navRows()).toHaveLength(1);
    expect(navRows()[0]).toMatchObject({
      action: "settings.navLayout.reset",
      meta: { before: layout(["/invoices"], ["finance"]), after: layout() },
    });
  });

  it("a refused PATCH (6 pins) writes no navLayout audit row", async () => {
    const six = ["/a", "/b", "/c", "/d", "/e", "/f"];
    await expect(controller.updateNavLayout(layout(six), admin)).rejects.toThrow(
      BadRequestException,
    );
    expect(navRows()).toEqual([]);
  });

  it("under impersonation the row names the platform admin who really acted", async () => {
    await controller.updateNavLayout(layout(["/orders"]), {
      ...(admin as object),
      impersonatedBy: "sa-1",
    } as never);
    expect(navRows()[0]).toMatchObject({ userId: "u1", impersonatedBy: "sa-1" });
  });

  it("a failed audit write never fails the save", async () => {
    (prisma.auditLog.create as jest.Mock).mockRejectedValueOnce(new Error("db down"));
    await expect(controller.updateNavLayout(layout(["/orders"]), admin)).resolves.toEqual(
      layout(["/orders"]),
    );
    expect(JSON.parse(store.get(k(NAV_LAYOUT_CONFIG_KEY))!)).toEqual(layout(["/orders"]));
  });

  it("R-567 LOW: the failed-audit log names the tenant and the error, code or not", async () => {
    const logged = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    try {
      (prisma.auditLog.create as jest.Mock).mockRejectedValueOnce(new Error("db down"));
      await controller.updateNavLayout(layout(["/orders"]), admin);
      (prisma.auditLog.create as jest.Mock).mockRejectedValueOnce(
        Object.assign(new Error("unique"), { code: "P2002" }),
      );
      await controller.updateNavLayout(layout(["/orders"]), admin);
      const lines = logged.mock.calls.map(([m]) => String(m));
      expect(lines).toEqual([
        expect.stringMatching(/tenant acme.*db down/),
        expect.stringMatching(/tenant acme.*P2002/),
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("the reader drops /settings from hidden and collapses duplicates", async () => {
    await controller.updateNavLayout(
      layout(["/invoices", "/invoices"], ["g"], ["/settings", "/returns"]),
    );
    expect((await controller.getSettings()).navLayout).toEqual(
      layout(["/invoices"], ["g"], ["/returns"]),
    );
  });

  // ── IF-7a 7a-2: GET /settings/nav-layout/previous, the layout before the latest save (one step only) ───────
  type AuditRow = { id: string; tenantId: string; createdAt: Date; [k: string]: unknown };
  let rows: AuditRow[];
  /** A stateful audit table behind the mock: create appends (ids r1, r2, ...), findFirst filters and sorts. */
  const liveAudit = () => {
    rows = [];
    (prisma.auditLog.create as jest.Mock).mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => {
        const n = rows.length + 1;
        rows.push({
          ...data,
          id: `r${n}`,
          tenantId: String(data.tenantId),
          createdAt: new Date(Date.UTC(2026, 11, 7, 0, 0, n)),
        });
      },
    );
    (prisma.auditLog.findFirst as jest.Mock).mockImplementation(
      async (args: {
        where: { tenantId: string; entityId: string; action: { startsWith: string } };
      }) =>
        rows
          .filter(
            (r) =>
              r.tenantId === args.where.tenantId &&
              r.entityId === args.where.entityId &&
              String(r.action).startsWith(args.where.action.startsWith),
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
    );
  };
  const A = layout(["/invoices"]);
  const B = layout(["/customers"]);
  const none = { previous: null, undoOf: null, savedBy: null, savedAt: null };

  it("previous: after save A then save B, the earlier layout A is offered with the id of B's row", async () => {
    liveAudit();
    (prisma.user.findFirst as jest.Mock).mockResolvedValue({ username: "Pat" });
    await controller.updateNavLayout(A, admin);
    await controller.updateNavLayout(B, admin);
    await expect(controller.getPreviousNavLayout()).resolves.toMatchObject({
      previous: A,
      undoOf: "r2",
      savedBy: "Pat",
      savedAt: expect.stringMatching(/^2026-12-07T00:00:02/),
    });
  });

  it("previous: no row is an empty answer, not an error", async () => {
    liveAudit();
    await expect(controller.getPreviousNavLayout()).resolves.toEqual(none);
  });

  it("previous: another tenant's row is never read", async () => {
    liveAudit();
    tenant = "test";
    await controller.updateNavLayout(A, { ...(admin as object), tenantId: "test" } as never);
    tenant = "acme";
    await expect(controller.getPreviousNavLayout()).resolves.toEqual(none);
  });

  it("previous: a reset row counts as the latest save", async () => {
    liveAudit();
    await controller.updateNavLayout(A, admin);
    await controller.updateNavLayout(layout(), admin);
    await expect(controller.getPreviousNavLayout()).resolves.toMatchObject({
      previous: A,
      undoOf: "r2",
    });
  });

  it("previous: a latest row with no usable layout in it is an empty answer", async () => {
    liveAudit();
    await controller.updateNavLayout(A, admin);
    rows.push({
      id: "bad",
      tenantId: "acme",
      createdAt: new Date(Date.UTC(2026, 11, 8)),
      action: "settings.navLayout.update",
      entityId: NAV_LAYOUT_CONFIG_KEY,
      meta: "junk",
    });
    await expect(controller.getPreviousNavLayout()).resolves.toEqual(none);
  });

  it("previous: save A, save B, undo to A, then nothing more to undo (no ping-pong)", async () => {
    liveAudit();
    await controller.updateNavLayout(A, admin);
    await controller.updateNavLayout(B, admin);
    const offer = await controller.getPreviousNavLayout();
    await controller.updateNavLayout({ ...offer.previous!, undoOf: offer.undoOf }, admin);
    expect(JSON.parse(store.get(k(NAV_LAYOUT_CONFIG_KEY))!)).toEqual(A);
    expect(rows[2].meta).toMatchObject({ undoOf: "r2", before: B, after: A });
    await expect(controller.getPreviousNavLayout()).resolves.toEqual(none);
  });

  it("previous: a save whose audit row was lost offers nothing, never a two-step jump", async () => {
    liveAudit();
    await controller.updateNavLayout(A, admin);
    (prisma.auditLog.create as jest.Mock).mockRejectedValueOnce(new Error("db down"));
    await controller.updateNavLayout(B, admin);
    await expect(controller.getPreviousNavLayout()).resolves.toEqual(none);
  });

  it("undoOf is checked by the server: a stale, foreign or mismatched claim is a 409 and saves nothing", async () => {
    liveAudit();
    await controller.updateNavLayout(A, admin);
    await controller.updateNavLayout(B, admin);
    const saved = store.get(k(NAV_LAYOUT_CONFIG_KEY));
    // an older row's id, an id nobody has, and the right id with a layout that is not that row's before
    for (const body of [
      { ...A, undoOf: "r1" },
      { ...A, undoOf: "nope" },
      { ...layout(["/orders"]), undoOf: "r2" },
    ]) {
      await expect(controller.updateNavLayout(body, admin)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          code: "NAV_LAYOUT_CHANGED",
          message: "The menu changed since you opened this page. Reload to see the latest.",
        }),
      });
    }
    expect(store.get(k(NAV_LAYOUT_CONFIG_KEY))).toBe(saved);
    expect(rows).toHaveLength(2);
  });

  it("undoOf: another admin's newer save, or an undo row's own id, is a 409 and saves nothing", async () => {
    liveAudit();
    await controller.updateNavLayout(A, admin);
    await controller.updateNavLayout(B, admin);
    const offer = await controller.getPreviousNavLayout(); // undoOf r2, previous A
    await controller.updateNavLayout(layout(["/orders"]), admin); // r3 lands after the page loaded
    const saved = store.get(k(NAV_LAYOUT_CONFIG_KEY));
    await expect(
      controller.updateNavLayout({ ...offer.previous!, undoOf: offer.undoOf }, admin),
    ).rejects.toMatchObject({ status: 409 });
    expect(store.get(k(NAV_LAYOUT_CONFIG_KEY))).toBe(saved);
    // r4 is an undo of r3; naming r4 (an undo row) is refused too
    const o2 = await controller.getPreviousNavLayout();
    await controller.updateNavLayout({ ...o2.previous!, undoOf: o2.undoOf }, admin);
    await expect(controller.updateNavLayout({ ...B, undoOf: "r4" }, admin)).rejects.toMatchObject({
      status: 409,
    });
  });

  it("two undo clicks for the same row at once: one saves, the other is a 409 (the check and the write are one critical section)", async () => {
    liveAudit();
    await controller.updateNavLayout(A, admin);
    await controller.updateNavLayout(B, admin);
    const offer = await controller.getPreviousNavLayout();
    const body = { ...offer.previous!, undoOf: offer.undoOf };
    const results = await Promise.allSettled([
      controller.updateNavLayout(body, admin),
      controller.updateNavLayout(body, admin),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(rows).toHaveLength(3); // A, B and ONE undo row
    expect(rows.filter((r) => (r.meta as { undoOf?: string }).undoOf === "r2")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409 });
  });

  it("a plain save cannot slip between an undo's check and its write; it takes the same per-business lock", async () => {
    liveAudit();
    await controller.updateNavLayout(A, admin);
    await controller.updateNavLayout(B, admin);
    const offer = await controller.getPreviousNavLayout();
    (withAdvisoryLock as jest.Mock).mockClear();
    await Promise.allSettled([
      controller.updateNavLayout({ ...offer.previous!, undoOf: offer.undoOf }, admin),
      controller.updateNavLayout(layout(["/orders"]), admin),
    ]);
    expect((withAdvisoryLock as jest.Mock).mock.calls.map(([o]) => [o.family, o.key])).toEqual([
      ["nav-layout", "acme"],
      ["nav-layout", "acme"],
    ]);
    // whichever won, the stored menu is exactly the last row's after (no interleave left them apart)
    const last = rows[rows.length - 1].meta as { after: unknown };
    expect(JSON.parse(store.get(k(NAV_LAYOUT_CONFIG_KEY))!)).toEqual(last.after);
  });

  it("a lock that times out is a 409 CONCURRENT_UPDATE and nothing is read or written", async () => {
    liveAudit();
    (withAdvisoryLock as jest.Mock).mockRejectedValueOnce(
      new LockTimeoutError("nav-layout", "acme", 10_000),
    );
    await expect(controller.updateNavLayout(A, admin)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: "CONCURRENT_UPDATE" }),
    });
    expect(svcMock.get).not.toHaveBeenCalled();
    expect(svcMock.set).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.findFirst).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("undoOf from another business's row is refused, and a non-text undoOf is a 400", async () => {
    liveAudit();
    tenant = "test";
    await controller.updateNavLayout(A, { ...(admin as object), tenantId: "test" } as never);
    await controller.updateNavLayout(B, { ...(admin as object), tenantId: "test" } as never);
    tenant = "acme";
    await controller.updateNavLayout(A, admin);
    await controller.updateNavLayout(B, admin);
    // r2 is the other business's newest row; acme's newest is r4
    await expect(controller.updateNavLayout({ ...A, undoOf: "r2" }, admin)).rejects.toMatchObject({
      status: 409,
    });
    await expect(controller.updateNavLayout({ ...A, undoOf: 7 }, admin)).rejects.toThrow(
      BadRequestException,
    );
  });

  it("previous: the read is TENANT_ADMIN only, like the save", () => {
    const guard = new RolesGuard(new Reflector());
    const ctx = (role: UserRole) =>
      ({
        getHandler: () => SettingsController.prototype.getPreviousNavLayout,
        getClass: () => SettingsController,
        switchToHttp: () => ({ getRequest: () => ({ user: { role, sub: "u1" } }) }),
      }) as unknown as ExecutionContext;
    expect(guard.canActivate(ctx(UserRole.OPERATOR))).toBe(false);
    expect(guard.canActivate(ctx(UserRole.TENANT_ADMIN))).toBe(true);
  });
});
