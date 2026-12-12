/**
 * W-1954 A3: the ONE read of a client switch (a default-on mode row with gate `none`). The row says "on" unless the business
 * explicitly turned it off: no row, "unset", "on", a missing config service, no tenant or a read error are all "on", so a
 * business that never touched a switch sees no change. Readers: `invoices/change-customer-switch.ts` (the refusal) and
 * `tenants.controller.ts` (the `me/features` modes the pickers read); `client-switch.census.spec.ts` pins that list.
 */
export const INVOICE_CHANGE_CUSTOMER_KEY = "invoice_change_customer";
export const SALE_ACTIVE_CUSTOMERS_ONLY_KEY = "sale_active_customers_only";
export const CLIENT_SWITCH_KEYS = [
  INVOICE_CHANGE_CUSTOMER_KEY,
  SALE_ACTIVE_CUSTOMERS_ONLY_KEY,
] as const;
export type ClientSwitchKey = (typeof CLIENT_SWITCH_KEYS)[number];
export type ClientSwitchMode = "on" | "off";

export type ClientSwitchConfig =
  { getEffectiveMode(tenantId: string, key: string): Promise<string> } | undefined;

export async function clientSwitchMode(
  featureConfig: ClientSwitchConfig,
  tenantId: string | null | undefined,
  key: ClientSwitchKey,
): Promise<ClientSwitchMode> {
  if (!featureConfig || !tenantId) return "on";
  try {
    return (await featureConfig.getEffectiveMode(tenantId, key)) === "off" ? "off" : "on";
  } catch {
    return "on";
  }
}
