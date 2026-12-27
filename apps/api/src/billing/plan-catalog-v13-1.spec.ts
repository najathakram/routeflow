/**
 * W-2255: plan catalog v13-1 is v13 with ONLY STARTER's and GROWTH's featureFlags widened, so
 * every line of the site's "What every plan includes" list is carried by the STARTER definition.
 * Pure: no DB (the publisher's mechanics are publish-plan-catalog-v13-1.db.spec.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { V13_ADDON_SEEDS, V13_DEFINITIONS } from "../../prisma/plan-catalog-v13.definitions";
import {
  V13_1_ADDON_SEEDS,
  V13_1_DEFINITIONS,
  V13_1_GROWTH_ADDED_FLAGS,
  V13_1_STARTER_ADDED_FLAGS,
  buildV13_1Rows,
  buildV11Rows,
  diffPublishedAgainstV11,
  diffPublishedAgainstV13,
  starterCarriesV13_1Flags,
} from "../../prisma/plan-catalog-v13-1.definitions";
import { buildV13Rows } from "../../prisma/plan-catalog-v13.definitions";
import { V11_DEFINITIONS } from "../../prisma/plan-catalog-v11.definitions";
import { FLAG_KEYS, effectivePlanFlags } from "./plan-catalog.constants";
import { allowsFlag, isCourtesyServed } from "./plan-flag-policy";

const byKey = <T extends { planKey: string }>(defs: T[], key: string) =>
  defs.find((d) => d.planKey === key)!;

/** Each every-plan line on pricing.html mapped to the flags that carry it ([] = ungated). */
const EVERY_PLAN_FLAGS: Record<string, string[]> = {
  "Orders and invoices": [],
  "Estimates, recurring invoices": ["flag.estimates", "flag.recurring_invoices"],
  "Credit memos and returns": ["flag.credit_notes", "flag.returns"],
  Suppliers: ["flag.suppliers"],
  "Your team": [],
  "Email notices to your customers": [],
  "Bookkeeping reports": ["flag.reports"],
  "Supplier bills": ["flag.ap_bills"],
  "Credit limits, price levels, a store’s own price level": [
    "flag.credit_limits",
    "flag.pricing_tiers",
  ],
  Analytics: ["flag.analytics"],
  "Store ordering": ["addon.buyer_portal"],
  "Bring your customers, products, stock, invoices, and payments in with CSV files": [
    "flag.import_integrations",
  ],
};

function siteEveryPlanLines(): string[] {
  const html = readFileSync(join(__dirname, "../../../web/public/site/pricing.html"), "utf8");
  const ul = /<ul class="checks cmp-list">(.*?)<\/ul>/s.exec(html)?.[1] ?? "";
  return [...ul.matchAll(/<li>.*?<span>(.*?)<\/span><\/li>/gs)].map((m) => m[1]);
}

