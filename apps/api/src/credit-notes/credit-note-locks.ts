import { Prisma } from "@prisma/client";

/** The one method every helper needs: the caller's transaction client, or an op-log double. */
type LockTx = Pick<Prisma.TransactionClient, "$executeRaw">;

/**
 * B1052: row locks for every writer of `CreditNote.amountUsed`, taken BEFORE the caller reads a
 * note's balance, in the SA-214 global order (Order → Invoice → CreditNote, each set in id order —
 * the same order `voidWithReversalInTx` and `lockInvoicesForPayment` take). Without them two
 * transactions both read the same `amountUsed`, both spend the same dollars and the last write
 * wins: a $100 note paid $200 of invoices (two office settles), or a restore racing an apply lost
 * one of its writes.
 *
 * Plain row locks inside the caller's transaction (no new in-process lock); in a Serializable
 * caller they turn a late 40001 retry into an early wait. Raw statements only, so every helper
 * locks without reading a model row of its own. Re-locking a row the caller already holds is a
 * no-op.
 *
 * CreditNote rows are locked FOR NO KEY UPDATE (SA-706a), never FOR UPDATE: the only writers that
 * hold a foreign key to a note — `InvoicePayment.creditNoteId` (applyCreditInTx, the one insert
 * site, which every caller reaches with the note already locked) and `OrderCreditNote` — take KEY
 * SHARE on it, and FOR UPDATE would turn a second spender's insert into a wait or an upgrade
 * deadlock. NO KEY UPDATE still excludes every other writer of the note's own columns
 * (`amountUsed`, `status`), which is all the lock exists for. Order and Invoice rows stay FOR UPDATE.
 *
 * Every statement is tenant-scoped (`"tenantId" = …`, as credit-notes.service `create` and
 * line-credit-headroom are): an id that belongs to another tenant can't lock, and so stall, that
 * tenant's rows. A null tenant (the documented unwrapped-tx case — settleOrderCreditsInTx's own
 * default) locks on the id alone, exactly as orders.service's Order lock does.
 */

/** The given notes, in id order. */
export async function lockCreditNotes(
  tx: LockTx,
  tenantId: string | null,
  ids: Array<string | null | undefined>,
): Promise<void> {
  const sorted = [...new Set(ids.filter((id): id is string => !!id))].sort();
  if (sorted.length === 0) return;
  await tx.$executeRaw`SELECT id FROM "CreditNote" WHERE id IN (${Prisma.join(sorted)}) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * W-1504 PR-3c (R-1475 LOW-1): the live notes an invoice SOURCED, in id order, for the invoice void's cap/void loop.
 * The caller holds the invoice (Invoice -> CreditNote) and reads the notes after this, under the lock. Scoped to the
 * invoice's own tenant, so a foreign invoice id locks nothing.
 */
export async function lockSourcedCreditNotes(tx: LockTx, invoiceId: string): Promise<void> {
  await tx.$executeRaw`SELECT id FROM "CreditNote" WHERE "invoiceId" = ${invoiceId} AND status <> 'VOID' AND "tenantId" = (SELECT "tenantId" FROM "Invoice" WHERE id = ${invoiceId}) ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * W-757: the Orders and Invoices a note's live CREDIT_NOTE payments sit on. A caller that restores those payments
 * (restoreCreditFromPaymentInTx writes each Invoice) adds them to its ONE sorted Order -> Invoice lock pass first, so
 * no restore takes an Invoice after the note (CreditNote -> Invoice) or an Order after an Invoice.
 */
export async function creditPaymentTargets(
  tx: any,
  creditNoteId: string,
): Promise<{ orderIds: string[]; invoiceIds: string[] }> {
  // A CREDIT_NOTE-method payment is written CONFIRMED by this service (see cancelStandaloneInTx), so not-VOID is the
  // complete filter here, and it matches the payments cancelStandaloneInTx then restores.
  const pays: Array<{ invoiceId: string; invoice: { orderId: string | null } | null }> =
    // scan-ok: draft-payment-not-void — method-scoped to CREDIT_NOTE, never written as DRAFT.
    (await tx.invoicePayment.findMany({
      where: { creditNoteId, method: "CREDIT_NOTE", status: { not: "VOID" } },
      select: { invoiceId: true, invoice: { select: { orderId: true } } },
    })) ?? [];
  return {
    orderIds: pays.map((p) => p.invoice?.orderId).filter((id): id is string => !!id),
    invoiceIds: pays.map((p) => p.invoiceId),
  };
}

/** An invoice's Order (when it has one), then the invoice: the SA-214 prefix of a credit write. */
export async function lockInvoiceForCredit(
  tx: LockTx,
  tenantId: string | null,
  invoiceId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT id FROM "Order" WHERE id = (SELECT "orderId" FROM "Invoice" WHERE id = ${invoiceId} AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId})) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) FOR UPDATE`;
  await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) FOR UPDATE`;
}

/**
 * The Order row alone. A transaction that INSERTs an invoice and settles the order's credits must
 * take this FIRST, before the insert: the invoice's `orderId` foreign key takes KEY SHARE on the
 * Order, and settle's own Order lock then UPGRADES it to FOR UPDATE — two such transactions (two
 * partial creates, or one against Mark Delivered) each hold KEY SHARE and wait on the other's
 * upgrade, a 40P01 deadlock that surfaces as an uncoded 500. Locking first makes the second wait
 * its turn; settle's later Order lock is then a no-op on a row this transaction already holds.
 */
