"use client";

import { CreditAutoApplyCard } from "./CreditAutoApplyCard";
import { InvoiceCcCard } from "./InvoiceCcCard";
import { InvoiceStartModeCard } from "./InvoiceStartModeCard";
import { PaymentMethodsCard } from "./PaymentMethodsCard";

/**
 * The Settings > Invoicing cards that write a business-wide choice, in page order. Moved out of settings/page.tsx
 * (size ratchet). The start mode and the invoice Cc list are a tenant admin's (the api takes them from one), so they
 * are hidden from everyone else; the credit switch and the payment methods card draw for all and read-only for non-admins.
 */
export function InvoicingPolicyCards({ isAdmin }: { isAdmin: boolean }) {
  return (
    <>
      {isAdmin && <InvoiceStartModeCard />}
      {isAdmin && <InvoiceCcCard />}
      <CreditAutoApplyCard />
      <PaymentMethodsCard canEdit={isAdmin} />
    </>
  );
}
