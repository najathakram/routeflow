"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Shield } from "lucide-react";
import axios from "axios";
import { BRAND } from "@routeflow/types/brand";
import { isInShell } from "@/lib/in-shell";
import { SIGN_IN_NO_ANSWER_COPY, signInUnanswered } from "@/lib/sign-in-error-copy";
import { safeAdminReturnPath } from "@/lib/platform-admin/admin-return-path";

// ─── Google Icon (inline SVG, no external requests) ───────────────────────────
function GoogleIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
        fill="#4285F4"
      />
      <path
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
        fill="#34A853"
      />
      <path
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
        fill="#FBBC05"
      />
      <path
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
        fill="#EA4335"
      />
    </svg>
  );
}

export default function AdminLoginPage() {
  const router = useRouter();
  const [username, setUsername] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [showPassword, setShowPassword] = React.useState(false);
  const [isLoading, setIsLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // The page the session ended on, read after mount (not via useSearchParams, so the form keeps prerendering).
  const [returnTo, setReturnTo] = React.useState<string | null>(null);
  React.useEffect(() => {
    setReturnTo(safeAdminReturnPath(new URLSearchParams(window.location.search).get("next")));
  }, []);

  const apiUrl =
    process.env.NEXT_PUBLIC_API_URL?.replace(/\/api\/v1\/?$/, "") ??
    (typeof window !== "undefined"
      ? `${window.location.protocol}//${window.location.hostname}:3000`
      : "http://localhost:3000");

  const [googleLoading, setGoogleLoading] = React.useState(false);
  const [googleError, setGoogleError] = React.useState<string | null>(null);

  const handleGoogleSignIn = async () => {
    // #2653 / SA-542 Q3: never start Google inside the app shell (the CSS hides it; this guards it).
    if (isInShell()) return;
    setGoogleLoading(true);
    setGoogleError(null);
    try {
      const res = await axios.get(`${apiUrl}/api/v1/platform-admin/auth/google`);
      const { url } = res.data;
      if (url) {
        window.location.href = url;
      } else {
        throw new Error("No URL returned");
      }
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message;
      if (status === 503) {
        setGoogleError(
          msg ?? "Google sign-in is not configured. Contact the platform administrator.",
        );
      } else {
        setGoogleError(
          "Google sign-in is unavailable. Try again or use your username and password.",
        );
      }
      setGoogleLoading(false);
    }
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username || !password) {
      setError("Username and password are required.");
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      // Intentionally no X-Tenant-Slug header — SUPER_ADMIN has tenantId=null
      const res = await axios.post(`${apiUrl}/api/v1/auth/login`, { username, password });
      const { accessToken, refreshToken, user } = res.data;

      if (user.role !== "SUPER_ADMIN") {
        setError("This sign-in is for platform administrators only.");
        setIsLoading(false);
        return;
      }

      localStorage.setItem("superAdminToken", accessToken);
      localStorage.setItem("superAdminRefreshToken", refreshToken);
      router.push(returnTo ?? "/admin/dashboard");
    } catch (err: unknown) {
      const msg =
        (err as { response?: { data?: { message?: string } } })?.response?.data?.message ??
        "Invalid username or password.";
      const shown = typeof msg === "string" ? msg : "Sign-in failed.";
      setError(signInUnanswered(err) ? SIGN_IN_NO_ANSWER_COPY : shown);
      setIsLoading(false);
    }
  };

  return (
    <div
      className="flex min-h-screen items-center justify-center p-4"
      style={{ background: "linear-gradient(155deg, #10264d, #16375f 60%, #0c1f3d)" }}
    >
      <div className="w-full max-w-sm">
        {/* Header */}
        <div className="mb-8 flex flex-col items-center gap-3">
          <div
            className="flex h-14 w-14 items-center justify-center rounded-2xl shadow-lg backdrop-blur"
            style={{
              background: "linear-gradient(140deg, #234a74f5, #10264ded)",
              boxShadow: "inset 0 1px 0 #ffffff33, 0 7px 15px #10264d18",
            }}
          >
            <Shield className="h-7 w-7 text-white" />
          </div>
          <h1 className="text-2xl font-bold text-white">{BRAND.name} Platform</h1>
          <p className="text-sm text-[#c2d0e5]">Platform administrator sign-in</p>
        </div>

        {/* Card */}
        <div
          className="rounded-xl p-6 shadow-xl backdrop-blur-xl"
          style={{
            background: "linear-gradient(130deg, #ffffffc2, #ffffff61 48%, #f5faff85)",
            border: "1px solid #ffffffdb",
            boxShadow: "inset 0 1px 1px #fff, inset 0 -1px 1px #54718e17, 0 14px 45px #284a7210",
          }}
        >
          <form method="post" onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
            {returnTo && (
              <div
                role="status"
                className="rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-900 ring-1 ring-blue-200"
              >
                Your session ended. Sign in again to continue.
              </div>
            )}
            {error && (
              <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-200">
                {error}
              </div>
            )}

            <div className="flex flex-col gap-1">
              <label htmlFor="username" className="text-sm font-medium text-[#0f1b2d]">
                Username
              </label>
              <input
                id="username"
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Platform admin username"
                autoComplete="username"
                className="h-10 w-full rounded-lg border border-[#ffffffed] bg-[#ffffff73] px-3 text-sm text-[#152d51] placeholder:text-[#3b4f66] focus:border-[#a8c4dd] focus:outline-none focus:ring-2 focus:ring-[#2c70b8]/30"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="password" className="text-sm font-medium text-[#0f1b2d]">
                Password
              </label>
              <div className="relative">
                <input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Password"
                  autoComplete="current-password"
                  className="h-10 w-full rounded-lg border border-[#ffffffed] bg-[#ffffff73] px-3 pr-12 text-sm text-[#152d51] placeholder:text-[#3b4f66] focus:border-[#a8c4dd] focus:outline-none focus:ring-2 focus:ring-[#2c70b8]/30"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  className="absolute right-0 top-1/2 -translate-y-1/2 inline-flex h-11 w-11 items-center justify-center rounded text-[#3b4f66] hover:text-[#152d51] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0f1b2d]"
                >
                  {showPassword ? (
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                      <line x1="1" y1="1" x2="23" y2="23" />
                    </svg>
                  ) : (
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  )}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="mt-2 flex h-10 w-full items-center justify-center rounded-lg text-sm font-semibold text-white transition-colors hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60"
              style={{
                background: "linear-gradient(140deg, #234a74f5, #10264ded)",
                boxShadow: "inset 0 1px 0 #ffffff33, 0 7px 15px #10264d18",
              }}
            >
              {isLoading ? "Signing in…" : "Sign in"}
            </button>
          </form>
        </div>

        {/* Google Sign-In — hidden inside the app shell (#2653, app/shell.css) */}
        <div className="mt-4" data-google-signin>
          {/* Divider */}
          <div className="my-4 flex items-center gap-3">
            <div className="h-px flex-1 bg-white/15" />
            <span className="text-xs text-[#c2d0e5]">or</span>
            <div className="h-px flex-1 bg-white/15" />
          </div>

          {googleError && (
            <div className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-200">
              {googleError}
            </div>
          )}

          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={googleLoading || isLoading}
            className="flex h-10 w-full items-center justify-center gap-3 rounded-lg border border-[#ffffffed] bg-[#ffffffad] px-4 text-sm font-medium text-[#152d51] backdrop-blur transition-colors hover:bg-white focus:outline-none focus:ring-2 focus:ring-[#2c70b8]/30 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {googleLoading ? (
              <>
                <div className="h-4 w-4 animate-spin rounded-full border-2 border-[#688099] border-t-transparent" />
                <span>Redirecting to Google…</span>
              </>
            ) : (
              <>
                <GoogleIcon className="h-4 w-4" />
                <span>Continue with Google</span>
              </>
            )}
          </button>
        </div>

        <p className="mt-6 text-center text-xs text-[#c2d0e5]">
          {BRAND.name} Platform Administration — authorized personnel only
        </p>
      </div>
    </div>
  );
}
