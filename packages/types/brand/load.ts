// The one reader of brand.json. Everything that names the brand goes through loadBrand(); tests
// mock this module (jest.mock("@routeflow/types/brand/load")) to inject a fixture brand, which is
// why index.ts, the static-page renderer and every consumer call it rather than importing the JSON.
// Web only: the API reads the same file through its own common/brand.ts (no runtime import).
import brandJson from "./brand.json";
import paletteJson from "./palette.json";

export interface Brand {
  readonly name: string;
  /** The full legal-style product name (structured data only). Equal to `name` while there is one name. */
  readonly officialName: string;
  /** The previous name. Equal to `name` means "no former-name line". */
  readonly formerly: string;
  readonly legalEntity: string;
  readonly origin: string;
  readonly oldOrigin: string;
  readonly email: string;
  readonly securityEmail: string;
  readonly titleSeparator: string;
  readonly shareLine: string;
  readonly logo: { readonly onLight: string; readonly onDark: string; readonly small: string };
  readonly symbol: string;
  /** The symbol drawn on a dark surface (the wheel hub and its still). `symbol` is for light ones. */
  readonly symbolOnDark: string;
  readonly icon: {
    readonly favicon: string;
    readonly apple: string;
    readonly "192": string;
    readonly "512": string;
  };
  readonly emailLogo: string;
  /** The email logo's size in px. 24 x 24 today; the flip sets the real logo's size. */
  readonly emailLogoWidth: number;
  readonly emailLogoHeight: number;
  /** Other hosts that serve the site by redirect (bare or www origins; the host builder drops the
   *  form equal to the main host). Optional: none means no alias rule. */
  readonly aliasOrigins?: readonly string[];
  /** The site overlay (SA-1178 A6): the new name, marks and main host, read only through the
   *  allowlisted site view (index.ts). Phase A lifts it to the top level and deletes it. */
  readonly site?: SiteOverlay;
}

/** The keys the site overlay replaces. The mailboxes, legal entity, old host and former name stay. */
export interface SiteOverlay {
  readonly name: string;
  readonly officialName: string;
  readonly origin: string;
  readonly logo: { readonly onLight: string; readonly onDark: string; readonly small: string };
  readonly symbol: string;
  readonly symbolOnDark: string;
  readonly icon: {
    readonly favicon: string;
    readonly apple: string;
    readonly "192": string;
    readonly "512": string;
  };
}

/** The brand as the site shows it: the top level with the overlay laid over it (no `site` key). */
export type SiteBrand = Omit<Brand, "site"> & {
  /** The one bridge sentence ("<today's name> is now <the new name>. ..."), or "" when the site's name
   *  is the top-level name. The page renderer drops the bridge element when this is empty. */
  readonly bridgeLine?: string;
};

const BRIDGE_TAIL = "Your data and account stay the same.";

/** Every key a brand must carry, dotted for the nested ones. The reader checks each. */
export const BRAND_KEYS = [
  "name",
  "officialName",
  "formerly",
  "legalEntity",
  "origin",
  "oldOrigin",
  "email",
  "securityEmail",
  "titleSeparator",
  "shareLine",
  "logo.onLight",
  "logo.onDark",
  "logo.small",
  "symbol",
  "symbolOnDark",
  "icon.favicon",
  "icon.apple",
  "icon.192",
  "icon.512",
  "emailLogo",
] as const;

/** An https origin with a host and no path, query or trailing slash. */
const isHttpsOrigin = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
};

/** Every key the overlay must carry when it is present. */
export const SITE_OVERLAY_KEYS = [
  "name",
  "officialName",
  "origin",
  "logo.onLight",
  "logo.onDark",
  "logo.small",
  "symbol",
  "symbolOnDark",
  "icon.favicon",
  "icon.apple",
  "icon.192",
  "icon.512",
] as const;

/** Keys that must be positive integers (sizes). The reader checks each. */
export const BRAND_NUMBER_KEYS = ["emailLogoWidth", "emailLogoHeight"] as const;

/** The value at a dotted key, or undefined. */
export function brandValue(brand: unknown, key: string): unknown {
  let at: unknown = brand;
  for (const part of key.split(".")) {
    if (at === null || typeof at !== "object" || !Object.prototype.hasOwnProperty.call(at, part)) {
      return undefined;
    }
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

/** Checks every key (a non-empty string; the title separator may be any non-empty string) and
 *  returns a frozen copy. Throws naming the first missing or empty key (or a size that is not a
 *  positive integer). */
export function validateBrand(raw: unknown): Brand {
  for (const key of BRAND_KEYS) {
    const value = brandValue(raw, key);
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`brand.json: missing or empty key "${key}"`);
    }
  }
  for (const key of BRAND_NUMBER_KEYS) {
    const value = brandValue(raw, key);
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw new Error(`brand.json: key "${key}" must be a positive integer`);
    }
  }
  const aliases = brandValue(raw, "aliasOrigins");
  if (
    aliases !== undefined &&
    (!Array.isArray(aliases) || aliases.some((a) => typeof a !== "string" || !isHttpsOrigin(a)))
  ) {
    throw new Error('brand.json: "aliasOrigins" must be a list of https origins with no path');
  }
  const site = brandValue(raw, "site");
  if (site !== undefined) {
    for (const key of SITE_OVERLAY_KEYS) {
      const value = brandValue(site, key);
      if (typeof value !== "string" || value.length === 0) {
        throw new Error(`brand.json: missing or empty key "site.${key}"`);
      }
    }
  }
  const r = raw as Record<string, Record<string, string> | string>;
  const copy = JSON.parse(JSON.stringify(r)) as Record<string, unknown>;
  for (const v of Object.values(copy)) {
    if (v !== null && typeof v === "object") Object.freeze(v);
  }
  return Object.freeze(copy) as unknown as Brand;
}

