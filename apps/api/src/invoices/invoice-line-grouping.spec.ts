import * as fs from "fs";
import * as path from "path";
import {
  configReaderOf,
  LINE_GROUPING_SEED_KEY,
  LINE_GROUPING_VALUES,
  productCategoryLabelOf,
  seedLineGrouping,
} from "./invoice-line-grouping";

/** W-1485 / SA-1308 PR-1: the seed (R2), the label rule (R4) and the shared-contract parity. */
describe("seedLineGrouping (T13)", () => {
  const reading = (value: string | null | undefined) => {
    const get = jest.fn().mockResolvedValue(value);
    return { get, grouping: seedLineGrouping({ get }) };
  };

  it("reads exactly one key, invoice.showCategorySections", async () => {
    const { get, grouping } = reading("true");
    await grouping;
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("invoice.showCategorySections");
    expect(LINE_GROUPING_SEED_KEY).toBe("invoice.showCategorySections");
  });

  it("the exact string true seeds category", async () => {
    expect(await reading("true").grouping).toBe("category");
  });

  it.each([null, undefined, "", "false", "TRUE", "True", "1", "yes", " true", "true "])(
    "%p seeds null (never fail-open)",
    async (value) => {
      expect(await reading(value as string | null | undefined).grouping).toBeNull();
    },
  );
});

describe("productCategoryLabelOf (T10, T8)", () => {
  it("trims the product category", () => {
    expect(productCategoryLabelOf({ product: { category: " Beverages " } })).toBe("Beverages");
  });

  it.each(["", "   ", null, undefined])("%p has no label", (category) => {
    expect(productCategoryLabelOf({ product: { category } })).toBeNull();
  });

  it("a line with no product has no label", () => {
    expect(productCategoryLabelOf({})).toBeNull();
    expect(productCategoryLabelOf({ product: null, trackedCategory: null })).toBeNull();
  });

  it("T8: a SEPARATE_SECTION tracked category is the heading, once, not the product category", () => {
    expect(
      productCategoryLabelOf({
        product: { category: "Beverages" },
        trackedCategory: { name: " Tobacco ", invoiceTreatment: "SEPARATE_SECTION" },
      }),
    ).toBe("Tobacco");
  });

  it("a tracked category with any other treatment does not replace the product category", () => {
    for (const invoiceTreatment of ["SEPARATE_INVOICE", "LINE_TAX", null]) {
      expect(
        productCategoryLabelOf({
          product: { category: "Beverages" },
          trackedCategory: { name: "Tobacco", invoiceTreatment },
        }),
      ).toBe("Beverages");
    }
  });

  it("a SEPARATE_SECTION category with a blank name falls back to the product category", () => {
    expect(
      productCategoryLabelOf({
        product: { category: "Beverages" },
        trackedCategory: { name: "  ", invoiceTreatment: "SEPARATE_SECTION" },
      }),
    ).toBe("Beverages");
  });
});

describe("LINE_GROUPING_VALUES parity (T14: the API never value-imports @routeflow/types)", () => {
  it("equals the shared copy in packages/types/api/line-grouping.ts", () => {
    const shared = fs.readFileSync(
      path.resolve(__dirname, "../../../../packages/types/api/line-grouping.ts"),
      "utf8",
    );
    const m = /LINE_GROUPING_VALUES = \[([^\]]*)\] as const/.exec(shared);
    expect(m).not.toBeNull();
    expect(LINE_GROUPING_VALUES).toEqual(m![1].split(",").map((v) => v.trim().replace(/"/g, "")));
    expect([...LINE_GROUPING_VALUES]).toEqual(["category"]);
  });
});

describe("configReaderOf (tenant scope of the seed read)", () => {
  const dbReturning = (value: string | null) => {
    const findFirst = jest.fn().mockResolvedValue(value === null ? null : { value });
    return { findFirst, db: { systemConfig: { findFirst } } };
  };

  it("with an explicit tenantId the read is where { tenantId, key }", async () => {
    const { findFirst, db } = dbReturning("true");
    expect(await seedLineGrouping(configReaderOf(db, "acme-t"))).toBe("category");
    expect(findFirst).toHaveBeenCalledWith({
      where: { tenantId: "acme-t", key: "invoice.showCategorySections" },
      select: { value: true },
    });
  });

  it.each([null, undefined, ""])(
    "a missing tenantId (%p) is refused with a coded error and runs no query",
    (tenantId) => {
      const { findFirst, db } = dbReturning("true");
      let thrown: any;
      try {
        configReaderOf(db, tenantId as any);
      } catch (e) {
        thrown = e;
      }
      expect(thrown?.getResponse?.()).toMatchObject({ code: "SYSTEM_CONFIG_TENANT_REQUIRED" });
      expect(findFirst).not.toHaveBeenCalled();
    },
  );

  /**
   * The argument lists of every `configReaderOf(...)` CALL in `src` (the declaration is skipped), split on top-level
   * commas. Parentheses, braces and brackets inside an argument are balanced, so `configReaderOf(tx, ids.get(x))` is
   * one call with two arguments (a flat `[^()]*` pattern skipped such calls entirely).
   */
  const configReaderCalls = (src: string): string[][] => {
    const out: string[][] = [];
    for (const m of src.matchAll(/(function\s+)?configReaderOf\(/g)) {
      if (m[1]) continue;
      const args: string[] = [];
      let depth = 0;
      let cur = "";
      for (let i = m.index! + m[0].length; i < src.length; i++) {
        const ch = src[i];
        if (depth === 0 && ch === ")") break;
        if (depth === 0 && ch === ",") {
          args.push(cur.trim());
          cur = "";
          continue;
        }
        if ("([{".includes(ch)) depth++;
        if (")]}".includes(ch)) depth--;
        cur += ch;
      }
      if (cur.trim()) args.push(cur.trim());
      out.push(args);
    }
    return out;
  };

  it("the caller scan reads calls whose arguments hold parentheses, and skips the declaration", () => {
    expect(
      configReaderCalls(
        [
          "export function configReaderOf(db: { f(a: any): void }, t: string) {}",
          "configReaderOf(getDb());",
          "x.configReaderOf(tx, ids.get(k), );",
          "configReaderOf(this.prisma, tenantId)",
        ].join("\n"),
      ),
    ).toEqual([["getDb()"], ["tx", "ids.get(k)"], ["this.prisma", "tenantId"]]);
  });

  it("every caller in apps/api/src passes a tenantId (two arguments)", () => {
    const root = path.join(__dirname, "..");
    const calls: string[] = [];
    const conditional: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts")) {
          const src = fs.readFileSync(p, "utf8");
          for (const args of configReaderCalls(src))
            calls.push(`${path.relative(root, p)}: ${args.join(", ")}`);
          // a caller never picks another reader when the tenant is missing (that path must fail closed)
          if (/\?\s*(?:\w+\.)?configReaderOf\(/.test(src)) conditional.push(path.relative(root, p));
        }
      }
    };
    walk(root);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const c of calls) expect(c).toMatch(/: [^,]+, \S+/);
    expect(conditional).toEqual([]);
  });
});
