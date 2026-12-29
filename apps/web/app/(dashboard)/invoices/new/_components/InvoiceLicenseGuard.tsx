"use client";

import * as React from "react";
import { parseRegulatedAuthError, type BlockedCategory } from "@/lib/api/authorizations";
import { useStaffAccess } from "@/lib/staff-access";
import { LicenseGuardModal } from "../../../orders/_components/LicenseGuardModal";

/**
 * C-1 PR 1b: the New invoice page's license guard. A create (the plain invoice, the first server-draft save behind
 * Preview / Download, or bill-an-order) the API refuses with 409 REGULATED_AUTH_REQUIRED opens the shared License
 * modal instead of a toast or a generic error. "Add the license" and "Sell and take responsibility" retry the blocked
 * action once; "Remove items" hands the blocked categories to the page. The bill-an-order branch passes its order id
 * so the override keeps an ORDER scope; the plain branch has none (a 24-hour window for the customer).
 *
 * `customer` is the form's chosen customer; `onRemoveLines` drops the lines in those categories from the form (omit
 * it where there are no form lines, as on bill-an-order, and the modal shows no Remove exit).
 */
export function useInvoiceLicenseGuard(
  customer: { id: string; businessName?: string } | null | undefined,
  onRemoveLines?: (categoryIds: string[]) => void,
) {
  const { limited } = useStaffAccess(); // W-3531: licences are the admin's; the server's sentence shows
  const [state, setState] = React.useState<{
    blocked: BlockedCategory[];
    orderId?: string;
    retry: () => void;
  } | null>(null);

  /** True when `err` is the license refusal and the modal is now open; the caller then shows no toast. */
  const handle = (err: unknown, retry: () => void, orderId?: string): boolean => {
    const blocked = parseRegulatedAuthError(err);
    if (!blocked?.length || !customer || limited) return false;
    setState({ blocked, orderId, retry });
    return true;
  };

  const dialog =
    state && customer ? (
      <LicenseGuardModal
        open
        customerId={customer.id}
        customerName={customer.businessName}
        blocked={state.blocked}
        orderId={state.orderId}
        onResolved={() => {
          const { retry } = state;
          setState(null);
          retry();
        }}
        onRemoveLines={onRemoveLines}
        onClose={() => setState(null)}
      />
    ) : null;

  return { handle, dialog };
}

/**
 * The lines left after "Remove items": a line is dropped only when its product is known to sit in one of the blocked
 * categories. A typed line (no product) and a product this session never picked are kept, never guessed at. When
 * nothing is left, `fallback` supplies the one blank row the form always shows.
 */
export function removeBlockedLines<T extends { productId?: string }>(
  items: T[],
  categoryIds: string[],
  categoryOf: (productId: string) => string | null | undefined,
  fallback?: () => T,
): T[] {
  const kept = items.filter((it) => {
    const cat = it.productId ? categoryOf(it.productId) : null;
    return !(cat && categoryIds.includes(cat));
  });
  return kept.length || !fallback ? kept : [fallback()];
}
