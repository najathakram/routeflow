/**
 * Row 562 S2a (PLAN §2.1, L-302): the effective-category rules, run against rows by a small evaluator of the Prisma
 * `where` shapes they build. A null AND a blank ("") category count as none, on the product AND on its family; the
 * family is followed only inside the tenant.
 */
import { effectiveCategoryWhere, uncategorizedWhere } from "./effective-category-where";

type Row = {
  tenantId: string;
  category: string | null;
  parentProductId: string | null;
  parent: { tenantId: string; category: string | null } | null;
};

/** The subset of Prisma's filter semantics these helpers use. SQL: NULL never equals anything. */
function matches(where: any, row: any): boolean {
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === "OR") return (cond as any[]).some((w) => matches(w, row));
    if (key === "AND") return (cond as any[]).every((w) => matches(w, row));
    if (key === "parent") return row.parent != null && matches(cond, row.parent);
    const v = row[key];
    if (cond === null) return v === null;
    if (typeof cond === "string") return v === cond;
    if (cond && typeof cond === "object" && "equals" in cond) {
      if (v === null || v === undefined) return false;
      return cond.mode === "insensitive"
        ? String(v).toLowerCase() === String(cond.equals).toLowerCase()
        : v === cond.equals;
    }
    throw new Error(`unhandled filter ${key}`);
  });
}

const T = "tenant-acme";
const fam = (category: string | null, tenantId = T) => ({ tenantId, category });
const row = (category: string | null, parent: Row["parent"] = null): Row => ({
  tenantId: T,
  category,
  parentProductId: parent ? "fam-1" : null,
  parent,
});

const inSnacks = (r: Row) => matches(effectiveCategoryWhere("Snacks", T), r);
const isUncategorized = (r: Row) => matches(uncategorizedWhere(T), r);

describe("Row 562 S2a - effectiveCategoryWhere", () => {
  it("its own category, case-insensitive", () => {
    expect(inSnacks(row("snacks"))).toBe(true);
    expect(inSnacks(row("Drinks"))).toBe(false);
  });

  it("a null OR blank own category falls through to the family's", () => {
    expect(inSnacks(row(null, fam("Snacks")))).toBe(true);
    expect(inSnacks(row("", fam("SNACKS")))).toBe(true);
  });

  it("an own category wins over the family's", () => {
    expect(inSnacks(row("Drinks", fam("Snacks")))).toBe(false);
  });

  it("a null or blank family category is not the category", () => {
    expect(inSnacks(row(null, fam(null)))).toBe(false);
    expect(inSnacks(row("", fam("")))).toBe(false);
  });

  it("another tenant's family is never followed", () => {
    expect(inSnacks(row(null, fam("Snacks", "tenant-other")))).toBe(false);
  });
});

describe("Row 562 S2a - uncategorizedWhere", () => {
  it.each([
    ["null, no family", row(null), true],
    ["blank, no family", row(""), true],
    ["null, family null", row(null, fam(null)), true],
    ["blank, family blank", row("", fam("")), true],
    ["null, family blank", row(null, fam("")), true],
    ["blank, family null", row("", fam(null)), true],
    ["own category", row("Drinks"), false],
    ["blank, family categorized", row("", fam("Snacks")), false],
    ["null, family categorized", row(null, fam("Snacks")), false],
    ["blank own, another tenant's family", row("", fam(null, "tenant-other")), false],
  ])("%s -> %s", (_label, r, expected) => {
    expect(isUncategorized(r)).toBe(expected);
  });
});
