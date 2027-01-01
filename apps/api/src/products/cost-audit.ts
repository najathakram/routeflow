import { roundUnitCost } from "@routeflow/pricing";
import { writeAuditEvent, type AuditTx } from "../audit/audit-event";

/**
 * W-1504 PR-5a (R9): the `product.cost-changed` row of a `standardCost` edit (product edit, family save, import) and of
 * Set cost, which names the `field` it is about (W-3902: `averageCost` unless the product is on STANDARD). One row per
 * product whose cost really moved; compared at 4 dp because the column is Decimal(10,4) (the import's M2 rule, never
 * `roundMoney`). The caller passes its own transaction client and the `before` it read under the product's row lock, so
 * the row commits or rolls back with the cost write. A product CREATE writes no row: there is no cost to change from.
 */
export type CostVia = "STAFF" | "IMPORT";

type CostValue = { toString(): string } | number | string | null | undefined;

/** The stored cost at 4 dp, or null when the product has none. */
export const costAt4 = (v: CostValue): number | null => {
  if (v == null || (typeof v === "string" && v.trim() === "")) return null;
  const n = Number(typeof v === "number" ? v : v.toString());
  return Number.isFinite(n) ? roundUnitCost(n) : null;
};

export const costChanged = (before: CostValue, after: CostValue): boolean =>
  costAt4(before) !== costAt4(after);

/** The cost a product of this costing method is valued at, so the one Set cost writes. */
export const costFieldOf = (m: string) => (m === "STANDARD" ? "standardCost" : "averageCost");

/** Writes the row when the cost moved at 4 dp; no change writes nothing. Returns whether a row was written. */
export async function writeCostChanged(
  tx: AuditTx,
  input: {
    tenantId: string;
    productId: string;
    field?: "averageCost" | "standardCost";
    before: CostValue;
    after: CostValue;
    actor: { userId: string | null; impersonatedBy: string | null; via: CostVia };
    /** W-3902: a first pack's save divided the cost: no Put back. */
    packSave?: boolean;
  },
): Promise<boolean> {
  const before = costAt4(input.before);
  const after = costAt4(input.after);
  if (before === after) return false;
  const field = input.field ?? "standardCost";
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    action: "product.cost-changed",
    entity: { type: "Product", id: input.productId },
    actor: input.actor,
    before: { [field]: before },
    after: { [field]: after },
    refs: [],
    ...(input.packSave ? { extra: { packSave: true } } : {}),
  });
  return true;
}
