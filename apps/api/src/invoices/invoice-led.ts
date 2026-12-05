/**
 * IF-1S (decision 2026-12-01, invoice-based sales that move stock): the ONE read of the tenant switch that says a
 * business's sales are invoice-led. While it is off, nothing in the order or invoice paths behaves differently.
 *
 * - Default off. Only the literal mode "on" turns it on. A missing config service, no tenant, an unregistered key
 *   (`getEffectiveMode` answers "unset") or a read error is off.
 * - Read by a closed caller list and by no stock writer (`invoice-led.census.spec.ts`): the switch decides what a line
 *   edit may do (`deliveredLineEditMode`); it never reaches `applyStockMovements`.
 * - The key is the registered mode-only row `invoice_edit_moves_stock` (billing/feature-registry.ts, off/on). Turning it on
 *   for a live business is the owner's yes, after IF-1S PRs 0-5 and PR 8 are on master.
 */
export const INVOICE_EDIT_MOVES_STOCK_KEY = "invoice_edit_moves_stock";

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
