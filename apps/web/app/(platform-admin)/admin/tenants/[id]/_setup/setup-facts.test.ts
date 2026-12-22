import { buildFacts, formatUsd } from "./setup-facts";
import { eff, NOW, PRICING, reg, SNAPSHOT } from "./setup.fixtures";

describe("buildFacts (W-1954 A2a)", () => {
  const facts = buildFacts(SNAPSHOT, { planKey: "GROWTH", trialEndsAt: null }, NOW);

  it("counts only the rows Setup shows: boolean, not internal, not a release row", () => {
    expect(facts.featuresTotal).toBe(5);
    expect(facts.featuresOn).toBe(3);
  });

  it("counts a gate-less setting that has a mode set, though the server says not served (W-2650)", () => {
    const withSetting = buildFacts(
      {
        ...SNAPSHOT,
        registry: [
          ...SNAPSHOT.registry,
          reg("promotions", "Promotions", {
            config: { fallbackMode: "off", modes: [{ key: "on", label: "On", lifecycle: "ga" }] },
            grant: { override: false, plan: false, mode: true },
          } as never),
        ],
        effective: [
          ...SNAPSHOT.effective,
          eff("promotions", {
            served: false,
            mode: { value: "on", effective: "on", source: "TENANT", allowed: ["on"], blocked: [] },
          }),
        ],
      },
      { planKey: "GROWTH", trialEndsAt: null },
      NOW,
    );
    expect(withSetting.featuresOn).toBe(4);
  });

  it("counts exceptions and the ones ending within 7 days; an open-ended one never ends", () => {
    expect(facts.exceptions).toEqual({ count: 2, endingThisWeek: 1 });
  });

  it("the 7-day boundary: day 7 ends this week, day 8 and an already-ended one do not", () => {
    const at = (days: number | null) => {
      const s = {
        ...SNAPSHOT,
        effective: SNAPSHOT.effective.map((r) =>
          r.key === "buyer_portal"
            ? {
                ...r,
                detail: {
                  ...r.detail,
                  expiresAt:
                    days === null
                      ? null
                      : new Date(NOW.getTime() + days * 86_400_000).toISOString(),
                },
              }
            : r,
        ),
      };
      return buildFacts(s, { planKey: "GROWTH", trialEndsAt: null }, NOW).exceptions.endingThisWeek;
    };
    expect(at(7)).toBe(1);
    expect(at(8)).toBe(0);
    expect(at(-1)).toBe(0);
    expect(at(null)).toBe(0);
  });

  it("the window is the server's number, not a web constant", () => {
    const within = (endingSoonDays: number | null) =>
      buildFacts({ ...SNAPSHOT, endingSoonDays }, { planKey: "GROWTH", trialEndsAt: null }, NOW)
        .exceptions.endingThisWeek;
    expect(within(2)).toBe(0); // the fixture's exception ends in 3 days
    expect(within(3)).toBe(1);
    expect(within(30)).toBe(1);
    expect(within(null)).toBe(0); // the server sent no window: no "ends this week", no guessed number
  });

  it("prints server prices only: the special price is the override, none when null", () => {
    expect(facts.planName).toBe("Growth");
    expect(facts.eachMonth).toBe("$99.00");
    expect(facts.specialPrice).toBe("$99.00");
    const none = buildFacts(
      { ...SNAPSHOT, pricing: { ...PRICING, override: { monthly: null, annual: null } } },
      { planKey: "GROWTH", trialEndsAt: null },
      NOW,
    );
    expect(none.specialPrice).toBeNull();
  });

  it("prints no price when the server has none (an unresolvable plan)", () => {
    const f = buildFacts(
      {
        ...SNAPSHOT,
        pricing: { ...PRICING, resolvable: false, monthly: null, planName: null, planKey: null },
      },
      { planKey: "ENTERPRISE", trialEndsAt: null },
      NOW,
    );
    expect(f.eachMonth).toBeNull();
    expect(f.planName).toBe("Enterprise");
  });

  it("names the charged extras and the first row that needs setup", () => {
    expect(facts.extras).toEqual(["Forecasting"]);
    expect(facts.nextStep).toBe("Routes and drivers needs setup.");
  });

  it("never names a choice the server refuses as the next step (W-2545 R1)", () => {
    const registry = SNAPSHOT.registry.map((r) =>
      r.key === "routes" ? { ...r, incomplete: { missing: "m", plain: "p", refuse: true } } : r,
    );
    expect(
      buildFacts({ ...SNAPSHOT, registry }, { planKey: "GROWTH", trialEndsAt: null }, NOW).nextStep,
    ).toBeNull();
  });

  it("a trial prints its end date", () => {
    const f = buildFacts(
      SNAPSHOT,
      { planKey: "GROWTH", trialEndsAt: "2027-01-03T12:00:00.000Z" },
      NOW,
    );
    expect(f.trialEnds).toBe("Jan 3, 2027");
  });

  it("formatUsd always has cents", () => {
    expect(formatUsd(99)).toBe("$99.00");
    expect(formatUsd(1234.5)).toBe("$1,234.50");
  });
});
