"use client";

import * as React from "react";
import { Button, Card, Input, useToast } from "@routeflow/ui/web";
import { INVOICE_CC_MAX } from "@routeflow/types";
import { useInvoiceCc, useSaveInvoiceCc } from "@/lib/api/invoice-cc";

/** One address, as the api takes it: no name, no comma, no space, a dotted domain. The api checks again. */
export const CC_ADDRESS_RE = /^[^\s@,;<>"()]+@[^\s@,;<>"()]+\.[^\s@,;<>"()]+$/;

/** The problem with the list as typed, or null: blank rows are ignored, repeats are fine (they collapse on save). */
export function ccRowErrors(rows: string[]): (string | null)[] {
  return rows.map((r) => {
    const v = r.trim();
    if (v === "") return null;
    return CC_ADDRESS_RE.test(v) ? null : "Enter one email address, like name@company.com";
  });
}

/**
 * IF-8b: who is copied on every invoice email (Settings > Invoicing). Up to three addresses; the customer sees them on
 * the email. A tenant admin's choice, saved with the Save button (an address is typed, so it never saves per keystroke)
 * through PATCH /settings `invoiceCcRecipients` / `invoiceCcAutomaticSends` (SystemConfig `invoice.ccRecipients` /
 * `invoice.ccAutomaticSends`, audited like every SystemConfig key). The settings page shows this card to account admins
 * only. Staff can drop an address for one send in the send dialog; this list is not changed by that.
 */
export function InvoiceCcCard() {
  const { toast } = useToast();
  const cc = useInvoiceCc();
  const save = useSaveInvoiceCc();
  const [draftRows, setDraftRows] = React.useState<string[] | null>(null);
  const [draftAuto, setDraftAuto] = React.useState<boolean | null>(null);

  const saved = cc.data ?? { recipients: [], automaticSends: false };
  const rows = draftRows ?? saved.recipients;
  const auto = draftAuto ?? saved.automaticSends;
  const errors = ccRowErrors(rows);
  const typed = rows.map((r) => r.trim()).filter((r) => r !== "");
  const dirty = draftRows !== null || (draftAuto !== null && draftAuto !== saved.automaticSends);
  const busy = cc.isLoading || save.isPending;

  function setRow(i: number, v: string) {
    setDraftRows(rows.map((r, j) => (j === i ? v : r)));
  }

  function onSave() {
    if (errors.some((e) => e !== null)) return;
    const repeated = new Set(typed.map((a) => a.trim().toLowerCase())).size < typed.length;
    save.mutate(
      { recipients: typed, automaticSends: auto },
      {
        onSuccess: () => {
          setDraftRows(null);
          setDraftAuto(null);
          toast({
            variant: "success",
            title: "Invoice copy list saved",
            ...(repeated ? { description: "An address you entered twice is copied once." } : {}),
          });
        },
        onError: (e: any) =>
          toast({
            variant: "error",
            title: "Couldn't save the invoice copy list",
            description: saveErrorText(e?.response?.status),
          }),
      },
    );
  }

  return (
    <Card id="invoice-cc" title="Copy on invoices">
      <div className="space-y-3">
        <p className="text-sm text-navy/70">
          Every invoice email also goes to these addresses, and your customer can see them. Up to{" "}
          {INVOICE_CC_MAX}.
        </p>
        <ul className="space-y-2" aria-label="Addresses copied on invoices">
          {rows.map((r, i) => (
            <li key={i} className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  type="email"
                  inputMode="email"
                  autoComplete="off"
                  aria-label={`Copy address ${i + 1}`}
                  placeholder="name@company.com"
                  value={r}
                  disabled={busy}
                  error={errors[i] ?? undefined}
                  onChange={(e) => setRow(i, e.target.value)}
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="lg"
                disabled={busy}
                aria-label={`Remove copy address ${i + 1}`}
                onClick={() => setDraftRows(rows.filter((_, j) => j !== i))}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
        {rows.length === 0 && (
          <p className="text-sm text-navy/70">
            No one is copied. Invoice emails go to the customer only.
          </p>
        )}
        <Button
          type="button"
          variant="secondary"
          disabled={busy || rows.length >= INVOICE_CC_MAX}
          onClick={() => setDraftRows([...rows, ""])}
        >
          Add address
        </Button>
        <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-surface-border p-3">
          <input
            type="checkbox"
            checked={auto}
            disabled={busy}
            onChange={(e) => setDraftAuto(e.target.checked)}
            className="mt-1 h-4 w-4"
          />
          <span className="min-w-0">
            <span className="block text-sm font-medium text-navy">Also copy automatic sends</span>
            <span className="block text-xs text-navy/70">
              Invoices RouteFlow emails for you, like recurring invoices, copy these addresses too.
              Off by default.
            </span>
          </span>
        </label>
        <div className="flex justify-end">
          <Button
            type="button"
            disabled={!dirty || busy || errors.some((e) => e !== null)}
            loading={save.isPending}
            onClick={onSave}
          >
            Save
          </Button>
        </div>
      </div>
    </Card>
  );
}

/** Our own words for a failed save (no server text is shown, B986). */
function saveErrorText(status: unknown): string {
  if (status === 400) {
    return "Each entry must be one email address (no names, commas or spaces), and at most 3 can be copied.";
  }
  if (status === 403) return "Only an account admin can change who is copied on invoices.";
  return "Please try again.";
}
