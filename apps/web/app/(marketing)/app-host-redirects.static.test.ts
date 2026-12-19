/**
 * @jest-environment node
 */
// Lane 2A.2b: the main host sends every app path to the old host (one rule, the complement of one
// derived stays set), an alias that ends on an app path gets its own one-hop rule, and the short
// domain is a 307 to the main host when brand.json names one. Fixture hosts only: with the real
// values the hosts are equal, so every rule here is inert today. The old-host rules and the rules
// that are not host rules must stay exactly what their own builders give (compared in process).
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { pathToFileURL } from "url";
import { SHELL_UA_PRODUCT } from "@routeflow/ui/shell-bridge";
import { BUYER_PRESENCE_COOKIE, OP_PRESENCE_COOKIE } from "@/lib/presence-cookies";

const { pathToRegexp } = require("next/dist/compiled/path-to-regexp");
const { checkCustomRoutes } = require("next/dist/lib/load-custom-routes");
const { tryToParsePath } = require("next/dist/lib/try-to-parse-path");

const WEB_ROOT = path.resolve(__dirname, "../..");
// The hosts as brand.json holds them today (what next.config.mjs redirects() reads). With no site
// overlay (the site went back to RouteFlow on 2026-12-18) the main host is the top-level origin.
const BRAND_JSON = JSON.parse(
  fs.readFileSync(path.join(WEB_ROOT, "../../packages/types/brand/brand.json"), "utf8"),
);
const HELD = {
  origin: (BRAND_JSON.site ?? BRAND_JSON).origin,
  oldOrigin: BRAND_JSON.oldOrigin,
  aliasOrigins: BRAND_JSON.aliasOrigins,
};

interface Rule {
  source: string;
  destination: string;
  permanent?: boolean;
  statusCode?: number;
  has?: Array<{ type: string; value: string }>;
  missing?: Array<{ type: string; key: string; value?: string }>;
}

// Fixture hosts, with ports (the host pattern matches the name without one).
const MAIN = { origin: "https://www.new.test:8443", oldOrigin: "https://www.old.test:8444" };
const SHORT_ORIGIN = "https://go.short.test";
const SAME = { origin: "https://www.same.test", oldOrigin: "https://www.same.test" };
const MAIN_HOST = "www.new.test";
const OLD_HOST = "www.old.test";
const OLD_ORIGIN = "https://www.old.test:8444";
const SHORT_HOSTS = ["go.short.test", "www.go.short.test"];
// The launch fixture (SA-1253 T6): the main host is the www form, the alias is its bare form.
const LAUNCH = {
  origin: "https://www.new.test",
  oldOrigin: "https://www.old.test",
  aliasOrigins: ["https://new.test"],
};
const BROWSER = "Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36";
const escDots = (host: string) => host.replace(/\./g, "\\.");

interface Loaded {
  equalApp: Rule[];
  equalAll: Rule[];
  all: Rule[];
  withShort: Rule[];
  shortIsMain: Rule[];
  shortIsMainBare: Rule[];
  launch: Rule[];
  held: Rule[];
  sameWithAlias: Rule[];
  twoAliases: Rule[];
  aliasEqualsOld: Rule[];
  expectedRest: Rule[];
  bareShortIsMain: Rule[];
  bareShortIsMainWww: Rule[];
  siteHostPorted: Rule[];
  publicPaths: string[];
  routes: Route[];
  failClosed: Record<string, { ok?: string[]; error?: string }>;
  memTree: { ok?: Route[]; error?: string };
  faviconRoot: { ok?: string[]; error?: string };
  faviconRules: { ok?: Rule[]; error?: string };
  noFaviconRules: { ok?: Rule[]; error?: string };
  rootMeta: { ok?: string[]; error?: string };
  nestedSitemap: { ok?: string[]; error?: string };
  groupedIcon: { ok?: string[]; error?: string };
  slotApple: { ok?: string[]; error?: string };
  sitemapGen: { ok?: string[]; error?: string };
  sitemapConst: { ok?: string[]; error?: string };
  sitemapStar: { ok?: string[]; error?: string };
  iconGen: { ok?: string[]; error?: string };
  sitemapDestructured: { ok?: string[]; error?: string };
  sitemapList: { ok?: string[]; error?: string };
  sitemapLet: { ok?: string[]; error?: string };
  iconVar: { ok?: string[]; error?: string };
  iconPlain: { ok?: string[]; error?: string };
  ogPlain: { ok?: string[]; error?: string };
  helpersOk: { ok?: unknown; error?: string };
  helpersMissing: { ok?: unknown; error?: string };
  helpersNoSegment: { ok?: unknown; error?: string };
  notMetadata: { ok?: string[]; error?: string };
  served: { ok?: Record<string, string>; error?: string };
  faviconMarketing: { ok?: string[]; error?: string };
  faviconElsewhere: { ok?: string[]; error?: string };
}

// Root metadata files that Next serves at an exact path (no hash, no dynamic segment).
const ROOT_META = {
  "manifest.webmanifest": null,
  "manifest.json": null,
  "icon1.png": null,
  "apple-icon2.png": null,
  "favicon.ico": null,
  "robots.ts": null,
  "sitemap.xml": null,
};

