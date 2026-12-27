import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildContentSecurityPolicy } from "./csp.mjs";
import { listAppRoutes, placeStays } from "./lib/app-route-paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The ready-made pages (public/site/<page>.html) and the address each is served at: the one list the
// rewrites and the raw-path redirects below read. lib/static-site-page.ts keeps the same list for
// the route (static-site.test.ts pins that the two agree).
export const SITE_PAGES = {
  home: "/",
  pricing: "/pricing",
  product: "/product",
  landing: "/landing",
  "getting-started": "/getting-started",
  "does-and-doesnt": "/does-and-doesnt",
  "data-in-and-out": "/data-in-and-out",
  security: "/security",
  company: "/company",
  contact: "/contact",
  "use-cases": "/use-cases",
  "for-stores": "/for-stores",
};

// A page that carries {{brand:key}} tokens is complete only after app/site-page has filled them, so
// its raw file address must not serve it: it redirects to the clean address (307, like the other
// temporary redirects here). site-raw-path-redirect.static.test.ts fails when a page gains tokens
// without being listed, which is derived here from the file itself.
const tokenisedPages = Object.keys(SITE_PAGES).filter((page) =>
  /\{\{brand:/i.test(readFileSync(path.join(__dirname, "public", "site", `${page}.html`), "utf8")),
);

// The two addresses of the site, read from the brand seam (packages/types/brand/brand.json), the one
// place a host is typed. This file cannot import TypeScript, so it reads the JSON itself.
export function readSiteHosts() {
  const brand = JSON.parse(
    readFileSync(
      path.join(__dirname, "..", "..", "packages", "types", "brand", "brand.json"),
      "utf8",
    ),
  );
  return {
    // The site's main address is the overlay's origin (SA-1178 A6). With no overlay, or one equal to
    // oldOrigin, the two hosts are equal and no host rule of any kind exists (the rollback).
    origin: brand.site?.origin ?? brand.origin,
    oldOrigin: brand.oldOrigin,
    // Optional: the alias hosts (each a bare or www origin). Absent or empty means no alias rule.
    ...(Array.isArray(brand.aliasOrigins) && brand.aliasOrigins.length
      ? { aliasOrigins: brand.aliasOrigins }
      : {}),
  };
}

// The installed phone app's web view only allows the old host; it must never be sent to another one.
// Its user-agent token is the shell marker (packages/ui shell-bridge.ts SHELL_UA_PRODUCT). Next
// anchors a header value as a whole-string pattern, hence the dots.
const SHELL_USER_AGENT = ".*RouteFlowShell.*";

// A signed-in visitor's presence cookies (lib/presence-cookies.ts OP_PRESENCE_COOKIE and
// BUYER_PRESENCE_COOKIE; this file cannot import TypeScript, so the test pins these two names to
// the imported constants). A visitor who has one stays on the old host, where "/" serves the home
// page for everyone (middleware.ts) and the header offers "Open dashboard". One list for every host rule.
const PRESENCE_COOKIES = ["rf-op-auth", "rf-buyer-auth"];

/** The `missing` list every host rule carries: not the phone shell, not signed in. */
function hostRuleMissing() {
  return [
    { type: "header", key: "user-agent", value: SHELL_USER_AGENT },
    ...PRESENCE_COOKIES.map((key) => ({ type: "cookie", key })),
  ];
}

// Public addresses: the ready-made pages plus the two React pages (privacy, terms). Sign-in, sign-up
// and the reset pages are not here on purpose: they keep working on the old host.
const PUBLIC_PATHS = [...Object.values(SITE_PAGES), "/privacy", "/terms"];

/**
 * Temporary redirects from the old host to the same address on the new one, for the public addresses
 * only, never for the shell. They exist only while the two hosts differ; with one host a rule would
 * redirect to itself and loop. A legacy alias that ends on a public page gets its own rule to the
 * final page on the new host (one hop), placed before the same-host alias.
 * @param {{ origin: string, oldOrigin: string }} hosts
 * @param {Array<{ source: string, destination: string }>} aliases
 */
export function buildSiteHostRedirects({ origin, oldOrigin }, aliases) {
  const to = new URL(origin);
  const from = new URL(oldOrigin);
  if (to.host === from.host) return [];
  const rule = (source, destPath) => ({
    source,
    has: [{ type: "host", value: from.hostname.replace(/\./g, "\\.") }],
    missing: hostRuleMissing(),
    destination: `${to.origin}${destPath === "/" ? "" : destPath}`,
    permanent: false,
  });
  const publicPaths = new Set(PUBLIC_PATHS);
  return [
    ...PUBLIC_PATHS.map((source) => rule(source, source)),
    ...aliases
      .filter((alias) => publicPaths.has(alias.destination.replace(/#.*$/, "")))
      .map((alias) => rule(alias.source, alias.destination)),
  ];
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The paths that stay on the main host, derived and never typed: the public paths, every alias or
 * raw page address that ends on one, /_next/, every top-level entry of public/, every (marketing)
 * route, every app-root metadata file (favicon, robots, sitemap, manifest, numbered icons) at the
 * exact path Next serves, and /.well-known/. A new app route is outside
 * this set, so it is sent to the old host without anyone listing it; a new page joins SITE_PAGES
 * and stays.
 * @param {Array<{ source: string, destination: string }>} aliases
 * @param {ReturnType<typeof listAppRoutes>} [routes] the app's routes (injectable for a test)
 * @param {Array<{ name: string, isDirectory(): boolean }>} [publicEntries] top level of public/
 * @returns {{ exact: string[], prefixes: string[] }}
 */
export function deriveStays(
  aliases,
  routes = listAppRoutes(),
  publicEntries = readdirSync(path.join(__dirname, "public"), { withFileTypes: true }),
) {
  const publicPaths = new Set(PUBLIC_PATHS);
  // By place (lib/app-route-paths.mjs): every (marketing) route and the app-root fixed addresses.
  const exact = new Set([...PUBLIC_PATHS, ...placeStays(routes)]);
  for (const alias of aliases) {
    if (publicPaths.has(alias.destination.replace(/#.*$/, ""))) exact.add(alias.source);
  }
  const prefixes = new Set(["/_next/", "/.well-known/"]);
  for (const entry of publicEntries) {
    exact.add(`/${entry.name}`);
    if (entry.isDirectory()) prefixes.add(`/${entry.name}/`);
  }
  return { exact: [...exact], prefixes: [...prefixes] };
}

/**
 * Temporary redirects on the main host: every path outside the stays set goes to the same path and
 * query on the old host, where the app lives. One catch-all rule, no `missing` list (the presence
 * cookies and the phone shell belong to the old host). An alias that ends on an app path (such as
 * /sign-in) gets its own rule to the old host's final path (one hop), placed before the catch-all.
 * Like the old-host rules it exists only while the two hosts differ.
 * @param {{ origin: string, oldOrigin: string }} hosts
 * @param {Array<{ source: string, destination: string }>} aliases
 * @param {ReturnType<typeof listAppRoutes>} [routes] the app's routes (injectable for a test)
 * @param {Array<{ name: string, isDirectory(): boolean }>} [publicEntries] top level of public/
 */
export function buildAppHostRedirects(
  { origin, oldOrigin },
  aliases,
  routes = listAppRoutes(),
  publicEntries = undefined,
) {
  const to = new URL(origin);
  const from = new URL(oldOrigin);
  if (to.host === from.host) return [];
  return appPathRules(to.hostname, from.origin, aliases, routes, publicEntries);
}

/** The stays set as one regex body (exact names end the path, prefixes start it). */
function staysPattern(aliases, routes, publicEntries) {
  const { exact, prefixes } = deriveStays(aliases, routes, publicEntries);
  return [
    ...exact.map((p) => `${escapeRegex(p.slice(1))}/?$`),
    ...prefixes.map((p) => escapeRegex(p.slice(1))),
  ].join("|");
}

/** Rules for one host: app-ending aliases, then every path outside stays, to the old origin (307). */
function appPathRules(hostname, oldOrigin, aliases, routes = listAppRoutes(), publicEntries) {
  const has = [{ type: "host", value: hostname.replace(/\./g, "\\.") }];
  const publicPaths = new Set(PUBLIC_PATHS);
  return [
    ...aliases
      .filter((alias) => !publicPaths.has(alias.destination.replace(/#.*$/, "")))
      .map((alias) => ({
        source: alias.source,
        has,
        destination: `${oldOrigin}${alias.destination}`,
        permanent: false,
      })),
    {
      source: `/:path((?!(?:${staysPattern(aliases, routes, publicEntries)})).*)`,
      has,
      destination: `${oldOrigin}/:path`,
      permanent: false,
    },
  ];
}

/**
 * The alias hosts (each origin's bare and www form). Paths outside the stays set go straight to the
 * old host; paths inside it go to the same path and query on the main host. Both are 307 until after
 * the demo (a cached 301 would defeat a rollback) and both come from the one stays set, so they never
 * overlap. Only the form that equals the main host is dropped (never the whole alias). With one host
 * (the site origin equals the old origin) there is no alias rule of any kind.
 * @param {{ origin: string, oldOrigin: string, aliasOrigins?: string[] }} hosts
 * @param {Array<{ source: string, destination: string }>} aliases
 */
export function buildAliasHostRedirects({ origin, oldOrigin, aliasOrigins = [] }, aliases) {
  const to = new URL(origin);
  const from = new URL(oldOrigin);
  if (to.host === from.host) return [];
  const taken = new Set([to.hostname, from.hostname]);
  const hosts = [
    ...new Set(
      aliasOrigins.flatMap((alias) => {
        const bare = new URL(alias).hostname.replace(/^www\./, "");
        return [bare, `www.${bare}`];
      }),
    ),
  ].filter((host) => !taken.has(host));
  if (hosts.length === 0) return [];
  const stays = staysPattern(aliases);
  return hosts.flatMap((host) => [
    ...appPathRules(host, from.origin, aliases),
    {
      source: `/:path((?=(?:${stays})).*)`,
      has: [{ type: "host", value: host.replace(/\./g, "\\.") }],
      destination: `${to.origin}/:path`,
      permanent: false,
    },
  ]);
}

// The old marketing site's pages and addresses a visitor might guess, sent to the closest page of
// the new site (owner order, "no old look left anywhere"). The first eight are permanent, so search
// engines move the old addresses across; the last four stay temporary. A next.config redirect is
// evaluated before middleware and always carries its Location header (a prerendered redirect() page
// served from the ISR cache lost it; spec 36). /distributors, /demo and /about were guessed
// addresses that pointed at these pages: they go straight to the end of the chain. /faq,
// /integrations and /quickbooks open the FAQ section on the home page (id="faq").
const LEGACY_ALIASES = [
  { source: "/wholesalers", destination: "/product", permanent: true },
  { source: "/distributors", destination: "/product", permanent: true },
  { source: "/retailers", destination: "/for-stores", permanent: true },
  { source: "/buyer", destination: "/for-stores", permanent: true },
  { source: "/book-a-demo", destination: "/contact", permanent: true },
  { source: "/demo", destination: "/contact", permanent: true },
  { source: "/sign-in", destination: "/login", permanent: true },
  { source: "/about", destination: "/company", permanent: true },
  { source: "/features", destination: "/product", permanent: false },
  { source: "/faq", destination: "/#faq", permanent: false },
  { source: "/integrations", destination: "/#faq", permanent: false },
  { source: "/quickbooks", destination: "/#faq", permanent: false },
];

// Dashboard and sign-in addresses that used to be redirect()-only pages (W-2267, class of #665): a
// prerendered redirect page can lose its Location header from the ISR cache. Temporary, like the
// guessed aliases above. Exact sources, so /finance never covers /finance/dashboard; the query on
// /finance/expenses is carried by Next. Pinned by app/legacy-stub-redirects.static.test.ts.
const LEGACY_STUB_REDIRECTS = [
  { source: "/routes/trips", destination: "/deliveries", permanent: false },
  { source: "/routes/trips/new", destination: "/deliveries/new", permanent: false },
  { source: "/products/create", destination: "/products?action=new", permanent: false },
  { source: "/invoices/create", destination: "/invoices/new", permanent: false },
  { source: "/finance", destination: "/finance/dashboard", permanent: false },
  { source: "/finance/expenses", destination: "/vendor-bills", permanent: false },
  { source: "/customers/create", destination: "/customers?action=new", permanent: false },
  { source: "/admin/login", destination: "/admin-login", permanent: false },
];

// Every page's raw file address, which on the old host goes straight to the new host's page too.
const RAW_PAGE_ALIASES = Object.entries(SITE_PAGES).map(([page, destination]) => ({
  source: `/site/${page}.html`,
  destination,
}));

/** The aliases every host rule is built from (the legacy addresses and the raw page files). */
export const HOST_ALIASES = [...LEGACY_ALIASES, ...RAW_PAGE_ALIASES];

/** The whole redirect list for a pair of hosts (redirects() reads them from the brand seam). */
export function buildRedirects(hosts) {
  return [
    ...buildSiteHostRedirects(hosts, HOST_ALIASES),
    ...buildAppHostRedirects(hosts, HOST_ALIASES),
    ...buildAliasHostRedirects(hosts, HOST_ALIASES),
    {
      source: "/route-runs/:id",
      destination: "/routes/:id",
      permanent: true,
    },
    {
      source: "/route-runs/:id/dispatch",
      destination: "/routes/:id/dispatch",
      permanent: true,
    },
    // SA-1146 B-1 (B446): Checkout used to return to these two addresses, which are not pages. A link already
    // out (a Stripe session lives 23 h) lands on Billing with the return notice. Temporary on purpose; remove
    // both 7 days after deploy (register row). Pinned by lib/billing-return-redirects.static.test.ts.
    {
      source: "/billing/success",
      destination: "/settings/billing?checkout=success",
      permanent: false,
    },
    {
      source: "/billing/cancel",
      destination: "/settings/billing?checkout=cancelled",
      permanent: false,
    },
    ...LEGACY_ALIASES,
    ...LEGACY_STUB_REDIRECTS,
    // The raw file address of a tokenised page (see tokenisedPages).
    ...tokenisedPages.map((page) => ({
      source: `/site/${page}.html`,
      destination: SITE_PAGES[page],
      permanent: false,
    })),
  ];
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Produce a self-contained Node.js server for Docker deployment
  output: "standalone",

  // Pin the Turbopack workspace root to this app's grandparent (the repo
  // root, whether checked out at the main path or under .claude/worktrees/*).
  // Without this, Next 16 + Turbopack picks the wrong root when multiple
  // lockfiles are present in a worktree setup.
  turbopack: {
    root: path.resolve(__dirname, "..", ".."),
  },

  // Transpile monorepo packages so Next.js can compile their TypeScript/JSX
  transpilePackages: ["@routeflow/ui", "@routeflow/types", "@routeflow/scanning"],

  // Skip ESLint during production builds — it runs separately in CI. Without this, missing
  // ESLint plugin configs from the monorepo lockfile block the Docker build. Type errors DO fail
  // the build (#1672; check-types is clean).
  eslint: {
    ignoreDuringBuilds: true,
  },

  // Disable source maps in production — prevents attackers from reading
  // unminified code and discovering internal logic/patterns.
  productionBrowserSourceMaps: false,

  // Defence in depth for GHSA-2xp9-vwfh-vxw4 — fixed in Next 15.5.25 (its audit-allowlist entry
  // is retired); the optimizer stays off because the app never renders next/image. Pinned by
  // components/next-config-images.static.test.ts.
  images: {
    unoptimized: true,
  },

  async redirects() {
    return buildRedirects(readSiteHosts());
  },

  // The home, pricing, product, landing, company, contact, use-cases, for-stores and four deep pages
  // (getting-started, does-and-doesnt, data-in-and-out, security) are ready-made HTML under public/site (page,
  // styles, scripts, font and marks together). A beforeFiles rewrite serves each at its own
  // address after the middleware has run. The route behind it (app/site-page) is the file plus the
  // first-touch tag on every page and, when the build has a site ID, the visit-count tags.
  async rewrites() {
    return {
      beforeFiles: Object.entries(SITE_PAGES).map(([page, source]) => ({
        source,
        destination: `/site-page/${page}`,
      })),
    };
  },

  // Security headers applied to all routes
  async headers() {
    // F11-001: real Content-Security-Policy replacing the legacy X-XSS-Protection stub.
    // 'unsafe-inline' is required for Tailwind's runtime style injection and for
    // react-pdf's inline SVG; 'unsafe-eval' is required by Next.js dev overlay and by
    // some Radix/Framer internals. Both should be tightened to nonces once the app
    // migrates to a nonce-based CSP. connect-src covers the Railway API + socket.io.
    // NODE_ENV is not a usable discriminator in a built image — `next build` forces
    // production, so this branch is dead in every Docker image; the http API origin is
    // derived from NEXT_PUBLIC_API_URL instead (prod is https -> no change).
    const isDev = process.env.NODE_ENV !== "production";
    const csp = buildContentSecurityPolicy({ isDev, apiUrl: process.env.NEXT_PUBLIC_API_URL });

    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          // Site audit 2026-11-02 §7: www answered with no HSTS, so a first visit over http
          // was never pinned to https. One year, this host only: no includeSubDomains
          // (the API and other hosts are not ours to pin from here) and no preload
          // (a list entry outlives any later change of mind).
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            // camera=(self): the dashboard scans barcodes / invoices with the
            // device camera (getUserMedia). camera=() disabled it entirely —
            // Android Chrome enforces this header and threw "access denied"
            // even with the browser permission granted (iOS Safari ignored it,
            // so iPhone worked). Same-origin is all the scanner needs.
            key: "Permissions-Policy",
            value: "camera=(self), microphone=(), geolocation=(self), payment=(self)",
          },
          { key: "Content-Security-Policy", value: csp },
        ],
      },
      // F3-004: password-reset pages land with a single-use token in the URL.
      // Force no-referrer here (stricter than the site default) so the token can
      // never leak via the Referer of any subresource these pages load. The pages
      // also strip the token from the visible URL client-side after reading it.
      {
        source: "/reset-password",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/buyer/reset-password",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // A6: the marketing site's static, signed-out pages were shipping only
      // `s-maxage` (App Router's own ISR default) with no plain `max-age`, so
      // a shared/CDN cache could reuse the response but a visitor's own
      // browser had nothing telling it to — every in-session navigation
      // between marketing pages re-fetched the HTML. `stale-while-revalidate`
      // matches the App Router's own 300s ISR window (`x-nextjs-stale-time`),
      // so a background revalidation never blocks a repeat visit. Listed
      // explicitly, one path per route — NEVER widen this to a wildcard: every
      // other route in this app is either authenticated or reads
      // tenant/session state (buyer portal, dashboard, admin, auth), and a
      // shared Cache-Control there would leak one visitor's response to the
      // next behind the same CDN edge.
      {
        source: "/",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400",
          },
        ],
      },
      {
        source:
          "/:path(product|pricing|landing|company|contact|privacy|terms|getting-started|does-and-doesnt|data-in-and-out|security|use-cases|for-stores)",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400",
          },
        ],
      },
      // The files and the route behind those pages. Asked for by their own name they would repeat
      // the page at a second address, so search engines are told to leave them out; the pages
      // carry their own canonical link.
      {
        source:
          "/site/:page(home|pricing|product|landing|company|contact|getting-started|does-and-doesnt|data-in-and-out|security|use-cases|for-stores).html",
        headers: [{ key: "X-Robots-Tag", value: "noindex" }],
      },
      {
        source:
          "/site-page/:page(home|pricing|product|landing|company|contact|getting-started|does-and-doesnt|data-in-and-out|security|use-cases|for-stores)",
        headers: [{ key: "X-Robots-Tag", value: "noindex" }],
      },
    ];
  },
};

export default nextConfig;
