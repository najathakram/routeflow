import { apiClient } from "./api-client";
import { setTenantCookie, clearTenantCookie } from "./tenant-cookie";
import { rememberLastWorkspace } from "./last-workspace";
import { OP_KEYS, announceSessionRefresh } from "./auth-keys";
import { setOpPresenceCookie, clearOpPresenceCookie } from "./presence-cookies";
import { getImpersonation, clearImpersonation } from "./impersonation";
import { clearAllLiveCarts, liveCartKey } from "./counter-live-cart-keys";
import { parkStoredLiveCarts } from "./counter-live-cart-park";
import { clearAllInvoiceDrafts, resumeInvoiceDraftWrites } from "./invoice-draft-storage";
import { requireToken, serverDidNotJudge } from "./refresh-no-answer";

export { OP_PRESENCE_COOKIE, clearOpPresenceCookie } from "./presence-cookies";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AuthUser {
  id: string;
  username: string;
  role: "OPERATOR" | "DRIVER" | "CUSTOMER" | "SUPER_ADMIN" | "TENANT_ADMIN";
  status: "ACTIVE" | "INACTIVE" | "SUSPENDED";
  forcePasswordChange: boolean;
  isAdmin?: boolean;
  canActAsDriver?: boolean;
  tenantSlug?: string | null;
  /** From the JWT (`tenantId`): the tenant segment of the local unsent-order copy key (SA-817). */
  tenantId?: string | null;
  /** From a support session's JWT: the platform admin acting as this user. */
  impersonatedBy?: string;
}

export interface AuthResponse {
  accessToken: string;
  refreshToken: string;
  user: AuthUser;
}

// ─── Token helpers ────────────────────────────────────────────────────────────

function parseJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const part = token.split(".")[1];
    return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return null;
  }
}

export function getStoredUser(): AuthUser | null {
  if (typeof window === "undefined") return null;
  // Prefer impersonation token when active and not expired, fall back to the
  // namespaced operator token.
  const imp = getImpersonation();
  const token = imp && !imp.expired ? imp.token : localStorage.getItem(OP_KEYS.accessToken);
  if (!token) return null;
  const payload = parseJwtPayload(token);
  if (!payload) return null;
  // Reject expired tokens client-side (server also validates)
  if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) {
    return null;
  }
  return {
    id: payload.sub as string,
    username: payload.username as string,
    role: payload.role as AuthUser["role"],
    status: payload.status as AuthUser["status"],
    forcePasswordChange: payload.forcePasswordChange as boolean,
    isAdmin: (payload.isAdmin as boolean) ?? false,
    canActAsDriver: (payload.canActAsDriver as boolean) ?? false,
    tenantSlug: (payload.tenantSlug as string) ?? (imp && !imp.expired ? imp.slug : null),
    tenantId: (payload.tenantId as string | null | undefined) ?? null,
    impersonatedBy: payload.impersonatedBy as string | undefined,
  };
}

/**
 * True only for the account-admin roles (TENANT_ADMIN, SUPER_ADMIN). The api gates account-level
 * settings (billing export, numbering, import, SMTP, CRM, user management ...) to these roles, so
 * the UI offers those controls to nobody else (Perms PR1).
 */
export function isAccountAdmin(user: { role?: string } | null | undefined): boolean {
  return user?.role === "TENANT_ADMIN" || user?.role === "SUPER_ADMIN";
}

/** Tenant slug of the CURRENT session (JWT beats any cookie); null when logged out. */
export function getSessionTenantSlug(): string | null {
  return getStoredUser()?.tenantSlug ?? null;
}

// ─── Auth functions ───────────────────────────────────────────────────────────

/**
 * Adopt a freshly-issued operator token pair as THIS browser's session — the ONE post-login step
 * shared by password login, email verification and the in-app handoff (#2653, SA-542a), so none of
 * them can forget the presence cookie, the impersonation reset or the tenant cookie.
 */
export function adoptTokenPair(data: {
  accessToken: string;
  refreshToken: string;
  user?: { tenantSlug?: string | null } | null;
}): void {
  localStorage.setItem(OP_KEYS.accessToken, data.accessToken);
  localStorage.setItem(OP_KEYS.refreshToken, data.refreshToken);
  setOpPresenceCookie();
  // A stale impersonation must never carry into a fresh login — both
  // api-client.ts and getStoredUser() prefer it over the operator token,
  // which would otherwise hijack this brand-new session.
  clearImpersonation();
  // Correct the tenant cookie to match the authenticated user's actual tenant.
  // This ensures that even if the browser had a stale cookie from a previous
  // session or impersonation, all subsequent API calls use the correct tenant.
  if (data.user?.tenantSlug) {
    setTenantCookie(data.user.tenantSlug);
    // W2 B3: a separate stored value, so the next visit to /login can fill the Workspace ID in after
    // sign-out has cleared the cookie above.
    rememberLastWorkspace(data.user.tenantSlug);
  }
  announceSessionRefresh();
}

export async function login(
  username: string,
  password: string,
  tenantId?: string,
): Promise<AuthResponse> {
  const { data } = await apiClient.post<AuthResponse>("/auth/login", {
    username,
    password,
    tenantId,
  });
  adoptTokenPair(data);
  resumeInvoiceDraftWrites(); // a fresh sign-in may save drafts again
  return data;
}

