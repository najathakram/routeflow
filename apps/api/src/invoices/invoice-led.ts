import type { PrismaService } from "../prisma/prisma.service";

/**
 * IF-1S (decision 2026-12-01, invoice-based sales that move stock): the cached read of the tenant switch that says a
 * business's sales are invoice-led (the repeating run reads the stored value itself). While it is off, nothing changes.
 *
 * - Default off. Only the literal mode "on" turns it on. A missing config service, no tenant, an unregistered key
 *   (`getEffectiveMode` answers "unset") or a read error is off.
 * - Read by a closed caller list and by no stock writer (`invoice-led.census.spec.ts`): the switch decides what a line
 *   edit may do (`deliveredLineEditMode`); it never reaches `applyStockMovements`.
 * - The key is the registered mode-only row `invoice_edit_moves_stock` (billing/feature-registry.ts, off/on). Turning it
 *   on for a business is the owner's decision.
 */
export const INVOICE_EDIT_MOVES_STOCK_KEY = "invoice_edit_moves_stock";
/** W-2592: the second invoice switch (correction/mirror-door.ts). W-3162: Setup writes it together with the first. */
export const INVOICE_EDIT_BEFORE_DELIVERY_KEY = "invoice_edit_before_delivery";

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
 * W-2553: a door that would otherwise bill without stock reads the switch from the database, never through
 * `isInvoiceLed`: that read is cached and answers "off" when it fails. No row or "off" is off, "on" is on; a failed
 * read or any other value throws. Callers: the repeating invoice run
 * and the order edit engine (`readInvoiceLed`, which confirms a cached "off").
 */
export const readInvoiceLedStrict = (
  prisma: Pick<PrismaService, "tenantFeatureConfig">,
  tenantId: string,
): Promise<boolean> => readModeStrict(prisma, tenantId, INVOICE_EDIT_MOVES_STOCK_KEY);

/** The same read for any on/off mode row; also `invoice_edit_before_delivery` (W-2592, correction/mirror-door.ts). */
export async function readModeStrict(
  prisma: Pick<PrismaService, "tenantFeatureConfig">,
  tenantId: string,
  featureKey: string,
): Promise<boolean> {
  const row = await prisma.tenantFeatureConfig.findUnique({
    where: { tenantId_featureKey: { tenantId, featureKey } },
    select: { mode: true },
  });
  if (!row || row.mode === "off") return false;
  if (row.mode === "on") return true;
  throw new Error(`Unknown ${featureKey} value "${row.mode}"`);
}

/**
 * B1593 (P2): is an admin's line save of this invoice a sale correction (the translator's test before its first refusal)?
 * Also the detail read's, so the Edit button and the PATCH answer alike. No lock, no transaction. W-3734: with the switch
 * off, also for a person who may change this sale on its invoice (`personMayEdit`, asked only then).
 */
export async function isSaleEdit(
  featureConfig: InvoiceLedConfig,
  tenantId: string | null | undefined,
  inv: { orderId?: string | null; status?: unknown },
  personMayEdit: () => Promise<boolean>,
): Promise<boolean> {
  if (!inv.orderId || inv.status === "DRAFT") return false;
  return (await isInvoiceLed(featureConfig, tenantId)) || personMayEdit();
}
