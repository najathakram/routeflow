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
import { featureDefByKey } from "../billing/feature-registry";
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

function controller(
  fixture: FeatureFixture,
  getState: jest.Mock = jest.fn(),
  opts: { published?: unknown; ended?: unknown[] } = {},
) {
  const { entitlements, featureOverrides, catalog, prisma } = mockCollaborators(fixture);
  if ("published" in opts) catalog.getPublishedVersion.mockResolvedValue(opts.published as never);
  const ended = opts.ended ?? [];
  (featureOverrides as Record<string, unknown>).recentlyEnded = jest.fn(async () => ended);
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
    undefined,
    undefined,
    catalog as never,
  );
}

async function wire(c: PlatformAdminController) {
  return (await c.getTenantFeaturesEffective("t1")) as {
    effective: EffectiveFeature[];
    recentlyEnded?: unknown[];
    windows?: { recentlyEndedDays: number; endingSoonDays: number };
  };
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

  describe("W-1954 A1b: row fields", () => {
    // The live catalog: STARTER $99 holds msrp; GROWTH $599 holds sales_agents; the SALES_AGENTS extra is $19.
    const published = {
      id: "fixture-live",
      status: "PUBLISHED",
      definitions: [
        { planKey: "STARTER", name: "Essentials", monthlyPrice: "99", featureFlags: ["flag.msrp"] },
        {
          planKey: "GROWTH",
          name: "Growth",
          monthlyPrice: "599",
          featureFlags: ["flag.msrp", "flag.sales_agents"],
        },
      ],
      addonSkus: [
        {
          sku: "SALES_AGENTS",
          name: "Sales agents",
          monthlyPrice: "19",
          grantsFlags: ["flag.sales_agents"],
          includedAtPlan: null,
        },
      ],
    };

    it("keywords: every row carries the registry's Find synonyms", async () => {
      const row = (await rows(controller(V10_PIN_FIXTURE))).get("flag.forecasting")!;
      expect(row.keywords).toEqual(featureDefByKey("flag.forecasting")!.keywords);
      expect(row.keywords).toContain("forcast");
    });

    it("a not-served key sold as an extra returns includedIn with the extra first", async () => {
      process.env[SWITCH] = "on";
      const row = (await rows(controller(V10_PIN_FIXTURE, jest.fn(), { published }))).get(
        "flag.sales_agents",
      )!;
      expect(row.served).toBe(false);
      expect(row.includedIn).toEqual([
        { kind: "extra", key: "SALES_AGENTS", name: "Sales agents", monthlyPrice: "19.00" },
        { kind: "plan", key: "GROWTH", name: "Growth", monthlyPrice: "599.00" },
      ]);
    });

    it("includedIn carries no price when the live catalog has none", async () => {
      const unpriced = {
        ...published,
        definitions: [{ ...published.definitions[1], monthlyPrice: null }],
        addonSkus: [],
      };
      const row = (await rows(controller(V10_PIN_FIXTURE, jest.fn(), { published: unpriced }))).get(
        "flag.sales_agents",
      )!;
      expect(row.includedIn).toEqual([
        { kind: "plan", key: "GROWTH", name: "Growth", monthlyPrice: null },
      ]);
    });

    it("includedIn is empty, never a thrown read, when no catalog is published", async () => {
      const row = (await rows(controller(V10_PIN_FIXTURE, jest.fn(), { published: null }))).get(
        "flag.sales_agents",
      )!;
      expect(row.includedIn).toEqual([]);
    });

    it("planGives names the tenant's own plan and what it gives for the key", async () => {
      const all = await rows(controller(V10_PIN_FIXTURE, jest.fn(), { published }));
      expect(all.get("flag.msrp")!.planGives).toEqual({
        planKey: "STARTER",
        planName: "STARTER",
        on: true,
      });
      expect(all.get("flag.sales_agents")!.planGives).toMatchObject({
        planKey: "STARTER",
        on: false,
      });
    });

    it("planGives follows the resolver's default-grant rule: a default-granted add-on whose requires the plan lacks is off", async () => {
      // orders_inline_returns is defaultGranted but requires flag.returns; the STARTER plan holds only flag.msrp.
      const all = await rows(controller(V10_PIN_FIXTURE, jest.fn(), { published }));
      expect(all.get("orders_inline_returns")!.planGives).toMatchObject({
        planKey: "STARTER",
        on: false,
      });
    });

    it("recentlyEnded: the response lists the overrides that ended, with the window constants", async () => {
      const ended = [
        {
          featureKey: "flag.reports",
          effect: "GRANT",
          kind: "COMP",
          reason: "trial",
          endedAt: "2026-12-01T00:00:00.000Z",
          how: "expired",
        },
      ];
      const out = await wire(controller(V10_PIN_FIXTURE, jest.fn(), { ended }));
      expect(out.recentlyEnded).toEqual(ended);
      expect(out.windows).toEqual({ recentlyEndedDays: 30, endingSoonDays: 7 });
    });
  });
});
