"use client";

import * as React from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { superAdminClient } from "@/lib/admin-api";
import { isInternalEmail } from "@/lib/formatting";
import {
  requestVerificationResend,
  RESEND_FAILED_COPY,
  RESEND_SENT_COPY,
} from "@/lib/resend-verification";
import { statusLabel } from "../../../../_components/AdminBadge";
import { AdminCard } from "../../../../_components/AdminCard";

/** One tenant admin as the page's Admin Account read returns it. */
export interface ResettableAdmin {
  id: string;
  username: string;
  email: string | null;
  status: string;
  pendingSignup?: boolean;
}

type Refusal = "pending" | "off";
type Problem = "network" | "server" | "limit" | "gone" | "no-admin";
/** The page's read of the admin account: the card works without it, using the server's default admin. */
export type AdminReadStatus = "loading" | "loaded" | "failed";
/** Stands in for the server's default admin when the page could not read the admins. Its id is empty: no userId is sent. */
const DEFAULT_ADMIN: ResettableAdmin = {
  id: "",
  username: "This admin",
  email: null,
  status: "ACTIVE",
};
interface Result {
  emailTo: string | null;
  username: string;
  tempPassword: string;
  emailSent: boolean;
  emailSkippedReason: string | null;
}

const TOUCH = "!min-h-[44px] min-w-[44px]";

/** `j•••@acme.com`: the first character and the domain, nothing else. */
function maskAddress(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "•••";
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}
function usableAddress(admin: ResettableAdmin): string | null {
  return admin.email && !isInternalEmail(admin.email) ? admin.email : null;
}
function statusOf(err: unknown): { status?: number; code?: string } {
  const r = (err as { response?: { status?: number; data?: { code?: string } } })?.response;
  return { status: r?.status, code: r?.data?.code };
}

const PROBLEM_COPY: Record<Problem, string> = {
  network:
    "Couldn't reach RouteFlow. Check your connection and try again. Trying again is safe: it makes a new password.",
  server: "Something went wrong on our side. Try again in a minute.",
  limit: "Too many resets in a row. Wait a few minutes, then try again.",
  gone: "That admin could not be found. Reload the page and try again.",
  "no-admin": "This business has no admin yet. Use Create admin account above.",
};

/**
 * The super admin's "Reset admin password" card. It reads the page's one Admin Account read (no fetch of its own),
 * names the admin it will reset, and shows the temporary password until Done is pressed.
 */
