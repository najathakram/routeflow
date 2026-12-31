/** W-3901: an account change reaches an open page. A kept row counts for 15 s; only a row just read may refuse. */
import { Global, Logger, Module, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PassportModule } from "@nestjs/passport";
import { Test } from "@nestjs/testing";
import { AppModule } from "../../app.module";
import { PrismaModule } from "../../prisma/prisma.module";
import { PrismaService } from "../../prisma/prisma.service";
import { AuthModule } from "../auth.module";
import { JwtStrategy } from "./jwt.strategy";

const config = { get: () => ({ secret: "test-secret" }) } as any;
const ROW = {
  status: "ACTIVE",
  deletedAt: null as Date | null,
  role: "OPERATOR",
  tenantId: "t1" as string | null,
  canActAsDriver: false,
  forcePasswordChange: false,
};
const token = (over: object = {}) =>
  ({
    sub: "u1",
    username: "acme-op",
    role: "OPERATOR",
    status: "ACTIVE",
    tenantId: "t1",
    tenantSlug: "acme",
    canActAsDriver: false,
    forcePasswordChange: false,
    ...over,
  }) as any;

describe("an account change reaches an open page", () => {
  let row: typeof ROW | null;
  let read: jest.Mock;
  let strategy: JwtStrategy;
  const ask = (over?: object) =>
    strategy.validate(token(over)).then(
      () => "in",
      (e) => {
        expect(e).toBeInstanceOf(UnauthorizedException);
        return "401";
      },
    );
  const later = (ms: number) => jest.setSystemTime(Date.now() + ms);

  beforeEach(() => {
    jest.useFakeTimers();
    row = { ...ROW };
    read = jest.fn(async ({ where }: any) => {
      expect(where).toEqual({ id: expect.any(String), status: "ACTIVE", deletedAt: null });
      return row?.status === "ACTIVE" && !row.deletedAt ? { ...row } : null;
    });
    strategy = new JwtStrategy(config, { user: { findUnique: read } } as any);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    ["an operator", {}, {}],
    ["a driver", { role: "DRIVER" }, { role: "DRIVER" }],
    ["an operator who also drives", { canActAsDriver: true }, { canActAsDriver: true }],
    [
      "a token from before the driver claim",
      { canActAsDriver: true },
      { canActAsDriver: undefined },
    ],
    ["a customer login", { role: "CUSTOMER" }, { role: "CUSTOMER" }],
    [
      "a platform admin",
      { role: "SUPER_ADMIN", tenantId: null },
      { role: "SUPER_ADMIN", tenantId: null },
    ],
    ["a first sign-in", { forcePasswordChange: true }, { forcePasswordChange: true }],
    ["a password just changed", {}, { forcePasswordChange: true }],
    ["support, first password awaited", { forcePasswordChange: true }, { impersonatedBy: "sa1" }],
    ["support, driver permit changed", { canActAsDriver: true }, { impersonatedBy: "sa1" }],
  ])("%s goes in", async (_who, inRow, inToken) => {
    Object.assign(row!, inRow);
    expect(await ask(inToken)).toBe("in");
  });

  it.each([
    ["switched off", { status: "INACTIVE" }, {}],
    ["suspended", { status: "SUSPENDED" }, {}],
    ["deleted", { deletedAt: new Date(0) }, {}],
    ["another role", { role: "DRIVER" }, {}],
    ["another business", { tenantId: "t2" }, {}],
    ["driver permit given", { canActAsDriver: true }, {}],
    ["password reset by the admin", { forcePasswordChange: true }, {}],
    ["support, account switched off", { status: "INACTIVE" }, { impersonatedBy: "sa1" }],
  ])("%s: in for at most 15 s, then 401", async (_what, change, inToken) => {
    expect(await ask(inToken)).toBe("in");
    Object.assign(row!, change);
    later(14_999);
    expect(await ask(inToken)).toBe("in");
    later(1);
    expect(await ask(inToken)).toBe("401");
  });

  it("a removed row is a 401", async () => {
    row = null;
    expect(await ask()).toBe("401");
  });

  it("reads once per person per 15 s, however many requests", async () => {
    await Promise.all(Array.from({ length: 50 }, () => ask()));
    for (let i = 0; i < 50; i++) await ask();
    expect(read).toHaveBeenCalledTimes(1);
    later(15_000);
    await Promise.all(Array.from({ length: 50 }, () => ask()));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("a fresh token right after a role change goes in, though the old row is kept", async () => {
    await ask();
    row!.role = "DRIVER";
    expect(await ask({ role: "DRIVER" })).toBe("in");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("a fresh token that meets a read begun before the change goes in", async () => {
    let answer!: (r: object) => void;
    read.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const old = ask();
    const fresh = Promise.all([1, 2, 3].map(() => ask({ role: "DRIVER" })));
    row!.role = "DRIVER";
    answer({ ...ROW });
    expect(await old).toBe("in");
    expect(await fresh).toEqual(["in", "in", "in"]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("switched on again: in at once, no refusal is kept", async () => {
    row!.status = "INACTIVE";
    expect(await ask()).toBe("401");
    row!.status = "ACTIVE";
    expect(await ask()).toBe("in");
  });

  it("database down: everyone goes in, one log line, and it checks again once it answers", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    await ask();
    later(15_000);
    read.mockRejectedValue(new Error("down"));
    expect(await ask()).toBe("in"); // last known
    expect(await ask({ sub: "u2" })).toBe("in"); // never seen
    expect(await ask({ role: "DRIVER" })).toBe("in"); // cannot be judged
    expect(warn).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(null);
    expect(await ask()).toBe("401");
  });

  it("a client that throws at once is the same as a database that is down", async () => {
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    strategy = new JwtStrategy(config, {} as any);
    expect(await ask()).toBe("in");
    expect(await ask()).toBe("in");
  });

  it("database slow: goes in after 1 s, and the next request asks anew", async () => {
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    read.mockImplementationOnce(() => new Promise(() => undefined));
    const slow = Promise.all([ask(), ask()]);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(await slow).toEqual(["in", "in"]);
    expect(await ask()).toBe("in");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("two API copies each ask for themselves", async () => {
    const other = new JwtStrategy(config, { user: { findUnique: read } } as any);
    await ask();
    row!.status = "INACTIVE";
    await expect(other.validate(token())).rejects.toBeInstanceOf(UnauthorizedException);
    later(15_000);
    expect(await ask()).toBe("401");
  });

  it("keeps at most 10,000 people", async () => {
    for (let i = 0; i <= 10_000; i++) await ask({ sub: `p${i}` });
    read.mockClear();
    await ask({ sub: "p10000" });
    expect(read).not.toHaveBeenCalled();
    await ask({ sub: "p0" });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

// The client is @Optional() for the specs that build the strategy by hand, so a wiring slip would switch this off in silence.
describe("the app gives the strategy its database client", () => {
  const db = { user: { findUnique: async () => null } };
  @Global()
  @Module({
    providers: [
      { provide: PrismaService, useValue: db },
      { provide: ConfigService, useValue: config },
    ],
    exports: [PrismaService, ConfigService],
  })
  class Outside {}
  @Module({ imports: [PassportModule], providers: [JwtStrategy] })
  class Inside {}

  it("injects it, and refuses a row that is gone", async () => {
    const mod = await Test.createTestingModule({ imports: [Outside, Inside] }).compile();
    await expect(mod.get(JwtStrategy, { strict: false }).validate(token())).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it("AuthModule provides the strategy, and the app imports the global PrismaModule", () => {
    expect(Reflect.getMetadata("providers", AuthModule)).toContain(JwtStrategy);
    expect(Reflect.getMetadata("__module:global__", PrismaModule)).toBe(true);
    expect(Reflect.getMetadata("imports", AppModule)).toContain(PrismaModule);
  });
});