describe("plan-catalog-v13-1.definitions (W-2255)", () => {
  it("STARTER carries every flag the site's every-plan list maps to", () => {
    const starter = byKey(V13_1_DEFINITIONS, "STARTER").featureFlags;
    const wanted = Object.values(EVERY_PLAN_FLAGS).flat();
    expect(wanted.filter((f) => !starter.includes(f))).toEqual([]);
    // The red value: v13 STARTER lacked exactly these seven.
    const v13 = byKey(V13_DEFINITIONS, "STARTER").featureFlags;
    expect(wanted.filter((f) => !v13.includes(f))).toEqual([...V13_1_STARTER_ADDED_FLAGS]);
  });

  it("every line of pricing.html's every-plan list has a flag mapping", () => {
    const lines = siteEveryPlanLines();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => !(l in EVERY_PLAN_FLAGS))).toEqual([]);
  });

  it("every added flag is a real FLAG_KEYS key (or the buyer_portal addon key)", () => {
    for (const f of [...V13_1_STARTER_ADDED_FLAGS, ...V13_1_GROWTH_ADDED_FLAGS]) {
      expect(FLAG_KEYS).toContain(f);
    }
  });

  it("GROWTH, SCALE and ENTERPRISE each carry every STARTER flag", () => {
    const starter = byKey(V13_1_DEFINITIONS, "STARTER").featureFlags;
    for (const key of ["GROWTH", "SCALE", "ENTERPRISE"]) {
      const flags = byKey(V13_1_DEFINITIONS, key).featureFlags;
      expect(starter.filter((f) => !flags.includes(f))).toEqual([]);
    }
  });

  it("only STARTER and GROWTH featureFlags differ from v13; prices, caps, sortOrder, LITE and every SKU are deep-equal", () => {
    expect(V13_1_DEFINITIONS.map((d) => d.planKey)).toEqual(V13_DEFINITIONS.map((d) => d.planKey));
    for (const d of V13_1_DEFINITIONS) {
      const base = byKey(V13_DEFINITIONS, d.planKey);
      if (d.planKey === "STARTER" || d.planKey === "GROWTH") {
        const { featureFlags, ...rest } = d;
        const { featureFlags: baseFlags, ...baseRest } = base;
        expect(rest).toEqual(baseRest);
        // v13's flags first and in order, nothing dropped, no duplicates.
        expect(featureFlags.slice(0, baseFlags.length)).toEqual(baseFlags);
        expect(new Set(featureFlags).size).toBe(featureFlags.length);
      } else {
        expect(d).toEqual(base);
      }
    }
    expect(V13_1_ADDON_SEEDS).toEqual(V13_ADDON_SEEDS);
    const v13Rows = buildV13Rows(null);
    const rows = buildV13_1Rows(null);
    expect(rows.addonSkuRows).toEqual(v13Rows.addonSkuRows);
    expect(
      rows.definitionRows.map((r) =>
        r.planKey === "STARTER" || r.planKey === "GROWTH" ? { ...r, featureFlags: [] } : r,
      ),
    ).toEqual(
      v13Rows.definitionRows.map((r) =>
        r.planKey === "STARTER" || r.planKey === "GROWTH" ? { ...r, featureFlags: [] } : r,
      ),
    );
  });

  it("starterCarriesV13_1Flags is the marker: v13-1 yes, v13 no, no STARTER no", () => {
    expect(starterCarriesV13_1Flags(V13_1_DEFINITIONS)).toBe(true);
    expect(starterCarriesV13_1Flags(V13_DEFINITIONS)).toBe(false);
    expect(starterCarriesV13_1Flags(V13_DEFINITIONS.filter((d) => d.planKey !== "STARTER"))).toBe(
      false,
    );
  });

  it("with PLAN_FLAG_ENFORCEMENT=on, a STARTER tenant pinned to v11 is allowed each added flag and isCourtesyServed is false", () => {
    const env = { PLAN_FLAG_ENFORCEMENT: "on" } as unknown as NodeJS.ProcessEnv;
    const pinned = byKey(V11_DEFINITIONS, "STARTER");
    const flagsAfter = effectivePlanFlags(pinned, "v11", {
      id: "v13-1",
      definitions: V13_1_DEFINITIONS,
    });
    const flagsBefore = effectivePlanFlags(pinned, "v11", {
      id: "v13",
      definitions: V13_DEFINITIONS,
    });
    for (const flag of V13_1_STARTER_ADDED_FLAGS) {
      expect(allowsFlag({ planKey: "STARTER", flags: flagsBefore }, flag, env)).toBe(false);
      expect(allowsFlag({ planKey: "STARTER", flags: flagsAfter }, flag, env)).toBe(true);
      expect(
        isCourtesyServed(
          {
            keys: [flag],
            planKey: "STARTER",
            planFlags: flagsAfter,
            overrides: new Map(),
            held: new Set(),
          },
          env,
        ),
      ).toBe(false);
    }
  });
});

describe("diffPublishedAgainstV13 (W-2255)", () => {
  const dec = (n: number | null) => (n == null ? null : { toString: () => String(n) });
  /** The rows a real read of a published v13 returns (Decimals as objects). */
  const published = () => {
    const rows = buildV13Rows(null);
    return {
      definitions: rows.definitionRows.map((r) => ({
        ...r,
        monthlyPrice: dec(r.monthlyPrice as number | null),
        annualPrice: dec(r.annualPrice as number | null),
      })),
      addonSkus: rows.addonSkuRows.map((s) => ({
        ...s,
        monthlyPrice: dec(s.monthlyPrice as number | null),
      })),
    };
  };

  it("lists a post-v13 edit, including STARTER/GROWTH featureFlags", () => {
    expect(diffPublishedAgainstV13(published() as never)).toEqual([]);

    const flagsEdited = published();
    flagsEdited.definitions.find((d) => d.planKey === "STARTER")!.featureFlags = ["flag.x"];
    flagsEdited.definitions.find((d) => d.planKey === "GROWTH")!.featureFlags = [];
    const flagDrift = diffPublishedAgainstV13(flagsEdited as never);
    expect(flagDrift.some((l) => l.startsWith("PlanDefinition STARTER.featureFlags"))).toBe(true);
    expect(flagDrift.some((l) => l.startsWith("PlanDefinition GROWTH.featureFlags"))).toBe(true);

    const edited = published();
    edited.definitions.find((d) => d.planKey === "SCALE")!.monthlyPrice = dec(1);
    edited.definitions.find((d) => d.planKey === "LITE")!.featureFlags = ["flag.analytics"];
    const out = diffPublishedAgainstV13(edited as never);
    expect(out.some((l) => l.startsWith("PlanDefinition SCALE.monthlyPrice"))).toBe(true);
    expect(out.some((l) => l.startsWith("PlanDefinition LITE.featureFlags"))).toBe(true);
    expect(out).toHaveLength(2);
  });
});

