import { InvoiceStatus, Prisma } from "@prisma/client";

/**
 * W-2358: the ONE place the collections rows (CollectionEntry, InvoiceFollowUpState, CustomerCollectionState) follow a delete
 * or a merge of the Invoice or Customer they point at. All three FKs are RESTRICT (finance.prisma), so a delete that ignores
 * them dies as a raw P2003 and a merge that does not move them is a 409. The rule goes by what is deleted:
 *   - an invoice goes   -> its entries are DETACHED (invoiceId null, still on the customer: the contact log is account
 *                          history) and its follow-up state is dropped;
 *   - a customer goes   -> its entries and state are REMOVED (after an entry on another customer's live invoice is re-pointed
 *                          to that invoice's customer);
 *   - a customer merges -> its rows are MOVED to the primary.
 * Call every helper INSIDE the deleting transaction, on the line before the delete. `tenantId` is the tx's tenant; `null` is
 * the tenantless (super admin) transaction, where the ids alone scope the write. Prisma DROPS an `undefined` where-key (the
 * write would then match the whole table), so every helper refuses a missing or empty id before any write; an empty list is
 * a no-op. The tenant wipe has no tenantless mode and needs a tenant.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tenant client and the tx client both fit
type Db = any;

/**
 * Pin (collections-delete-sites.pin.spec.ts): the files under `apps/api/src` that delete an Invoice or Customer row, each with
 * the helpers it calls. A new delete site is listed here and calls one.
 */
export const COLLECTIONS_DELETE_SITES: Record<string, readonly string[]> = {
  "src/customers/customer-delete-preflight.ts": ["detachCollectionsRowsOfCustomersInvoices"],
  "src/customers/customers.service.ts": [
    "moveCustomerCollectionsRows",
    "removeCustomerCollectionsRows",
  ],
  "src/invoices/invoices.service.ts": ["detachInvoiceCollectionsRows"],
  "src/orders/order-invoice-delete.ts": ["detachInvoiceCollectionsRows"],
  "src/system-config/settings.controller.ts": ["detachTenantCollectionsRows"],
};

/**
 * W-2375: the same pin for the tools and test harnesses that delete Invoice or Customer rows (`apps/api/scripts`, and the
 * `testing/` helpers under `apps/api/src`). An empty list means the file writes the rows inline (the
 * wipe-tenant-fresh-start pattern: entries, then the state rows); the pin checks per function that the handling comes first.
 */
export const COLLECTIONS_TOOL_DELETE_SITES: Record<string, readonly string[]> = {
  "scripts/cleanup-qa-data.js": [],
  "scripts/demo-seed.js": [],
  "scripts/purge-xss-customer-names.js": [],
  "scripts/reset-and-seed.ts": [],
  "scripts/sales-facts-timing.ts": [
    "detachInvoiceCollectionsRows",
    "removeCustomerCollectionsRows",
  ],
  "src/inventory/testing/order-stock-world.ts": [],
  "src/invoices/testing/issued-edit-db-harness.ts": [],
  "src/invoices/testing/kept-credit-db-fixture.ts": [],
  "src/orders/testing/units-fold-db-harness.ts": [],
  "src/refunds/testing/payout-world.ts": [],
};

const isId = (v: unknown): v is string => typeof v === "string" && v !== "";

function requireId(v: unknown, what: string): asserts v is string {
  if (!isId(v)) throw new Error(`collections rows: ${what} must be a non-empty string`);
}

/** `undefined` and `""` throw; `null` is the tenantless transaction. */
function requireTenantOrNull(v: unknown): asserts v is string | null {
  if (v !== null) requireId(v, "tenantId");
}

function requireIds(v: unknown, what: string): asserts v is string[] {
  if (!Array.isArray(v)) throw new Error(`collections rows: ${what} must be a list of ids`);
  for (const id of v) requireId(id, `every id in ${what}`);
}

const tenantWhere = (tenantId: string | null) => (tenantId === null ? {} : { tenantId });

/**
 * Customer merge: move the secondary's entries to the primary, and fold its per-customer state into the primary's row
 * (collector = the primary's, else the secondary's; last contact = the later one, with its user). Never re-points the state
 * row (customerId is unique). Both state rows are locked FOR UPDATE by id before they are read, so a racing contact log
 * cannot be lost.
 */