// An in-memory app tree (nested objects; a file is null): an @slot, a nested route group, route.tsx,
// test files that are not routes, and every metadata name.
const MEM_TREE = {
  "@modal": { x: { "page.tsx": null } },
  "(shop)": {
    "(inner)": { y: { "page.tsx": null, "page.test.tsx": null, "page.fleet.test.tsx": null } },
  },
  api: { z: { "route.tsx": null, "route.test.ts": null } },
  "(marketing)": { "opengraph-image": { "route.tsx": null } },
  "favicon.ico": null,
  "icon.png": null,
  "apple-icon.png": null,
  "manifest.webmanifest": null,
  "robots.ts": null,
  "sitemap.ts": null,
  "opengraph-image.png": null,
  "twitter-image.png": null,
};

interface Route {
  path: string;
  file: string;
  group: string;
  metadata: boolean;
}

// Nothing is written: the config is imported in a child process and its output read from stdout.
function load(): Loaded {
  const url = JSON.stringify(pathToFileURL(path.join(WEB_ROOT, "next.config.mjs")).href);
  const libUrl = JSON.stringify(
    pathToFileURL(path.join(WEB_ROOT, "lib", "app-route-paths.mjs")).href,
  );
  const script =
    `const m = await import(${url});` +
    `const l = await import(${libUrl});` +
    `const tryIt = (routes) => { try { return { ok: l.placeStays(routes) }; } catch (e) { return { error: e.message }; } };` +
    // An in-memory directory reader: a tree is nested objects, a file is null. Nothing touches disk.
    `const mk = (tree) => (dir) => { let n = tree; for (const p of dir.split(/[\\\\/]/).filter(Boolean).slice(1)) n = n[p]; return Object.entries(n).map(([name, v]) => ({ name, isDirectory: () => v !== null })); };` +
    `const attempt = (fn) => { try { return { ok: fn() }; } catch (e) { return { error: e.message }; } };` +
    `const src = (map) => (p) => map[p.split(/[\\\\/]/).pop()] ?? "";` +
    `const faviconRoutes = () => l.listAppRoutes("/mem", mk({ "favicon.ico": null }));` +
    `const MAIN = ${JSON.stringify(MAIN)}; const SAME = ${JSON.stringify(SAME)};` +
    `const BARE = { origin: "https://new.test", oldOrigin: "https://old.test" };` +
    `const alias = [{ source: "/sign-in", destination: "/login" }];` +
    `process.stdout.write(JSON.stringify({` +
    ` equalApp: m.buildAppHostRedirects(SAME, alias),` +
    ` equalAll: m.buildRedirects(SAME),` +
    ` all: m.buildRedirects(MAIN),` +
    ` withShort: m.buildRedirects({ ...MAIN, aliasOrigins: [${JSON.stringify(SHORT_ORIGIN)}] }),` +
    ` shortIsMain: m.buildRedirects({ ...MAIN, aliasOrigins: [MAIN.origin] }),` +
    ` shortIsMainBare: m.buildRedirects({ ...MAIN, aliasOrigins: ["https://new.test"] }),` +
    ` bareShortIsMain: m.buildRedirects({ ...BARE, aliasOrigins: ["https://new.test"] }),` +
    ` bareShortIsMainWww: m.buildRedirects({ ...BARE, aliasOrigins: ["https://www.new.test"] }),` +
    ` launch: m.buildRedirects(${JSON.stringify(LAUNCH)}),` +
    ` held: m.buildRedirects(${JSON.stringify(HELD)}),` +
    ` sameWithAlias: m.buildRedirects({ ...SAME, aliasOrigins: [${JSON.stringify(SHORT_ORIGIN)}, "https://new.test"] }),` +
    ` twoAliases: m.buildRedirects({ ...MAIN, aliasOrigins: [${JSON.stringify(SHORT_ORIGIN)}, "https://other.short.test"] }),` +
    ` aliasEqualsOld: m.buildRedirects({ ...MAIN, aliasOrigins: [MAIN.oldOrigin] }),` +
    ` expectedRest: [...m.buildSiteHostRedirects(MAIN, m.HOST_ALIASES), ...m.buildRedirects(SAME)],` +
    ` siteHostPorted: m.buildSiteHostRedirects(MAIN, alias),` +
    ` routes: l.listAppRoutes(),` +
    ` memTree: attempt(() => l.listAppRoutes("/mem", mk(${JSON.stringify(MEM_TREE)}), src({}))),` +
    ` faviconRoot: attempt(() => l.placeStays(faviconRoutes())),` +
    // No public/ entry: only the derivation can keep /favicon.ico on the main host.
    ` faviconRules: attempt(() => m.buildAppHostRedirects(MAIN, alias, faviconRoutes(), [])),` +
    ` noFaviconRules: attempt(() => m.buildAppHostRedirects(MAIN, alias, [], [])),` +
    ` rootMeta: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk(${JSON.stringify(ROOT_META)}), src({})))),` +
    ` nestedSitemap: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ x: { "sitemap.ts": null } })))),` +
    ` groupedIcon: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "(marketing)": { "icon.png": null } })))),` +
    ` slotApple: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "@slot": { "apple-icon2.png": null } })))),` +
    ` sitemapGen: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "sitemap.ts": null }), src({ "sitemap.ts": "export async function generateSitemaps() { return []; }" })))),` +
    ` sitemapStar: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "sitemap.ts": null }), src({ "sitemap.ts": 'export * from "./gen";' })))),` +
    ` sitemapConst: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "sitemap.ts": null }), src({ "sitemap.ts": "export const generateSitemaps = async () => [];" })))),` +
    ` iconGen: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "icon.tsx": null }), src({ "icon.tsx": "export function generateImageMetadata() { return []; } export default function Icon() {}" })))),` +
    ` sitemapDestructured: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "sitemap.ts": null }), src({ "sitemap.ts": "export const { generateSitemaps } = mod;" })))),` +
    ` sitemapList: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "sitemap.ts": null }), src({ "sitemap.ts": "const generateSitemaps = async () => []; export { generateSitemaps };" })))),` +
    ` sitemapLet: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "sitemap.ts": null }), src({ "sitemap.ts": "export let generateSitemaps = async () => [];" })))),` +
    ` iconVar: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "icon.tsx": null }), src({ "icon.tsx": "export var generateImageMetadata = () => [];" })))),` +
    ` iconPlain: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "icon.tsx": null }), src({ "icon.tsx": "export default function Icon() {}" })))),` +
    ` ogPlain: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "opengraph-image.tsx": null }), src({ "opengraph-image.tsx": "export default function Og() {}" })))),` +
    ` helpersOk: attempt(() => l.assertNextHelpers(l.NEXT_HELPERS)),` +
    ` helpersMissing: attempt(() => l.assertNextHelpers({ ...l.NEXT_HELPERS, normalizeMetadataRoute: undefined })),` +
    ` helpersNoSegment: attempt(() => l.assertNextHelpers({ ...l.NEXT_HELPERS, isGroupSegment: undefined })),` +
    ` notMetadata: attempt(() => l.listAppRoutes("/mem", mk({ "favicon.jpg": null, "twitter-image.svg": null, "robots.json": null, "icon.gif": null })).map((r) => r.file)),` +
    ` served: attempt(() => Object.fromEntries(l.listAppRoutes("/mem", mk(${JSON.stringify(ROOT_META)}), src({})).map((r) => [r.file, r.path]))),` +
    ` faviconMarketing: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ "(marketing)": { x: { "favicon.ico": null } } })))),` +
    ` faviconElsewhere: attempt(() => l.placeStays(l.listAppRoutes("/mem", mk({ a: { "favicon.ico": null } })))),` +
    ` failClosed: {` +
    `  dynamicInMarketing: tryIt([{ path: "/[x]", file: "(marketing)/[x]/page.tsx", group: "(marketing)", metadata: false }]),` +
    `  metadataInMarketing: tryIt([{ path: "/a/icon", file: "(marketing)/a/icon.png", group: "(marketing)", metadata: true }]),` +
    `  fixedAtRoot: tryIt([{ path: "/robots.txt", file: "robots.ts", group: "", metadata: true }, { path: "/sitemap.xml", file: "sitemap.ts", group: "", metadata: true }]),` +
    `  dynamicElsewhere: tryIt([{ path: "/a/[x]", file: "a/[x]/page.tsx", group: "a", metadata: false }]),` +
    ` },` +
    ` publicPaths: [...Object.values(m.SITE_PAGES), "/privacy", "/terms"] }));`;
  return JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: WEB_ROOT,
      encoding: "utf8",
      timeout: 20_000,
    }),
  ) as Loaded;
}

