import * as fs from "fs";
import * as path from "path";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { planDisplayName } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertSelfServePlanDef, readPickSession, readPickTerms } from "./self-checkout-plan-pick";

/**
 * SA-1547 PR-5 (SA-1319 R1 / R1a): the READS a card-first pick makes. R7 (only a self-serve key in the PUBLISHED catalog),
 * R12 (a quoted fee), LITE (takes no planKey), and the terms the offer is built from. Nothing here can write: the fake
 * Prisma holds one read.
 */
const def = (planKey: string, monthlyPrice: number, extra: Record<string, unknown> = {}) => ({
  planKey,
  name: planKey,
  monthlyPrice,
  isCustom: false,
  ...extra,
});
const PUBLISHED = {
  id: "v14",
  definitions: [
    def("LITE", 49),
    def("STARTER", 99),
    def("CORE", 199),
    def("GROWTH", 299),
    def("ENTERPRISE", 0, { isCustom: true }),
    def("PLUS", 149), // published, but not on the ladder
  ],
  addonSkus: [],
} as any;

function make(
  o: { tenant?: Record<string, unknown> | null; sub?: Record<string, unknown> | null } = {},
) {
  const sub =
    o.sub === undefined
      ? { planKey: "STARTER", planVersionId: "v13", priceOverrideMonthly: null }
      : o.sub;
  const prisma = {
    tenant: {
      findUnique: jest.fn(async () =>
        o.tenant === null
          ? null
          : { plan: "STARTER", planVersionId: null, subscription: sub, ...o.tenant },
      ),
    },
  } as any;
  const catalog = {
    getPublishedCatalog: jest.fn(async () => PUBLISHED),
    getVersionForTenant: jest.fn(async (id: string | null) => ({
      ...PUBLISHED,
      id: id ?? PUBLISHED.id,
    })),
  } as any;
  return { d: { prisma, catalog }, prisma, catalog };
}
const rejection = (p: Promise<unknown>): Promise<any> =>
  p.then(
    () => undefined,
    (e) => e,
  );

