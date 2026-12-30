import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  bareRowNames,
  bareVariantLabel,
  bareVariantNames,
  enterFamily,
  isPrefixOnly,
  stripParentPrefix,
  variantNameWrite,
} from "./product-variant-name";

/** The coded 400 a prefix-only name is refused with (R3), or null when `fn` did not throw. */
function prefixOnlyRefusal(fn: () => unknown): Record<string, unknown> | null {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    return (e as BadRequestException).getResponse() as Record<string, unknown>;
  }
  return null;
}
const PREFIX_ONLY_INPUTS = [
  "Acme - ",
  "Acme -",
  "acme - ",
  "  ACME   -   ",
  "Acme - Acme - ",
  "ACME - acme -",
  "Acme\t-\u00a0",
];

describe("stripParentPrefix (B1)", () => {
  it("strips one or many leading '<parent> - ' prefixes and nothing else", () => {
    expect(stripParentPrefix("Acme - Classic", "Acme")).toBe("Classic");
    expect(stripParentPrefix("Acme - Acme - Acme - Classic", "Acme")).toBe("Classic");
    expect(stripParentPrefix("Classic", "Acme")).toBe("Classic");
    expect(stripParentPrefix("Cool - Mint", "Acme")).toBe("Cool - Mint");
    expect(stripParentPrefix("Classic - Acme - Mint", "Acme")).toBe("Classic - Acme - Mint");
  });

  it("matches case-insensitively and keeps the remainder's own casing", () => {
    expect(stripParentPrefix("acme - Classic", "Acme")).toBe("Classic");
    expect(stripParentPrefix("ACME - classic", "Acme")).toBe("classic");
    expect(stripParentPrefix("Acme - acme - Classic", "Acme")).toBe("Classic");
    expect(stripParentPrefix("ACME - aCmE - ClAsSiC", "acme")).toBe("ClAsSiC");
  });

  it("collapses whitespace and NFC-normalises both sides before matching", () => {
    expect(stripParentPrefix("  Acme   -   Classic  ", "Acme")).toBe("Classic");
    expect(stripParentPrefix("Acme\t- \u00a0Classic", "Acme")).toBe("Classic");
    expect(stripParentPrefix("Big   Acme - Classic", "Big Acme")).toBe("Classic");
    expect(stripParentPrefix("Big Acme - Classic", " Big   Acme ")).toBe("Classic");
    // decomposed e + combining acute in the value, precomposed in the parent (and the reverse)
    expect(stripParentPrefix("Cafe\u0301 - Mocha", "Caf\u00e9")).toBe("Mocha");
    expect(stripParentPrefix("Caf\u00e9 - Mocha", "Cafe\u0301")).toBe("Mocha");
  });

  it("only the parent's FULL name plus the separator; never a partial word", () => {
    expect(stripParentPrefix("Acmeberry - X", "Acme")).toBe("Acmeberry - X");
    expect(stripParentPrefix("Acme-X", "Acme")).toBe("Acme-X");
    expect(stripParentPrefix("Acme Berry - X", "Acme")).toBe("Acme Berry - X");
    expect(stripParentPrefix("Big - Classic", "Big Acme")).toBe("Big - Classic");
    expect(stripParentPrefix("Cool - Mint - Acme - Berry", "Acme")).toBe(
      "Cool - Mint - Acme - Berry",
    );
  });

  it("never strips a value down to nothing", () => {
    expect(stripParentPrefix("Acme - ", "Acme")).toBe("Acme - ");
    expect(stripParentPrefix("Acme -", "Acme")).toBe("Acme -");
    expect(stripParentPrefix("Acme - Acme - ", "Acme")).toBe("Acme - Acme - ");
    expect(stripParentPrefix("ACME  -  ", "Acme")).toBe("ACME  -  ");
  });

  it("treats regex metacharacters in the parent name literally", () => {
    expect(stripParentPrefix("A.C+(M)E - Classic", "A.C+(M)E")).toBe("Classic");
    expect(stripParentPrefix("AxC+(M)E - Classic", "A.C+(M)E")).toBe("AxC+(M)E - Classic");
  });

  it("leaves everything alone with no parent name", () => {
    expect(stripParentPrefix("Acme - Classic", null)).toBe("Acme - Classic");
    expect(stripParentPrefix("Acme - Classic", "")).toBe("Acme - Classic");
    expect(stripParentPrefix("Acme - Classic", "   ")).toBe("Acme - Classic");
  });
});