const cfg = load();

// Next's own source matcher, then its destination fill-in (params by name, the query carried over).
function matches(rule: Rule, at: URL, userAgent: string, cookies: string[]) {
  const params: Record<string, string> = {};
  const keys: Array<{ name: string | number }> = [];
  const m = pathToRegexp(rule.source, keys).exec(at.pathname);
  if (!m) return null;
  keys.forEach((k, i) => (params[String(k.name)] = m[i + 1] ?? ""));
  const hostOk = (rule.has ?? []).every((h) => new RegExp(`^${h.value}$`).test(at.hostname));
  const missingOk = (rule.missing ?? []).every((x) =>
    x.type === "cookie" ? !cookies.includes(x.key) : !new RegExp(`^${x.value}$`).test(userAgent),
  );
  if (!hostOk || !missingOk) return null;
  return params;
}

function hopOf(rules: Rule[], at: URL, userAgent = BROWSER, cookies: string[] = []) {
  for (const rule of rules) {
    const params = matches(rule, at, userAgent, cookies);
    if (!params) continue;
    const dest = rule.destination.replace(/:([A-Za-z_]\w*)\*?/g, (_s, n) => params[n] ?? "");
    const next = new URL(dest, at.origin);
    next.search = at.search;
    return { rule, next };
  }
  return null;
}

function follow(rules: Rule[], host: string, url: string) {
  let at = new URL(url, `https://${host}`);
  let hostChanges = 0;
  const trail: string[] = [];
  for (let i = 0; i < 8; i++) {
    const hop = hopOf(rules, at);
    if (!hop) return { at, hostChanges, trail };
    if (hop.next.host !== at.host) hostChanges++;
    trail.push(`${at.host}${at.pathname} -> ${hop.next.host}${hop.next.pathname}`);
    at = hop.next;
  }
  throw new Error(`no end: ${trail.join(" | ")}`);
}

const isAppRule = (r: Rule) => r.has?.some((h) => h.value === escDots(MAIN_HOST));
const isShortRule = (r: Rule) => r.has?.some((h) => SHORT_HOSTS.map(escDots).includes(h.value));

