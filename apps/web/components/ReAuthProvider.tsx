"use client";

import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Check, Eye, EyeOff, Lock } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { tokenClaims } from "@/lib/api-client";
import { login as apiLogin } from "@/lib/auth";
import { OP_KEYS } from "@/lib/auth-keys";
import { getTenantCookie } from "@/lib/tenant-cookie";
import { GoogleIcon, startGoogleSignIn } from "@/lib/google-oauth";
import { registerReauthHandler, type ReauthRequest } from "@/lib/session-expiry";
import { useI18n } from "@/lib/i18n";
import { isInShell } from "@/lib/in-shell";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { signInUnanswered } from "@/lib/sign-in-error-copy";

/**
 * Mounts the session re-auth sheet and wires it to `api-client` via
 * `registerReauthHandler`. When the operator session expires mid-task, the
 * failed request pauses and this sheet lets the user unlock in place — drafts
 * and forms stay exactly where they were. "Switch account" resolves the request
 * as declined, so `api-client` falls back to the normal /login redirect.
 *
 * Google-only accounts have no password, so the sheet also offers "Continue
 * with Google" and "Forgot password?" — both are full-page navigations that
 * abandon the paused request queue (the document unloads), which is strictly
 * better than the dead end they replace.
 *
 * Copy mirrors unified/ux-standards.html.
 */

const lastDialog = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).pop() ?? null;

let sheetUp = false;

// W-2991: added as this module loads, so it runs before any window's own listener.
if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (e) => {
      // While the sheet is up, nothing under it hears Escape.
      if (!sheetUp || e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );
}

