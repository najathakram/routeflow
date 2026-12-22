"use client";

import * as React from "react";
import { Mail } from "lucide-react";
import { Button, Input, useToast } from "@routeflow/ui/web";
import { API_ERROR_CODES, type StatementOptions } from "@routeflow/types";
import { sendAccountStatementEmail } from "@/lib/api/account-statement";
import { STATEMENT_COPY, sentToLabel } from "@/lib/account-statement-display";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { useReadOnlyGate } from "@/lib/read-only-gate";
import { useCustomerLastContact } from "@/lib/api/follow-up";
import { useDeniedGroupsState } from "@/lib/api/my-permissions";
import { CONTACT_NOT_RECORDED, recentContactLine, useRecentContactCtx } from "@/lib/recent-contact";

/**
 * SA-1078 PR-4: Email in the statement sheet's footer. One tap opens "Send to", prefilled with the address on file (empty
 * when there is none, or only an import placeholder, so the person is asked); Send posts the address the field shows.
 * The server renders once and says where it went. A failed send keeps the typed address; a double tap is one send, even if the
 * sheet is closed and reopened mid-send (the guard lives at module level, per customer), and a failure after the sheet closed
 * is a toast. While the workspace is read-only the button is disabled with the shared line (Print still works).
 *
 * Rendered as a fragment into the footer's flex row: the form and the status lines take the full width at the end.
 */
const looksLikeAddress = (v: string): boolean => /^\S+@\S+\.\S+$/.test(v.trim());

type Problem = string | null;

/** Customers with a send in flight. Module level on purpose: closing the sheet unmounts the button, the request goes on. */
const sending = new Map<string, Promise<void>>();

/**
 * SA-1078 A-8: the button never reads the server's words. Its own two codes get their own sentences (the send failure names the
 * address and Settings → Email, because a provider can refuse the address in view); everything else goes through the app's
 * shared copy, with `emailFailed` for an uncoded 400, 409 or 422 (the validator's raw text, often an array, never shows).
 */
function problemOf(e: unknown): string {
  const code = (e as { response?: { data?: { code?: string } } })?.response?.data?.code;
  if (code === API_ERROR_CODES.EMAIL_NOT_CONFIGURED) return STATEMENT_COPY.emailNotSetUp;
  if (code === API_ERROR_CODES.EMAIL_SEND_FAILED) return STATEMENT_COPY.emailSendFailed;
  return genericToastCopy(e, STATEMENT_COPY.emailFailed);
}

export function StatementEmailButton({
  customerId,
  emailOnFile,
  options,
}: {
  customerId: string;
  emailOnFile: string | null;
  options?: StatementOptions;
}) {
  const gate = useReadOnlyGate();
  const { toast } = useToast();
  const hintId = React.useId();
  const recentId = React.useId();
  const [open, setOpen] = React.useState(false);
  const [address, setAddress] = React.useState(emailOnFile ?? "");
  const [busy, setBusy] = React.useState(() => sending.has(customerId));
  const [sent, setSent] = React.useState<{
    to: string;
    warning?: string;
    notRecorded?: true;
  } | null>(null);
  // W-1493 PR-4: without FINANCE there is no read at all (never a 403); the line sits above Send once a contact is inside 3 days.
  // While permissions load nothing is read (the same rule as the A/P report); Send waits for the read so the warning is never skipped.
  const { denied, pending } = useDeniedGroupsState();
  const financeOk = !denied.includes("FINANCE") && !pending;
  const ctx = useRecentContactCtx();
  const lastContact = useCustomerLastContact(customerId, financeOk && open);
  const recent = recentContactLine(lastContact.data ?? null, ctx);
  const [problem, setProblem] = React.useState<Problem>(null);
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    // Reopened while a send from the closed sheet is still running: stay busy until it ends.
    const running = sending.get(customerId);
    if (running) {
      setBusy(true);
      void running.then(() => alive.current && setBusy(false));
    }
    return () => {
      alive.current = false;
    };
  }, [customerId]);

  async function post(to: string) {
    try {
      const res = await sendAccountStatementEmail(customerId, to, options);
      if (!alive.current) {
        // An email can't be called back: a person who sees nothing may send it again.
        toast({
          title: sentToLabel(res.sentTo),
          ...(res.warning || res.contactLogFailed
            ? {
                description: [res.warning, res.contactLogFailed && CONTACT_NOT_RECORDED]
                  .filter(Boolean)
                  .join(" "),
              }
            : {}),
        });
        return;
      }
      setSent({
        to: res.sentTo,
        ...(res.warning ? { warning: res.warning } : {}),
        ...(res.contactLogFailed ? { notRecorded: true as const } : {}),
      });
      setOpen(false);
    } catch (err) {
      // Open sheet: the form stays open with what was typed, so one tap tries again. Closed sheet: nobody is looking at it.
      if (alive.current) setProblem(problemOf(err));
      else
        toast({
          title: STATEMENT_COPY.emailFailedTitle,
          description: problemOf(err),
          variant: "error",
        });
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  function send(e: React.FormEvent) {
    e.preventDefault();
    const to = address.trim();
    // A second tap in the same tick sees the state before React has re-rendered it as busy; the map is set before any await.
    if (sending.has(customerId) || !looksLikeAddress(to)) return;
    setBusy(true);
    setProblem(null);
    sending.set(
      customerId,
      post(to).finally(() => sending.delete(customerId)),
    );
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="primary"
        data-testid="statement-email"
        leftIcon={<Mail className="h-4 w-4" aria-hidden />}
        disabled={gate.readOnly}
        aria-describedby={gate.readOnly ? hintId : undefined}
        aria-expanded={open}
        onClick={() => {
          setSent(null);
          setProblem(null);
          setOpen((v) => !v);
        }}
      >
        {STATEMENT_COPY.email}
      </Button>
      {gate.readOnly && gate.line ? (
        <p
          id={hintId}
          data-testid="statement-email-read-only"
          className="order-last w-full text-xs text-navy/70"
        >
          {gate.line}
        </p>
      ) : null}
      {open && !gate.readOnly ? (
        <form
          onSubmit={send}
          data-testid="statement-email-form"
          className="order-last flex w-full flex-wrap items-end gap-2"
        >
          <div className="min-w-[12rem] flex-1">
            <Input
              label={STATEMENT_COPY.sendTo}
              type="email"
              inputMode="email"
              autoComplete="email"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              className="max-sm:h-11"
            />
          </div>
          {recent ? (
            <p
              id={recentId}
              data-testid="statement-email-recent"
              className="w-full text-xs text-navy/70"
            >
              {recent}
            </p>
          ) : null}
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="max-sm:min-h-11"
            aria-describedby={recent ? recentId : undefined}
            disabled={busy || lastContact.isFetching || !looksLikeAddress(address)}
          >
            {recent ? STATEMENT_COPY.sendAnyway : STATEMENT_COPY.send}
          </Button>
        </form>
      ) : null}
      {problem ? (
        <p role="alert" className="order-last w-full text-sm text-danger">
          {problem}
        </p>
      ) : null}
      {sent ? (
        <div role="status" className="order-last w-full text-sm text-navy">
          <p>{sentToLabel(sent.to)}</p>
          {sent.warning ? <p className="text-xs text-navy/70">{sent.warning}</p> : null}
          {sent.notRecorded ? <p className="text-xs text-navy/70">{CONTACT_NOT_RECORDED}</p> : null}
        </div>
      ) : null}
    </>
  );
}