// Every route the one walker (lib/app-route-paths.mjs) finds, sorted into three sides by its place:
// STAY (a (marketing) route, an app-root metadata route, or a pinned shadowed page), EXEMPT (only
// site-page, the rewrite target) and CROSS (everything else). A new folder exemption is red.
const fill = (p: string) => p.replace(/\[[^\]]+\]/g, "x1");
const ENTRIES = cfg.routes;
if (ENTRIES.length === 0) throw new Error("census found no app route: the sweep is broken");
const PINNED_STAY = ["/getting-started"];
const isPlaceStay = (e: Route) => e.group === "(marketing)" || (e.group === "" && e.metadata);
const EXEMPT = ENTRIES.filter((e) => e.group === "site-page");
const STAY = ENTRIES.filter((e) => isPlaceStay(e) || PINNED_STAY.includes(e.path));
const CROSS = ENTRIES.filter((e) => !STAY.includes(e) && !EXEMPT.includes(e));
const appRoutes = () => ENTRIES.map((e) => fill(e.path)).sort();
const crossPaths = () => CROSS.map((e) => fill(e.path)).sort();

const PUBLIC_DIR_ENTRIES = fs.readdirSync(path.join(WEB_ROOT, "public"));

describe("K5 1: equal hosts", () => {
  it("add no main-host rule", () => {
    expect(cfg.equalApp).toEqual([]);
    expect(cfg.equalAll.filter((r) => r.has)).toEqual([]);
  });
});