describe("bareVariantNames (B1)", () => {
  const db = (parentName: string | null) => ({
    product: { findFirst: jest.fn().mockResolvedValue(parentName ? { name: parentName } : null) },
  });

  it("rewrites name and variantName in place for a product with a parent", async () => {
    const dto = { name: "Acme - Mint", variantName: "Acme - Acme - Mint" };
    const lookup = db("Acme");
    await bareVariantNames(lookup, dto, "p1");
    expect(dto).toEqual({ name: "Mint", variantName: "Mint" });
    expect(lookup.product.findFirst).toHaveBeenCalledWith({
      where: { id: "p1" },
      select: { name: true },
    });
  });

  it("does not read the parent when there is no parent or no name field", async () => {
    const lookup = db("Acme");
    const standalone = { name: "Acme - Special" };
    await bareVariantNames(lookup, standalone, null);
    await bareVariantNames(lookup, {}, "p1");
    await bareVariantNames(lookup, { variantName: null }, "p1");
    expect(standalone.name).toBe("Acme - Special");
    expect(lookup.product.findFirst).not.toHaveBeenCalled();
  });

  it("leaves the dto alone when the parent is not readable in this tenant", async () => {
    const dto = { name: "Acme - Mint" };
    await bareVariantNames(db(null), dto, "foreign");
    expect(dto.name).toBe("Acme - Mint");
  });
});

describe("bareRowNames (B1)", () => {
  it("rewrites the name of every row that has one, and leaves the rest", () => {
    const rows: Array<{ name?: string; sku?: string }> = [
      { name: "ACME - Mint" },
      { name: "Berry" },
      { sku: "x" },
    ];
    bareRowNames(rows, "Acme");
    expect(rows).toEqual([{ name: "Mint" }, { name: "Berry" }, { sku: "x" }]);
  });
});

describe("prefix-only names are a coded 400 (B1 R3)", () => {
  it.each(PREFIX_ONLY_INPUTS)("isPrefixOnly(%j, 'Acme') is true", (v) => {
    expect(isPrefixOnly(v, "Acme")).toBe(true);
  });

  it.each(["Classic", "Acme - Classic", "Acmeberry - ", "Acme Berry -", "Cool - ", "", "Acme"])(
    "isPrefixOnly(%j, 'Acme') is false",
    (v) => {
      expect(isPrefixOnly(v, "Acme")).toBe(false);
    },
  );

  it("is false with no parent name (a standalone product keeps its full name)", () => {
    expect(isPrefixOnly("Acme - ", null)).toBe(false);
    expect(isPrefixOnly("Acme - ", "  ")).toBe(false);
  });

  it.each(PREFIX_ONLY_INPUTS)("bareVariantLabel(%j) throws VARIANT_NAME_PREFIX_ONLY", (v) => {
    const body = prefixOnlyRefusal(() => bareVariantLabel(v, "Acme"));
    expect(body).toMatchObject({ code: API_ERROR_CODES.VARIANT_NAME_PREFIX_ONLY, field: "name" });
    expect(typeof body?.message).toBe("string");
  });

  it("bareVariantLabel strips like stripParentPrefix when a label remains", () => {
    expect(bareVariantLabel("ACME - acme - Classic", "Acme")).toBe("Classic");
    expect(bareVariantLabel("Classic", "Acme")).toBe("Classic");
    expect(bareVariantLabel("Acme - ", null)).toBe("Acme - ");
  });

  it("bareVariantNames refuses a prefix-only name or variantName and writes nothing into the dto", async () => {
    const lookup = { product: { findFirst: jest.fn().mockResolvedValue({ name: "Acme" }) } };
    for (const field of ["name", "variantName"] as const) {
      const dto: { name?: string; variantName?: string | null } = { [field]: "Acme - " };
      await expect(bareVariantNames(lookup, dto, "p1")).rejects.toMatchObject({
        response: { code: API_ERROR_CODES.VARIANT_NAME_PREFIX_ONLY },
      });
      expect(dto[field]).toBe("Acme - ");
    }
  });

  it("bareRowNames refuses a prefix-only row and leaves every row untouched", () => {
    const rows = [{ name: "Acme - Mint" }, { name: "ACME -" }];
    const body = prefixOnlyRefusal(() => bareRowNames(rows, "Acme"));
    expect(body).toMatchObject({ code: API_ERROR_CODES.VARIANT_NAME_PREFIX_ONLY });
    expect(rows).toEqual([{ name: "Acme - Mint" }, { name: "ACME -" }]);
  });
});

