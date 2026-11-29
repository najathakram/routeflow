/**
 * B355 / SA-1419 S1: the ONE answer to "is this browser origin allowed to call the API with credentials".
 * CORS (main.ts) and the refresh-cookie Origin check (auth/refresh-cookie.ts) both read it, so the two cannot
 * drift: an origin the CORS layer refuses can never present a refresh cookie either.
 *
 *   - exact origins from CORS_ORIGINS (a comma list), else the local-development defaults;
 *   - any subdomain of CORS_WILDCARD_DOMAINS;
 *   - any `http://localhost:<port>`, OFF production only (production never trusts an arbitrary local port).
 *
 * A missing Origin is NOT decided here: CORS lets server-to-server calls through, while the cookie check refuses
 * a cookie that arrives with no Origin (`assertCookieOriginAllowed`).
 */

export const DEFAULT_CORS_ORIGINS = [
  "http://localhost:3001", // web dashboard
  "http://localhost:8081", // Expo web
  "http://localhost:19000", // Expo DevTools
  "http://localhost:19006", // Expo web (legacy)
];

type Env = Record<string, string | undefined>;

export function buildWildcardPatterns(env: Env = process.env): RegExp[] {
  const raw = env.CORS_WILDCARD_DOMAINS ?? "";
  return raw
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean)
    .map((domain) => {
      const escaped = domain.replace(/\./g, "\\.");
      return new RegExp(`^https?:\\/\\/[a-z0-9][a-z0-9-]*\\.${escaped}$`);
    });
}

export function isOriginAllowed(origin: string, env: Env = process.env): boolean {
  const exact = env.CORS_ORIGINS
    ? env.CORS_ORIGINS.split(",").map((o) => o.trim())
    : DEFAULT_CORS_ORIGINS;
  if (exact.includes(origin)) return true;
  // Any localhost port is allowed in development only (B355 R3).
  if (env.NODE_ENV !== "production" && /^http:\/\/localhost:\d+$/.test(origin)) return true;
  return buildWildcardPatterns(env).some((p) => p.test(origin));
}