describe("K5 2: census, every app route goes to the old host in one 307 hop", () => {
  const staysOnMain = (route: string) => {
    const at = new URL(route, `https://${MAIN_HOST}`);
    const hop = hopOf(cfg.all, at);
    return hop === null || hop.next.host === at.host;
  };
  const ROUTES = crossPaths();

  it("the walker sees the route.tsx files and the metadata routes the old census missed", () => {
    expect(ENTRIES.some((e) => e.file.endsWith("route.tsx"))).toBe(true);
    expect(ENTRIES.map((e) => e.path)).toEqual(
      expect.arrayContaining(["/opengraph-image", "/robots.txt", "/sitemap.xml"]),
    );
    expect(ENTRIES.some((e) => /\.test\./.test(e.file))).toBe(false);
  });

  it("the pin carries intent: STAY stays, EXEMPT is only site-page, CROSS crosses", () => {
    expect([...new Set(EXEMPT.map((e) => e.group))]).toEqual(["site-page"]);
    expect(EXEMPT.length).toBeGreaterThan(0);
    expect(STAY.length + EXEMPT.length + CROSS.length).toBe(ENTRIES.length);
    expect(STAY.map((e) => e.path).sort()).toEqual(
      expect.arrayContaining([
        "/opengraph-image",
        "/privacy",
        "/terms",
        "/robots.txt",
        "/sitemap.xml",
      ]),
    );
    // No (marketing) route keeps the old host.
    for (const e of ENTRIES.filter((x) => x.group === "(marketing)")) {
      expect(staysOnMain(fill(e.path))).toBe(true);
    }
    for (const e of STAY) expect(staysOnMain(fill(e.path))).toBe(true);
    for (const e of CROSS)
      expect({ path: e.path, crosses: !staysOnMain(fill(e.path)) }).toEqual({
        path: e.path,
        crosses: true,
      });
  });

  it("the shadowed page is pinned to exactly /getting-started", () => {
    const shadowed = ENTRIES.filter((e) => !isPlaceStay(e) && e.group !== "site-page").filter((e) =>
      staysOnMain(fill(e.path)),
    );
    expect(shadowed.map((e) => e.path)).toEqual(PINNED_STAY);
    expect(cfg.publicPaths).toContain("/getting-started");
  });

  it("fails closed on a dynamic segment or a hashed metadata file in a place that stays", () => {
    const fc = cfg.failClosed;
    expect(fc.dynamicInMarketing.error).toMatch(/dynamic segment/);
    expect(fc.metadataInMarketing.error).toMatch(/app root/);
    expect(fc.fixedAtRoot.ok).toEqual(["/robots.txt", "/sitemap.xml"]);
    expect(fc.dynamicElsewhere.ok).toEqual([]);
  });

  it("no host rule's destination carries a query (Next merges the source query itself)", () => {
    const hostRules = cfg.withShort.filter((r) => r.has);
    expect(hostRules.length).toBeGreaterThan(40);
    for (const rule of hostRules) expect(rule.destination).not.toContain("?");
  });

  it("Next's own route check accepts every built redirect, each source under 4096 characters", () => {
    // checkCustomRoutes calls process.exit on a bad route instead of throwing.
    const exit = jest.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
    try {
      expect(() => checkCustomRoutes(cfg.withShort, "redirect")).not.toThrow();
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
    }
    // The built regex, not the source text, is what Next measures.
    for (const rule of cfg.withShort) {
      const built = tryToParsePath(rule.source).regexStr;
      expect(built).toBeDefined();
      expect(built!.length).toBeLessThan(4096);
    }
  });

  it("the in-memory tree pins the walker: slot, nested group, route.tsx, tests, every metadata name", () => {
    const got = (cfg.memTree.ok ?? []).map((e) => [e.file, e.path, e.group, e.metadata]);
    expect(cfg.memTree.error).toBeUndefined();
    expect(got.sort()).toEqual(
      [
        ["(marketing)/opengraph-image/route.tsx", "/opengraph-image", "(marketing)", false],
        ["(shop)/(inner)/y/page.tsx", "/y", "(shop)", false],
        ["@modal/x/page.tsx", "/x", "@modal", false],
        ["api/z/route.tsx", "/api/z", "api", false],
        ["apple-icon.png", "/apple-icon.png", "", true],
        ["favicon.ico", "/favicon.ico", "", true],
        ["icon.png", "/icon.png", "", true],
        ["manifest.webmanifest", "/manifest.webmanifest", "", true],
        ["opengraph-image.png", "/opengraph-image.png", "", true],
        ["robots.ts", "/robots.txt", "", true],
        ["sitemap.ts", "/sitemap.xml", "", true],
        ["twitter-image.png", "/twitter-image.png", "", true],
      ].sort(),
    );
  });

  it("a root favicon is derived into STAY and matches no crossing rule", () => {
    expect(cfg.faviconRoot).toEqual({ ok: ["/favicon.ico"] });
    expect(cfg.faviconRules.error).toBeUndefined();
    const at = new URL("/favicon.ico", `https://${MAIN_HOST}`);
    // The rules were built with no public/ entry, so only the derivation keeps it here...
    expect(hopOf(cfg.faviconRules.ok!, at)).toBeNull();
    // ...and without the derivation the same address crosses (the check is not vacuous).
    expect(hopOf(cfg.noFaviconRules.ok!, at)?.next.origin).toBe(OLD_ORIGIN);
  });

  it("a favicon anywhere but the app root fails closed", () => {
    expect(cfg.faviconMarketing.error).toMatch(/app root/);
    expect(cfg.faviconElsewhere.error).toMatch(/app root/);
  });

  it("root metadata is derived at the exact path Next serves, numbered variants included", () => {
    expect(cfg.rootMeta.error).toBeUndefined();
    expect([...(cfg.rootMeta.ok ?? [])].sort()).toEqual(
      [
        "/manifest.webmanifest",
        "/manifest.json",
        "/icon1.png",
        "/apple-icon2.png",
        "/favicon.ico",
        "/robots.txt",
        "/sitemap.xml",
      ].sort(),
    );
    expect(cfg.served.ok).toMatchObject({
      "manifest.json": "/manifest.json",
      "icon1.png": "/icon1.png",
      "robots.ts": "/robots.txt",
    });
  });

  it("anything nested, grouped, or in a slot fails closed at config load", () => {
    expect(cfg.nestedSitemap.error).toMatch(/app root/);
    expect(cfg.groupedIcon.error).toMatch(/app root/);
    expect(cfg.slotApple.error).toMatch(/app root/);
  });

  it("a root generator is derived unless its source exports generateImageMetadata or generateSitemaps", () => {
    expect(cfg.sitemapGen.error).toMatch(/generateSitemaps/);
    expect(cfg.sitemapConst.error).toMatch(/generateSitemaps/);
    expect(cfg.iconGen.error).toMatch(/generateImageMetadata/);
    expect(cfg.sitemapDestructured.error).toMatch(/generateSitemaps/);
    expect(cfg.sitemapList.error).toMatch(/generateSitemaps/);
    expect(cfg.sitemapLet.error).toMatch(/generateSitemaps/);
    expect(cfg.iconVar.error).toMatch(/generateImageMetadata/);
    expect(cfg.sitemapStar.error).toMatch(/export \*/);
    expect(cfg.iconPlain).toEqual({ ok: ["/icon"] });
    expect(cfg.ogPlain).toEqual({ ok: ["/opengraph-image"] });
  });

  it("the Next helpers are asserted, and a missing one throws", () => {
    expect(cfg.helpersOk.error).toBeUndefined();
    expect(cfg.helpersMissing.error).toMatch(/normalizeMetadataRoute/);
    expect(cfg.helpersNoSegment.error).toMatch(/isGroupSegment/);
  });

  it("the extensions are Next's own: favicon.jpg, twitter-image.svg, robots.json are not metadata", () => {
    expect(cfg.notMetadata).toEqual({ ok: [] });
  });

  it("finds the app routes", () => {
    expect(ROUTES.length).toBeGreaterThan(50);
    expect(ROUTES).toContain("/login");
    expect(ROUTES).toContain("/buyer/portal/x1/orders/x1");
  });

  it.each(ROUTES)("%s keeps its path and query on the old host", (route) => {
    const hop = hopOf(cfg.all, new URL(`${route}?next=/x`, `https://${MAIN_HOST}`));
    expect(hop).not.toBeNull();
    expect(hop!.rule.permanent).toBe(false);
    expect(hop!.rule.statusCode).toBeUndefined();
    expect(hop!.next.origin).toBe(OLD_ORIGIN);
    expect(hop!.next.pathname).toBe(route);
    expect(hop!.next.search).toBe("?next=/x");
  });

  it("the one rule has no missing list and escaped dots on the main host", () => {
    const rules = cfg.all.filter(isAppRule).filter((r) => r.source.startsWith("/:path("));
    expect(rules).toHaveLength(1);
    expect(rules[0].missing).toBeUndefined();
    expect(rules[0].has).toEqual([{ type: "host", value: escDots(MAIN_HOST) }]);
    expect(rules[0].permanent).toBe(false);
  });
});

