/**
 * W-1954 A1: the Setup row model on `GET tenants/:id/features/effective`. Every row carries `served` (the OLD path's
 * verdict, what the tenant gets in shadow), `state`, `why` and the `actions` the server allows, decided in one place
 * (`toFeatureRow`) over the REAL authority and resolver; only their database collaborators are faked.
 *
 * Facts: a STARTER tenant on the v10 pin holds no ap_bills and has no override, PLAN_FLAG_ENFORCEMENT unset, so the
 * dark gate serves it by courtesy while the resolver says no. The row must read "served", never "off + Turn on",
 * because a GRANT clicked there would outlive every future gate enforcement.
 */
import "reflect-metadata";
import { PlatformAdminController } from "./platform-admin.controller";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeatureResolverService } from "../billing/feature-resolver.service";
import {
  GRANT_OVERRIDE_FIXTURE,
  V10_PIN_FIXTURE,
  mockCollaborators,
  type FeatureFixture,
} from "../billing/feature-fixtures";
import type { EffectiveFeature, FeatureModeState } from "@routeflow/types";

const SWITCH = "PLAN_FLAG_ENFORCEMENT";
const saved = process.env[SWITCH];
beforeEach(() => delete process.env[SWITCH]);
afterEach(() => {
  if (saved === undefined) delete process.env[SWITCH];
  else process.env[SWITCH] = saved;
});

const UNSET_MODE: FeatureModeState = {
  value: "unset",
  effective: "unset",
  source: "REGISTRY_DEFAULT",
  allowed: [],
  blocked: [],
};

function controller(fixture: FeatureFixture, getState: jest.Mock = jest.fn()) {
  const { entitlements, featureOverrides, catalog, prisma } = mockCollaborators(fixture);
  const resolver = new FeatureResolverService(
    entitlements as never,
    featureOverrides as never,
    catalog as never,
    prisma as never,
  );
  const authority = new EntitlementAuthority(
    entitlements as never,
    featureOverrides as never,
    resolver,
    { getMode: jest.fn(async () => "shadow") } as never,
    {} as never,
    prisma as never,
  );
  const stub = () => ({}) as never;
  return new PlatformAdminController(
    stub(),
    stub(),
    stub(),
    stub(),
    featureOverrides as never,
    { getMode: jest.fn(async () => "shadow") } as never,
    stub(),
    stub(),
    authority as never,
    stub(),
    stub(),
    stub(),
    { getState, forgetCachedModes: jest.fn() } as never,
    stub(),
  );
}

async function rows(c: PlatformAdminController): Promise<Map<string, EffectiveFeature>> {
  const list = (await c.getTenantFeaturesEffective("t1")) as { effective: EffectiveFeature[] };
  return new Map(list.effective.map((r) => [r.key, r]));
}

describe("W-1954 A1: features/effective row model", () => {
  it("STARTER tenant, no grant, shadow: ap_bills served true, state not_enforced, actions exclude GRANT", async () => {
    const row = (await rows(controller(V10_PIN_FIXTURE))).get("flag.ap_bills")!;
    expect(row.served).toBe(true);
    expect(row.resolver).toBe(false);
    expect(row.state).toBe("not_enforced");
    expect(row.why).toBe("courtesy");
    expect(row.actions).not.toContain("GRANT");
  });

  it("an on row's actions exclude GRANT; an off row's exclude DENY", async () => {
    process.env[SWITCH] = "on"; // the courtesy is off: ap_bills is plainly not served
    const all = await rows(controller(V10_PIN_FIXTURE));
    const off = all.get("flag.ap_bills")!;
    expect(off.state).toBe("off");
    expect(off.actions).toContain("GRANT");
    expect(off.actions).not.toContain("DENY");
    const on = all.get("flag.msrp")!; // in the STARTER plan's flags
    expect(on.served).toBe(true);
    expect(on.state).toBe("on");
    expect(on.why).toBe("plan");
    expect(on.actions).toContain("DENY");
    expect(on.actions).not.toContain("GRANT");
  });

  it("orders_inline_returns granted with no TENANT mode: state needs_setup", async () => {
    const fixture: FeatureFixture = {
      ...GRANT_OVERRIDE_FIXTURE,
      overrides: [{ featureKey: "orders_inline_returns", effect: "GRANT" }],
    };
    const getState = jest.fn(async () => UNSET_MODE);
    const row = (await rows(controller(fixture, getState))).get("orders_inline_returns")!;
    expect(row.served).toBe(true);
    expect(row.state).toBe("needs_setup");
    expect(row.why).toBe("override");
    expect(row.actions).toEqual(expect.arrayContaining(["SET_UP", "CLEAR"]));
  });
});
