import "reflect-metadata";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AuditService } from "../audit/audit.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import {
  NON_EDITABLE_PERMISSION_GROUPS,
  OperatorPermissionsWriter,
} from "../auth/permissions/operator-permissions-write";
import { ENFORCED_NOW } from "../auth/permissions/enforced-now";
import { ALL_PERMISSION_GROUPS } from "../auth/permissions/operator-permissions.service";
import { GROUP_INTRODUCED } from "@routeflow/types";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { UsersController } from "./users.controller";
import { UsersService } from "./users.service";

/** W-1496 T0: GET/PUT /users/:id/permissions. Account admin only, tenant scoped, compare-and-set, one audit row. */
const ALL = [
  "ORDERS", "DISPATCH", "CUSTOMERS", "CATALOG", "PRICING", "REGULATED", "FINANCE",
  "NOTIFICATIONS", "REPORTS", "BAD_DEBT", "COUNTER",
]; // prettier-ignore
const EDITABLE = ALL_PERMISSION_GROUPS.filter((g) => !["PAYMENT_SPLIT"].includes(g));
const VIEW_EXTRA = {
  editable: EDITABLE,
  locked: [],
  enforcedNow: ENFORCED_NOW,
  access: "EVERYTHING",
  mayChangePrices: false,
};
const without = (...off: string[]) => ALL.filter((g) => !off.includes(g));
const row = (denied: string[] = [], version = 0) => ({
  role: "OPERATOR", status: "ACTIVE", isAdmin: false, canActAsDriver: false,
  deniedPermissionGroups: denied, permissionsVersion: version,
  forcePasswordChange: false, failedLoginAttempts: 0, lockedUntil: null,
}); // prettier-ignore