describe("K5 3: the stays samples match no host-crossing rule", () => {
  const SAMPLES = [
    ...cfg.publicPaths,
    "/_next/static/x.js",
    "/site/css/home.css",
    "/site/home.html",
    "/brand/x",
    "/robots.txt",
    "/sitemap.xml",
    "/favicon.ico",
    "/.well-known/x",
    "/pricing/",
    "/opengraph-image",
    ...PUBLIC_DIR_ENTRIES.map((name) => `/${name}`),
  ];

  it.each([...new Set(SAMPLES)])("%s stays on the main host", (sample) => {
    const at = new URL(`${sample}?q=1`, `https://${MAIN_HOST}`);
    const hop = hopOf(cfg.all, at);
    expect(hop === null || hop.next.host === at.host).toBe(true);
  });

  it("an app path next to a stays name is not swallowed", () => {
    for (const near of ["/pricing-x", "/brandx", "/site2", "/_nextx"]) {
      const hop = hopOf(cfg.all, new URL(near, `https://${MAIN_HOST}`));
      expect(hop?.next.origin).toBe(OLD_ORIGIN);
    }
  });
});

describe("K5 4: an alias that ends on an app path", () => {
  it("/sign-in reaches the old host's /login in one hop", () => {
    const { at, trail } = follow(cfg.all, MAIN_HOST, "/sign-in?utm_source=x");
    expect(trail).toHaveLength(1);
    expect(at.origin).toBe(OLD_ORIGIN);
    expect(at.pathname).toBe("/login");
    expect(at.search).toBe("?utm_source=x");
  });
});

describe("K5 5: no loop", () => {
  const concrete = cfg.all.map((r) => r.source).filter((s) => !s.includes(":"));
  const SOURCES = [...new Set([...concrete, ...appRoutes(), "/", "/_next/x", "/robots.txt"])];

  it.each([MAIN_HOST, OLD_HOST])(
    "every source on %s ends after at most one host change",
    (host) => {
      expect(SOURCES.length).toBeGreaterThan(40);
      for (const source of SOURCES) {
        const { hostChanges, trail } = follow(cfg.withShort, host, source);
        expect({ source, trail, ok: hostChanges <= 1 }).toMatchObject({ ok: true });
      }
    },
  );

  it.each(SHORT_HOSTS)("%s: every stays source ends after one host change", (host) => {
    for (const source of cfg.publicPaths) {
      const { hostChanges, at } = follow(cfg.withShort, host, source);
      expect(hostChanges).toBe(1);
      expect(at.host).toBe(new URL(MAIN.origin).host);
    }
  });

  it.each(SHORT_HOSTS)("%s: every app path ends after one host change, on the old host", (host) => {
    for (const source of crossPaths()) {
      const { hostChanges, at } = follow(cfg.withShort, host, `${source}?next=/x`);
      expect({ source, hostChanges }).toEqual({ source, hostChanges: 1 });
      expect(at.origin).toBe(OLD_ORIGIN);
    }
  });

  it.each(SHORT_HOSTS)("%s: /login?next=/x makes one 307 to the old host", (host) => {
    const hop = hopOf(cfg.withShort, new URL("/login?next=/x", `https://${host}`));
    expect(hop!.rule.permanent).toBe(false);
    expect(hop!.rule.statusCode).toBeUndefined();
    expect(hop!.next.origin).toBe(OLD_ORIGIN);
    expect(hop!.next.pathname).toBe("/login");
    expect(hop!.next.search).toBe("?next=/x");
    const signIn = follow(cfg.withShort, host, "/sign-in");
    expect(signIn.trail).toHaveLength(1);
    expect(signIn.at.pathname).toBe("/login");
  });
});

describe("K5 6: the old-host rules and the other redirects are unchanged by the new rules", () => {
  it("the list minus the main-host and short-domain rules is the old-host rules plus the rest", () => {
    expect(cfg.expectedRest.length).toBeGreaterThan(20);
    const rest = cfg.withShort.filter((r) => !isAppRule(r) && !isShortRule(r));
    expect(JSON.stringify(rest)).toBe(JSON.stringify(cfg.expectedRest));
    expect(JSON.stringify(cfg.all.filter((r) => !isAppRule(r)))).toBe(
      JSON.stringify(cfg.expectedRest),
    );
  });

  it("every host rule's missing list is exactly the shell header and the two presence cookies", () => {
    const oldRules = cfg.all.filter((r) => r.has?.some((h) => h.value === escDots(OLD_HOST)));
    expect(oldRules.length).toBeGreaterThan(10);
    for (const rule of oldRules) {
      expect(rule.missing).toEqual([
        { type: "header", key: "user-agent", value: `.*${SHELL_UA_PRODUCT}.*` },
        { type: "cookie", key: OP_PRESENCE_COOKIE },
        { type: "cookie", key: BUYER_PRESENCE_COOKIE },
      ]);
    }
  });

  it("the old-host rules still carry the shell and cookie exemptions", () => {
    const oldRules = cfg.all.filter((r) => r.has?.some((h) => h.value === escDots(OLD_HOST)));
    expect(oldRules.length).toBeGreaterThan(10);
    for (const r of oldRules) expect(r.missing).toHaveLength(3);
  });
});