export async function lockOrderRow(
  tx: LockTx,
  tenantId: string | null,
  orderId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${orderId} AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) FOR UPDATE`;
}

/** Every given Order, in id order: the house order for a transaction that writes several orders. */
export async function lockOrderRows(
  tx: LockTx,
  tenantId: string | null,
  orderIds: readonly string[],
): Promise<void> {
  const sorted = [...new Set(orderIds)].sort();
  if (sorted.length === 0) return;
  await tx.$executeRaw`SELECT id FROM "Order" WHERE id IN (${Prisma.join(sorted)}) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR UPDATE`;
}

/**
 * `settleOrderCreditsInTx`'s FIRST statements: this Order, every invoice of the order, then every
 * note the settle can touch — the notes its intents name and the notes already paying its invoices
 * (the shrink pass restores those).
 */
export async function lockOrderCreditSettle(
  tx: LockTx,
  tenantId: string | null,
  orderId: string,
): Promise<void> {
  await lockOrderRow(tx, tenantId, orderId);
  await tx.$executeRaw`SELECT id FROM "Invoice" WHERE "orderId" = ${orderId} AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR UPDATE`;
  await tx.$executeRaw`SELECT id FROM "CreditNote" WHERE id IN (
      SELECT "creditNoteId" FROM "OrderCreditNote" WHERE "orderId" = ${orderId}
      UNION
      SELECT p."creditNoteId" FROM "InvoicePayment" p JOIN "Invoice" i ON i.id = p."invoiceId"
        WHERE i."orderId" = ${orderId} AND p."creditNoteId" IS NOT NULL
    ) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * The send-time sweep's FIRST statements: the invoice (with its Order), then every live note of the
 * customer, so the sweep's candidate read sees committed balances only.
 */
export async function lockCustomerCreditsForSweep(
  tx: LockTx,
  tenantId: string | null,
  invoiceId: string,
  customerId: string,
): Promise<void> {
  await lockInvoiceForCredit(tx, tenantId, invoiceId);
  await tx.$executeRaw`SELECT id FROM "CreditNote" WHERE "customerId" = ${customerId} AND status <> 'VOID' AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * B1052 (deadlock fold-in): markSent's credit locks, taken ONCE and up front, after it holds the
 * Order and the Invoice. Settle locks the notes its order touches and the sweep then locks the
 * customer's whole live set; two sends taking those as two passes could each hold the other's next
 * note. Here: the order's invoices (SA-214: Order → Invoice), then the customer's live notes UNION
 * settle's subset in ONE id-ordered statement, so every later settle / sweep lock is a no-op on a
 * row this transaction already holds. (Settle's subset can include a VOID note — a restore may
 * touch one — which is why it rides along rather than being filtered.) `locked` is the row
 * markSent just locked and re-read (SA-404), never the caller's pre-tx read.
 */
export async function lockCreditsForSend(
  tx: LockTx,
  tenantId: string | null,
  locked: { orderId: string | null; customerId: string },
): Promise<void> {
  const { orderId, customerId } = locked;
  if (!orderId) {
    await tx.$executeRaw`SELECT id FROM "CreditNote" WHERE "customerId" = ${customerId} AND status <> 'VOID' AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR NO KEY UPDATE`;
    return;
  }
  await tx.$executeRaw`SELECT id FROM "Invoice" WHERE "orderId" = ${orderId} AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR UPDATE`;
  await tx.$executeRaw`SELECT id FROM "CreditNote" WHERE ("customerId" = ${customerId} AND status <> 'VOID' OR id IN (
      SELECT "creditNoteId" FROM "OrderCreditNote" WHERE "orderId" = ${orderId}
      UNION
      SELECT p."creditNoteId" FROM "InvoicePayment" p JOIN "Invoice" i ON i.id = p."invoiceId"
        WHERE i."orderId" = ${orderId} AND p."creditNoteId" IS NOT NULL
    )) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * B1660 PR-3d (R-1616): ONE new memo spread over several invoices, locked in ONE pass in the SA-214 order: the Orders the
 * invoices sit on, then the Invoices (each set in id order), then the CreditNote (FOR NO KEY UPDATE, as every spender).
 * The caller selects the covering prefix of open invoices first, then locks exactly that set here, then re-reads every
 * balance. Two memos saved at once take the same ids in the same order, so neither can hold what the other needs next.
 * No advisory lock and no second in-process lock.
 */
export async function lockMemoSpread(
  tx: LockTx,
  tenantId: string | null,
  args: { invoiceIds: readonly string[]; creditNoteId: string },
): Promise<void> {
  const ids = [...new Set(args.invoiceIds)].sort();
  if (ids.length > 0) {
    await tx.$executeRaw`SELECT id FROM "Order" WHERE id IN (SELECT "orderId" FROM "Invoice" WHERE id IN (${Prisma.join(ids)}) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId})) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR UPDATE`;
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id IN (${Prisma.join(ids)}) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR UPDATE`;
  }
  await lockCreditNotes(tx, tenantId, [args.creditNoteId]);
}
