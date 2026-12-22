/**
 * @jest-environment node
 */
// The web reader of the brand seam (packages/types/brand): every key checked, a missing one named,
// titles within the search cut-off, no sentence ending with the name.
import * as fs from "fs";
import * as path from "path";
import {
  BRAND,
  BRAND_KEYS,
  MAX_TITLE_LENGTH,
  BRAND_NUMBER_KEYS,
  brandValue,
  footerLine,
  siteFooterLine,
  SITE_BRAND,
  SITE_OVERLAY_KEYS,
  loadPalette,
  loadSitePalette,
  pageTitle,
  paletteCss,
  sitePalette,
  validateBrand,
  validatePalette,
} from "@routeflow/types/brand";

const JSON_PATH = path.resolve(__dirname, "../../../packages/types/brand/brand.json");
const raw = () => JSON.parse(fs.readFileSync(JSON_PATH, "utf8")) as Record<string, unknown>;

describe("brand.json", () => {
  it("carries every key the reader needs, and nothing the reader does not know", () => {
    const file = raw();
    for (const key of BRAND_KEYS) expect(typeof brandValue(file, key)).toBe("string");
    const top = new Set([...BRAND_KEYS, ...BRAND_NUMBER_KEYS].map((k) => k.split(".")[0]));
    // "aliasOrigins" is the host alias list. The optional overlay block (SA-1178 A6) is gone since the
    // site took the RouteFlow name back (owner 2026-12-18); its keys are checked on a fixture below.
    expect(Object.keys(file).sort()).toEqual([...top, "aliasOrigins"].sort());
  });

  it("BRAND is the validated, frozen file", () => {
    expect(BRAND.name).toBe(raw().name);
    expect(Object.isFrozen(BRAND)).toBe(true);
    expect(Object.isFrozen(BRAND.logo)).toBe(true);
  });
});

describe("validateBrand", () => {
  it.each([...BRAND_KEYS])("throws naming the missing key %s", (key) => {
    const broken = raw();
    const parts = key.split(".");
    let at = broken as Record<string, unknown>;
    for (const part of parts.slice(0, -1)) at = at[part] as Record<string, unknown>;
    delete at[parts[parts.length - 1] as string];
    expect(() => validateBrand(broken)).toThrow(`"${key}"`);
  });

  it("the two keys of the name swap are required: symbolOnDark (the reversed symbol) and officialName", () => {
    expect(BRAND_KEYS).toContain("symbolOnDark");
    expect(BRAND_KEYS).toContain("officialName");
    for (const key of ["symbolOnDark", "officialName"]) {
      const broken = raw();
      delete broken[key];
      expect(() => validateBrand(broken)).toThrow(`"${key}"`);
    }
  });

  it("officialName carries no U+2011 (metadata uses the plain hyphen)", () => {
    expect(String(raw().officialName)).not.toContain("‑");
  });

  it("throws on an empty or non-string value, and on a missing nested object", () => {
    expect(() => validateBrand({ ...raw(), name: "" })).toThrow('"name"');
    expect(() => validateBrand({ ...raw(), origin: 3 })).toThrow('"origin"');
    expect(() => validateBrand({ ...raw(), logo: undefined })).toThrow('"logo.onLight"');
    expect(() => validateBrand(null)).toThrow('"name"');
  });
});

describe("the site overlay block", () => {
  // brand.json has no overlay today, so the keys are checked on a fixture one (Acme placeholders).
  const withOverlay = () => {
    const file = raw();
    return {
      ...file,
      site: {
        name: "Acme Next",
        officialName: "Acme Next",
        origin: "https://www.acme-next.test",
        logo: { ...(file.logo as object) },
        symbol: file.symbol,
        symbolOnDark: file.symbolOnDark,
        icon: { ...(file.icon as object) },
      },
    };
  };

  it("the fixture overlay is valid", () => {
    expect(() => validateBrand(withOverlay())).not.toThrow();
  });

  it.each([...SITE_OVERLAY_KEYS])("throws naming the missing key site.%s", (key) => {
    const broken = withOverlay() as { site: Record<string, unknown> };
    const parts = key.split(".");
    let at = broken.site;
    for (const part of parts.slice(0, -1)) at = at[part] as Record<string, unknown>;
    delete at[parts[parts.length - 1] as string];
    expect(() => validateBrand(broken)).toThrow(`"site.${key}"`);
  });

  it("is optional: a brand with no overlay is valid and is its own site view", () => {
    const { site: _site, ...plain } = withOverlay();
    expect(() => validateBrand(plain)).not.toThrow();
    expect(raw().site).toBeUndefined();
  });
});

