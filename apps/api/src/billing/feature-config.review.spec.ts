/**
 * W-1954 A5-api: the mode PUT can enter the Setup review sheet. A blank reason is a 400; `expected` (the change-set
 * hash) and `expectedValue` (the mode the admin saw) are compare-and-set, 409 with a cause like A1c; `dryRun` returns
 * what changes and `confirm` from the server and writes nothing; the audit row carries the reason and the actor.
 */
import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { ConflictException } from "@nestjs/common";
import { FeatureConfigController, SetFeatureConfigDto } from "./feature-config.controller";
import { FeatureConfigService } from "./feature-config.service";
import { API_ERROR_CODES } from "../common/api-error-codes";

const admin = { sub: "admin-1", tenantId: null, role: "SUPER_ADMIN" } as any;

function make(opts: { storedMode?: string | null; hashFresh?: boolean } = {}) {
  const featureConfig = {
    getState: jest.fn(async () => ({ value: "standard" })),
    set: jest.fn(async () => undefined),
    clear: jest.fn(),
    previewMode: jest.fn(async () => ({
      before: "unset",
      after: "scheduled",
      unchanged: false,
      confirm: "none",
      lines: [{ key: "routes_dispatch", from: "unset", to: "scheduled" }],
    })),
    storedMode: jest.fn(async () => (opts.storedMode === undefined ? null : opts.storedMode)),
  } as any;
  const featureChanges = {
    inputsHash: jest.fn(async () => "hash-now"),
    assertFresh: jest.fn(async (_t: string, expected?: string) => {
      if (expected != null && opts.hashFresh === false) {
        throw new ConflictException({
          code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED,
          cause: "CHANGED",
        });
      }
    }),
  } as any;
  return {
    c: new FeatureConfigController(featureConfig, featureChanges),
    featureConfig,
    featureChanges,
  };
}

const dto = (extra: Record<string, unknown> = {}) =>
  ({ mode: "scheduled", reason: "Pilot asked for it", ...extra }) as any;

describe("A5-api: mode PUT reason", () => {
  it("a missing or blank reason is refused by the DTO (400)", async () => {
    for (const reason of [undefined, "", "   "]) {
      const errs = await validate(
        plainToInstance(SetFeatureConfigDto, { mode: "scheduled", reason }),
      );
      expect(errs.map((e) => e.property)).toContain("reason");
    }
    expect(await validate(plainToInstance(SetFeatureConfigDto, dto()))).toEqual([]);
  });
});

describe("A5-api: mode PUT compare-and-set", () => {
  it("a stale expected hash is a 409 with its cause and nothing is written", async () => {
    const { c, featureConfig } = make({ hashFresh: false });
    await expect(
      c.setState("t-acme", "routes_dispatch", dto({ expected: "old" }), admin),
    ).rejects.toMatchObject({ response: { code: "FEATURE_INPUTS_CHANGED", cause: "CHANGED" } });
    expect(featureConfig.set).not.toHaveBeenCalled();
  });

  it("`expectedValue: null` is passed into set, which compares it inside the write", async () => {
    const { c, featureConfig } = make({ storedMode: null });
    await c.setState("t-acme", "routes_dispatch", dto({ expectedValue: null }), admin);
    expect(featureConfig.set).toHaveBeenCalledWith(
      "t-acme",
      "routes_dispatch",
      "scheduled",
      "Pilot asked for it",
      "admin-1",
      null,
    );
  });

  it("the dry run reports stale when expectedValue is not the stored mode", async () => {
    const { c, featureConfig } = make();
    const out: any = await c.setState(
      "t-acme",
      "routes_dispatch",
      dto({ dryRun: true, expectedValue: "mixed" }),
      admin,
    );
    expect(out.stale).toBe(true);
    expect(featureConfig.set).not.toHaveBeenCalled();
  });
});

describe("A5-api: mode PUT dry run", () => {
  it("returns inputsHash, stale, before, after, confirm and lines, and writes nothing", async () => {
    const { c, featureConfig } = make();
    const out: any = await c.setState(
      "t-acme",
      "routes_dispatch",
      dto({ dryRun: true, expected: "hash-now" }),
      admin,
    );
    expect(out).toMatchObject({
      inputsHash: "hash-now",
      stale: false,
      before: "unset",
      after: "scheduled",
      confirm: "none",
    });
    expect(out.lines).toHaveLength(1);
    expect(featureConfig.previewMode).toHaveBeenCalledWith(
      "t-acme",
      "routes_dispatch",
      "scheduled",
    );
    expect(featureConfig.set).not.toHaveBeenCalled();
  });

  it("says stale when the hash moved, and still writes nothing", async () => {
    const { c, featureConfig } = make();
    const out: any = await c.setState(
      "t-acme",
      "routes_dispatch",
      dto({ dryRun: true, expected: "old" }),
      admin,
    );
    expect(out.stale).toBe(true);
    expect(featureConfig.set).not.toHaveBeenCalled();
  });
});

