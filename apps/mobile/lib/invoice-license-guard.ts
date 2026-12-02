/**
 * C-1 PR 1b: the mobile composer's license guard, pure (no React, no api-client) so it is unit-testable.
 *
 * A create the server refuses with 409 REGULATED_AUTH_REQUIRED opens the shared LicenseGuardModal. The words live
 * here, once, so the invoice composer says "invoice" where the order screens say "order" and no screen shows a
 * section sign. Mirrors apps/web/app/(dashboard)/orders/_components/LicenseGuardModal.tsx.
 */
import { parseRegulatedAuthError, type BlockedCategory } from "./authorizations-logic";

export interface InvoiceLicenseGuardState {
  blocked: BlockedCategory[];
  /** The user cannot add a license or take responsibility (the server answers 403): Remove items / Cancel only. */
  readOnly: boolean;
}

/** The guard state for a refused create, or null when `err` is not the license refusal (or names no category). */
export function invoiceLicenseGuardFor(
  err: unknown,
  opts: { canManage: boolean },
): InvoiceLicenseGuardState | null {
  const blocked = parseRegulatedAuthError(err);
  if (!blocked?.length) return null;
  return { blocked, readOnly: !opts.canManage };
}

export type GuardDocument = "invoice" | "order";

export interface LicenseGuardCopyInput {
  blocked: BlockedCategory[];
  customerName?: string;
  /** The word for what is being saved: "invoice" on the composer, "order" on the order screens. */
  document: GuardDocument;
  /** Present: the override covers this order only. Absent: it covers the customer for 24 hours. */
  orderId?: string;
}

export function licenseGuardCopy(input: LicenseGuardCopyInput) {
  const who = input.customerName?.trim() || "This customer";
  const names = input.blocked.map((b) => b.categoryName).join(", ");
  const body = input.blocked
    .map((b) =>
      b.reason === "EXPIRED"
        ? `${who}'s ${b.categoryName} license has expired.`
        : `${who} has no license on file for ${b.categoryName}.`,
    )
    .join(" ");
  const kept =
    "You're taking responsibility for this sale. Your name, the reason and the time are kept with the invoice.";
  return {
    title: "License needed",
    body,
    add: { label: "Add the license", sub: "Record the customer's license number and expiry" },
    sell: {
      label: "Sell and take responsibility",
      sub: "Go ahead without a license on file. Your name and reason are kept.",
    },
    remove: {
      label: `Remove ${names} items`,
      sub: `Take the blocked items off this ${input.document}`,
    },
    readOnlyNote: `Only an office user can add a license or take responsibility. Remove the ${names} items, or ask the office.`,
    responsibility: input.orderId
      ? kept
      : `${kept} This covers every ${names} sale to ${who} for the next 24 hours.`,
    reasonLabel: "Reason",
    ackLabel: "Type your business name to confirm",
    confirmButton: "Confirm and save",
  };
}

/** The cart left after "Remove items": a line goes only when its product is in a blocked category. */
export function removeBlockedItems<T>(
  items: Record<string, T>,
  categoryIds: string[],
  categoryOf: (productId: string) => string | null | undefined,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [id, line] of Object.entries(items)) {
    const cat = categoryOf(id);
    if (!(cat && categoryIds.includes(cat))) next[id] = line;
  }
  return next;
}
