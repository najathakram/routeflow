type Pct = number | string | null | undefined;

const toPct = (v: Pct): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * C-3 / WP-D1: the deposit that applies to a new invoice. The customer wins when set (>0 = their percent, 0 = an
 * explicit opt-out); only a customer with no setting inherits the business default (`invoice.depositDefaultPercent`),
 * and a default of 0 or none is no deposit. The API's order and plain create paths and the web and mobile composers'
 * prefill all call this one fold. Values arrive as Prisma decimals, JSON strings or numbers.
 */
export function effectiveDepositPercent(customerPct: Pct, tenantPct: Pct): number | null {
  const customer = toPct(customerPct);
  if (customer != null) return customer > 0 ? customer : null;
  const tenant = toPct(tenantPct);
  return tenant != null && tenant > 0 ? tenant : null;
}
