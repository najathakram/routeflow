import {
  GuardRefusal,
  checkGuards,
  parseApplyArgs,
  phraseFor,
  type ApplyArgs,
  type GuardFacts,
} from "./order-corrections.guard";
import type { Plan } from "./order-corrections.plan";

const plan = { tenantId: "t-1", actorUserId: "u-1", reason: "r", ops: [] } as unknown as Plan;
const args = (over: Partial<ApplyArgs> = {}): ApplyArgs => ({
  tenant: "t-1",
  plan: "plan.json",
  apply: true,
  confirmPlan: "sha-1",
  backup: true,
  liveTenantOverride: false,
  ...over,
});
const facts = (over: Partial<GuardFacts> = {}): GuardFacts => ({
  planSha: "sha-1",
  isTestTenant: true,
  actorIsAdmin: true,
  typedPhrase: null,
  opsToApply: 2,
  ...over,
});

describe("parseApplyArgs", () => {
  it("reads the flags and refuses an unknown one, a missing tenant and a missing plan", () => {
    expect(
      parseApplyArgs([
        "--tenant=t-1",
        "--plan",
        "p.json",
        "--apply",
        "--confirm-plan",
        "abc",
        "--i-have-a-fresh-backup",
        "--live-tenant-override",
      ]),
    ).toEqual({
      tenant: "t-1",
      plan: "p.json",
      apply: true,
      confirmPlan: "abc",
      backup: true,
      liveTenantOverride: true,
    });
    expect(() => parseApplyArgs(["--plan", "p.json"])).toThrow(/--tenant/);
    expect(() => parseApplyArgs(["--tenant=t-1"])).toThrow(/--plan/);
    expect(() => parseApplyArgs(["--tenant=t-1", "--plan", "p.json", "--force"])).toThrow(
      /unknown argument --force/,
    );
    expect(() => parseApplyArgs(["--tenant=t-1", "--plan"])).toThrow(/needs a value/);
  });
  it("defaults to a dry run", () => {
    expect(parseApplyArgs(["--tenant=t-1", "--plan", "p.json"]).apply).toBe(false);
  });
});

describe("T6 checkGuards refuses before the module is booted", () => {
  const refuses = (a: ApplyArgs, f: GuardFacts, re: RegExp) => {
    expect(() => checkGuards(a, plan, f)).toThrow(GuardRefusal);
    expect(() => checkGuards(a, plan, f)).toThrow(re);
  };
  it("a good test-tenant apply passes", () => {
    expect(() => checkGuards(args(), plan, facts())).not.toThrow();
  });
  it("no backup flag", () => refuses(args({ backup: false }), facts(), /--i-have-a-fresh-backup/));
  it("tenant mismatch", () => refuses(args({ tenant: "t-2" }), facts(), /--tenant does not equal/));
  it("plan sha mismatch, or none", () => {
    refuses(args({ confirmPlan: "other" }), facts(), /--confirm-plan/);
    refuses(args({ confirmPlan: undefined }), facts(), /--confirm-plan/);
  });
  it("a live tenant without the override, without a terminal, or with the wrong phrase", () => {
    const live = (over: Partial<GuardFacts>) => facts({ isTestTenant: false, ...over });
    refuses(args(), live({}), /--live-tenant-override/);
    refuses(
      args({ liveTenantOverride: true }),
      live({ typedPhrase: null }),
      /interactive terminal/,
    );
    refuses(
      args({ liveTenantOverride: true }),
      live({ typedPhrase: "APPLY 9 CORRECTIONS" }),
      /exactly "APPLY 2 CORRECTIONS"/,
    );
    expect(() =>
      checkGuards(args({ liveTenantOverride: true }), plan, live({ typedPhrase: phraseFor(2) })),
    ).not.toThrow();
  });
  it("an actor who is not an ADMIN of the tenant", () =>
    refuses(args(), facts({ actorIsAdmin: false }), /not an active ADMIN/));
  it("a dry run needs only the tenant match and an admin actor", () => {
    expect(() =>
      checkGuards(
        args({ apply: false, backup: false, confirmPlan: undefined }),
        plan,
        facts({ isTestTenant: false }),
      ),
    ).not.toThrow();
    refuses(args({ apply: false, tenant: "t-2" }), facts(), /--tenant/);
  });
});
