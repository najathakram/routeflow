import type { PrismaService } from "../prisma/prisma.service";

/**
 * IF-1S (decision 2026-12-01, invoice-based sales that move stock): the cached read of the tenant switch that says a
 * business's sales are invoice-led (the repeating run reads the stored value itself). While it is off, nothing changes.
 *
 * - Default off. Only the literal mode "on" turns it on. A missing config service, no tenant, an unregistered key
 *   (`getEffectiveMode` answers "unset") or a read error is off.
 * - Read by a closed caller list and by no stock writer (`invoice-led.census.spec.ts`): the switch decides what a line
 *   edit may do (`deliveredLineEditMode`); it never reaches `applyStockMovements`.
 * - The key is the registered mode-only row `invoice_edit_moves_stock` (billing/feature-registry.ts, off/on). The row stays
 *   marked unfinished until W-2545 R2a (saved drafts always finish), R2b (the open-orders check) and R2c (the repeating
 *   invoice's strict read) are on master; turning it on for a business after that is the owner's decision.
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

/**
 * W-2553: a door that would otherwise bill without stock reads the switch from the database, never through
 * `isInvoiceLed`: that read is cached and answers "off" when it fails. No row or "off" is off, "on" is on; a failed
 * read or any other value throws. Callers: the repeating invoice run, the plain form's product guard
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
 * Also the detail read's, so the Edit button and the PATCH answer alike. No lock, no transaction.
 */
export async function isSaleEdit(
  featureConfig: InvoiceLedConfig,
  tenantId: string | null | undefined,
  inv: { orderId?: string | null; status?: unknown },
): Promise<boolean> {
  return !!inv.orderId && inv.status !== "DRAFT" && (await isInvoiceLed(featureConfig, tenantId));
}
