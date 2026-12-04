"use client";

import * as React from "react";
import { Card, useToast } from "@routeflow/ui/web";
import { useInvoiceSettings, useUpdateInvoiceSettings } from "@/lib/api/invoices";
import { MiniSwitch } from "./MiniSwitch";

/** The R-1616 ruled helper text, verbatim (ruling-R1616-qbo-credit-apply.md item 1). A test pins it. */
export const CREDIT_AUTO_APPLY_HELPER =
  "When on, a new credit memo is used right away on the customer's oldest unpaid invoices, and a new invoice uses credit already on the account. When off, credit stays on the customer's account until you use it.";

/**
 * B1660 PR-3d (R-1616): "Automatically apply credits" (Settings > Invoicing). One switch for the business, saved on
 * toggle through PATCH /settings/invoice `creditAutoApplyOnSend` (TenantConfig). ON: a new credit memo is used on the
 * customer's oldest unpaid invoices, and a new invoice uses credit already on the account. Reading is open to any signed-in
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
          <p className="text-xs text-navy/70">{CREDIT_AUTO_APPLY_HELPER}</p>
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
