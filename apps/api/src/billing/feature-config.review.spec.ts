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

  it("an `expectedValue` that is not the stored mode is a 409 CHANGED and nothing is written", async () => {
    const { c, featureConfig } = make({ storedMode: "mixed" });
    await expect(
      c.setState("t-acme", "routes_dispatch", dto({ expectedValue: "unset" }), admin),
    ).rejects.toMatchObject({ response: { code: "FEATURE_INPUTS_CHANGED", cause: "CHANGED" } });
    expect(featureConfig.set).not.toHaveBeenCalled();
  });

  it("`expectedValue: null` means not set, and matches a tenant with no stored row", async () => {
    const { c, featureConfig } = make({ storedMode: null });
    await c.setState("t-acme", "routes_dispatch", dto({ expectedValue: null }), admin);
    expect(featureConfig.set).toHaveBeenCalledWith(
      "t-acme",
      "routes_dispatch",
      "scheduled",
      "Pilot asked for it",
      "admin-1",
    );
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
