"use client";

import * as React from "react";
import { Button, useToast } from "@routeflow/ui/web";
import { CustomerRecordPaymentModal } from "@/components/CustomerRecordPaymentModal";
import { useCustomerAdvanceHistory } from "@/lib/api/customers";
import { useInvoicePayments } from "@/lib/api/invoices";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { WriteButton } from "@/lib/read-only-gate";
import { PAYMENT_METHOD_LABELS } from "@/lib/payment-methods";
import { useTenantToday } from "@/lib/tenant-timezone";
import { AnchoredPopover } from "@/components/AnchoredPopover";
import { FollowUpLaterSheet, type OpenSheet } from "./follow-up-later";

/**
 * W-1490 PR-A2: the Answer menu on a Follow up row. Three money answers, each opening an existing flow and storing
 * nothing: Received and Partially received open the payment window on that invoice; Already recorded lists the
 * customer's payments and advances so staff can see the money is on file. W-2355: Not received and Review later open
 * a small sheet that stores the answer (never a money write).
 */
export const MAX_MATCH_CANDIDATES = 20;

export interface AnswerTarget {
  invoiceId: string;
  invoiceNumber: string | null;
  customerId: string;
  customerName: string;
}

/** The words for a stored method; a code this build does not know reads as "Payment". */
const methodLabel = (method: string): string =>
  (PAYMENT_METHOD_LABELS as Record<string, string>)[method] ?? "Payment";

interface Candidate {
  kind: "payment" | "advance";
  id: string;
  date: string;
  label: string;
  amount: number;
  pending: boolean;
}