export function AdminPasswordReset({
  tenantId,
  admins,
  readState,
  onReload,
  onReset,
  onPick,
}: {
  tenantId: string;
  admins: ResettableAdmin[];
  readState: AdminReadStatus;
  /** Reads the admins again without the page's loading state. Shown as "Reload admin account" when the read failed. */
  onReload?: () => void;
  /** Called after a reset succeeds, so the page can read the admin again. */
  onReset?: () => void;
  /** Called when a different admin is picked, so the Admin Account panel can show that admin. */
  onPick?: (id: string) => void;
}) {
  const [pickedId, setPickedId] = React.useState<string | null>(null);
  const [confirming, setConfirming] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<Result | null>(null);
  const [problem, setProblem] = React.useState<Problem | null>(null);
  const [refused, setRefused] = React.useState<Record<string, Refusal>>({});
  const [copyState, setCopyState] = React.useState<"idle" | "copied" | "failed">("idle");
  const [resend, setResend] = React.useState<"idle" | "busy" | "sent" | "failed">("idle");
  const resultRef = React.useRef<HTMLDivElement>(null);
  const passwordRef = React.useRef<HTMLElement>(null);

  // Turned-off admins do not count: there is nothing to choose between them and one live admin.
  const pickableCount = admins.filter((a) => a.status === "ACTIVE" || a.pendingSignup).length;
  const showPicker = pickableCount >= 2;
  const defaultMode = readState === "failed";
  const chosen = defaultMode
    ? DEFAULT_ADMIN
    : (admins.find((a) => a.id === pickedId) ??
      admins.find((a) => a.status === "ACTIVE") ??
      admins[0] ??
      null);

  React.useEffect(() => {
    if (!result) return;
    resultRef.current?.scrollIntoView?.({ block: "nearest" });
    resultRef.current?.focus();
  }, [result]);

  function reset() {
    setConfirming(false);
    setProblem(null);
    setResend("idle");
  }

  async function run(admin: ResettableAdmin) {
    setBusy(true);
    try {
      const res = await superAdminClient.post(
        `/platform-admin/tenants/${tenantId}/reset-admin-password`,
        admin.id ? { userId: admin.id } : {},
      );
      setCopyState("idle");
      setProblem(null);
      setResult({
        emailTo:
          typeof res.data.emailTo === "string" ? res.data.emailTo.replace(/\*\*\*/g, "•••") : null,
        username: res.data.username ?? admin.username,
        tempPassword: res.data.tempPassword,
        emailSent: res.data.emailSent === true,
        emailSkippedReason: res.data.emailSkippedReason ?? null,
      });
      onReset?.();
    } catch (err) {
      setProblem(null);
      const { status, code } = statusOf(err);
      if (status === 409 && code === API_ERROR_CODES.ADMIN_PENDING_SIGNUP) {
        setRefused((r) => ({ ...r, [admin.id]: "pending" }));
      } else if (status === 409 && code === API_ERROR_CODES.ADMIN_NOT_ACTIVE) {
        setRefused((r) => ({ ...r, [admin.id]: "off" }));
      } else if (status === 429) setProblem("limit");
      else if (status === 404 && code === API_ERROR_CODES.NO_TENANT_ADMIN) setProblem("no-admin");
      else if (status === 404 && code === API_ERROR_CODES.TENANT_ADMIN_NOT_FOUND)
        setProblem("gone");
      else if (status === undefined) setProblem("network");
      else setProblem("server");
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  async function copyPassword(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyState("copied");
    } catch {
      const node = passwordRef.current;
      if (node && typeof window !== "undefined") {
        const range = document.createRange();
        range.selectNodeContents(node);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      setCopyState("failed");
    }
  }

  async function resendSignup(admin: ResettableAdmin) {
    const to = usableAddress(admin);
    if (!to) return;
    setResend("busy");
    setResend((await requestVerificationResend(to)) === "sent" ? "sent" : "failed");
  }

  let body: React.ReactNode;
  if (result) {
    const who = result.username;
    let emailLine: string;
    if (result.emailSent && result.emailTo) {
      emailLine = `Password reset. We emailed a link to ${result.emailTo}. If it doesn't arrive, give ${who} this temporary password. They'll choose a new one when they sign in.`;
    } else if (result.emailSkippedReason === "no-email") {
      emailLine = `Password reset. ${who} has no email on file, so give them this temporary password. They'll choose a new one when they sign in.`;
    } else {
      emailLine = `Password reset, but the email didn't go out. Give ${who} this temporary password instead.${result.emailSkippedReason === "held" ? " Held: this is a test business." : ""}`;
    }
    body = (
      <div
        ref={resultRef}
        tabIndex={-1}
        role="status"
        className="rounded-lg bg-slate-700/60 p-4 ring-1 ring-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
      >
        <p className="text-sm text-slate-200">{emailLine}</p>
        <div className="mt-3 flex flex-wrap items-stretch gap-2">
          <code
            ref={passwordRef}
            aria-label="Temporary password"
            className="flex min-w-0 flex-1 select-all items-center break-all rounded bg-slate-900 px-3 py-2 font-mono text-sm text-green-400"
          >
            {result.tempPassword}
          </code>
          <button
            type="button"
            onClick={() => void copyPassword(result.tempPassword)}
            className={`${TOUCH} rounded px-3 text-sm font-medium text-slate-200 ring-1 ring-slate-500 hover:bg-slate-600`}
          >
            {copyState === "copied" ? "Copied" : "Copy"}
          </button>
        </div>
        {copyState === "failed" && (
          <p role="alert" className="mt-2 text-xs text-yellow-400">
            Couldn&apos;t copy. Press and hold the password to copy it.
          </p>
        )}
        <button
          type="button"
          onClick={() => {
            setResult(null);
            setCopyState("idle");
          }}
          className={`${TOUCH} mt-3 rounded-lg bg-slate-600 px-4 text-sm font-semibold text-white hover:bg-slate-500`}
        >
          Done
        </button>
      </div>
    );
  } else if (readState === "loading") {
    body = <p className="text-sm text-slate-400">Loading the admin account…</p>;
  } else if (!chosen || problem === "no-admin") {
    body = (
      <div className="flex flex-col items-start gap-3">
        <p role={problem === "no-admin" ? "alert" : undefined} className="text-sm text-slate-300">
          {PROBLEM_COPY["no-admin"]}
        </p>
      </div>
    );
  } else {
    const refusal: Refusal | null =
      refused[chosen.id] ??
      (chosen.status === "ACTIVE" ? null : chosen.pendingSignup ? "pending" : "off");
    const address = usableAddress(chosen);
    let action: React.ReactNode = null;
    if (refusal === "pending") {
      action = (
        <div className="flex flex-col items-start gap-2">
          <p className="text-sm text-slate-300">
            {chosen.username} hasn&apos;t confirmed their email yet, so there&apos;s no password to
            reset.
          </p>
          {address && (
            <button
              type="button"
              disabled={resend === "busy"}
              onClick={() => void resendSignup(chosen)}
              className={`${TOUCH} rounded-lg bg-slate-600 px-4 text-sm font-semibold text-white hover:bg-slate-500 disabled:opacity-50`}
            >
              Resend sign-up email
            </button>
          )}
          {resend === "sent" && (
            <p role="status" className="text-xs text-green-400">
              {RESEND_SENT_COPY}
            </p>
          )}
          {resend === "failed" && (
            <p role="alert" className="text-xs text-red-400">
              {RESEND_FAILED_COPY}
            </p>
          )}
        </div>
      );
    } else if (refusal === "off") {
      action = (
        <p className="text-sm text-slate-300">
          {chosen.username}&apos;s account is turned off. Contact the business to turn it back on in
          their Users page{showPicker ? ", or pick another admin." : "."}
        </p>
      );
    } else if (confirming) {
      action = (
        <div
          role="group"
          aria-label="Confirm the password reset"
          className="flex flex-col gap-3 rounded-lg bg-orange-900/40 p-4 ring-1 ring-orange-700"
        >
          <p className="text-sm text-orange-200">
            {defaultMode
              ? "Reset the password for this business's admin"
              : `Reset the password for ${chosen.username}${address ? ` (${maskAddress(address)})` : ""}`}
            ? They&apos;ll be signed out within 15 minutes and must choose a new password.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(chosen)}
              className={`${TOUCH} rounded-lg bg-orange-600 px-4 text-sm font-bold text-white hover:bg-orange-500 disabled:opacity-50`}
            >
              {busy ? "Resetting…" : "Reset password"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={reset}
              className={`${TOUCH} rounded-lg px-4 text-sm text-slate-300 ring-1 ring-slate-500 hover:bg-slate-700`}
            >
              Cancel
            </button>
          </div>
        </div>
      );
    } else {
      action = (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setProblem(null);
            setConfirming(true);
          }}
          className={`${TOUCH} self-start rounded-lg bg-orange-700/60 px-4 text-sm font-semibold text-orange-300 ring-1 ring-orange-600/40 transition-colors hover:bg-orange-700 disabled:opacity-50`}
        >
          Reset admin password
        </button>
      );
    }
    body = (
      <div className="flex flex-col gap-3" aria-busy={busy}>
        {defaultMode && (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-slate-300">
              We couldn&apos;t load the admin account. Use Reload admin account to see every admin,
              or reset the business&apos;s main admin below.
            </p>
            {onReload && (
              <button
                type="button"
                onClick={onReload}
                className={`${TOUCH} rounded-lg bg-slate-600 px-4 text-sm font-semibold text-white hover:bg-slate-500`}
              >
                Reload admin account
              </button>
            )}
          </div>
        )}
        {showPicker && (
          <div className="flex flex-col gap-1">
            <label htmlFor="reset-admin-picker" className="text-xs font-medium text-slate-400">
              Admin
            </label>
            <select
              id="reset-admin-picker"
              value={chosen.id}
              onChange={(e) => {
                setPickedId(e.target.value);
                onPick?.(e.target.value);
                reset();
              }}
              className={`${TOUCH} w-full rounded-lg border border-slate-600 bg-slate-700 px-3 text-sm text-white focus:border-indigo-500 focus:outline-none`}
            >
              {admins.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.username}
                  {a.status === "ACTIVE"
                    ? ""
                    : a.pendingSignup
                      ? " (waiting to confirm)"
                      : ` (${statusLabel(a.status).toLowerCase()})`}
                </option>
              ))}
            </select>
          </div>
        )}
        {action}
        {problem && (
          <div role="alert" className="flex flex-col items-start gap-2">
            <p className="text-sm text-red-400">{PROBLEM_COPY[problem]}</p>
            {(problem === "network" || problem === "server") && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(chosen)}
                className={`${TOUCH} rounded-lg bg-slate-600 px-4 text-sm font-semibold text-white hover:bg-slate-500 disabled:opacity-50`}
              >
                {busy ? "Trying…" : "Try again"}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <AdminCard title="Admin password reset" className="min-w-0">
      {body}
    </AdminCard>
  );
}