describe("A5-api fix round 1: the mode compare-and-set is inside the write", () => {
  const build = (updateCount: number, createError?: unknown) => {
    const prisma = {
      tenant: { findUnique: jest.fn(async () => ({ id: "t-acme" })) },
      order: { count: jest.fn(async () => 0) },
      tenantFeatureConfig: {
        findUnique: jest.fn(async () => null),
        upsert: jest.fn(),
        updateMany: jest.fn(async () => ({ count: updateCount })),
        create: jest.fn(async () => {
          if (createError) throw createError;
          return {};
        }),
      },
    };
    const audit = { log: jest.fn() };
    const svc = new FeatureConfigService(
      prisma as never,
      { getMode: jest.fn(), invalidate: jest.fn() } as never,
      audit as never,
      { hasAddon: jest.fn(async () => true) } as never,
      { hasFlag: jest.fn(async () => true) } as never,
      { get: jest.fn(async () => null) } as never,
    );
    return { svc, prisma, audit };
  };

  it("a concurrent stale write (the stored mode moved after the admin read it) is a 409 CHANGED and writes no audit row", async () => {
    const { svc, prisma, audit } = build(0);
    await expect(
      svc.set("t-acme", "routes_dispatch", "scheduled", "r", "admin-1", "unset"),
    ).rejects.toMatchObject({ response: { code: "FEATURE_INPUTS_CHANGED", cause: "CHANGED" } });
    expect(prisma.tenantFeatureConfig.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ mode: "unset" }) }),
    );
    expect(prisma.tenantFeatureConfig.upsert).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("expectedValue null: a row that appeared meanwhile (unique violation) is a 409 CHANGED", async () => {
    const { svc, audit } = build(0, { code: "P2002" });
    await expect(
      svc.set("t-acme", "routes_dispatch", "scheduled", "r", "admin-1", null),
    ).rejects.toMatchObject({ response: { cause: "CHANGED" } });
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("the matching expectedValue writes and audits once", async () => {
    const { svc, audit } = build(1);
    await svc.set("t-acme", "routes_dispatch", "scheduled", "r", "admin-1", "unset");
    expect(audit.log).toHaveBeenCalledTimes(1);
  });

  it("an unknown business is a 404 on the write and on the dry run", async () => {
    const { svc, prisma } = build(1);
    (prisma.tenant.findUnique as jest.Mock).mockResolvedValue(null);
    await expect(svc.previewMode("nope", "routes_dispatch", "unset")).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      svc.set("nope", "routes_dispatch", "scheduled", "r", "admin-1"),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("A5-api: FeatureConfigService.previewMode", () => {
  const fake = (key: string) => {
    const writes = jest.fn();
    const prisma = {
      tenant: { findUnique: jest.fn(async () => ({ id: "t-acme" })) },
      order: { count: jest.fn(async () => 0) },
      tenantFeatureConfig: { findUnique: jest.fn(async () => null), upsert: writes },
    };
    const svc = new FeatureConfigService(
      prisma as never,
      { getMode: jest.fn(async () => ({ value: "unset", source: "REGISTRY_DEFAULT" })) } as never,
      { log: writes } as never,
      { hasAddon: jest.fn(async () => true) } as never,
      { hasFlag: jest.fn(async () => true) } as never,
      { get: jest.fn(async () => null) } as never,
    );
    return { svc, writes, key };
  };

  it("an unknown mode is refused like the write would (400) and nothing is written", async () => {
    const { svc, writes } = fake("routes_dispatch");
    await expect(svc.previewMode("t-acme", "routes_dispatch", "nope")).rejects.toMatchObject({
      status: 400,
    });
    expect(writes).not.toHaveBeenCalled();
  });

  it("a fulfilment_model change needs a tick; another key needs none", async () => {
    const a = await fake("fulfilment_model").svc.previewMode("t-acme", "fulfilment_model", "ship");
    expect(a.confirm).toBe("tick");
    const b = await fake("routes_dispatch").svc.previewMode("t-acme", "routes_dispatch", "unset");
    expect(b.confirm).toBe("none");
    expect(b.unchanged).toBe(true);
  });
});
