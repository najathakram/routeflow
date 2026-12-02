import { Logger, UnauthorizedException } from "@nestjs/common";
import type { AuthService, DeviceInfo } from "./auth.service";

/** SEC-4 / F11-002: the httpOnly refresh cookie's name (set and cleared by AuthController). */
export const REFRESH_COOKIE = "rf_refresh";

/** A refresh token that verifies but has no session row: the same 401 and message as any revoked token. */
export class RefreshRowMissingError extends UnauthorizedException {
  constructor() {
    super("Refresh token revoked or expired");
  }
}

const logger = new Logger("RefreshCredential");

/** The refresh cookie from the raw Cookie header (no cookie-parser). An unreadable value is no cookie. */
export function readRefreshCookie(req: any): string | undefined {
  const raw = req?.headers?.cookie;
  if (!raw || typeof raw !== "string") return undefined;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1 || part.slice(0, idx).trim() !== REFRESH_COOKIE) continue;
    try {
      return decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      continue; // an unreadable pair is skipped; a readable one may follow
    }
  }
  return undefined;
}

/**
 * b355: which refresh token renews the session. A body token is the session the client asked to renew,
 * so it is used first and the cookie is not read. The cookie stands in only when the body token verifies,
 * its row is gone, and the cookie names the same account; anything else is the body token's 401. With no
 * body token the cookie is used, as before.
 */
export async function resolveRefreshCredential(
  auth: Pick<AuthService, "refresh" | "refreshSubjectOf">,
  bodyToken: string | undefined,
  req: any,
  deviceInfo?: DeviceInfo,
) {
  if (!bodyToken) {
    const cookie = readRefreshCookie(req);
    if (!cookie) throw new UnauthorizedException("Invalid or expired refresh token");
    return auth.refresh(cookie, deviceInfo);
  }
  try {
    return await auth.refresh(bodyToken, deviceInfo);
  } catch (err) {
    const cookie = err instanceof RefreshRowMissingError ? readRefreshCookie(req) : undefined;
    if (!cookie || cookie === bodyToken) throw err;
    const sub = auth.refreshSubjectOf(bodyToken);
    // A cookie that does not verify counts as another account's and is never used.
    const sameAccount = sub !== null && auth.refreshSubjectOf(cookie) === sub;
    const outcome = sameAccount ? "same_account_rescue" : "other_account_ignored";
    logger.warn(`auth.refresh.carrier_disagreement realm=staff outcome=${outcome}`);
    if (!sameAccount) throw err;
    return auth.refresh(cookie, deviceInfo);
  }
}