export function ReAuthProvider({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  const [req, setReq] = React.useState<ReauthRequest | null>(null);
  const resolverRef = React.useRef<((ok: boolean) => void) | null>(null);

  const [password, setPassword] = React.useState("");
  const [show, setShow] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [googleLoading, setGoogleLoading] = React.useState(false);
  const [leaving, setLeaving] = React.useState(false);
  const returnFocus = React.useRef<{ at: HTMLElement | null; win: HTMLElement | null }>({
    at: null,
    win: null,
  });

  // Resolved once per sheet-opening, from the expired session: its business id outlives a change of Workspace ID.
  const { tenantSlug, tenantId } = React.useMemo(() => {
    const claims = req ? tokenClaims(localStorage.getItem(OP_KEYS.accessToken)) : null;
    return {
      tenantSlug: req ? (getTenantCookie() ?? claims?.tenantSlug ?? null) : null,
      tenantId: claims?.tenantId ?? undefined,
    };
  }, [req]);

  const onGoogle = async () => {
    // #2653 / SA-542 Q3: never start Google inside the app shell (the CSS hides it; this guards it).
    if (isInShell()) return;
    if (!tenantSlug || googleLoading) return;
    setGoogleLoading(true);
    setError(null);
    // IMPORTANT: do NOT resolve the pending re-auth promise (finish(false))
    // before navigating — that makes api-client race us to /login. On success
    // the document unloads mid-redirect and the queue dies with it.
    const result = await startGoogleSignIn({ context: "staff", tenantSlug });
    if (!result.ok) {
      setError(t("reauth.googleUnavailable"));
      setGoogleLoading(false);
    }
  };

  React.useEffect(() => {
    const unregister = registerReauthHandler(
      (next) =>
        new Promise<boolean>((resolve) => {
          resolverRef.current = resolve;
          setPassword("");
          setError(null);
          const el = document.activeElement;
          const at = el instanceof HTMLElement && el !== document.body ? el : null;
          returnFocus.current = {
            at,
            win: at ? at.closest<HTMLElement>('[role="dialog"]') : lastDialog(),
          };
          sheetUp = true;
          setReq(next);
        }),
    );
    // On unmount, flush any pending resolver as a decline so api-client falls
    // back to the redirect instead of hanging (isRefreshing stuck true).
    return () => {
      unregister();
      sheetUp = false;
      resolverRef.current?.(false);
      resolverRef.current = null;
    };
  }, []);

  const finish = React.useCallback((ok: boolean) => {
    resolverRef.current?.(ok);
    resolverRef.current = null;
    sheetUp = false;
    setReq(null);
    setPassword("");
    setError(null);
    setSubmitting(false);
    setLeaving(false);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!req || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await apiLogin(req.username, password, tenantId);
      finish(true);
    } catch (err) {
      const status = (err as { response?: { status?: number } } | null)?.response?.status;
      if (signInUnanswered(err)) setError(t("reauth.noAnswer"));
      else if (status === 400 || status === 401) setError(t("reauth.badPassword"));
      else setError(genericToastCopy(err));
      setSubmitting(false);
    }
  };

  return (
    <>
      {children}
      {/* A Radix dialog, so it is the top layer over any window already open. It never dismisses. */}
      {req && (
        <Dialog.Root open>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[300] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
              <Dialog.Content
                className="w-full max-w-[460px] overflow-hidden rounded-[14px] border border-line bg-paper shadow-modal"
                aria-modal="true"
                aria-describedby={undefined}
                onEscapeKeyDown={(e) => e.preventDefault()}
                onInteractOutside={(e) => e.preventDefault()}
                onCloseAutoFocus={(e) => {
                  e.preventDefault();
                  const { at, win } = returnFocus.current;
                  const presses = at?.matches(
                    'button:not([role]),[role="button"],a[href],input[type="submit"],input[type="button"],input[type="reset"],input[type="image"]',
                  );
                  // In a window what Enter presses is not given the cursor back.
                  for (const el of win && presses ? [win, at] : [at, win]) {
                    el?.focus();
                    if (el && document.activeElement === el) return;
                  }
                  // Neither took it (gone, or a window that cannot): an open window still does.
                  const top = lastDialog();
                  if (top && !top.hasAttribute("tabindex")) top.tabIndex = -1;
                  top?.focus();
                }}
              >
                <div className="flex items-center gap-2.5 border-b border-line px-5 py-4">
                  <span className="flex h-7 w-7 items-center justify-center rounded-ctl bg-accent-soft text-accent-deep">
                    <Lock className="h-3.5 w-3.5" />
                  </span>
                  <Dialog.Title asChild>
                    <h4 className="text-[14.5px] font-semibold text-ink-900">
                      {t("reauth.title")}
                    </h4>
                  </Dialog.Title>
                </div>

                <form method="post" onSubmit={submit}>
                  <div className="flex flex-col gap-3 px-5 py-4">
                    <p className="text-[13px] leading-relaxed text-ink-500">{t("reauth.body")}</p>
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="reauth-pw" className="text-xs font-semibold text-ink-700">
                        {t("reauth.passwordFor", { username: req.username })}
                      </label>
                      <div className="flex h-[34px] items-center gap-2 rounded-ctl border border-line-strong bg-paper px-2.5 focus-within:border-accent focus-within:outline focus-within:outline-2 focus-within:-outline-offset-1 focus-within:outline-accent">
                        <input
                          id="reauth-pw"
                          type={show ? "text" : "password"}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          autoComplete="current-password"
                          className="w-full bg-transparent text-[13px] text-ink-900 outline-none placeholder:text-ink-400"
                          placeholder="Password"
                        />
                        <button
                          type="button"
                          onClick={() => setShow((v) => !v)}
                          className="text-ink-400 hover:text-ink-700"
                          aria-label={show ? "Hide password" : "Show password"}
                        >
                          {show ? (
                            <EyeOff className="h-[15px] w-[15px]" />
                          ) : (
                            <Eye className="h-[15px] w-[15px]" />
                          )}
                        </button>
                      </div>
                      {error && <p className="text-xs text-danger">{error}</p>}
                      <div className="text-right">
                        {/* Full navigation on purpose — leaves the paused queue behind. */}
                        <a
                          href="/forgot-password"
                          className="text-xs font-medium text-accent-deep hover:underline"
                        >
                          {t("reauth.forgot")}
                        </a>
                      </div>
                    </div>

                    {/* Google escape hatch — Google-only accounts have no password
                    to type here. Shown whenever the tenant context is known;
                    for password accounts the server auto-links by email match,
                    so offering it universally is safe. */}
                    {tenantSlug && (
                      // #2653: hidden inside the app shell (app/shell.css); same gap as the parent.
                      <div data-google-signin className="flex flex-col gap-3">
                        <div className="flex items-center gap-3">
                          <div className="h-px flex-1 bg-line" />
                          <span className="text-[11px] uppercase tracking-wider text-ink-500">
                            {t("reauth.or")}
                          </span>
                          <div className="h-px flex-1 bg-line" />
                        </div>
                        <button
                          type="button"
                          onClick={onGoogle}
                          disabled={googleLoading || submitting}
                          className="flex w-full items-center justify-center gap-2.5 rounded-ctl border border-line-strong bg-paper px-3 py-2 text-[13px] font-medium text-ink-900 transition-colors hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {googleLoading ? (
                            <div className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-ink-400/40 border-t-ink-700" />
                          ) : (
                            <GoogleIcon className="h-3.5 w-3.5" />
                          )}
                          <span>{t("reauth.continueGoogle")}</span>
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-line bg-surface-raised px-5 py-3.5">
                    {leaving && (
                      <p role="alert" className="w-full text-[13px] text-ink-700">
                        {t("reauth.switchWarning")}
                      </p>
                    )}
                    {/* The same button turns into Cancel, so it keeps the focus and a double click leaves nothing. */}
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={submitting}
                      onClick={() => setLeaving(!leaving)}
                    >
                      {t(leaving ? "common.cancel" : "reauth.switch")}
                    </Button>
                    {leaving ? (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={submitting}
                        onClick={() => finish(false)}
                      >
                        {t("reauth.switch")}
                      </Button>
                    ) : (
                      <Button
                        type="submit"
                        variant="primary"
                        loading={submitting}
                        leftIcon={<Check className="h-3.5 w-3.5" />}
                      >
                        {t("reauth.unlock")}
                      </Button>
                    )}
                  </div>
                </form>
              </Dialog.Content>
            </Dialog.Overlay>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  );
}