/**
 * End the staff session here: revoke it server-side (best-effort) and clear every staff key, without navigating.
 * `logout` then goes to /login; W-839's "Shop" goes to the buyer login instead (SA-937 MUST 5: never two live sessions).
 */
export async function endStaffSession(): Promise<void> {
  const me = getStoredUser();
  // A support session parks nothing into the client's business (the cart there is not this operator's to keep).
  if (!getImpersonation()) await parkStoredLiveCarts(liveCartKey(me?.tenantSlug, me?.id)); // W-1184: an unfinished counter sale is parked on the server first, never lost to the sign-out
  try {
    await apiClient.post("/auth/logout");
  } catch {
    // Best-effort — clear tokens regardless of server response
  }
  localStorage.removeItem(OP_KEYS.accessToken);
  localStorage.removeItem(OP_KEYS.refreshToken);
  // #3731 review 3: the legacy unprefixed staff keys the Google callback still writes for unmigrated readers.
  localStorage.removeItem("accessToken");
  localStorage.removeItem("refreshToken");
  clearOpPresenceCookie();
  clearTenantCookie();
  // Before the impersonation marker goes: a support session's sign-out must leave the real user's drafts alone.
  clearAllInvoiceDrafts(); // nor an unsaved new invoice (ROW 447)
  clearImpersonation();
  clearAllLiveCarts(); // an unfinished counter sale never outlives its cashier's session
}

export async function logout(): Promise<void> {
  await endStaffSession();
  window.location.href = "/login";
}

/** null: no session to restore. Throws when the server didn't answer (W-2741): the session may still be good. */
export async function refreshTokens(): Promise<AuthResponse | null> {
  const refreshToken =
    typeof window !== "undefined" ? localStorage.getItem(OP_KEYS.refreshToken) : null;
  if (!refreshToken) return null;
  // Signed in, signed out or renewed meanwhile (here or in another tab): this answer is about a session that is gone.
  const accessToken = localStorage.getItem(OP_KEYS.accessToken);
  const replaced = () =>
    localStorage.getItem(OP_KEYS.refreshToken) !== refreshToken ||
    localStorage.getItem(OP_KEYS.accessToken) !== accessToken;
  // A renewal made elsewhere is announced here too, so this tab reads what it brought.
  const superseded = () => {
    if (localStorage.getItem(OP_KEYS.accessToken)) announceSessionRefresh();
    return null;
  };
  try {
    const { data } = await apiClient.post<AuthResponse>("/auth/refresh", {
      refreshToken,
    });
    requireToken(data);
    if (replaced()) return superseded();
    localStorage.setItem(OP_KEYS.accessToken, data.accessToken);
    localStorage.setItem(OP_KEYS.refreshToken, data.refreshToken);
    // Sliding window: keep the middleware-visible presence signal alive only
    // as long as the session actually refreshes.
    setOpPresenceCookie();
    // Re-sync the tenant cookie in case it drifted (impersonation, multi-tab
    // tenant switch) while this session's access token was still valid.
    if (data.user?.tenantSlug) {
      setTenantCookie(data.user.tenantSlug);
      // W-2916: /login fills this in after sign-out; a support session never changes it.
      if (!getImpersonation()) rememberLastWorkspace(data.user.tenantSlug);
    }
    announceSessionRefresh();
    return data;
  } catch (err) {
    if (serverDidNotJudge(err)) throw err;
    if (replaced()) return superseded();
    // The session is dead (token rejected) → drop the presence signal so the
    // landing page stops auto-redirecting.
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 401 || status === 403) clearOpPresenceCookie();
    return null;
  }
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const { data } = await apiClient.post<{
    message: string;
    accessToken?: string;
    refreshToken?: string;
  }>("/auth/change-password", { currentPassword, newPassword });
  if (data.accessToken && data.refreshToken) {
    localStorage.setItem(OP_KEYS.accessToken, data.accessToken);
    localStorage.setItem(OP_KEYS.refreshToken, data.refreshToken);
    setOpPresenceCookie();
  }
}

/**
 * First-password setup for Google-only accounts (no current password). The
 * server only accepts this while the account's password is NULL; it revokes
 * every other session and returns a fresh pair for this one.
 */
export async function setPassword(newPassword: string): Promise<void> {
  const { data } = await apiClient.post<{
    message: string;
    accessToken?: string;
    refreshToken?: string;
  }>("/auth/set-password", { newPassword });
  if (data.accessToken && data.refreshToken) {
    localStorage.setItem(OP_KEYS.accessToken, data.accessToken);
    localStorage.setItem(OP_KEYS.refreshToken, data.refreshToken);
    setOpPresenceCookie();
  }
}

// ─── Cross-tab isolation listener (NEW-m2-1 / RF-077) ────────────────────────
// If another tab removes the operator token (e.g. logs out), prompt re-auth
// in this tab too.

type ReauthCallback = () => void;

/**
 * Register a callback invoked when the operator token is removed by a sibling
 * tab. Returns an unsubscribe function. Call once from the root layout.
 */
export function onCrossTabTokenChange(cb: ReauthCallback): () => void {
  function handleStorageEvent(event: StorageEvent) {
    if (
      event.key === OP_KEYS.accessToken &&
      event.storageArea === localStorage &&
      !event.newValue
    ) {
      cb();
    }
  }
  window.addEventListener("storage", handleStorageEvent);
  return () => window.removeEventListener("storage", handleStorageEvent);
}
