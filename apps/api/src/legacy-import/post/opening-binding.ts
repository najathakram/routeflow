import { resolveCustomerBinding } from "../bind";
import type { OpeningPlanRow } from "./opening-post-plan";

const IN_CHUNK = 1000;
const chunks = <T>(list: T[]): T[][] =>
  Array.from({ length: Math.ceil(list.length / IN_CHUNK) }, (_, i) =>
    list.slice(i * IN_CHUNK, (i + 1) * IN_CHUNK),
  );

/**
 * IF-3c PR 24a (R-2485): a staged row carries the customer id it was bound to at upload. Money may only go to that
 * customer while the binding still holds NOW: a CONFIRMED `ImportExternalRef` (CUSTOMER) for the row's source and full
 * source name still points at that id, and the customer is live (not deleted) and not the walk-in. The rule is
 * `resolveCustomerBinding` (the PR-4 binding), read here with live bindings and live customers; it is never copied.
 *
 * Returns the customer ids that have at least one row failing it. The caller takes every row of such a customer out of
 * the plan (customerId null), so the planner holds it as NO_CUSTOMER and the poster skips it. Reads on `tx`, so it
 * runs inside the customer's own transaction.
 */
export async function customersFailingBinding(
  tx: any,
  tenantId: string,
  rows: readonly OpeningPlanRow[],
): Promise<Set<string>> {
  const bound = rows.filter(
    (r): r is OpeningPlanRow & { customerId: string } => r.customerId !== null,
  );
  const failing = new Set<string>();
  if (bound.length === 0) return failing;

  const refs: Array<{ externalSource: string; externalId: string; entityId: string }> = [];
  for (const keys of chunks([...new Set(bound.map((r) => r.sourceCustomerKey.trim()))])) {
    refs.push(
      ...(await tx.importExternalRef.findMany({
        where: {
          tenantId,
          entityType: "CUSTOMER",
          confirmedAt: { not: null },
          externalSource: { in: [...new Set(bound.map((r) => r.source.toLowerCase()))] },
          externalId: { in: keys },
        },
        select: { externalSource: true, externalId: true, entityId: true },
      })),
    );
  }
  const customers: Array<{ id: string; businessName: string; isWalkIn: boolean | null }> = [];
  for (const ids of chunks([...new Set(bound.map((r) => r.customerId))])) {
    customers.push(
      ...(await tx.customer.findMany({
        where: { tenantId, deletedAt: null, id: { in: ids } },
        select: { id: true, businessName: true, isWalkIn: true },
      })),
    );
  }
  const live = customers
    .filter((c) => c.isWalkIn !== true)
    .map((c) => ({ id: c.id, name: c.businessName }));

  for (const r of bound) {
    const source = r.source.toLowerCase();
    const result = resolveCustomerBinding(
      r.sourceCustomerKey,
      live,
      refs
        .filter((b) => b.externalSource === source)
        .map((b) => ({ sourceCustomerKey: b.externalId, customerId: b.entityId, confirmed: true })),
    );
    if (!(result.canPost && result.boundCustomerId === r.customerId)) failing.add(r.customerId);
  }
  return failing;
}
