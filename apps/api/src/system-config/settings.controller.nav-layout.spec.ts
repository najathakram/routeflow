import { BadRequestException, Logger, type ExecutionContext } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import { EmailService } from "../email/email.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { NAV_LAYOUT_CONFIG_KEY } from "./nav-layout-settings";
import { QuickKeysRankCache } from "./quick-keys-rank.cache";
import { QuickKeysSettingsService } from "./quick-keys-settings.service";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";

/**
 * SA-1209 F-1: the sidebar layout through the real controller and the real roles guard. Only the config store (one
 * row per tenant and key) and prisma are stand-ins. Tenants are the placeholders `acme` and `test`.
 */
describe("SettingsController: navLayout (SA-1209 F-1)", () => {
  let controller: SettingsController;
  let tenant: string;
  let store: Map<string, string>;
  let prisma: ReturnType<typeof createMockPrisma>;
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

  // ── IF-7a 7a-2: GET /settings/nav-layout/previous, the layout before the latest save ───────────────────
  type Row = {
    tenantId: string;
    action: string;
    entityId: string;
    createdAt: Date;
    meta: unknown;
  };
  const seedRows = (rows: Row[]) =>
    (prisma.auditLog.findFirst as jest.Mock).mockImplementation(
      async (args: {
        where: { tenantId: string; entityId: string; action: { startsWith: string } };
      }) =>
        rows
          .filter(
            (r) =>
              r.tenantId === args.where.tenantId &&
              r.entityId === args.where.entityId &&
              r.action.startsWith(args.where.action.startsWith),
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
    );
  const row = (t: string, sec: number, before: unknown, action = "settings.navLayout.update") => ({
    tenantId: t,
    action,
    entityId: NAV_LAYOUT_CONFIG_KEY,
    createdAt: new Date(Date.UTC(2026, 11, 7, 0, 0, sec)),
    meta: { before, after: layout() },
  });

  it("previous: the latest settings.navLayout row's before is returned", async () => {
    seedRows([
      row("acme", 1, layout(["/orders"])),
      row("acme", 3, layout(["/invoices"])),
      row("acme", 2, layout(["/customers"])),
    ]);
    await expect(controller.getPreviousNavLayout()).resolves.toEqual({
      previous: layout(["/invoices"]),
    });
  });

  it("previous: no row is an empty answer, not an error", async () => {
    seedRows([]);
    await expect(controller.getPreviousNavLayout()).resolves.toEqual({ previous: null });
  });

  it("previous: another tenant's row is never read", async () => {
    seedRows([row("test", 5, layout(["/orders"]))]);
    await expect(controller.getPreviousNavLayout()).resolves.toEqual({ previous: null });
  });

  it("previous: a reset row counts, and a row with no usable before is an empty answer", async () => {
    seedRows([row("acme", 1, layout(["/orders"]), "settings.navLayout.reset")]);
    await expect(controller.getPreviousNavLayout()).resolves.toEqual({
      previous: layout(["/orders"]),
    });
    seedRows([row("acme", 1, "junk")]);
    await expect(controller.getPreviousNavLayout()).resolves.toEqual({ previous: null });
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