describe("variantNameWrite (W-3743): the variation map, one row per case", () => {
  const F = "Acme Bar 15K 5CT";
  const alone = (name: string, variantName: string | null = null) => ({
    name,
    variantName,
    nameIsWhole: false,
    parentProductId: null,
  });
  const short = { ...alone("Mint", "Mint"), parentProductId: "fam" };
  const whole = { ...short, name: `${F} China - Mint`, nameIsWhole: true };
  const old = (label: string) => ({ name: label, variantName: label });

  it.each([
    // a product joins a family
    [
      "link, name differs from flavor",
      alone(`${F} - Mint`),
      { variantName: "Mint" },
      `${F} - Mint`,
      "Mint",
      true,
    ],
    [
      "link from an old tab",
      alone(`${F} China - Mint`),
      old("Mint"),
      `${F} China - Mint`,
      "Mint",
      true,
    ],
    [
      "link, flavor pasted with the family",
      alone("Acme Mint"),
      old(`${F} - Mint`),
      "Acme Mint",
      "Mint",
      true,
    ],
    [
      "link, only the flavor sent as name",
      alone(`${F} China - Mint`),
      { name: "Mint" },
      `${F} China - Mint`,
      "Mint",
      true,
    ],
    [
      "link from an old client, composed name",
      alone("Acme Mint"),
      { name: `${F} - Mint`, variantName: "Mint" },
      "Acme Mint",
      "Mint",
      true,
    ],
    [
      "link and rename in one save",
      alone("Old name"),
      { name: "Acme New - Mint", variantName: "Mint" },
      "Acme New - Mint",
      "Mint",
      true,
    ],
    ["link, name equals flavor", alone("mint"), { variantName: "Mint" }, "Mint", "Mint", false],
    ["link without a flavor", alone("Acme Mint Bar"), {}, "Acme Mint Bar", null, true],
    [
      "link with a blank flavor beside its own name",
      alone("Acme Mint Bar"),
      { name: "Acme Mint Bar", variantName: "" },
      "Acme Mint Bar",
      null,
      true,
    ],
    [
      "a complete name without a flavor, sent back in the flavor cell",
      { ...whole, variantName: null },
      old(whole.name),
      whole.name,
      null,
      true,
    ],
    // a product with a complete name
    ["old tab saves the flavor as name", whole, { name: "Mint" }, whole.name, "Mint", true],
    ["old tab changes the flavor", whole, old("Berry"), `${F} China - Berry`, "Berry", true],
    [
      "flavor edited, name ends with it",
      whole,
      { variantName: "Berry" },
      `${F} China - Berry`,
      "Berry",
      true,
    ],
    [
      "flavor edited on a page that also sends the name",
      whole,
      { name: whole.name, variantName: "Berry" },
      `${F} China - Berry`,
      "Berry",
      true,
    ],
    [
      "flavor edited, name does not end with it",
      { ...whole, name: "Spearmint" },
      { variantName: "Berry" },
      "Spearmint",
      "Berry",
      true,
    ],
    [
      "whole name typed, only the ending changed",
      whole,
      { name: `${F} China - Ice`, variantName: "Mint" },
      `${F} China - Ice`,
      "Ice",
      true,
    ],
    ["whole name typed", whole, { name: "Acme New - Mint" }, "Acme New - Mint", "Mint", true],
    [
      "the family's own name typed in front",
      whole,
      { name: `${F} - Mint` },
      `${F} - Mint`,
      "Mint",
      true,
    ],
    [
      "the family's name typed twice",
      whole,
      { name: `${F} - ${F} - Ice` },
      `${F} - Ice`,
      "Mint",
      true,
    ],
    ["moved to another family", whole, {}, whole.name, "Mint", true],
    [
      "overwritten by an old server, flavor edited",
      { ...whole, name: "Mint" },
      { variantName: "Berry" },
      "Berry",
      "Berry",
      true,
    ],
    // an old short row
    ["short row renamed", short, { name: "Berry" }, "Berry", "Berry", false],
    ["short row, composed name sent back", short, { name: `${F} - Mint` }, "Mint", "Mint", false],
    ["short row, nothing sent", short, {}, "Mint", "Mint", false],
    // a new product
    ["new flavor", null, old("Mint"), `${F} - Mint`, "Mint", true],
    [
      "new flavor, composed",
      null,
      { name: `${F.toUpperCase()} - Mint` },
      `${F} - Mint`,
      "Mint",
      true,
    ],
    [
      "new product with its whole name",
      null,
      { name: `${F} China - Mint`, variantName: "Mint" },
      `${F} China - Mint`,
      "Mint",
      true,
    ],
  ] as const)("%s", (_case, stored, sent, name, variantName, nameIsWhole) => {
    const out = variantNameWrite(stored, F, sent);
    expect(out).toEqual({ name, variantName, nameIsWhole });
    // a page that sends back what was stored changes nothing
    expect(variantNameWrite({ ...out, parentProductId: "fam" }, F, { name, variantName })).toEqual(
      out,
    );
  });

  it("short row, only the flavor sent: the name stays, as before (a blank one changes nothing)", () => {
    const berry = { name: "Mint", variantName: "Berry", nameIsWhole: false };
    expect(variantNameWrite(short, F, { variantName: "Berry" })).toEqual(berry);
    expect(variantNameWrite(short, F, { variantName: "" }).variantName).toBe("Mint");
  });
});

