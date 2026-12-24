"use client";

import * as React from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { superAdminClient } from "@/lib/admin-api";
import { isInternalEmail } from "@/lib/formatting";
import { statusLabel } from "../../../../_components/AdminBadge";
import { AdminCard } from "../../../../_components/AdminCard";
import { longDate } from "../../../../_components/TenantActionDialogs";

/** One tenant admin as the page's Admin Account read returns it. */
export interface ResettableAdmin {
  id: string;
  username: string;
  email: string | null;
  status: string;
  createdAt?: string;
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
export interface AdminPasswordResult {
  tenantId: string;
  emailTo: string | null;
  username: string;
  tempPassword: string;
  emailSent: boolean;
  emailSkippedReason: string | null;
  /** The Workspace ID. Set only when a waiting sign-up was let in. */
  slug: string | null;
}
/** What the last press on a waiting sign-up came to, when it is not a temporary password. */
interface Notice {
  text: string;
  bad?: boolean;
}

const TOUCH = "!min-h-[44px] min-w-[44px]";
const WIDE = `${TOUCH} w-full sm:w-auto`;
const TRY_AGAIN: Notice = { text: "That didn't work. Try again.", bad: true };
/** What opens the business again: a cancelled one has no Reactivate button. */
const CLOSED_COPY = {
  SUSPENDED: "Reactivate the business first, then let them in.",
  CANCELLED:
    "This business is cancelled. Extend its trial in Plan & billing first, then let them in.",
};
/** It was suspended or cancelled after the page loaded; the re-read says which. */
const JUST_CLOSED: Notice = {
  text: "This business isn't open, so nobody can be let in yet.",
  bad: true,
};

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
/** The API's masked address (`j***@acme.com`) with the dots this card uses. */
const dots = (masked: string) => masked.replace(/\*\*\*/g, "•••");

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
 * names the admin it will reset, and shows the temporary password until Done is pressed. For an admin whose sign-up
 * still waits on its email (W-2918) it lets them in or sends that email again.
 */
export function AdminPasswordReset({
  tenantId,
  admins,
  readState,
  onReread,
  onPick,
  waitingOnly = false,
  closed = null,
  trialEndsAt = null,
  slug,
  keep,
}: {
  tenantId: string;
  admins: ResettableAdmin[];
  readState: AdminReadStatus;
  /** Called after a reset succeeds or answers "no admin" / "not found", so the page reads the admin again quietly. */
  onReread?: () => void;
  /** Called when a different admin is picked, so the Admin Account panel can show that admin. */
  onPick?: (id: string) => void;
  /** Only the admins who wait to confirm; nothing at all when nobody waits (the top of Overview). */
  waitingOnly?: boolean;
  /** A suspended or cancelled business: the API lets nobody in until it is open again. */
  closed?: keyof typeof CLOSED_COPY | null;
  /** When the trial ends or ended, for a business on one. */
  trialEndsAt?: string | null;
  /** The business's Workspace ID now: it can be changed while a let-in's values are still shown. */
  slug?: string;
  /** The page's own state for the shown password, where a tab change unmounts this card. */
  keep?: [AdminPasswordResult | null, (result: AdminPasswordResult | null) => void];
}) {
  const [pickedId, setPickedId] = React.useState<string | null>(null);
  const [confirming, setConfirming] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const own = React.useState<AdminPasswordResult | null>(null);
  const [shown, setResult] = keep ?? own;
  const result = shown?.tenantId === tenantId ? shown : null; // never another business's password
  const [problem, setProblem] = React.useState<Problem | null>(null);
  const [refused, setRefused] = React.useState<Record<string, Refusal>>({});
  const [copyState, setCopyState] = React.useState<"idle" | "copied" | "failed">("idle");
  const [resending, setResending] = React.useState(false);
  const [notice, setNotice] = React.useState<Notice | null>(null);
  const pickerId = React.useId();
  const resultRef = React.useRef<HTMLDivElement>(null);
  const announced = React.useRef(result); // coming back to the tab does not take focus again
  const noticeRef = React.useRef<HTMLParagraphElement>(null);
  const valuesRef = React.useRef<HTMLDListElement>(null);
  const passwordRef = React.useRef<HTMLElement>(null);

  const listed = waitingOnly ? admins.filter((a) => a.pendingSignup) : admins;
  // Turned-off admins do not count: there is nothing to choose between them and one live admin.
  const pickableCount = listed.filter((a) => a.status === "ACTIVE" || a.pendingSignup).length;
  const showPicker = pickableCount >= 2;
  const defaultMode = readState === "failed";
  const chosen = defaultMode
    ? DEFAULT_ADMIN
    : (listed.find((a) => a.id === pickedId) ??
      listed.find((a) => a.status === "ACTIVE") ??
      listed[0] ??
      null);

  React.useEffect(() => {
    if (!result || announced.current === result) return;
    announced.current = result;
    resultRef.current?.scrollIntoView?.({ block: "nearest" });
    resultRef.current?.focus();
  }, [result]);
  React.useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  function reset() {
    setConfirming(false);
    setProblem(null);
    setNotice(null);
  }

  /** Shared by both presses on a waiting sign-up: true when the refusal was one that changes what the card shows. */
  function waitingRefused(admin: ResettableAdmin, err: unknown): boolean {
    const { status, code } = statusOf(err);
    // They can sign in already, so nothing was changed. By name: the card may show another admin by then.
    const alreadyIn: Record<string, string> = {
      [API_ERROR_CODES.ADMIN_ALREADY_CONFIRMED]:
        "has just confirmed. They can sign in with their own password.",
      [API_ERROR_CODES.ADMIN_ALREADY_LET_IN]: `has already been let in. If nobody has the temporary password, reset it${waitingOnly ? " in Business details" : ""}.`,
    };
    if (status === 409 && code === API_ERROR_CODES.ADMIN_NOT_ACTIVE) {
      setRefused((r) => ({ ...r, [admin.id]: "off" }));
    } else if (status === 409 && code && alreadyIn[code]) {
      setNotice({ text: `${admin.username} ${alreadyIn[code]}` });
      onReread?.();
    } else return false;
    return true;
  }

  async function run(admin: ResettableAdmin, letIn = false) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await superAdminClient.post(
        `/platform-admin/tenants/${tenantId}/reset-admin-password`,
        { ...(admin.id ? { userId: admin.id } : {}), ...(letIn ? { letIn } : {}) },
      );
      setCopyState("idle");
      setProblem(null);
      setResult({
        tenantId,
        emailTo: typeof res.data.emailTo === "string" ? dots(res.data.emailTo) : null,
        username: res.data.username ?? admin.username,
        tempPassword: res.data.tempPassword,
        emailSent: res.data.emailSent === true,
        emailSkippedReason: res.data.emailSkippedReason ?? null,
        slug: letIn ? res.data.slug : null,
      });
      onReread?.();
    } catch (err) {
      setProblem(null);
      const { status, code } = statusOf(err);
      if (
        status === 404 &&
        (code === API_ERROR_CODES.NO_TENANT_ADMIN ||
          code === API_ERROR_CODES.TENANT_ADMIN_NOT_FOUND)
      ) {
        onReread?.();
      }
      if (letIn && waitingRefused(admin, err)) return;
      if (letIn && (status === undefined || status >= 500)) setNotice(TRY_AGAIN);
      else if (letIn && code === API_ERROR_CODES.ADMIN_PENDING_SIGNUP) {
        setNotice(JUST_CLOSED);
        onReread?.();
      } else if (status === 409 && code === API_ERROR_CODES.ADMIN_PENDING_SIGNUP) {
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

  async function copyText(value: string, shown: HTMLElement | null) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyState("copied");
    } catch {
      if (shown && typeof window !== "undefined") {
        const range = document.createRange();
        range.selectNodeContents(shown);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      setCopyState("failed");
    }
  }

  async function resendSignup(admin: ResettableAdmin) {
    setResending(true);
    setNotice(null);
    try {
      const { data } = await superAdminClient.post(
        `/platform-admin/tenants/${tenantId}/resend-signup-email`,
        { userId: admin.id },
      );
      if (data.sent) {
        const at = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
        setNotice({ text: `Sent to ${dots(data.emailTo)} at ${at}. Ask them to look in spam.` });
      } else if (data.reason === "confirmed") {
        setNotice({ text: `${admin.username} has confirmed. They can sign in.` });
        onReread?.();
      } else if (data.reason === "test-business") {
        setNotice({ text: "Not sent. Test businesses don't send email.", bad: true });
      } else {
        setNotice({
          text: `The email didn't go out.${closed ? "" : " Let them in instead."}`,
          bad: true,
        });
      }
    } catch (err) {
      if (waitingRefused(admin, err)) return;
      setNotice(
        statusOf(err).status === 429
          ? { text: `Give it a few minutes${closed ? "" : ", or let them in"}.`, bad: true }
          : TRY_AGAIN,
      );
    } finally {
      setResending(false);
    }
  }

  if (waitingOnly && !result && !notice && !chosen?.pendingSignup) return null;

  const noticeLine = notice && (
    <p
      ref={noticeRef}
      tabIndex={-1}
      role={notice.bad ? "alert" : "status"}
      className={`rounded text-sm [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${notice.bad ? "text-yellow-400" : "text-green-400"}`}
    >
      {notice.text}
    </p>
  );
  const done = () => {
    setResult(null);
    setCopyState("idle");
  };
  let title = "Admin password reset";
  let body: React.ReactNode;
  if (result?.slug) {
    title = "They can sign in now";
    const values: [string, string][] = [
      ["Workspace ID", slug ?? result.slug],
      ["Username", result.username],
      ["Temporary password", result.tempPassword],
    ];
    body = (
      <div
        ref={resultRef}
        tabIndex={-1}
        role="status"
        className="flex flex-col gap-3 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
      >
        <dl ref={valuesRef} className="flex flex-col gap-3">
          {values.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs font-medium text-slate-400">{label}</dt>
              <dd
                aria-label={label}
                className="mt-1 select-all break-all rounded bg-slate-900 px-3 py-2 font-mono text-sm text-green-400"
              >
                {value}
              </dd>
            </div>
          ))}
        </dl>
        {copyState === "failed" && (
          <p role="alert" className="text-xs text-yellow-400">
            Couldn&apos;t copy. Press and hold the values to copy them.
          </p>
        )}
        <p className="text-sm text-slate-300">
          They&apos;ll choose their own password after they sign in. This stays here until you tap
          Done.
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() =>
              void copyText(values.map((v) => v.join(": ")).join("\n"), valuesRef.current)
            }
            className={`${WIDE} rounded-lg px-4 text-sm font-medium text-slate-200 ring-1 ring-slate-500 hover:bg-slate-600`}
          >
            {copyState === "copied" ? "Copied" : "Copy all three"}
          </button>
          <button
            type="button"
            onClick={done}
            className={`${WIDE} rounded-lg bg-slate-600 px-4 text-sm font-semibold text-white hover:bg-slate-500`}
          >
            Done
          </button>
        </div>
      </div>
    );
  } else if (result) {
    const who = result.username;
    let emailLine: string;
    if (result.emailSent && result.emailTo) {
      emailLine = `Password reset. We emailed a link to ${result.emailTo}. If it doesn't arrive, give ${who} this temporary password. They'll choose a new one when they sign in.`;
    } else if (result.emailSkippedReason === "no-email") {
      emailLine = `Password reset. ${who} has no email on file, so give them this temporary password. They'll choose a new one when they sign in.`;
    } else if (result.emailSkippedReason === "unconfirmed") {
      emailLine = `Password reset. We didn't email it, because ${who} hasn't confirmed their email. Give them this temporary password.`;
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
            onClick={() => void copyText(result.tempPassword, passwordRef.current)}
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
          onClick={done}
          className={`${TOUCH} mt-3 rounded-lg bg-slate-600 px-4 text-sm font-semibold text-white hover:bg-slate-500`}
        >
          Done
        </button>
      </div>
    );
  } else if (readState === "loading") {
    body = <p className="text-sm text-slate-400">Loading the admin account…</p>;
  } else if (waitingOnly && !chosen) {
    body = noticeLine; // the re-read says nobody waits any more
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
      title = "Waiting to confirm";
      action = (
        <div className="flex flex-col items-start gap-3">
          <p className="max-w-full text-sm text-slate-300 [overflow-wrap:anywhere]">
            {chosen.username}
            {address ? ` (${maskAddress(address)})` : ""}
            {chosen.createdAt ? ` signed up ${longDate(new Date(chosen.createdAt))} and` : ""}{" "}
            hasn&apos;t confirmed their email.
          </p>
          {trialEndsAt && (
            <p className="text-sm text-slate-300">
              The trial {new Date(trialEndsAt) > new Date() ? "ends" : "ended"}{" "}
              {longDate(new Date(trialEndsAt))}.
            </p>
          )}
          {closed ? (
            <p className="text-sm text-slate-300">{CLOSED_COPY[closed]}</p>
          ) : (
            <>
              <button
                type="button"
                disabled={busy || resending}
                aria-describedby={`${pickerId}-let-in`}
                onClick={() => void run(chosen, true)}
                className={`${WIDE} rounded-lg bg-indigo-600 px-4 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50`}
              >
                {busy ? "Letting them in…" : "Let them in"}
              </button>
              <p id={`${pickerId}-let-in`} className="text-xs text-slate-400">
                You&apos;ll get a temporary password to read to them. No email needed.
              </p>
            </>
          )}
          {address && (
            <button
              type="button"
              disabled={busy || resending}
              onClick={() => void resendSignup(chosen)}
              className={`${WIDE} rounded-lg px-4 text-sm font-medium text-slate-200 ring-1 ring-slate-500 hover:bg-slate-700 disabled:opacity-50`}
            >
              {resending ? "Sending…" : "Send the email again"}
            </button>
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
          <p className="text-sm text-slate-300">
            We couldn&apos;t load the admin account. Use Reload admin account above to see every
            admin, or reset the business&apos;s main admin below.
          </p>
        )}
        {showPicker && (
          <div className="flex flex-col gap-1">
            <label htmlFor={pickerId} className="text-xs font-medium text-slate-400">
              Admin
            </label>
            <select
              id={pickerId}
              aria-label="Admin"
              value={chosen.id}
              onChange={(e) => {
                setPickedId(e.target.value);
                onPick?.(e.target.value);
                reset();
              }}
              className={`${TOUCH} w-full rounded-lg border border-slate-600 bg-slate-700 px-3 text-sm text-white focus:border-indigo-500 focus:outline-none`}
            >
              {listed.map((a) => (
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
        {noticeLine}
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
    <AdminCard title={title} className="min-w-0">
      {body}
    </AdminCard>
  );
}
