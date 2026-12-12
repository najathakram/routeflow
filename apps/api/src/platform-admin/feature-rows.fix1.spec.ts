/**
 * W-1954 A1 fix round 1 (rows 1-3 on the platform-admin controller): the profile/capability apply honours an optional
 * `expected` hash; the admin reads clear this replica's mode cache; row actions use the save API's own verbs.
 */
import "reflect-metadata";
import { ConflictException } from "@nestjs/common";
import { PlatformAdminController } from "./platform-admin.controller";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { FEATURE_REGISTRY } from "../billing/feature-registry";
import { toFeatureRow } from "../billing/feature-row-model";
import { FEATURE_CHANGE_ACTION_VALUES, FEATURE_ROW_ACTION_VALUES } from "@routeflow/types";
import type { EffectiveFeature } from "@routeflow/types";

const admin = { sub: "admin-1", tenantId: null, role: "SUPER_ADMIN" } as any;
const stub = () => ({}) as never;

function build(over: { featureConfig?: object; featureChanges?: object; authority?: object }) {
  const applyService = { applyResolvedLocked: jest.fn(async () => ({})) };
  const businessProfiles = {
    withConfirmLock: jest.fn(async (_id: string, fn: () => Promise<unknown>) => fn()),
    plan: jest.fn(async () => ({ profile: { key: "x" } })),
    planCapabilities: jest.fn(async () => ({ capabilities: [], preset: null })),
  };
  const featureConfig = {
    forgetCachedModes: jest.fn(),
    getState: jest.fn(),
    ...over.featureConfig,
  };
  const authority = {
    invalidate: jest.fn(),
    resolveAll: jest.fn(async () => null),
    computeOldPathAll: jest.fn(async () => new Map()),
    ...over.authority,
  };
  const c = new PlatformAdminController(
    stub(),
    stub(),
    stub(),
    stub(),
    { recentlyEnded: jest.fn(async () => []) } as never,
    { getMode: jest.fn(async () => "shadow") } as never,
    stub(),
    stub(),
    authority as never,
    stub(),
    stub(),
    businessProfiles as never,
    featureConfig as never,
    applyService as never,
    undefined,
    over.featureChanges as never,
  );
  return { c, applyService, featureConfig, authority };
}

const stale = () => ({
  assertFresh: jest.fn(async (_t: string, e?: string) => {
    if (e != null) throw new ConflictException({ code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED });
  }),
  inputsHash: jest.fn(async () => "h-now"),
});

describe("W-1954 A1 fix1", () => {
  it("row 1: a profile apply with a stale expected hash is refused STALE and writes nothing", async () => {
    const { c, applyService } = build({ featureChanges: stale() });
    await expect(
      c.applyBusinessProfile(
        "t-acme",
        { profile: "x", planFingerprint: "f", expected: "old" } as never,
        admin,
      ),
    ).rejects.toMatchObject({ response: { code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED } });
    expect(applyService.applyResolvedLocked).not.toHaveBeenCalled();
    await expect(
      c.applyBusinessCapabilities(
        "t-acme",
        { planFingerprint: "f", expected: "old" } as never,
        admin,
      ),
    ).rejects.toMatchObject({ response: { code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED } });
    expect(applyService.applyResolvedLocked).not.toHaveBeenCalled();
  });

  it("row 1: a profile apply without expected still applies", async () => {
    const { c, applyService } = build({ featureChanges: stale() });
    await c.applyBusinessProfile("t-acme", { profile: "x", planFingerprint: "f" } as never, admin);
    expect(applyService.applyResolvedLocked).toHaveBeenCalledTimes(1);
  });

  it("row 2: after a mode change made elsewhere, the admin read shows needs_setup next to the current hash", async () => {
    let cache: string | null = "standard"; // this replica's stale cached mode; the DB now holds "unset"
    const featureConfig = {
      forgetCachedModes: jest.fn(() => {
        cache = null;
      }),
      getState: jest.fn(async () => ({
        value: cache ?? "unset",
        effective: cache ?? "unset",
        source: cache ? "TENANT" : "REGISTRY_DEFAULT",
        allowed: [],
        blocked: [],
      })),
    };
    const resolved = {
      planKey: "SCALE",
      catalogVersionId: "c1",
      computedAt: "t",
      byKey: new Map(
        FEATURE_REGISTRY.map((f) => [
          f.key,
          { key: f.key, effective: true, source: "PRESET", term: "default", charged: false },
        ]),
      ),
    };
    const { c } = build({
      featureConfig,
      featureChanges: stale(),
      authority: {
        resolveAll: jest.fn(async () => resolved),
        computeOldPathAll: jest.fn(async () => new Map(FEATURE_REGISTRY.map((f) => [f.key, true]))),
      },
    });
    const out = (await c.getTenantFeaturesEffective("t-acme")) as {
      inputsHash: string;
      effective: EffectiveFeature[];
    };
    expect(out.inputsHash).toBe("h-now");
    expect(out.effective.find((r) => r.key === "orders_inline_returns")!.state).toBe("needs_setup");
    const one = (await c.getTenantFeatureEffective(
      "t-acme",
      "orders_inline_returns",
    )) as EffectiveFeature;
    expect(one.state).toBe("needs_setup");
    expect(featureConfig.forgetCachedModes).toHaveBeenCalledWith("t-acme");
  });

  it("row 3: every row action is a verb the save API accepts, and a DENY override never offers DENY", () => {
    for (const a of FEATURE_ROW_ACTION_VALUES.filter((v) => v !== "SET_UP")) {
      expect(FEATURE_CHANGE_ACTION_VALUES).toContain(a);
    }
    const base = {
      key: "ocr",
      area: "x",
      label: "x",
      resolver: false,
      serving: true,
      enforced: false,
      source: "OVERRIDE_DENY",
      detail: { kind: "COMP" },
      billing: { charged: false },
    } as unknown as EffectiveFeature;
    const denied = toFeatureRow(base, undefined);
    expect(denied.actions).not.toContain("DENY");
    expect(denied.actions).toContain("CLEAR");
  });
});
