/**
 * B862 / SA-1171 K5 (b)(c)(d) — real Postgres, run by the prover on the compose DB (never by the builder): the
 * Driver row follows the role. (b) operator -> DRIVER writes one ACTIVE row; (c) DRIVER -> operator sets it INACTIVE,
 * or is a coded 409 with a SCHEDULED run; (d) two concurrent driver-permit enables leave one row and no error.
 * B1557: (d2) a permit enable racing a change to DRIVER, and (d3) two concurrent changes to DRIVER, do the same.
 * B1578: (d4) retiring the row (off DRIVER) interleaved with an enable for the same user does not deadlock; (d5) nor
 * does deleting the driver (DriversService.remove) interleaved with a move off DRIVER.
 *
 * Run via `npm run local:test:db`. The tenant is a throwaway `qa-drvrow-<run>` slug approved by `assertTestTenant`;
 * afterAll deletes exactly what it made.
 */
import { randomUUID } from "crypto";
import { UserRole, UserStatus } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { DriversService, ensureDriverRow, retireDriverRow } from "../drivers/drivers.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { UsersService } from "./users.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "users-driver-row.db.spec.ts";
const RUN = randomUUID().slice(0, 8);

describeDb("users: the Driver row follows the role (B862, SA-1171)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let users: UsersService;
  let drivers: DriversService;
  let tenantId: string;
  let n = 0;

  const mkUser = (role: UserRole) => {
    const name = `u${++n}-${RUN}`;
    return prisma.user.create({
      data: {
        tenantId,
        username: name,
        email: `${name}@example.invalid`,
        role,
        status: UserStatus.ACTIVE,
        deniedPermissionGroups: [],
      },
    });
  };
  const rows = (userId: string) => prisma.driver.findMany({ where: { userId } });
  const update = (id: string, dto: Record<string, unknown>) =>
    ctx.run(tenantId, () => users.updateUser(id, dto as never, "admin", UserRole.TENANT_ADMIN));

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const email = {
      sendEmailChangedNotice: jest.fn().mockResolvedValue({ delivered: true }),
      sendEmailChangeConfirmation: jest.fn().mockResolvedValue({ delivered: true }),
      send: jest.fn().mockResolvedValue(undefined),
    };
    users = new UsersService(prisma, email as never, { get: () => undefined } as never);
    drivers = new DriversService(prisma, { get: () => undefined } as never);
    const slug = assertTestTenant(`qa-drvrow-${RUN}`, SPEC);
    tenantId = (await prisma.tenant.create({ data: { slug, name: `Driver row ${slug}` } })).id;
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await prisma.routeRun.deleteMany({ where: { tenantId } });
      await prisma.route.deleteMany({ where: { tenantId } }); // the 409 case makes a route
      await prisma.driver.deleteMany({ where: { tenantId } });
      await prisma.customer.deleteMany({ where: { tenantId } });
      await prisma.passwordResetToken.deleteMany({ where: { user: { tenantId } } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
    await prisma.$disconnect();
  });

  it("(b) operator -> DRIVER writes one ACTIVE Driver row", async () => {
    const u = await mkUser(UserRole.OPERATOR);
    await update(u.id, { role: UserRole.DRIVER });
    const r = await rows(u.id);
    expect(r).toHaveLength(1);
    expect(r[0].status).toBe("ACTIVE");
  });

  it("(c) DRIVER -> operator sets the row INACTIVE", async () => {
    const u = await mkUser(UserRole.OPERATOR);
    await update(u.id, { role: UserRole.DRIVER });
    await update(u.id, { role: UserRole.OPERATOR });
    const r = await rows(u.id);
    expect(r).toHaveLength(1);
    expect(r[0].status).toBe("INACTIVE");
  });

  it("(c) DRIVER -> operator with a SCHEDULED run is a coded 409 and nothing changes", async () => {
    const u = await mkUser(UserRole.OPERATOR);
    await update(u.id, { role: UserRole.DRIVER });
    const [d] = await rows(u.id);
    const route = await prisma.route.create({
      data: { tenantId, name: `Acme route ${RUN}` } as never,
    });
    await prisma.routeRun.create({
      data: {
        tenantId,
        routeId: route.id,
        driverId: d.id,
        scheduledDate: new Date(),
        status: "SCHEDULED",
      } as never,
    });
    await expect(update(u.id, { role: UserRole.OPERATOR })).rejects.toMatchObject({
      response: { code: "DRIVER_HAS_OPEN_RUN" },
    });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).role).toBe(
      UserRole.DRIVER,
    );
    expect((await rows(u.id))[0].status).toBe("ACTIVE");
  });

  it("(e) a CUSTOMER login refuses a staff role: 400, role unchanged, no Driver row", async () => {
    const u = await mkUser(UserRole.CUSTOMER);
    await expect(update(u.id, { role: UserRole.DRIVER })).rejects.toMatchObject({ status: 400 });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).role).toBe(
      UserRole.CUSTOMER,
    );
    expect(await rows(u.id)).toHaveLength(0);
  });

  /** A buyer's login: a CUSTOMER user with its Customer row, moved to OPERATOR (legal, SA-1050 A5-2). */
  const mkBuyerNowOperator = async () => {
    const u = await mkUser(UserRole.CUSTOMER);
    await prisma.customer.create({
      data: {
        tenantId,
        userId: u.id,
        businessName: `Acme buyer ${u.username}`,
        contactName: "Pat",
      },
    });
    await update(u.id, { role: UserRole.OPERATOR });
    return u;
  };

  it("(f) a buyer's login moved to OPERATOR, then to DRIVER: 400, no Driver row, role stays OPERATOR", async () => {
    const u = await mkBuyerNowOperator();
    await expect(update(u.id, { role: UserRole.DRIVER })).rejects.toMatchObject({ status: 400 });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).role).toBe(
      UserRole.OPERATOR,
    );
    expect(await rows(u.id)).toHaveLength(0);
  });

  it("(g) the same login with the driver permit enabled: 400 and no Driver row", async () => {
    const u = await mkBuyerNowOperator();
    await expect(
      ctx.run(tenantId, () => users.toggleDriverPermit(u.id, UserRole.TENANT_ADMIN)),
    ).rejects.toMatchObject({ status: 400 });
    expect(await rows(u.id)).toHaveLength(0);
  });

  /** Each settled result as "fulfilled", or the rejection's Prisma code (P2002 is the B1557 wrong value). */
  const outcomes = (out: PromiseSettledResult<unknown>[]) =>
    out.map((o) => (o.status === "rejected" ? String(o.reason?.code ?? o.reason) : o.status));
  const enable = (id: string) =>
    ctx.run(tenantId, () => users.toggleDriverPermit(id, UserRole.TENANT_ADMIN));

  it("(d) REG-B1557 two concurrent permit enables leave one row and no error", async () => {
    const u = await mkUser(UserRole.OPERATOR);
    const out = await Promise.allSettled([enable(u.id), enable(u.id)]);
    expect(outcomes(out)).toEqual(["fulfilled", "fulfilled"]);
    expect(await rows(u.id)).toHaveLength(1);
  });

  it("(d2) REG-B1557 a permit enable racing a change to DRIVER leaves one row and no error", async () => {
    const u = await mkUser(UserRole.OPERATOR);
    const out = await Promise.allSettled([enable(u.id), update(u.id, { role: UserRole.DRIVER })]);
    expect(outcomes(out)).toEqual(["fulfilled", "fulfilled"]);
    expect(await rows(u.id)).toHaveLength(1);
  });

  it("(d3) two concurrent changes to DRIVER leave one row and no error", async () => {
    const u = await mkUser(UserRole.OPERATOR);
    const toDriver = () => update(u.id, { role: UserRole.DRIVER });
    const out = await Promise.allSettled([toDriver(), toDriver()]);
    expect(outcomes(out)).toEqual(["fulfilled", "fulfilled"]);
    expect(await rows(u.id)).toHaveLength(1);
  });

  /**
   * B1578: retireDriverRow is the other Driver writer. updateUser (off DRIVER) runs it and then writes the User row,
   * so it took Driver then User while ensureDriverRow takes User then Driver (B1557): a deadlock (P2034). It is
   * reachable when an enable read the user before a change to DRIVER committed. The writers run here in the order
   * their callers run them, with a pause between the two locks so the interleaving is certain.
   */
  it("(d4) REG-B1578 retiring a driver row and an enable for the same user, interleaved: no deadlock", async () => {
    const u = await mkUser(UserRole.OPERATOR);
    await update(u.id, { role: UserRole.DRIVER }); // the Driver row exists, ACTIVE
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const offDriver = ctx.run(tenantId, () =>
      prisma.tenantTransaction(async (tx) => {
        await retireDriverRow(tx as never, u.id);
        await pause(400); // the enable takes its locks here
        await tx.user.update({ where: { id: u.id }, data: { role: UserRole.OPERATOR } });
      }),
    );
    await pause(100);
    const enable = ctx.run(tenantId, () =>
      prisma.tenantTransaction(async (tx) => {
        await ensureDriverRow(tx as never, { ...u, tenantId });
        await tx.user.update({ where: { id: u.id }, data: { canActAsDriver: true } });
      }),
    );
    const out = await Promise.allSettled([offDriver, enable]);
    expect(outcomes(out)).toEqual(["fulfilled", "fulfilled"]);
    expect(await rows(u.id)).toHaveLength(1);
  }, 30_000);

  /**
   * B1578 (third writer, R-929): DriversService.remove deleted the Driver row and then wrote the User, while a
   * move off DRIVER holds the User and then retires the Driver row. Here the move takes its User lock, pauses so
   * the remove runs into it, then retires the row and changes the role, in its caller's order.
   */
  it("(d5) REG-B1578 deleting a driver interleaved with a move off DRIVER: no deadlock", async () => {
    const u = await mkUser(UserRole.OPERATOR);
    await update(u.id, { role: UserRole.DRIVER });
    const [d] = await rows(u.id);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const offDriver = ctx.run(tenantId, () =>
      prisma.tenantTransaction(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${u.id} FOR UPDATE`;
        await pause(400); // the remove runs here
        await retireDriverRow(tx as never, u.id);
        await tx.user.update({ where: { id: u.id }, data: { role: UserRole.OPERATOR } });
      }),
    );
    await pause(100);
    const remove = ctx.run(tenantId, () => drivers.remove(d.id, UserRole.TENANT_ADMIN));
    const out = await Promise.allSettled([offDriver, remove]);
    expect(outcomes(out)).toEqual(["fulfilled", "fulfilled"]);
    expect(await rows(u.id)).toHaveLength(0);
    // the move committed first, so the remove saw an OPERATOR: the login stays, the flag is cleared
    const after = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.role).toBe(UserRole.OPERATOR);
    expect(after.canActAsDriver).toBe(false);
  }, 30_000);

  /**
   * B1578 (pc-7 R-897 probe, the other interleave): remove goes first and holds its Driver delete while a move off
   * DRIVER starts. With retireDriverRow locking User first, a remove that wrote Driver then User crossed it
   * (P2034). This runs the real DriversService.remove, with the probe's 400 ms pause injected right after its
   * driver.delete. With remove locking User first, the remove wins: the pure-driver login is deleted, and the late
   * move off DRIVER finds no user (P2025, the same "gone" the service turns into a 404).
   */
  it("(d6) REG-B1578 a remove holding its Driver delete, then a move off DRIVER: no deadlock", async () => {
    const u = await mkUser(UserRole.OPERATOR);
    await update(u.id, { role: UserRole.DRIVER });
    const [d] = await rows(u.id);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const passThrough = <T extends object>(target: T, override: Record<string, unknown>) =>
      new Proxy(target, {
        get(t, k) {
          if (typeof k === "string" && k in override) return override[k];
          const v = Reflect.get(t, k);
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    // remove's own code, with the pause after its Driver delete (the probe's interleave point)
    const slowDelete = {
      forTenant: () => prisma.forTenant(),
      tenantTransaction: (fn: (tx: any) => Promise<unknown>, opts?: unknown) =>
        prisma.tenantTransaction(
          (tx: any) =>
            fn(
              passThrough(tx, {
                driver: passThrough(tx.driver, {
                  delete: async (args: unknown) => {
                    const r = await tx.driver.delete(args);
                    await pause(400); // off DRIVER takes its locks here
                    return r;
                  },
                }),
              }),
            ),
          opts as never,
        ),
    };
    const slowDrivers = new DriversService(slowDelete as never, { get: () => undefined } as never);
    const remove = ctx.run(tenantId, () => slowDrivers.remove(d.id, UserRole.TENANT_ADMIN));
    await pause(100);
    const offDriver = ctx.run(tenantId, () =>
      prisma.tenantTransaction(async (tx) => {
        await retireDriverRow(tx as never, u.id);
        await tx.user.update({ where: { id: u.id }, data: { role: UserRole.OPERATOR } });
      }),
    );
    const out = await Promise.allSettled([remove, offDriver]);
    expect(outcomes(out)).toEqual(["fulfilled", "P2025"]);
    expect(await rows(u.id)).toHaveLength(0);
    expect(await prisma.user.findUnique({ where: { id: u.id } })).toBeNull();
  }, 30_000);
});
