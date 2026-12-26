"use client";

import * as React from "react";
import {
  type AuthUser,
  getStoredUser,
  login as apiLogin,
  logout as apiLogout,
  refreshTokens,
  onCrossTabTokenChange,
  clearOpPresenceCookie,
} from "./auth";
import {
  expireImpersonation,
  getImpersonation,
  isImpersonationExpiring,
  subscribeImpersonation,
} from "./impersonation";
import { isOperatorSurface } from "./api-client";
import { SESSION_REFRESHED } from "./auth-keys";
import { clearAllLiveCarts } from "./counter-live-cart-keys";
import { clearAllInvoiceDrafts } from "./invoice-draft-storage";
import { MARKETING_PAGE_PATHS } from "./marketing-routes";
import { refreshUntilJudged } from "./refresh-until-judged";

// ─── Types ────────────────────────────────────────────────────────────────────

export type { AuthUser };

interface AuthContextValue {
  isAuthenticated: boolean;
  isLoading: boolean;
  user: AuthUser | null;
  login: (username: string, password: string) => Promise<AuthUser>;
  logout: () => Promise<void>;
}

// ─── Context ──────────────────────────────────────────────────────────────────

const AuthContext = React.createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = React.useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = React.useState(true);

  // Ends the wait below; a sign-in or sign-out here does too.
  const stopWait = React.useRef(() => {});

  // On mount: restore session from stored token (or try refresh)
  React.useEffect(() => {
    // A hard load with an expired impersonation token never runs the request interceptor: end it here, through the one
    // owner, before the empty session sends the operator to /login. Operator surfaces only (not /admin, sign-in, buyer or marketing pages).
    if (getImpersonation()?.expired && isOperatorSurface()) expireImpersonation();
    if (isImpersonationExpiring()) return; // leaving for the tenants list: stay on the spinner (also StrictMode's second run)
    const stored = getStoredUser();
    if (stored) {
      setUser(stored);
      setIsLoading(false);
    } else {
      stopWait.current = refreshUntilJudged(refreshTokens, (data) => {
        // null with a stored session: another tab renewed it while this one asked.
        const restored = data?.user ?? getStoredUser();
        if (restored) setUser(restored);
        // No restorable session → any lingering presence cookie is stale;
        // drop it so the landing page stops auto-redirecting.
        else clearOpPresenceCookie();
        setIsLoading(false);
      });
    }
    return () => stopWait.current();
  }, []);

  // Impersonation set/clear swaps the active token without a route change —
  // re-read the decoded identity so the header chip and role gates follow the
  // acting session. Only a NON-NULL read is applied: a null read (the stored
  // access token has simply aged out while the refresh token is still good)
  // must never tear down an established session — that would bounce an idle
  // tab to /login. Cross-tab sign-out is onCrossTabTokenChange's job below.
  // Do NOT fall back to refreshTokens() here either — a null read during the
  // transition must not re-pin the old session.
  React.useEffect(() => {
    return subscribeImpersonation(() => {
      const next = getStoredUser();
      if (next) setUser(next);
    });
  }, []);

  // W-2916: the back office can change the Workspace ID under a signed-in person. A refresh here or in another tab
  // brings the new one; only a changed ID on the same account is applied.
  React.useEffect(() => {
    const reread = () => {
      const next = getStoredUser();
      if (!next) return;
      setUser((prev) =>
        prev?.id === next.id && prev.tenantSlug !== next.tenantSlug ? next : prev,
      );
    };
    window.addEventListener(SESSION_REFRESHED, reread);
    window.addEventListener("storage", reread);
    return () => {
      window.removeEventListener(SESSION_REFRESHED, reread);
      window.removeEventListener("storage", reread);
    };
  }, []);

  React.useEffect(() => {
    return onCrossTabTokenChange(() => {
      clearAllLiveCarts(); // signed out in another tab: this browser keeps no unfinished counter sale
      clearAllInvoiceDrafts();
      // Don't punt the user to /login if they're on a public marketing route —
      // they may not even know they were ever signed in. Marketing pages are
      // public and should keep rendering regardless of token state.
      const MARKETING_ROUTES = new Set<string>([...MARKETING_PAGE_PATHS, "/buyer"]);
      if (typeof window !== "undefined" && MARKETING_ROUTES.has(window.location.pathname)) {
        return;
      }
      window.location.href = "/login";
    });
  }, []);

  const login = React.useCallback(async (username: string, password: string): Promise<AuthUser> => {
    const data = await apiLogin(username, password);
    stopWait.current();
    setUser(data.user);
    setIsLoading(false);
    return data.user;
  }, []);

  const logout = React.useCallback(async () => {
    stopWait.current();
    setUser(null);
    await apiLogout(); // redirects to /login
  }, []);

  return (
    <AuthContext.Provider
      value={{ isAuthenticated: user !== null, isLoading, user, login, logout }}
    >
      {children}
    </AuthContext.Provider>
  );
}

/** The auth context, or null outside an AuthProvider — for a UI gate that must fail CLOSED (show
 *  nothing role-gated) rather than throw where no provider is mounted. */
export function useOptionalAuth(): AuthContextValue | null {
  return React.useContext(AuthContext);
}

export function useAuth(): AuthContextValue {
  const ctx = React.useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