describe("diffPublishedAgainstV11 (W-2357)", () => {
  const dec = (n: number | null) => (n == null ? null : { toString: () => String(n) });
  /** The rows a real read of a published v11 returns (Decimals as objects). */
  const published = () => {
    const rows = buildV11Rows();
    return {
      definitions: rows.definitionRows.map((r) => ({
        ...r,
        featureFlags: [...r.featureFlags],
        monthlyPrice: dec(r.monthlyPrice as number | null),
        annualPrice: dec(r.annualPrice as number | null),
      })),
      addonSkus: rows.addonSkuRows.map((s) => ({
        ...s,
        monthlyPrice: dec(s.monthlyPrice as number | null),
      })),
    };
  };
  const def = (p: ReturnType<typeof published>, key: string) =>
    p.definitions.find((d) => d.planKey === key)!;

  it("is [] for buildV11 rows (flag order and duplicates do not matter) and lists every field difference otherwise", () => {
    expect(diffPublishedAgainstV11(published() as never)).toEqual([]);
    expect(diffPublishedAgainstV13(published() as never).length).toBeGreaterThan(0);

    const reordered = published();
    def(reordered, "STARTER").featureFlags.reverse();
    def(reordered, "STARTER").featureFlags.push(def(reordered, "STARTER").featureFlags[0]);
    expect(diffPublishedAgainstV11(reordered as never)).toEqual([]);

    const extraFlag = published();
    def(extraFlag, "GROWTH").featureFlags.push("flag.analytics_extra");
    expect(diffPublishedAgainstV11(extraFlag as never)).toEqual([
      expect.stringMatching(/^PlanDefinition GROWTH\.featureFlags/),
    ]);

    const edited = published();
    def(edited, "STARTER").customersIncluded = 150;
    def(edited, "STARTER").annualPrice = dec(1);
    def(edited, "SCALE").sortOrder = 9;
    def(edited, "ENTERPRISE").name = "Other";
    def(edited, "ENTERPRISE").isCustom = !def(edited, "ENTERPRISE").isCustom;
    def(edited, "SCALE").monthlyPrice = dec(1);
    const out = diffPublishedAgainstV11(edited as never);
    for (const f of [
      "STARTER.customersIncluded",
      "STARTER.annualPrice",
      "SCALE.sortOrder",
      "SCALE.monthlyPrice",
      "ENTERPRISE.name",
      "ENTERPRISE.isCustom",
    ])
      expect(out.some((l) => l.startsWith(`PlanDefinition ${f}`))).toBe(true);
    expect(out).toHaveLength(6);
  });

  it("lists a missing or extra plan and a missing, extra or edited SKU", () => {
    const p = published();
    p.definitions = p.definitions.filter((d) => d.planKey !== "GROWTH");
    p.definitions.push({ ...def(published(), "STARTER"), planKey: "LITE" });
    p.addonSkus = p.addonSkus.slice(1);
    p.addonSkus.push({ ...p.addonSkus[0], sku: "OCR_PACK_250" as never });
    (p.addonSkus[0] as Record<string, unknown>).stackable = !p.addonSkus[0].stackable;
    const out = diffPublishedAgainstV11(p as never);
    expect(out).toEqual(
      expect.arrayContaining([
        "PlanDefinition GROWTH: missing from the published version",
        "PlanDefinition LITE: not in v11 (published has it)",
        expect.stringMatching(/^AddonSku .*: missing from the published version/),
        "AddonSku OCR_PACK_250: not in v11 (published has it)",
        expect.stringMatching(/^AddonSku \w+\.stackable/),
      ]),
    );
  });
});
