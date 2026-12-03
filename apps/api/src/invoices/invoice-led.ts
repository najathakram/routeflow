/**
 * IF-1S (decision 2026-12-01, invoice-based sales that move stock): the ONE read of the tenant switch that says a
 * business's sales are invoice-led. While it is off, nothing in the order or invoice paths behaves differently.
 *
 * - Default off. Only the literal mode "on" turns it on. A missing config service, no tenant, an unregistered key
 *   (`getEffectiveMode` answers "unset") or a read error is off.
 * - Read by a closed caller list and by no stock writer (`invoice-led.census.spec.ts`): the switch decides what a line
 *   edit may do (`deliveredLineEditMode`); it never reaches `applyStockMovements`.
 * - The key has no feature-registry row yet, so no tenant can turn it on. The row lands with the settings work, once the
 *   lead settles the prefix for this key and IF-1b's start mode together. Turning it on for a live business is the
 *   owner's yes, after IF-1S PRs 0-5 and PR 8 are on master.
 */
export const INVOICE_EDIT_MOVES_STOCK_KEY = "invoices.editMovesStock";

export type InvoiceLedConfig =
  { getEffectiveMode(tenantId: string, key: string): Promise<string> } | undefined;

export async function isInvoiceLed(
  featureConfig: InvoiceLedConfig,
  tenantId: string | null | undefined,
): Promise<boolean> {
  if (!featureConfig || !tenantId) return false;
  try {
    return (await featureConfig.getEffectiveMode(tenantId, INVOICE_EDIT_MOVES_STOCK_KEY)) === "on";
  } catch {
    return false;
  }
}

/**
 * B1593 (P2): is an admin's line save of this invoice a sale correction (the translator's test before its first refusal)?
 * Also the detail read's, so the Edit button and the PATCH answer alike. No lock, no transaction.
 */
export async function isSaleEdit(
  featureConfig: InvoiceLedConfig,
  tenantId: string | null | undefined,
  inv: { orderId?: string | null; status?: unknown },
): Promise<boolean> {
  return !!inv.orderId && inv.status !== "DRAFT" && (await isInvoiceLed(featureConfig, tenantId));
}
