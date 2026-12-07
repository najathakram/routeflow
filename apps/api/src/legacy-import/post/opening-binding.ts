import { Prisma } from "@prisma/client";
import { NOT_WALK_IN_WHERE } from "../../customers/walk-in-protected";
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
  const customers: Array<{ id: string; businessName: string }> = [];
  for (const ids of chunks([...new Set(bound.map((r) => r.customerId))])) {
    customers.push(
      ...(await tx.customer.findMany({
        where: { tenantId, deletedAt: null, id: { in: ids }, ...NOT_WALK_IN_WHERE },
        select: { id: true, businessName: true },
      })),
    );
  }
  const live = customers.map((c) => ({ id: c.id, name: c.businessName }));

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

/**
 * M3 (R-2506): the customer is live and not the walk-in, read WITH a share lock on its row inside the writing
 * transaction. A soft-delete or a walk-in flag that commits after this read waits for the transaction, so no invoice
 * lands on a customer removed in the gap. The same live rule as `customersFailingBinding` (NOT_WALK_IN_WHERE, in SQL).
 */
export async function lockLiveCustomer(
  tx: any,
  tenantId: string,
  customerId: string,
): Promise<boolean> {
  const rows: Array<{ id: string }> = await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} AND "tenantId" = ${tenantId} AND "deletedAt" IS NULL AND ("isWalkIn" IS NULL OR "isWalkIn" = false) FOR SHARE`,
  );
  return rows.length === 1;
}
