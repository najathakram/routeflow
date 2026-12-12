/**
 * An older API (web deployed first, or the API rolled back alone) sends rows without `grant`. Until it
 * catches up the add-on key comes from this list: the eight rows that had one before the grant declaration.
 * Delete this with the next API-first deploy.
 */
const PRE_GRANT_ADDON_KEYS: Readonly<Record<string, string>> = {
  tobacco_dealer: "tobacco_dealer",
  driver_payments: "driver_payments",
  recurring_routes: "recurring_routes",
  order_delivery: "order_delivery",
  ocr: "ocr",
  developer_mode: "developer_mode",
  "flag.msrp": "msrp",
  "flag.sales_agents": "sales_agents",
};

/** The add-on key a row turns on with: its `grant.addonKey`, or the pre-grant answer on an older API. */
export function addonKeyOf(row: {
  key: string;
  grant?: { addonKey?: string };
}): string | undefined {
  return row.grant ? row.grant.addonKey : PRE_GRANT_ADDON_KEYS[row.key];
}