let cached: Brand | undefined;

/** The validated brand. Mockable: see the header. */
export function loadBrand(): Brand {
  cached ??= validateBrand(brandJson);
  return cached;
}

/** The bridge says the product has a new name, so it shows only once the site really moves: the name
 *  differs AND the site is served from another host than the app. While the site shares the app's host
 *  (the launch is held) the app, emails and sign-in still carry the top-level name, and a bridge would
 *  promise a rename a new customer does not meet. */
function bridgeLine(top: Omit<Brand, "site">, site: SiteOverlay): string {
  if (site.name === top.name) return "";
  if (new URL(site.origin).host === new URL(top.origin).host) return "";
  return `${top.name} is now ${site.name}. ${BRIDGE_TAIL}`;
}

/** The site view of a brand: the overlay laid over the top level, key by key. A brand with no
 *  overlay (a test fixture, or phase A done) is its own site view. index.ts builds it from the
 *  mockable loadBrand(), so a fixture brand flows through. */
export function siteView(brand: Brand): SiteBrand {
  const { site, ...top } = brand;
  if (!site) return Object.freeze({ ...top, bridgeLine: "" });
  return Object.freeze({
    ...top,
    ...site,
    bridgeLine: bridgeLine(top, site),
    logo: Object.freeze({ ...top.logo, ...site.logo }),
    icon: Object.freeze({ ...top.icon, ...site.icon }),
  });
}

export interface Palette {
  /** `--brand-<key>` -> hex value. Keys are lower-case words joined by hyphens. */
  readonly color: Readonly<Record<string, string>>;
  /** The marketing site's own values for some of those colours (owner 12-21: bluer blues on the
   *  site only). Every key must be a `color` key; the app, emails and sign-in pages never read it. */
  readonly site?: Readonly<Record<string, string>>;
}

const PALETTE_KEY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const PALETTE_VALUE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/** Checks palette.json (`color`: a non-empty object of key -> hex) and returns a frozen copy. Keys
 *  and values are restricted so the CSS built from them can never carry markup. */
export function validatePalette(raw: unknown): Palette {
  const color = (raw as { color?: unknown } | null)?.color;
  if (color === null || typeof color !== "object" || Object.keys(color).length === 0) {
    throw new Error('palette.json: missing or empty "color"');
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(color as Record<string, unknown>)) {
    if (!PALETTE_KEY.test(key) || typeof value !== "string" || !PALETTE_VALUE.test(value)) {
      throw new Error(
        `palette.json: bad colour "${key}" (a hyphenated lower-case key and a hex value)`,
      );
    }
    out[key] = value;
  }
  const site = (raw as { site?: unknown }).site;
  if (site === undefined) return Object.freeze({ color: Object.freeze(out) });
  if (site === null || typeof site !== "object" || Array.isArray(site)) {
    throw new Error('palette.json: "site" must be an object of colour -> hex');
  }
  const siteOut: Record<string, string> = {};
  for (const [key, value] of Object.entries(site as Record<string, unknown>)) {
    if (!(key in out) || typeof value !== "string" || !PALETTE_VALUE.test(value)) {
      throw new Error(
        `palette.json: bad site colour "${key}" (a colour the palette has and a hex value)`,
      );
    }
    siteOut[key] = value;
  }
  return Object.freeze({ color: Object.freeze(out), site: Object.freeze(siteOut) });
}

/** The marketing site's palette: the `site` layer laid over the colours, key by key, in file order.
 *  A palette with no layer is its own site palette. */
export function sitePalette(palette: Palette): Palette {
  return Object.freeze({ color: Object.freeze({ ...palette.color, ...palette.site }) });
}

let cachedPalette: Palette | undefined;

/** The validated palette. Mockable like loadBrand(). */
export function loadPalette(): Palette {
  cachedPalette ??= validatePalette(paletteJson);
  return cachedPalette;
}

/** The site's palette (the ready-made pages and the React marketing pages). Mockable. */
export function loadSitePalette(): Palette {
  return sitePalette(loadPalette());
}

/** The palette as the one `:root{--brand-<key>:<value>;...}` block. Data driven: a new palette needs
 *  no code change. */
export function paletteCss(palette: Palette): string {
  const decls = Object.entries(palette.color).map(([key, value]) => `--brand-${key}:${value};`);
  return `:root{${decls.join("")}}`;
}
