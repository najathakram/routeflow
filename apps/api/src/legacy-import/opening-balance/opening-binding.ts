import { resolveCustomerBinding, type CustomerBindResult, type CustomerBindingRow } from "../bind";
import { OPEN_ITEM_ISSUE_CODES } from "./open-items-profile";

/** What the opening stage records for one source customer name. `customerId` is set only for a confirmed binding. */
export interface OpeningBinding {
  customerId: string | null;
  issue: { code: string; message: string } | null;
}

/**
 * Binds each source customer name of an opening-items file through `resolveCustomerBinding`: only a confirmed binding
 * (an ImportExternalRef with its confirmation stamp) to a live, non-walk-in customer sets `customerId`. A live exact
 * name is a CANDIDATE_EXACT warning, near or no name is UNKNOWN_CUSTOMER; nothing is created. The caller passes in only
 * live, non-walk-in customers, so a deleted or walk-in namesake can never be offered or bound.
 */
export function bindOpeningCustomers(
  names: Iterable<string>,
  customers: { id: string; businessName: string | null }[],
  bindings: CustomerBindingRow[],
): Map<string, OpeningBinding> {
  const rf = customers.map((c) => ({ id: c.id, name: c.businessName ?? "" }));
  const out = new Map<string, OpeningBinding>();
  for (const name of names) {
    if (out.has(name)) continue;
    out.set(name, toBinding(name, resolveCustomerBinding(name, rf, bindings)));
  }
  return out;
}

function toBinding(name: string, r: CustomerBindResult): OpeningBinding {
  if (r.status === "BOUND" && r.canPost) return { customerId: r.boundCustomerId, issue: null };
  if (r.status === "CANDIDATE_EXACT") {
    return {
      customerId: null,
      issue: {
        code: OPEN_ITEM_ISSUE_CODES.CANDIDATE_EXACT,
        message: `One customer of this business is named ${r.parent}; the item is staged without one until a person confirms it.`,
      },
    };
  }
  return {
    customerId: null,
    issue: {
      code: OPEN_ITEM_ISSUE_CODES.UNKNOWN_CUSTOMER,
      message:
        r.status === "SUGGESTED"
          ? r.candidates.some((c) => c.basis === "EXACT")
            ? `${r.candidates.length} customers of this business are named ${r.parent}; the item is staged without one until a person picks.`
            : `No customer of this business is confirmed for ${name} (similar names exist); the item is staged without one and no customer was made.`
          : `No customer of this business is named ${name}; the item is staged without one and no customer was made.`,
    },
  };
}