describe("enterFamily (W-3743): a product settles its own name when it enters a family", () => {
  const F = "Acme Bar";
  it.each([
    ["another flavor", "Acme Bar - Mint", "Mint plain", "Acme Bar - Mint plain"],
    ["another flavor, other case", "ACME  bar - Mint", "Berry", "Acme Bar - Berry"],
    ["a word that is no flavor", "Acme Bar - 12 pack", "Cola", "Acme Bar - Cola"],
    ["the flavor is only part of a word", "Acme Bar - Minty", "Mint", "Acme Bar - Mint"],
    ["says the flavor and more", "Acme Bar - Mint 5ct", "Mint", "Acme Bar - Mint 5ct"],
    ["says the flavor last", "Acme Bar - Cool MINT", "Mint", "Acme Bar - Cool MINT"],
    ["another name in front", "Acme Bar China - Mint", "Mint", "Acme Bar China - Mint"],
    ["not the family's own form", "Acme Bar 12 pack", "Cola", "Acme Bar 12 pack"],
    ["no flavor", "Acme Bar - Mint", null, "Acme Bar - Mint"],
  ])("%s", (_case, name, variantName, after) => {
    const names = { name, variantName, nameIsWhole: true };
    expect(enterFamily(names, F)).toEqual({ ...names, name: after });
  });

  it("a short row stays short", () => {
    const names = { name: "Mint", variantName: "Mint", nameIsWhole: false };
    expect(enterFamily(names, F)).toEqual(names);
  });
});