describe("R7: assertSelfServePlanDef is the ONE published-catalog check", () => {
  it.each([
    ["LITE", "invite-only"],
    ["ENTERPRISE", "custom"],
    ["PLUS", "off the ladder"],
    ["NOPE", "unknown"],
  ])("%s (%s) is a 400 with the coded refusal", (planKey) => {
    let err: any;
    try {
      assertSelfServePlanDef(PUBLISHED, planKey, API_ERROR_CODES.SELF_SERVE_PLAN_NOT_ALLOWED);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.SELF_SERVE_PLAN_NOT_ALLOWED });
  });

  it("with no code it throws the plain-message 400s subscribe has always thrown", () => {
    const msg = (k: string) => {
      try {
        assertSelfServePlanDef(PUBLISHED, k);
      } catch (e) {
        expect((e as BadRequestException).getResponse()).not.toHaveProperty("code");
        return (e as BadRequestException).message;
      }
    };
    expect(msg("NOPE")).toBe('Unknown plan "NOPE"');
    expect(msg("ENTERPRISE")).toBe("Enterprise is a custom plan — contact sales.");
    expect(msg("LITE")).toBe(
      `The ${planDisplayName("LITE")} plan is available by invitation only — contact us.`,
    );
    expect(msg("PLUS")).toBe("This plan can't be chosen here — contact support.");
    expect(assertSelfServePlanDef(PUBLISHED, "CORE").monthlyPrice).toBe(199);
  });

  it("subscribe and the pick share ONE copy: subscribeLocked calls it and holds no copy", () => {
    const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");
    const src = read("subscription-mutation.service.ts");
    const body = src
      .slice(src.indexOf("private async subscribeLocked("), src.length)
      .slice(0, 1500);
    expect(body).toMatch(/assertSelfServePlanDef\(\s*version,\s*input\.planKey,/);
    expect(body).not.toMatch(/Unknown plan|isCustom|isInviteOnlyPlanKey|OFF_LADDER/);
    expect(read("self-checkout-plan-pick.ts")).toMatch(
      /assertSelfServePlanDef\(\s*published,\s*planKey,\s*API_ERROR_CODES\.SELF_SERVE_PLAN_NOT_ALLOWED/,
    );
  });
});

describe("readPickTerms: what the offer is built from (reads only)", () => {
  it("a different plan is offered at its PUBLISHED version and price", async () => {
    const h = make();
    expect(await readPickTerms(h.d, "t1", "CORE")).toEqual({
      planKey: "CORE",
      planName: planDisplayName("CORE"),
      planVersionId: "v14",
      sameAsPinned: false,
      monthly: 199,
    });
  });

  it("the plan the business is on stays on its PINNED version (a price lock is honoured)", async () => {
    const h = make({ sub: { planKey: "CORE", planVersionId: "v13", priceOverrideMonthly: null } });
    const out = await readPickTerms(h.d, "t1", "CORE");
    expect(out).toMatchObject({ sameAsPinned: true, planVersionId: "v13", monthly: null });
    expect(h.catalog.getVersionForTenant).toHaveBeenCalledWith("v13");
  });

  it("a row with no plan key reads the tenant's plan as the current one", async () => {
    const h = make({
      sub: { planKey: null, planVersionId: null, priceOverrideMonthly: null },
      tenant: { plan: "CORE" },
    });
    expect((await readPickTerms(h.d, "t1", "CORE")).sameAsPinned).toBe(true);
  });

  it.each(["LITE", "ENTERPRISE", "NOPE"])(
    "%s is refused, whatever the business is on",
    async (k) => {
      const h = make();
      const err = await rejection(readPickTerms(h.d, "t1", k));
      expect(err.getResponse()).toMatchObject({
        code: API_ERROR_CODES.SELF_SERVE_PLAN_NOT_ALLOWED,
      });
    },
  );

  it("an invited LITE business takes no planKey at all: a coded 400", async () => {
    const h = make({
      sub: { planKey: "LITE", planVersionId: "v13", priceOverrideMonthly: null },
      tenant: { plan: "LITE" },
    });
    const err = await rejection(readPickTerms(h.d, "t1", "STARTER"));
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.SELF_SERVE_PLAN_NOT_ALLOWED });
  });

  const trial = { status: "TRIAL", readOnlyReason: null, trialEndsAt: null };
  const ended = { status: "READ_ONLY", readOnlyReason: "trial_expired", trialEndsAt: null };
  const own = (o: Record<string, unknown>) => ({
    planKey: "STARTER",
    planVersionId: "v13",
    priceOverrideMonthly: null,
    priceOverrideAnnual: null,
    priceOverridePlanKey: null,
    ...o,
  });

  it.each([
    ["monthly", { priceOverrideMonthly: "150.00" }],
    ["annual-only (m-4)", { priceOverrideAnnual: "990.00" }],
  ])(
    "R12: a charged business with a quoted fee (%s) may pick only the plan it is on; another plan is a coded 409",
    async (_n, fee) => {
      const h = make({ sub: own(fee), tenant: { status: "ACTIVE" } });
      const err = await rejection(readPickTerms(h.d, "t1", "CORE"));
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({
        code: API_ERROR_CODES.CUSTOM_FEE_PLAN_PICK_REFUSED,
      });
      expect(await readPickTerms(h.d, "t1", "STARTER")).toMatchObject({ sameAsPinned: true });
    },
  );

  it.each([
    ["a trial, monthly", trial, { priceOverrideMonthly: "150.00" }],
    ["a trial, annual-only", trial, { priceOverrideAnnual: "990.00" }],
    ["an ended trial", ended, { priceOverrideMonthly: "150.00" }],
  ])("W-3058: %s: another plan is offered at its list price, never refused", async (_n, t, fee) => {
    const h = make({ sub: own(fee), tenant: t });
    expect(await readPickTerms(h.d, "t1", "CORE")).toMatchObject({ planKey: "CORE", monthly: 199 });
  });

  it("W-3058: an ended trial on CORE picks the plan its special price is for: the special price", async () => {
    const kept = {
      planKey: "CORE",
      priceOverrideMonthly: "150.00",
      priceOverridePlanKey: "STARTER",
    };
    const h = make({ sub: own(kept), tenant: ended });
    expect((await readPickTerms(h.d, "t1", "STARTER")).monthly).toBe(150);
    expect((await readPickTerms(h.d, "t1", "GROWTH")).monthly).toBe(299);
  });

  it("W-3058: a plan with no list price may be picked only by the business whose special price is for it", async () => {
    const kept = { priceOverrideMonthly: "150.00", priceOverridePlanKey: "ENTERPRISE" };
    const h = make({ sub: own(kept), tenant: trial });
    expect((await readPickTerms(h.d, "t1", "ENTERPRISE")).monthly).toBe(150);
    const other = make({ sub: own({ priceOverrideMonthly: "150.00" }), tenant: trial });
    const err = await rejection(readPickTerms(other.d, "t1", "ENTERPRISE"));
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.SELF_SERVE_PLAN_NOT_ALLOWED });
  });

  it.each([
    ["a null price", null],
    ["a non-numeric price", "abc"],
    ["a zero price", 0],
  ])(
    "M-1: a published non-custom plan with %s is never quoted: coded 400 PLAN_PRICE_INVALID",
    async (_n, price) => {
      const h = make();
      h.catalog.getPublishedCatalog.mockResolvedValue({
        ...PUBLISHED,
        definitions: [...PUBLISHED.definitions, def("GROWTH_X", price as any)].map((d: any) =>
          d.planKey === "CORE" ? { ...d, monthlyPrice: price } : d,
        ),
      });
      const err = await rejection(readPickTerms(h.d, "t1", "CORE"));
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.PLAN_PRICE_INVALID });
    },
  );

  it("a missing business is a 404", async () => {
    expect(await rejection(readPickTerms(make({ tenant: null }).d, "t1", "CORE"))).toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe("readPickSession: the ONE validator, at create and at completion (m1, m4)", () => {
  const meta = { planKey: "CORE", selfPick: "1", planVersionId: "v14", quotedMonthly: "199" };
  it("a pick session yields its paid terms, the price rounded to cents", () => {
    expect(readPickSession(meta)).toEqual({
      status: "PICK",
      terms: { planKey: "CORE", planVersionId: "v14", monthly: 199 },
    });
    expect(readPickSession({ ...meta, quotedMonthly: "199.005" })).toMatchObject({
      terms: { monthly: 199.01 },
    });
  });
  it("a session with no marker is NONE: it completes as a bodyless one", () => {
    expect(readPickSession({ planKey: "CORE" })).toEqual({ status: "NONE" });
  });
  it.each([
    ["no plan key", { ...meta, planKey: undefined }],
    ["no version", { ...meta, planVersionId: undefined }],
    ["no price", { ...meta, quotedMonthly: undefined }],
    ["an empty price", { ...meta, quotedMonthly: "" }],
    ["a bad price", { ...meta, quotedMonthly: "abc" }],
    ["a negative price", { ...meta, quotedMonthly: "-1" }],
    ["a zero quote", { ...meta, quotedMonthly: "0" }],
    ["a marker that is not 1", { ...meta, selfPick: "yes" }],
  ])("a marked session with %s is INVALID, never bodyless", (_n, m) => {
    expect(readPickSession(m as any)).toEqual({ status: "INVALID" });
  });
});