describe("the 2A.2a leftovers: a host with a port", () => {
  it("the host pattern is the escaped name, never the port", () => {
    expect(cfg.siteHostPorted.length).toBeGreaterThan(0);
    for (const r of cfg.siteHostPorted) {
      expect(r.has).toEqual([{ type: "host", value: "www\\.old\\.test" }]);
      expect(r.destination.startsWith("https://www.new.test:8443")).toBe(true);
    }
  });

  it("the escaped dots do not match another name", () => {
    for (const r of [...cfg.siteHostPorted, ...cfg.all.filter(isAppRule)]) {
      const re = new RegExp(`^${r.has![0].value}$`);
      expect(re.test("wwwXoldXtest")).toBe(false);
      expect(re.test("wwwXnewXtest")).toBe(false);
    }
  });
});

describe("the short domain", () => {
  const short = cfg.withShort.filter(isShortRule);

  // The stays rule of one host form: its source matches the public paths (the complement of the app rule).
  const staysRules = (rules: Rule[]) =>
    rules.filter((r) => isShortRule(r) && r.source.includes("(?=("));

  it("is one 307 rule per host form, to the main host, path and query kept", () => {
    const moved = staysRules(cfg.withShort);
    expect(moved).toHaveLength(2);
    expect(moved.map((r) => r.has![0].value).sort()).toEqual(SHORT_HOSTS.map(escDots).sort());
    for (const r of short) {
      expect(r.missing).toBeUndefined();
      // every alias rule is a temporary redirect (307): permanent false, never a statusCode 301
      expect(r.permanent).toBe(false);
      expect(r.statusCode).toBeUndefined();
    }
    for (const host of SHORT_HOSTS) {
      const at = new URL("/pricing?utm_source=x", `https://${host}`);
      const hop = hopOf(cfg.withShort, at);
      expect(hop!.rule.permanent).toBe(false);
      expect(hop!.rule.statusCode).toBeUndefined();
      expect(hop!.next.origin).toBe(MAIN.origin);
      expect(hop!.next.pathname).toBe("/pricing");
      expect(hop!.next.search).toBe("?utm_source=x");
      expect(hopOf(cfg.withShort, new URL("/", `https://${host}`))!.next.origin).toBe(MAIN.origin);
    }
  });

  it("the stays rule matches no app path, on its own", () => {
    const moved = staysRules(cfg.withShort);
    expect(moved).toHaveLength(2);
    const routes = crossPaths();
    expect(routes).toContain("/login");
    for (const rule of moved) {
      for (const route of [...routes, "/sign-in"]) {
        expect(pathToRegexp(rule.source).exec(route)).toBeNull();
      }
      expect(pathToRegexp(rule.source).exec("/pricing")).not.toBeNull();
    }
  });

  // A6 R3 (SA-1253 C4): the builder drops only the alias FORM that equals the main host, never the
  // whole alias (the old early return left the bare host serving the app with no rule).
  const hostsOf = (rules: Rule[]) =>
    [...new Set(rules.filter((r) => r.has).map((r) => r.has![0].value))].sort();
  const appHostValues = (rules: Rule[], exclude: string[]) =>
    hostsOf(rules).filter((h) => !exclude.includes(h));

  it("an alias that is the main host's www form keeps its bare form (and the reverse)", () => {
    // main www.new.test: the bare form new.test stays an alias host
    for (const rules of [cfg.shortIsMain, cfg.shortIsMainBare]) {
      expect(appHostValues(rules, [escDots(OLD_HOST), escDots(MAIN_HOST)])).toEqual([
        escDots("new.test"),
      ]);
    }
    // main new.test (bare): the www form stays an alias host
    for (const rules of [cfg.bareShortIsMain, cfg.bareShortIsMainWww]) {
      expect(appHostValues(rules, [escDots("old.test"), escDots("new.test")])).toEqual([
        escDots("www.new.test"),
      ]);
    }
  });

  it("makes no alias rule when the key is absent", () => {
    expect(cfg.all.filter(isShortRule)).toEqual([]);
    expect(cfg.all.filter((r) => r.statusCode !== undefined)).toEqual([]);
  });

  it("holds no alias host rule of any kind when the site origin equals the old origin (rollback)", () => {
    expect(cfg.sameWithAlias.filter((r) => r.has)).toEqual([]);
    expect(cfg.sameWithAlias.filter((r) => r.statusCode !== undefined)).toEqual([]);
  });

  it("holds the rules of every alias in the list, and an alias equal to the old host adds none", () => {
    expect(appHostValues(cfg.twoAliases, [escDots(OLD_HOST), escDots(MAIN_HOST)]).sort()).toEqual(
      [...SHORT_HOSTS, "other.short.test", "www.other.short.test"].map(escDots).sort(),
    );
    // the old host's own www form is never an alias host: its rules are exactly the old-host rules
    const ownRules = (rules: Rule[]) =>
      rules.filter((r) => r.has?.some((h) => h.value === escDots(OLD_HOST)));
    expect(JSON.stringify(ownRules(cfg.aliasEqualsOld))).toBe(JSON.stringify(ownRules(cfg.all)));
  });

  it("brand.json names the bare host as the one alias, and no longer carries shortOrigin", () => {
    const brand = JSON.parse(
      fs.readFileSync(path.join(WEB_ROOT, "../../packages/types/brand/brand.json"), "utf8"),
    );
    expect(brand.shortOrigin).toBeUndefined();
    expect(brand.aliasOrigins).toEqual(["https://xrov.io"]);
    // HELD (R-210 H1): until launch day the site shares the old host, so no host rule exists and a
    // merge is not the domain cutover. Launch day sets site.origin to the alias's www form
    // ("https://www.xrov.io") in its own diff, after the owner confirms the new domain is serving.
    expect((brand.site ?? brand).origin).toBe(brand.oldOrigin);
    expect(cfg.held).toEqual(cfg.equalAll); // no host rule of any kind: the old addresses keep their 308s
    // R-210 M1: the eight old addresses that were permanent at the merge base still are
    for (const src of [
      "/wholesalers",
      "/distributors",
      "/retailers",
      "/buyer",
      "/book-a-demo",
      "/demo",
      "/sign-in",
      "/about",
    ]) {
      const rule = cfg.held.find((r) => r.source === src);
      expect(rule).toBeDefined();
      expect(rule?.permanent).toBe(true);
      expect(rule?.has).toBeUndefined();
    }
  });
});

