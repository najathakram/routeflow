import axios from "axios";
import { adminLoginUrl } from "@/lib/platform-admin/admin-return-path";
import { renewAndResend } from "@/lib/renew-and-resend";

const BASE_URL =
  typeof window !== "undefined"
    ? (process.env.NEXT_PUBLIC_API_URL ??
      `${window.location.protocol}//${window.location.hostname}:3000/api/v1`)
    : "http://localhost:3000/api/v1";

export const ADMIN_KEYS = {
  accessToken: "superAdminToken",
  refreshToken: "superAdminRefreshToken",
};

export const superAdminClient = axios.create({ baseURL: BASE_URL });

// ─── Request interceptor: attach access token ─────────────────────────────────

superAdminClient.interceptors.request.use((config) => {
  if (typeof window !== "undefined") {
    const token = localStorage.getItem("superAdminToken");
    if (token) config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// ─── Response interceptor: silent refresh on 401 ─────────────────────────────

renewAndResend(superAdminClient, {
  keys: ADMIN_KEYS,
  url: `${BASE_URL}/auth/refresh`,
  startOver: () => {
    window.location.href = "/admin/dashboard";
  },
  signedOut: () => {
    window.location.href = adminLoginUrl(window.location.pathname + window.location.search);
  },
});
