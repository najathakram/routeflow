import axios from "axios";
import { adminLoginUrl } from "@/lib/platform-admin/admin-return-path";
import { serverDidNotJudge } from "@/lib/refresh-no-answer";
import { renewOnce, sameUser, sentToken, type TokenPair } from "@/lib/renew-once";

const BASE_URL =
  typeof window !== "undefined"
    ? (process.env.NEXT_PUBLIC_API_URL ??
      `${window.location.protocol}//${window.location.hostname}:3000/api/v1`)
    : "http://localhost:3000/api/v1";

const ADMIN_KEYS = { accessToken: "superAdminToken", refreshToken: "superAdminRefreshToken" };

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
// Uses the same queue pattern as api-client.ts to handle concurrent requests.

let isRefreshing = false;
let failedQueue: Array<{
  resolve: (token: string) => void;
  reject: (err: unknown) => void;
}> = [];

function processQueue(error: unknown, token: string | null = null) {
  failedQueue.forEach((p) => {
    if (error) p.reject(error);
    else p.resolve(token!);
  });
  failedQueue = [];
}

superAdminClient.interceptors.response.use(
  (r) => r,
  async (error) => {
    const original = error.config as typeof error.config & { _retry?: boolean };

    // Only intercept 401s that haven't been retried yet; never retry auth endpoints
    if (
      error.response?.status !== 401 ||
      original._retry ||
      original.url?.includes("/auth/refresh") ||
      original.url?.includes("/auth/login") ||
      original.url?.includes("/auth/logout")
    ) {
      return Promise.reject(error);
    }

    const sent = sentToken(original);
    if (isRefreshing) {
      return new Promise((resolve, reject) => {
        failedQueue.push({
          resolve: (token) => {
            if (!sameUser(sent, token)) return reject(error);
            original.headers.Authorization = `Bearer ${token}`;
            resolve(superAdminClient(original));
          },
          reject,
        });
      });
    }

    original._retry = true;
    isRefreshing = true;

    try {
      const { token } = await renewOnce<TokenPair>(
        ADMIN_KEYS,
        (refreshToken, limit) => axios.post(`${BASE_URL}/auth/refresh`, { refreshToken }, limit),
        sent,
      );
      // Someone else signed in here meanwhile: this call is never sent as them.
      if (!sameUser(sent, token)) {
        processQueue(error, null);
        window.location.href = "/admin/dashboard";
        return Promise.reject(error);
      }

      original.headers.Authorization = `Bearer ${token}`;
      processQueue(null, token);
      return superAdminClient(original);
    } catch (refreshError) {
      processQueue(refreshError, null);
      if (serverDidNotJudge(refreshError)) return Promise.reject(refreshError);
      if (typeof window !== "undefined") {
        localStorage.removeItem("superAdminToken");
        localStorage.removeItem("superAdminRefreshToken");
        window.location.href = adminLoginUrl(window.location.pathname + window.location.search);
      }
      return Promise.reject(refreshError);
    } finally {
      isRefreshing = false;
    }
  },
);