// SA-1253 T6: the launch matrix on fixture hosts, followed the way a browser follows a 307.
describe("T6: the launch matrix (old host, main host, bare alias host)", () => {
  const OLD = "www.old.test";
  const BARE = "new.test";
  const MAINHOST = "www.new.test";
  const hop = (host: string, url: string, ua = BROWSER, cookies: string[] = []) =>
    hopOf(cfg.launch, new URL(url, `https://${host}`), ua, cookies);

  function chain(host: string, url: string, ua = BROWSER, cookies: string[] = []) {
    let at = new URL(url, `https://${host}`);
    const seen = [at.host];
    const statuses: Array<number | boolean | undefined> = [];
    for (let i = 0; i < 6; i++) {
      const h = hopOf(cfg.launch, at, ua, cookies);
      if (!h) break;
      statuses.push(h.rule.statusCode ?? h.rule.permanent);
      at = h.next;
      seen.push(at.host);
    }
    return { at, hops: statuses.length, statuses, seen };
  }

  it("old /pricing: one 307 to the main host's /pricing", () => {
    const c = chain(OLD, "/pricing");
    expect(c.hops).toBe(1);
    expect(c.statuses).toEqual([false]);
    expect(c.at.href).toBe("https://www.new.test/pricing");
  });

  it("main /login?next=/x: one 307 to the old host's /login?next=/x", () => {
    const c = chain(MAINHOST, "/login?next=/x");
    expect(c.hops).toBe(1);
    expect(c.statuses).toEqual([false]);
    expect(c.at.href).toBe("https://www.old.test/login?next=/x");
  });

  it("bare /pricing: one 307 to the main host's /pricing", () => {
    const c = chain(BARE, "/pricing");
    expect(c.hops).toBe(1);
    expect(c.statuses).toEqual([false]);
    expect(c.at.href).toBe("https://www.new.test/pricing");
  });

  it("bare /login?next=/x: one 307 to the old host's /login?next=/x", () => {
    const c = chain(BARE, "/login?next=/x");
    expect(c.hops).toBe(1);
    expect(c.statuses).toEqual([false]);
    expect(c.at.href).toBe("https://www.old.test/login?next=/x");
  });

  it("main /pricing: no rule, served as it is", () => {
    expect(hop(MAINHOST, "/pricing")).toBeNull();
  });

  it("old /pricing with a presence cookie, or the shell user agent: no rule", () => {
    expect(hop(OLD, "/pricing", BROWSER, [OP_PRESENCE_COOKIE])).toBeNull();
    expect(hop(OLD, "/pricing", BROWSER, [BUYER_PRESENCE_COOKIE])).toBeNull();
    expect(hop(OLD, "/pricing", `Mozilla/5.0 ${SHELL_UA_PRODUCT}/1.0`)).toBeNull();
  });

  it("no path on any of the three hosts takes more than two hops or visits a host twice", () => {
    const paths = [...cfg.publicPaths, ...crossPaths(), "/sign-in", "/book-a-demo", "/_next/x"];
    const bad: string[] = [];
    for (const host of [OLD, MAINHOST, BARE]) {
      for (const p of paths) {
        const c = chain(host, `${p}?next=/x`);
        // a hop that stays on its host is not a revisit
        const hostTrail = c.seen.filter((h, i) => h !== c.seen[i - 1]);
        if (!(c.hops <= 2 && new Set(hostTrail).size === hostTrail.length)) {
          bad.push(`${host}${p}: ${c.seen.join(" > ")}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("the partition pin: every host rule has exactly one owner", () => {
  const owners = (r: Rule) =>
    [r.has?.some((h) => h.value === escDots(OLD_HOST)), isAppRule(r), isShortRule(r)].filter(
      Boolean,
    ).length;
  const FOURTH: Rule = {
    source: "/:path*",
    has: [{ type: "host", value: escDots("www.fourth.test") }],
    destination: "https://www.new.test/:path*",
    permanent: false,
  };
  const unowned = (rules: Rule[]) => rules.filter((r) => r.has && owners(r) !== 1);

  it("every host rule in the list belongs to the old, main or short set, once", () => {
    expect(unowned(cfg.withShort)).toEqual([]);
    expect(unowned(cfg.all)).toEqual([]);
  });

  it("a rule on a fourth host fails the pin", () => {
    expect(unowned([...cfg.withShort, FOURTH])).toEqual([FOURTH]);
  });
});
