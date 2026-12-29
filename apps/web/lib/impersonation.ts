import { clearTenantCookie } from "./tenant-cookie";
import { guardCounterLeave } from "./counter-cart-signal";
import { OP_KEYS } from "./auth-keys";
import { clearOpPresenceCookie, setOpPresenceCookie } from "./presence-cookies";

/**
 * Super-admin impersonation state — THE single reader/writer for the
 * impersonation localStorage keys (token, tenant slug, acting username).
 * Nothing else may touch these keys directly: stale impersonation state
 * hijacking fresh logins is exactly the bug this module exists to prevent.
 */
const TOKEN_KEY = "impersonationToken";
const SLUG_KEY = "impersonationTenantSlug";
const USERNAME_KEY = "impersonationUsername";
// The tenant id (never a URL) of the page the operator started from, so Exit returns there.
const SOURCE_ID_KEY = "impersonationSourceTenantId";
/** W-3530: this tab's unsaved private notes of a support session (held-invoice-note.ts): never the real user's. */
export const SUPPORT_NOTES_KEY = "rf.invoice-notes.support.v1";
const TENANTS_LIST = "/admin/tenants";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANGE_EVENT = "rf-impersonation-change";
// Set once an expiry has started the redirect to the tenants list; the page is leaving, so the api client sends nothing
// further and no 401 may sign the operator out on the way. A new impersonation starts clean.
let expiring = false;

export function isImpersonationExpiring(): boolean {
  return expiring;
}

export interface ImpersonationState {
  token: string;
  slug: string;
  username: string | null;
  expired: boolean;
}

function parseExp(token: string): number | null {
  try {
    const seg = (token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(seg));
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

export function getImpersonation(): ImpersonationState | null {
  if (typeof window === "undefined") return null;
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) return null;
  const slug = localStorage.getItem(SLUG_KEY) ?? "unknown";
  const username = localStorage.getItem(USERNAME_KEY);
  const exp = parseExp(token);
  return { token, slug, username, expired: exp !== null && exp * 1000 < Date.now() };
}

export function setImpersonation(
  token: string,
  slug: string,
  username?: string,
  sourceTenantId?: string,
): void {
  expiring = false;
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(SLUG_KEY, slug);
  if (sourceTenantId) {
    localStorage.setItem(SOURCE_ID_KEY, sourceTenantId);
  } else {
    localStorage.removeItem(SOURCE_ID_KEY);
  }
  if (username) {
    localStorage.setItem(USERNAME_KEY, username);
  } else {
    localStorage.removeItem(USERNAME_KEY);
  }
  // B1304: the acting admin works on the operator surfaces, so the browser carries the operator presence cookie the middleware
  // guard reads, set by the SAME helper a normal operator sign-in uses. The super admin's own session has none: without it a
  // browser that also holds a buyer session looks buyer-only and /dashboard bounces to /login.
  setOpPresenceCookie();
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function clearImpersonation(): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(SLUG_KEY);
  localStorage.removeItem(USERNAME_KEY);
  localStorage.removeItem(SOURCE_ID_KEY);
  sessionStorage.removeItem(SUPPORT_NOTES_KEY);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/**
 * Where Exit impersonation lands: the tenant page the operator started from, else the tenants list.
 * Only a stored tenant ID is trusted, and only when it is a UUID: the path is built here from it,
 * never read back as a URL, so a tampered value cannot redirect anywhere else.
 */
export function exitImpersonationTarget(): string {
  if (typeof window === "undefined") return TENANTS_LIST;
  let id: string | null = null;
  try {
    id = localStorage.getItem(SOURCE_ID_KEY);
  } catch {
    id = null;
  }
  return id && UUID_RE.test(id) ? `${TENANTS_LIST}/${id.toLowerCase()}` : TENANTS_LIST;
}

/**
 * End an impersonation from the UI. Used by BOTH the red banner and the avatar
 * menu's "Exit impersonation" item (B138) — one copy, never two.
 *
 * Never POSTs /auth/logout: an impersonation token's `sub` is the tenant's
 * TENANT_ADMIN, so a server logout would revoke that admin's sessions on every
 * device. The super-admin's own session carries no tenant, so there is nothing
 * to re-pin the cookie from. Hard-load (not router.push) so every provider —
 * AuthProvider, TenantProvider, the nav — remounts cleanly on the operator
 * session instead of carrying impersonated state over a soft nav.
 */
export function exitImpersonation(): void {
  if (typeof window === "undefined") return;
  // a sale is being recorded: do not hard-load away; lines in the cart: ask first
  if (guardCounterLeave(doExitImpersonation)) return;
  doExitImpersonation();
}

/**
 * Everything ending an impersonation clears: the presence cookie (unless the browser holds an operator session of its
 * own, B1304), the tenant cookie and the impersonation keys. Shared by Exit and by token expiry (#1544), so an expired
 * impersonation can never leave the impersonated tenant pinned for the operator session. Idempotent (two tabs may expire
 * at once).
 */
export function endImpersonationSession(): void {
  if (typeof window === "undefined") return;
  if (!localStorage.getItem(OP_KEYS.accessToken) && !localStorage.getItem(OP_KEYS.refreshToken)) {
    clearOpPresenceCookie();
  }
  clearTenantCookie();
  clearImpersonation();
}

/** Where an expired impersonation lands, and the notice flag the tenants list reads once. */
export const IMPERSONATION_EXPIRED_URL = `${TENANTS_LIST}?impersonation=expired`;

/**
 * An impersonation token expired (request interceptor or a 401): end it completely, and when the operator is on a
 * tenant page, send them to the tenants list, which shows a one-line "Impersonation ended" notice (#1544).
 */
export function expireImpersonation(): void {
  if (typeof window === "undefined" || expiring) return;
  endImpersonationSession();
  if (!window.location.pathname.startsWith("/admin")) {
    // replace, not assign: Back must not restore the tenant page after the session ended.
    expiring = true;
    window.location.replace(IMPERSONATION_EXPIRED_URL);
  }
}

function doExitImpersonation(): void {
  // Read BEFORE clearing: clearImpersonation drops the stored source id.
  const target = exitImpersonationTarget();
  endImpersonationSession();
  window.location.href = target;
}

/**
 * Re-render hook: fires on set/clear in this tab and on impersonation-key
 * writes from other tabs. The storage listener is key-filtered on purpose — an
 * unfiltered one fires for EVERY cross-tab localStorage write (sidebar state,
 * dashboard view mode, …), and subscribers that re-read the session token would
 * then tear down a perfectly valid session on an unrelated write.
 */
export function subscribeImpersonation(onChange: () => void): () => void {
  function handleStorageEvent(event: StorageEvent) {
    if (event.storageArea !== localStorage) return;
    // key === null means localStorage.clear() — impersonation went with it.
    if (
      event.key !== null &&
      event.key !== TOKEN_KEY &&
      event.key !== SLUG_KEY &&
      event.key !== USERNAME_KEY &&
      event.key !== SOURCE_ID_KEY
    ) {
      return;
    }
    onChange();
  }
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", handleStorageEvent);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", handleStorageEvent);
  };
}
