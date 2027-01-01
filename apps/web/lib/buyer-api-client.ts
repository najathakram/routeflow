import axios from "axios";
import type { BuyerSeller } from "./buyer-auth";
import { BUYER_KEYS } from "./auth-keys";
import { renewAndResend } from "./renew-and-resend";

const BASE_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3000/api/v1").replace(
  /\/$/,
  "",
);

export const buyerApiClient = axios.create({ baseURL: BASE_URL });

// ─── Request interceptor: attach buyer access token + X-Tenant-Slug ──────────
//
// RF-220 / NEW-m2-1 TOKEN ISOLATION: this client reads ONLY rf:buyer:* keys.
// The operator portal stores its JWT under rf:op:* keys.
// Never read rf:op:* here — that would allow cross-context token bleed when
// the same browser session has both an operator and a buyer session open.

buyerApiClient.interceptors.request.use((config) => {
  if (typeof window !== "undefined") {
    const token = localStorage.getItem(BUYER_KEYS.accessToken);
    if (token) config.headers.Authorization = `Bearer ${token}`;

    const raw = localStorage.getItem(BUYER_KEYS.activeSeller);
    if (raw) {
      try {
        const seller: BuyerSeller = JSON.parse(raw);
        if (seller?.tenant?.slug) config.headers["X-Tenant-Slug"] = seller.tenant.slug;
      } catch {
        /* ignore */
      }
    }
  }
  return config;
});

// ─── Response interceptor: refresh on 401 ────────────────────────────────────

// Only bounce to the buyer login when the viewer is actually IN the buyer
// portal. The same browser routinely holds a staff or super-admin session
// too (the same Google account can be both), each with its own token pair
// and its own 401 handling — so redirecting from a `/dashboard` or
// `/admin` page would evict a perfectly valid session because an
// unrelated buyer token went stale. The tokens are cleared either way, so
// the next buyer-portal visit goes through the normal login flow.
const inPortalGoTo = (path: string) => {
  if (window.location.pathname.startsWith("/buyer")) window.location.href = path;
};

renewAndResend(buyerApiClient, {
  keys: BUYER_KEYS,
  url: `${BASE_URL}/buyer/auth/refresh`,
  startOver: () => inPortalGoTo("/buyer/portal"),
  signedOut: () => {
    localStorage.removeItem(BUYER_KEYS.activeSeller);
    inPortalGoTo("/buyer/login");
  },
});