function MatchPanel({ target, onClose }: { target: AnswerTarget; onClose: () => void }) {
  const advances = useCustomerAdvanceHistory(target.customerId);
  const drafts = useInvoicePayments({
    customerId: target.customerId,
    status: "DRAFT",
    limit: MAX_MATCH_CANDIDATES,
  });
  const isLoading = advances.isLoading || drafts.isLoading;
  const all: Candidate[] = [
    ...(drafts.data?.data ?? []).map((p) => ({
      kind: "payment" as const,
      id: `p-${p.id}`,
      date: p.paidAt ?? p.createdAt,
      label: `${p.invoice.invoiceNumber} · ${methodLabel(p.method)}${p.reference ? ` · ${p.reference}` : ""}`,
      amount: Number(p.amount),
      pending: false,
    })),
    ...(advances.data ?? []).map((a) => ({
      kind: "advance" as const,
      id: `a-${a.id}`,
      date: a.createdAt,
      label: `${methodLabel(a.method)}${a.reference ? ` · ${a.reference}` : ""}`,
      amount: Number(a.amount),
      pending: a.unavailableReason === "pending",
    })),
  ].sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
  const total =
    (drafts.data?.meta?.total ?? drafts.data?.data.length ?? 0) + (advances.data?.length ?? 0);
  const shown = all.slice(0, MAX_MATCH_CANDIDATES);
  const groups = [
    { title: "Payments not yet confirmed", items: shown.filter((c) => c.kind === "payment") },
    { title: "Advances", items: shown.filter((c) => c.kind === "advance") },
  ];
  return (
    <div
      role="dialog"
      aria-label={`Payments on file for ${target.customerName}`}
      className="rounded border border-surface-border bg-white p-4 text-sm text-navy shadow-md"
    >
      <p className="font-semibold">{`On file for ${target.customerName}`}</p>
      {isLoading ? (
        <p className="mt-2 text-navy/70">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="mt-2 text-navy/70">No payments or advances are on file for this customer.</p>
      ) : (
        groups
          .filter((g) => g.items.length > 0)
          .map((g) => (
            <div key={g.title} className="mt-2">
              <p className="text-xs font-semibold uppercase text-navy/70">{g.title}</p>
              <ul className="space-y-1">
                {g.items.map((c) => (
                  <li key={c.id} className="flex justify-between gap-3">
                    <span>{`${fmtCalendarDate(c.date)} · ${c.label}`}</span>
                    <span className="font-medium">
                      {fmt(c.amount)}
                      {c.pending ? " (pending)" : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))
      )}
      {total > shown.length && (
        <p className="mt-2 text-xs text-navy/70">{`Showing the latest ${shown.length} of ${total}.`}</p>
      )}
      <div className="mt-3 text-right">
        <Button variant="secondary" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  );
}

const ITEM = "text-navy"; // the shared menu item colour (the ghost variant's pale ink reads as disabled)

export function FollowUpAnswer({
  target,
  openSheet,
}: {
  target: AnswerTarget;
  openSheet: React.MutableRefObject<OpenSheet | null>;
}) {
  const { toast } = useToast();
  const [open, setOpen] = React.useState(false);
  const [mode, setMode] = React.useState<"pay" | "match" | "REVIEW_LATER" | "NOT_RECEIVED" | null>(
    null,
  );
  const tenantDay = useTenantToday();
  const buttonRef = React.useRef<HTMLButtonElement>(null);
  // The shared popover reports why it closed: Escape puts focus back on the Answer button.
  const closeMenu = React.useCallback((reason?: "escape" | "outside") => {
    setOpen(false);
    if (reason === "escape") buttonRef.current?.focus();
  }, []);
  const choose = (m: NonNullable<typeof mode>) => {
    setOpen(false);
    const sheet = openSheet.current;
    if (sheet?.hasNote()) {
      toast({
        title: `Save or cancel your note for ${sheet.invoiceNumber || "the open invoice"} first.`,
        variant: "error",
      });
      sheet.focusNote();
      return;
    }
    if (sheet) {
      sheet.close();
      // The closed sheet focuses its own Answer button; this row's goes first so a window that closes returns here.
      buttonRef.current?.focus();
    }
    setMode(m);
  };
  return (
    <div className="relative inline-block text-left">
      <Button
        ref={buttonRef}
        variant="secondary"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Answer for ${target.invoiceNumber ?? "invoice"}`}
        onClick={() => setOpen((o) => !o)}
      >
        Answer
      </Button>
      {open && buttonRef.current && (
        <AnchoredPopover
          anchor={buttonRef.current}
          onClose={closeMenu}
          label={`Answer options for ${target.invoiceNumber ?? "invoice"}`}
          role="menu"
          width={192}
        >
          <WriteButton
            variant="ghost"
            size="sm"
            role="menuitem"
            className={ITEM}
            onClick={() => choose("pay")}
          >
            Received
          </WriteButton>
          <WriteButton
            variant="ghost"
            size="sm"
            role="menuitem"
            className={ITEM}
            onClick={() => choose("pay")}
          >
            Partially received
          </WriteButton>
          <WriteButton
            variant="ghost"
            size="sm"
            role="menuitem"
            className={ITEM}
            onClick={() => choose("NOT_RECEIVED")}
          >
            Not received
          </WriteButton>
          <Button
            variant="ghost"
            size="sm"
            role="menuitem"
            className={ITEM}
            onClick={() => choose("match")}
          >
            Already recorded
          </Button>
          <hr className="my-1 border-surface-border" />
          <WriteButton
            variant="ghost"
            size="sm"
            role="menuitem"
            className={ITEM}
            onClick={() => choose("REVIEW_LATER")}
          >
            Review later
          </WriteButton>
        </AnchoredPopover>
      )}
      {(mode === "REVIEW_LATER" || mode === "NOT_RECEIVED") && (
        <FollowUpLaterSheet
          key={mode}
          slot={openSheet}
          invoiceId={target.invoiceId}
          invoiceNumber={target.invoiceNumber}
          outcome={mode}
          tenantDay={tenantDay}
          anchorRef={buttonRef}
          onClose={() => {
            setMode(null);
            buttonRef.current?.focus();
          }}
        />
      )}
      {mode === "pay" && (
        <CustomerRecordPaymentModal
          customerId={target.customerId}
          customerName={target.customerName}
          focusInvoiceId={target.invoiceId}
          returnFocus={() => buttonRef.current}
          onClose={() => setMode(null)}
        />
      )}
      {mode === "match" && <MatchPanel target={target} onClose={() => setMode(null)} />}
    </div>
  );
}