describe("pageTitle and footerLine", () => {
  const PAGES = [
    "Product",
    "Pricing",
    "Company",
    "Contact",
    "Getting started",
    "What it does and doesn’t do",
    "Data in and out",
    "Security and your data",
  ];

  it.each(PAGES)("%s: within 60 characters and not a sentence ending with the name", (page) => {
    const title = pageTitle(page);
    expect(title.length).toBeLessThanOrEqual(MAX_TITLE_LENGTH);
    expect(title).toBe(`${page}${BRAND.titleSeparator}${BRAND.name}`);
    expect(title).not.toMatch(new RegExp(`[.!?]\\s*${BRAND.name}$|${BRAND.name}[.!?]$`));
  });

  it("no page gives the bare name; a title over 60 characters is refused", () => {
    expect(pageTitle()).toBe(BRAND.name);
    expect(() => pageTitle("x".repeat(70))).toThrow(/over 60/);
  });

  // SA-1203 A1: D5 names the previous name in the footer line while it is set and differs
  it("the footer line follows D5", () => {
    // the site view is the top level today (one name), so both give the bare line
    expect(siteFooterLine()).toBe(`© 2026 ${SITE_BRAND.name}`);
    expect(siteFooterLine(2030)).toBe(`© 2030 ${SITE_BRAND.name}`);
    expect(footerLine()).toBe(`© 2026 ${BRAND.name}`);
    expect(footerLine(2026, { ...BRAND, formerly: "Old Name" })).toBe(
      `© 2026 ${BRAND.name}, formerly Old Name`,
    );
    expect(footerLine(2026, { ...BRAND, formerly: "" })).toBe(`© 2026 ${BRAND.name}`);
  });
});

describe("emailLogoWidth and emailLogoHeight", () => {
  it("are positive integers in brand.json (24 x 24 until the flip) and on BRAND", () => {
    const file = raw();
    expect(file.emailLogoWidth).toBe(24);
    expect(file.emailLogoHeight).toBe(24);
    expect(BRAND.emailLogoWidth).toBe(24);
    expect(BRAND.emailLogoHeight).toBe(24);
  });

  it.each([...BRAND_NUMBER_KEYS])("%s: a missing key throws naming it", (key) => {
    const broken = raw();
    delete broken[key];
    expect(() => validateBrand(broken)).toThrow(`"${key}"`);
  });

  it.each([...BRAND_NUMBER_KEYS])(
    "%s: zero, negative, fractional or text throws naming it",
    (key) => {
      for (const bad of [0, -3, 2.5, "24", null, Number.NaN]) {
        expect(() => validateBrand({ ...raw(), [key]: bad })).toThrow(`"${key}"`);
      }
    },
  );
});

describe("the palette reader", () => {
  const PALETTE = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../../packages/types/brand/palette.json"), "utf8"),
  ) as { color: Record<string, string> };

  it("loadPalette is the validated, frozen palette.json colours", () => {
    const palette = loadPalette();
    expect(palette.color).toEqual(PALETTE.color);
    expect(Object.isFrozen(palette)).toBe(true);
    expect(Object.isFrozen(palette.color)).toBe(true);
  });

  it("paletteCss is one :root block with --brand-<key>:<value> per colour, in file order", () => {
    const css = paletteCss(loadPalette());
    expect(css.match(/:root\{/g)).toHaveLength(1);
    expect(css).toBe(
      `:root{${Object.entries(PALETTE.color)
        .map(([k, v]) => `--brand-${k}:${v};`)
        .join("")}}`,
    );
  });

  it("refuses a palette with no colours, a bad key or a value that is not a hex colour", () => {
    expect(() => validatePalette(null)).toThrow(/palette\.json/);
    expect(() => validatePalette({ color: {} })).toThrow(/palette\.json/);
    expect(() => validatePalette({ color: { "Bad Key": "#000000" } })).toThrow('"Bad Key"');
    expect(() => validatePalette({ color: { ink: "red" } })).toThrow('"ink"');
    expect(() => validatePalette({ color: { ink: "#000;}</style><script>" } })).toThrow('"ink"');
  });
});

describe("the site's colour layer (palette.json `site`)", () => {
  const PALETTE = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../../packages/types/brand/palette.json"), "utf8"),
  ) as { color: Record<string, string>; site: Record<string, string> };

  it("owner 12-21: the site's two blues carry 15 points more saturation, same hue and lightness", () => {
    expect(PALETTE.site).toEqual({ ink: "#0A162A", steel: "#4A6485" });
    // The app's own colours stay as they were.
    expect(PALETTE.color.ink).toBe("#0E1726");
    expect(PALETTE.color.steel).toBe("#5A6675");
  });

  it("loadSitePalette lays the site layer over the colours, key by key, and freezes the result", () => {
    const site = loadSitePalette();
    expect(site.color).toEqual({ ...PALETTE.color, ...PALETTE.site });
    expect(Object.keys(site.color)).toEqual(Object.keys(PALETTE.color));
    expect(Object.isFrozen(site)).toBe(true);
    expect(Object.isFrozen(site.color)).toBe(true);
    // loadPalette stays the app's palette.
    expect(loadPalette().color).toEqual(PALETTE.color);
  });

  it("sitePalette of a palette with no site layer is the palette's own colours", () => {
    const plain = validatePalette({ color: { ink: "#000000" } });
    expect(sitePalette(plain).color).toEqual({ ink: "#000000" });
  });

  it("refuses a site colour the palette does not have, a bad value, or a site that is not an object", () => {
    const color = { ink: "#000000" };
    expect(() => validatePalette({ color, site: { copper: "#111111" } })).toThrow('"copper"');
    expect(() => validatePalette({ color, site: { ink: "blue" } })).toThrow('"ink"');
    expect(() => validatePalette({ color, site: { ink: "#000;}</style>" } })).toThrow('"ink"');
    expect(() => validatePalette({ color, site: ["#111111"] })).toThrow(/site/);
  });
});