export async function moveCustomerCollectionsRows(
  tx: Db,
  tenantId: string,
  fromId: string,
  toId: string,
): Promise<void> {
  requireId(tenantId, "tenantId");
  requireId(fromId, "fromId");
  requireId(toId, "toId");
  if (fromId === toId) throw new Error("collections rows: fromId and toId must differ");

  await tx.collectionEntry.updateMany({
    where: { tenantId, customerId: fromId },
    data: { customerId: toId },
  });

  const secondaryExists = await tx.customerCollectionState.findFirst({
    where: { tenantId, customerId: fromId },
    select: { id: true },
  });
  if (!secondaryExists) return;

  await tx.customerCollectionState.createMany({
    data: [{ tenantId, customerId: toId }],
    skipDuplicates: true,
  });
  await tx.$queryRaw`SELECT id FROM "CustomerCollectionState" WHERE "tenantId" = ${tenantId} AND "customerId" = ANY(${[fromId, toId]}::text[]) ORDER BY id FOR UPDATE`;
  const [primary, secondary] = await Promise.all([
    tx.customerCollectionState.findFirst({ where: { tenantId, customerId: toId } }),
    tx.customerCollectionState.findFirst({ where: { tenantId, customerId: fromId } }),
  ]);
  if (primary && secondary) {
    const secondaryIsLater =
      secondary.lastContactAt !== null &&
      (primary.lastContactAt === null || secondary.lastContactAt > primary.lastContactAt);
    await tx.customerCollectionState.updateMany({
      where: { tenantId, customerId: toId },
      data: {
        collectorUserId: primary.collectorUserId ?? secondary.collectorUserId,
        ...(secondaryIsLater
          ? { lastContactAt: secondary.lastContactAt, lastContactById: secondary.lastContactById }
          : {}),
      },
    });
  }
  await tx.customerCollectionState.deleteMany({ where: { tenantId, customerId: fromId } });
}

/**
 * Customer delete: an entry that names a deleted customer but sits on ANOTHER customer's live invoice (the shape an invoice
 * customer move can leave) is re-pointed to that invoice's customer first (raw SQL, with its own tenant predicate); then the
 * customer's entries and per-customer state are removed. The customer's own invoices are already gone (and their entries
 * detached) when this runs.
 */
export async function removeCustomerCollectionsRows(
  tx: Db,
  tenantId: string | null,
  customerIds: string[],
): Promise<void> {
  requireTenantOrNull(tenantId);
  requireIds(customerIds, "customerIds");
  if (customerIds.length === 0) return;

  const tenantSql = tenantId === null ? Prisma.empty : Prisma.sql`AND e."tenantId" = ${tenantId}`;
  await tx.$executeRaw`UPDATE "CollectionEntry" e SET "customerId" = i."customerId" FROM "Invoice" i WHERE e."invoiceId" = i.id AND e."customerId" = ANY(${customerIds}::text[]) AND i."customerId" <> e."customerId" ${tenantSql}`;
  await tx.collectionEntry.deleteMany({
    where: { customerId: { in: customerIds }, ...tenantWhere(tenantId) },
  });
  await tx.customerCollectionState.deleteMany({
    where: { customerId: { in: customerIds }, ...tenantWhere(tenantId) },
  });
}

/** Invoice delete: detach the invoice's entries (the log stays on the customer), then drop its follow-up state. */
export async function detachInvoiceCollectionsRows(
  tx: Db,
  tenantId: string | null,
  invoiceIds: string[],
): Promise<void> {
  requireTenantOrNull(tenantId);
  requireIds(invoiceIds, "invoiceIds");
  if (invoiceIds.length === 0) return;

  await tx.collectionEntry.updateMany({
    where: { invoiceId: { in: invoiceIds }, ...tenantWhere(tenantId) },
    data: { invoiceId: null },
  });
  await tx.invoiceFollowUpState.deleteMany({
    where: { invoiceId: { in: invoiceIds }, ...tenantWhere(tenantId) },
  });
}

/**
 * Bulk customer delete: the same detach, for every invoice of these customers whose status is NOT in `statusNotIn` (the
 * non-blocking statuses the compare-and-set delete is about to remove).
 */
export async function detachCollectionsRowsOfCustomersInvoices(
  tx: Db,
  tenantId: string | null,
  customerIds: string[],
  statusNotIn: readonly InvoiceStatus[],
): Promise<void> {
  requireTenantOrNull(tenantId);
  requireIds(customerIds, "customerIds");
  if (!Array.isArray(statusNotIn))
    throw new Error("collections rows: statusNotIn must be a list of statuses");
  if (customerIds.length === 0) return;

  const invoice = { customerId: { in: customerIds }, status: { notIn: [...statusNotIn] } };
  await tx.collectionEntry.updateMany({
    where: { invoice, ...tenantWhere(tenantId) },
    data: { invoiceId: null },
  });
  await tx.invoiceFollowUpState.deleteMany({ where: { invoice, ...tenantWhere(tenantId) } });
}

/**
 * Tenant financial-data wipe: the wipe keeps the customers, so it keeps the contact log too. Detach every entry of the tenant
 * that names an invoice, and drop every follow-up state of the tenant, before its invoices go. Returns what each write touched.
 */
export async function detachTenantCollectionsRows(
  tx: Db,
  tenantId: string,
): Promise<{ entries: number; followUpStates: number }> {
  requireId(tenantId, "tenantId");
  const entries = await tx.collectionEntry.updateMany({
    where: { tenantId, invoiceId: { not: null } },
    data: { invoiceId: null },
  });
  const states = await tx.invoiceFollowUpState.deleteMany({ where: { tenantId } });
  return { entries: entries.count, followUpStates: states.count };
}
