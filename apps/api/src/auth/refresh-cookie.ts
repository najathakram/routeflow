import { ForbiddenException } from "@nestjs/common";
import type { Response } from "express";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { isOriginAllowed } from "../common/cors-origin-policy";

/**
 * B355 / SA-1419 S1: the httpOnly refresh-cookie carrier for BOTH auth realms (staff `rf_refresh`, buyer
 * `rf_buyer_refresh`). One helper, so the flags, the read and the CSRF rule cannot differ between realms.
 *
 * The cookie is Secure, httpOnly and SameSite=Lax, scoped to its realm's auth path. cookie-parser is not wired
 * globally; the one cookie is read by hand from the raw header.
 *
 * Cookie clients (browsers) are CSRF-checked: a refresh that presents the COOKIE must carry an allow-listed
 * Origin (see `assertCookieOriginAllowed`). A body-token client (Expo mobile) sends no cookie and is unchanged.
 */

export interface RefreshCookie {
  readonly name: string;
  readonly path: string;
}

export const STAFF_REFRESH_COOKIE: RefreshCookie = { name: "rf_refresh", path: "/api/v1/auth" };
export const BUYER_REFRESH_COOKIE: RefreshCookie = {
  name: "rf_buyer_refresh",
  path: "/api/v1/buyer/auth",
};

const REFRESH_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30d fallback (matches refresh TTL)

/** Set the refresh token as an httpOnly, Secure, SameSite=Lax cookie. */
export function setRefreshCookie(res: Response, cookie: RefreshCookie, token: string): void {
  res.cookie(cookie.name, token, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: cookie.path,
    maxAge: refreshCookieMaxAge(token),
  });
}

/** Clear the refresh cookie. The options must match those used when setting it. */
export function clearRefreshCookie(res: Response, cookie: RefreshCookie): void {
  res.clearCookie(cookie.name, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: cookie.path,
  });
}

/** Read the cookie from the raw Cookie header (no cookie-parser). */
export function readRefreshCookie(req: any, cookie: RefreshCookie): string | undefined {
  const raw = req?.headers?.cookie;
  if (!raw || typeof raw !== "string") return undefined;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === cookie.name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

/**
 * CSRF guard for a request that presents a refresh COOKIE: its Origin header must be on the CORS allow-list.
 * A cookie with no Origin is refused too (a browser always sends one on a cross-site POST, so its absence means
 * a non-browser caller replaying a stolen cookie). 403 ORIGIN_NOT_ALLOWED; nothing is read or rotated.
 */
export function assertCookieOriginAllowed(
  req: any,
  env: Record<string, string | undefined> = process.env,
): void {
  const origin = req?.headers?.origin;
  if (typeof origin === "string" && origin && isOriginAllowed(origin, env)) return;
  throw new ForbiddenException({
    code: API_ERROR_CODES.ORIGIN_NOT_ALLOWED,
    message: "This request's origin is not allowed.",
  });
}

/** Align the cookie lifetime with the refresh token's own `exp` when decodable. */
function refreshCookieMaxAge(token: string): number {
  try {
    const seg = token.split(".")[1];
    const decoded = JSON.parse(Buffer.from(seg, "base64url").toString("utf-8"));
    if (typeof decoded?.exp === "number") {
      const ms = decoded.exp * 1000 - Date.now();
      if (ms > 0) return ms;
    }
  } catch {
    // fall through to the default
  }
  return REFRESH_COOKIE_MAX_AGE_MS;
}
