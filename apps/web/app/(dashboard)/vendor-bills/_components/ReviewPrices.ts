import { useDeniedGroupsState, usePermissionsReadFailed } from "@/lib/api/my-permissions";

/**
 * W-3739: may this person be sent from this bill to its products' selling prices? Only for a bill whose goods came in,
 * and only with the pricing right. A link changes no price (owner 12-15).
 */
export function useMayReviewPrices(bill?: { status: string; receivedDate?: string | null }) {
  const { denied, pending } = useDeniedGroupsState();
  const failed = usePermissionsReadFailed();
  if (!bill || pending || failed || denied.includes("PRICING")) return false;
  if (bill.status === "DRAFT" || bill.status === "VOID") return false;
  return bill.status !== "PAID" || !!bill.receivedDate;
}