describe("PUT/GET /users/:id/permissions (W-1496 T0)", () => {
  let app: INestApplication;
  let prisma: ReturnType<typeof createMockPrisma>;
  let caller: Record<string, unknown>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    prisma.getTenantId.mockReturnValue("t1");
    caller = { sub: "admin1", username: "boss", role: "TENANT_ADMIN", tenantId: "t1" };
    prisma.user.findFirst.mockResolvedValue({ role: "OPERATOR" });
    prisma.user.updateMany.mockResolvedValue({ count: 1 });
    prisma.auditLog.create.mockResolvedValue({});
    const mod = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        OperatorPermissionsService,
        OperatorPermissionsWriter,
        { provide: PrismaService, useValue: prisma },
        { provide: UsersService, useValue: {} },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          ctx.switchToHttp().getRequest().user = caller;
          return true;
        },
      })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    await listenOnLoopback(app);
  });
  afterEach(() => app.close());

  const put = (body: unknown) =>
    request(app.getHttpServer())
      .put("/users/op1/permissions")
      .send(body as object);
  // before (locked read), then after (read back)
  const stored = (before: ReturnType<typeof row>, after = before) =>
    prisma.user.findUnique.mockResolvedValueOnce(before).mockResolvedValueOnce(after);

  it("an admin switches Reports and Bad debts off: CAS write, version bumped, one audit row", async () => {
    stored(row([]), row(["REPORTS", "BAD_DEBT"], 1));
    const res = await put({
      drawn: ALL,
      granted: without("REPORTS", "BAD_DEBT"),
      expectedVersion: 0,
    }).expect(200);
    expect(res.body).toEqual({
      ...VIEW_EXTRA,
      groups: without("REPORTS", "BAD_DEBT"),
      version: 1,
      mode: "shadow",
    });
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: "op1", role: "OPERATOR", permissionsVersion: 0 },
      data: {
        deniedPermissionGroups: ["REPORTS", "BAD_DEBT"],
        permissionsVersion: { increment: 1 },
      },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t1",
      action: "user.permissions-changed",
    });
  });

  it("a stale expectedVersion is a 409 carrying the current version; nothing written, no audit row", async () => {
    stored(row([], 3));
    const res = await put({ drawn: ALL, granted: without("REPORTS"), expectedVersion: 0 }).expect(
      409,
    );
    expect(res.body).toMatchObject({ code: "PERMISSIONS_VERSION_CONFLICT", version: 3 });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it("a write that loses the CAS race (count 0) is a 409", async () => {
    stored(row([]));
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    await put({ drawn: ALL, granted: without("REPORTS"), expectedVersion: 0 }).expect(409);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it("F4: Selling & orders off is stored, not refused: 200, the version goes up one, one audit row (W-2229)", async () => {
    stored(row([]), row(["ORDERS"], 1));
    const res = await put({ drawn: ALL, granted: without("ORDERS"), expectedVersion: 0 }).expect(
      200,
    );
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: "op1", role: "OPERATOR", permissionsVersion: 0 },
      data: { deniedPermissionGroups: ["ORDERS"], permissionsVersion: { increment: 1 } },
    });
    expect(res.body.version).toBe(1);
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it("F3: Counter off is stored: the version goes up one and one audit row is written (W-2229)", async () => {
    stored(row([]), row(["COUNTER"], 1));
    const res = await put({ drawn: ALL, granted: without("COUNTER"), expectedVersion: 0 }).expect(
      200,
    );
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: "op1", role: "OPERATOR", permissionsVersion: 0 },
      data: { deniedPermissionGroups: ["COUNTER"], permissionsVersion: { increment: 1 } },
    });
    expect(res.body.version).toBe(1);
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it("F5: Counter off leaves every other stored denial as it was and does not touch Selling & orders (W-2229)", async () => {
    stored(row(["REPORTS"]), row(["REPORTS", "COUNTER"], 1));
    await put({ drawn: ALL, granted: without("COUNTER", "REPORTS"), expectedVersion: 0 }).expect(
      200,
    );
    expect(prisma.user.updateMany.mock.calls[0][0].data.deniedPermissionGroups).toEqual([
      "REPORTS",
      "COUNTER",
    ]);
  });

  it("F5: Selling & orders off leaves every other stored denial as it was and does not touch Counter (W-2229)", async () => {
    stored(row(["REPORTS"]), row(["REPORTS", "ORDERS"], 1));
    await put({ drawn: ALL, granted: without("ORDERS", "REPORTS"), expectedVersion: 0 }).expect(
      200,
    );
    expect(prisma.user.updateMany.mock.calls[0][0].data.deniedPermissionGroups).toEqual([
      "ORDERS",
      "REPORTS",
    ]);
  });

  it("F6: a save that draws and grants Counter clears a stored Counter denial (W-2229)", async () => {
    stored(row(["COUNTER", "REPORTS"]), row(["REPORTS"], 1));
    await put({ drawn: ALL, granted: without("REPORTS"), expectedVersion: 0 }).expect(200);
    expect(prisma.user.updateMany.mock.calls[0][0].data.deniedPermissionGroups).toEqual([
      "REPORTS",
    ]);
  });

  it("PAYMENT_SPLIT (not drawn) keeps its stored state: a save that omits it does not deny it", async () => {
    stored(row(), row(["REPORTS"], 1));
    await put({ drawn: ALL, granted: without("REPORTS"), expectedVersion: 0 }).expect(200);
    expect(prisma.user.updateMany.mock.calls[0][0].data.deniedPermissionGroups).toEqual([
      "REPORTS",
    ]);
  });

  it("a write that changes nothing writes nothing and keeps the version", async () => {
    stored(row(["REPORTS"], 2));
    const res = await put({ drawn: ALL, granted: without("REPORTS"), expectedVersion: 2 }).expect(
      200,
    );
    expect(res.body.version).toBe(2);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it("an unknown or duplicate group is a 400 with no write", async () => {
    await put({ drawn: ALL, granted: [...ALL, "WAREHOUSE"], expectedVersion: 0 }).expect(400);
    await put({ drawn: ALL, granted: [...ALL, "ORDERS"], expectedVersion: 0 }).expect(400);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("an admin, driver or customer target is a 400 PERMISSIONS_TARGET_NOT_OPERATOR; no write", async () => {
    prisma.user.findFirst.mockResolvedValue({ role: "TENANT_ADMIN" });
    const res = await put({ drawn: ALL, granted: ALL, expectedVersion: 0 }).expect(400);
    expect(res.body.code).toBe("PERMISSIONS_TARGET_NOT_OPERATOR");
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("tenant scope: a user the tenant proxy cannot see is a 404 on both verbs; no write", async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    await put({ drawn: ALL, granted: ALL, expectedVersion: 0 }).expect(404);
    await request(app.getHttpServer()).get("/users/other-tenant-user/permissions").expect(404);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    // the lookups ran through the tenant-scoped client, never the bare model with an id alone
    expect(prisma.forTenant).toHaveBeenCalled();
    expect(prisma.tenantTransaction).toHaveBeenCalled();
  });

  it("admin-only: an operator gets 403 on GET and PUT, and nothing is read or written", async () => {
    caller = { sub: "op9", username: "op", role: "OPERATOR", tenantId: "t1" };
    await put({ drawn: ALL, granted: ALL, expectedVersion: 0 }).expect(403);
    await request(app.getHttpServer()).get("/users/op1/permissions").expect(403);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
  });

  it("GET gives an operator's held groups and version for the editor", async () => {
    prisma.user.findFirst.mockResolvedValue({
      role: "OPERATOR",
      deniedPermissionGroups: ["REPORTS"],
      permissionsVersion: 4,
    });
    const res = await request(app.getHttpServer()).get("/users/op1/permissions").expect(200);
    expect(res.body).toEqual({
      ...VIEW_EXTRA,
      groups: without("REPORTS"),
      version: 4,
      mode: "shadow",
    });
  });
  it("a stale expectedVersion with a body that changes nothing is still a 409, not a silent 200", async () => {
    stored(row(["REPORTS"], 5));
    const res = await put({ drawn: ALL, granted: without("REPORTS"), expectedVersion: 4 }).expect(
      409,
    );
    expect(res.body).toMatchObject({ code: "PERMISSIONS_VERSION_CONFLICT", version: 5 });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("no tenant context (a platform super admin) is a clean 403 on both verbs; nothing read or written", async () => {
    prisma.getTenantId.mockReturnValue(null);
    caller = { sub: "sa1", username: "root", role: "SUPER_ADMIN", tenantId: null };
    await put({ drawn: ALL, granted: ALL, expectedVersion: 0 }).expect(403);
    await request(app.getHttpServer()).get("/users/op1/permissions").expect(403);
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it("a write keeps the stored state of every group the client did not draw", async () => {
    stored(row([]), row(["BAD_DEBT"], 1));
    await put({
      drawn: without("REPORTS"),
      granted: without("REPORTS", "BAD_DEBT"),
      expectedVersion: 0,
    }).expect(200);
    expect(prisma.user.updateMany.mock.calls[0][0].data.deniedPermissionGroups).toEqual([
      "BAD_DEBT",
    ]);
  });

  it("a write whose granted omits COUNTER from a client that never drew it keeps COUNTER held", async () => {
    stored(row([]), row(["REPORTS"], 1));
    await put({
      drawn: without("COUNTER"),
      granted: without("COUNTER", "REPORTS"),
      expectedVersion: 0,
    }).expect(200);
    expect(prisma.user.updateMany.mock.calls[0][0].data.deniedPermissionGroups).toEqual([
      "REPORTS",
    ]);
  });

  it("a body with no drawn list is a 400 with no read, write or audit", async () => {
    await put({ granted: ALL, expectedVersion: 0 }).expect(400);
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it("a granted group outside drawn is a 400 with no read, write or audit", async () => {
    await put({ drawn: without("REPORTS"), granted: ALL, expectedVersion: 0 }).expect(400);
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it("GET returns the server's editable and locked lists; with the non-editable groups they cover every group once", async () => {
    prisma.user.findFirst.mockResolvedValue(row());
    const { body } = await request(app.getHttpServer()).get("/users/op1/permissions").expect(200);
    expect(body.editable).toEqual(EDITABLE);
    expect(body.editable).toEqual(expect.arrayContaining(["ORDERS", "COUNTER"])); // F1
    expect(body.locked).toEqual([]);
    const all = [...body.editable, ...body.locked, ...NON_EDITABLE_PERMISSION_GROUPS];
    expect([...all].sort()).toEqual([...ALL_PERMISSION_GROUPS].sort());
  });

  it("GET and PUT return enforcedNow from the one constant", async () => {
    prisma.user.findFirst.mockResolvedValue(row());
    const got = await request(app.getHttpServer()).get("/users/op1/permissions").expect(200);
    expect(got.body.enforcedNow).toEqual(ENFORCED_NOW);
    stored(row([]), row([]));
    const put1 = await put({ drawn: ALL, granted: ALL, expectedVersion: 0 }).expect(200);
    expect(put1.body.enforcedNow).toEqual(ENFORCED_NOW);
  });

  it("F2: locked is empty on GET and on PUT (W-2229)", async () => {
    prisma.user.findFirst.mockResolvedValue(row());
    const got = await request(app.getHttpServer()).get("/users/op1/permissions").expect(200);
    expect(got.body.locked).toEqual([]);
    stored(row([]), row([], 0));
    const res = await put({ drawn: ALL, granted: ALL, expectedVersion: 0 }).expect(200);
    expect(res.body.locked).toEqual([]);
  });

  it("F7: the non-editable groups are PAYMENT_SPLIT alone, and GET lists Counter as editable (W-2229)", async () => {
    expect([...NON_EDITABLE_PERMISSION_GROUPS]).toEqual(["PAYMENT_SPLIT"]);
    prisma.user.findFirst.mockResolvedValue(row());
    const { body } = await request(app.getHttpServer()).get("/users/op1/permissions").expect(200);
    expect(body.editable).toContain("COUNTER");
  });

  it("the API's non-editable set equals the groups the shared registry marks editable: false", () => {
    const shared = Object.entries(GROUP_INTRODUCED)
      .filter(([, v]) => !v.editable)
      .map(([k]) => k)
      .sort();
    expect([...NON_EDITABLE_PERMISSION_GROUPS].sort()).toEqual(shared);
  });

  it("a stored ORDERS denial is cleared by a save that draws and grants ORDERS (W-2228 repair)", async () => {
    stored(row(["ORDERS", "REPORTS"]), row(["REPORTS"], 1));
    await put({ drawn: ALL, granted: without("REPORTS"), expectedVersion: 0 }).expect(200);
    expect(prisma.user.updateMany.mock.calls[0][0].data.deniedPermissionGroups).toEqual([
      "REPORTS",
    ]);
  });

  it("PAYMENT_SPLIT drawn but not granted stays ON: a non-editable group is never moved", async () => {
    stored(row(), row(["REPORTS"], 1));
    await put({
      drawn: ALL_PERMISSION_GROUPS,
      granted: ALL_PERMISSION_GROUPS.filter((g) => g !== "REPORTS" && g !== "PAYMENT_SPLIT"),
      expectedVersion: 0,
    }).expect(200);
    expect(prisma.user.updateMany.mock.calls[0][0].data.deniedPermissionGroups).toEqual([
      "REPORTS",
    ]);
  });

  it("an unknown value in drawn is a 400 with no write", async () => {
    await put({ drawn: [...ALL, "WAREHOUSE"], granted: ALL, expectedVersion: 0 }).expect(400);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("granted naming a group that drawn does not is a 400 PERMISSIONS_GRANTED_NOT_DRAWN in plain words", async () => {
    const res = await put({
      drawn: ["REPORTS"],
      granted: ["REPORTS", "BAD_DEBT"],
      expectedVersion: 0,
    }).expect(400);
    expect(res.body).toMatchObject({
      code: "PERMISSIONS_GRANTED_NOT_DRAWN",
      message: "Turn on only the groups shown on the screen.",
    });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });
});
