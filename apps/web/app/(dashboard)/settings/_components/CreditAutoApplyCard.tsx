"use client";

import * as React from "react";
import { Card, useToast } from "@routeflow/ui/web";
import { useInvoiceSettings, useUpdateInvoiceSettings } from "@/lib/api/invoices";
import { MiniSwitch } from "./MiniSwitch";

/**
 * B1660 PR-3d (R-1616): "Automatically apply credits" (Settings > Invoicing). One switch for the business, saved on
 * toggle through PATCH /settings/invoice `creditAutoApplyOnSend` (TenantConfig). ON: a customer's credit goes to their
 * oldest unpaid invoices first, when a credit memo is saved and when an invoice is sent. Reading is open to any signed-in
 * user; the api takes the change from Finance.
 */
export function CreditAutoApplyCard() {
  const { toast } = useToast();
  const settings = useInvoiceSettings();
  const update = useUpdateInvoiceSettings();
  const on = update.isPending
    ? !!update.variables?.creditAutoApplyOnSend
    : !!settings.data?.creditAutoApplyOnSend;

  return (
    <Card id="credit-auto-apply" title="Automatically apply credits">
      <div className="flex items-center gap-4">
        <div className="flex-1 space-y-1">
          <p className="text-sm font-semibold text-navy">
            Apply credits to the oldest unpaid invoice
          </p>
          <p className="text-xs text-navy/70">
            When a credit memo is saved, or an invoice is sent, a customer&apos;s credit goes to
            their oldest unpaid invoices first. Anything left stays on their account.
          </p>
        </div>
        <MiniSwitch
          ariaLabel="Automatically apply credits"
          checked={on}
          disabled={settings.isLoading || update.isPending}
          onToggle={() =>
            update.mutate(
              { creditAutoApplyOnSend: !on },
              {
                onSuccess: () => toast({ variant: "success", title: "Credit setting saved" }),
                onError: () =>
                  toast({ variant: "error", title: "Couldn't save the credit setting" }),
              },
            )
          }
        />
      </div>
    </Card>
  );
}
