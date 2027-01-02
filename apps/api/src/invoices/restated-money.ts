import { InvoiceStatus, UserRole } from "@prisma/client";
import { OVERPAID_EPSILON, roundMoney } from "@routeflow/pricing";
import { resolveZone } from "../common/tenant-time-zone";
import { lockOrderCreditSettle } from "../credit-notes/credit-note-locks";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import {
  moveInvoiceExcessToCreditInTx,
  outsideRows,
  planExcessMoveInTx,
  type ExcessMoves,
  type MovedMoney,
} from "./excess-to-credit";
import { useOwnCreditInTx } from "./own-credit";
import { correctsPayment, paidCutChoices } from "./paid-cut-choice";
import { SYSTEM_RECORDER } from "./payment-row-writer";

/** The two writers this step borrows; `OrdersService` holds both. */
export interface RestatedMoneyDeps {
  creditNotes?: Pick<CreditNotesService, "settleOrderCreditsInTx">;
  commissionEngine?: Pick<CommissionEngineService, "syncInvoiceCommissionSafe">;
}

/** One rebuilt invoice row (`resyncOrderInvoicesForEdit`); an issued one carries the total it had. */
type RebuiltRow = { id: string; total: unknown; restatedFrom?: { total: number } };

/**
 * W-2591: the money of the invoices an order edit just restated, in the edit's own transaction and under its locks:
 *  1. credit applied to an invoice now paid past its total goes back to where it came from (the settle that used to run
 *     only after the commit; that run then finds nothing to do);
 *  2. the excess of the real payments becomes credit (the judge's collected moves);
 *  3. an invoice that went up takes back its own unspent credit;
 *  4. on every line save of the invoice door, a credit memo picked on the order then pays what it can of what is still due on
 *     the order's invoices, up or down, as the settle after the commit would. Not on the order page: its save may be changing that
 *     very choice, and the stored one is the old one.
 * What moved lands on the rebuilt row and in `excess.moved` (the dry run reads that), so a preview and a save agree.
 */
export async function settleRestatedMoneyInTx(
  tx: any,
  c: {
    deps: RestatedMoneyDeps;
    orderId: string;
    tenantId: string | null;
    /** The edit came through the invoice (`PATCH /invoices/:id`), so the memo choice on the order stands. */
    sale?: boolean;
    /** W-3353: the invoice a preview is of; what Save would offer is kept while all the excess is its own. */
    ask?: string;
    user: ({ role?: string | null } & ExcessMoves["user"]) | undefined;
    excess: ExcessMoves;
    rebuilt: RebuiltRow[];
  },
): Promise<void> {
  let zone: { timeZone: string | null } | undefined;
  const ctx = async () => {
    zone ??= { timeZone: (await resolveZone(tx, { tenantId: c.tenantId ?? "" })).zone };
    return { user: c.user ?? {}, tenantId: c.tenantId, timeZone: zone.timeZone };
  };
  const note = (invoiceId: string, status: string, moved: MovedMoney) => {
    c.excess.moved.set(invoiceId, { ...c.excess.moved.get(invoiceId), ...moved });
    const row = c.rebuilt.find((r) => r.id === invoiceId);
    if (row) Object.assign(row, { status, ...moved });
  };

  const { creditNotes } = c.deps;
  const settle = async (held: Awaited<ReturnType<typeof creditHeld>>) => {
    await creditNotes!.settleOrderCreditsInTx(tx, c.orderId, SYSTEM_RECORDER, c.tenantId);
    for (const [id, now] of await creditHeld(tx, c.rebuilt)) {
      const change = roundMoney(now.credit - (held.get(id)?.credit ?? 0));
      if (change < 0) note(id, now.status, { creditReturned: -change });
      else if (change > 0 && c.sale) {
        const memoUsed = roundMoney((c.excess.moved.get(id)?.memoUsed ?? 0) + change);
        note(id, now.status, { memoUsed });
      }
    }
  };
  if (creditNotes) {
    const held = await creditHeld(tx, c.rebuilt);
    if ([...held.values()].some((h) => h.credit > 0 && h.over)) await settle(held);
  }

  if (c.excess.pending.length && c.excess.pending.every((m) => m.invoiceId === c.ask))
    c.excess.choices = await paidCutChoices(tx, c.excess.pending, !!c.excess.answer?.mayCorrect);
  const noCredit = await correctsPayment(tx, c.excess); // W-3353
  for (const move of c.excess.pending.splice(0)) {
    const done = await moveInvoiceExcessToCreditInTx(tx, await ctx(), move, { noCredit });
    note(move.invoiceId, done.status, { creditCreated: done.credit });
    if (noCredit) await c.deps.commissionEngine?.syncInvoiceCommissionSafe(move.invoiceId, tx);
  }

  // The same people whose cut makes credit (`judgeTail`): signed-in staff, never a driver, a buyer or a job.
  if (!isOffice(c.user)) return;
  const raised = c.rebuilt.flatMap((row) => {
    const raise = row.restatedFrom ? roundMoney(Number(row.total) - row.restatedFrom.total) : 0;
    return raise >= 0.01 ? [{ row, raise }] : [];
  });
  const memoPicked =
    !!c.sale &&
    !!creditNotes &&
    (await tx.orderCreditNote.count({ where: { orderId: c.orderId } })) > 0;
  // ROW_LOCK_ORDER: a memo's row comes before an advance's, so the settle's own locks are taken before own credit is drawn
  if (memoPicked) await lockOrderCreditSettle(tx, c.tenantId, c.orderId);
  for (const { row, raise } of raised) {
    const done = await useOwnCreditInTx(tx, await ctx(), row.id, raise);
    if (!done) continue;
    note(row.id, done.status, { creditUsed: done.used });
    await c.deps.commissionEngine?.syncInvoiceCommissionSafe(row.id, tx);
  }
  if (memoPicked) await settle(await creditHeld(tx, c.rebuilt));
}

const isOffice = (user: { role?: string | null; sub?: string | null } | undefined): boolean =>
  !!user?.sub && (user.role === UserRole.TENANT_ADMIN || user.role === UserRole.OPERATOR);

/**
 * W-2783: an office save that leaves the order's invoices as they are. One that went out can hold more than its total since
 * an earlier save lowered it (a check that had not cleared then): what can move by now becomes credit, the rest waits.
 */
export async function settleLeftOverInTx(
  tx: any,
  live: ReadonlyArray<{ id: string; status: string; total: unknown }>,
  c: Omit<Parameters<typeof settleRestatedMoneyInTx>[1], "rebuilt" | "sale">,
): Promise<void> {
  const { pending, answer } = c.excess;
  if (!isOffice(c.user) || pending.length > 0) return; // a move left over from the judge refuses the save
  if (answer?.answer === "PAYMENT") return; // W-3353: never credit for a payment they say was typed wrong
  if (answer) delete answer.credit; // this credit was never asked about, so there is no amount to compare
  const rebuilt = live.filter((i) => i.status !== InvoiceStatus.DRAFT);
  for (const { id: invoiceId, total } of rebuilt) {
    const rows = await outsideRows(tx, invoiceId);
    const paid = roundMoney(rows.reduce((n, r) => n + Number(r.amount), 0));
    const projectedTotal = roundMoney(Number(total));
    if (paid <= projectedTotal + OVERPAID_EPSILON) continue;
    const plan = await planExcessMoveInTx(tx, { invoiceId, paid, projectedTotal });
    if (!plan || "heldBy" in plan) continue;
    const excess = roundMoney(paid - projectedTotal);
    pending.push({ invoiceId, rowId: plan.rowId, excess, body: {} });
  }
  if (pending.length) await settleRestatedMoneyInTx(tx, { ...c, rebuilt });
}

/** Per invoice: the credit applied to it, and whether everything on it is past its total (the settle's own basis). */
async function creditHeld(tx: any, rebuilt: RebuiltRow[]) {
  const invoices: Array<{
    id: string;
    status: string;
    total: unknown;
    payments: Array<{ method: string; status: string; amount: unknown }>;
  }> = await tx.invoice.findMany({
    where: { id: { in: rebuilt.map((r) => r.id) } },
    select: {
      id: true,
      status: true,
      total: true,
      payments: { select: { method: true, status: true, amount: true } },
    },
  });
  return new Map(
    invoices.map((inv) => {
      // scan-ok: draft-payment-not-void - the settle's own basis (`remainingCapacity`): an unconfirmed row counts too.
      const live = inv.payments.filter((p) => p.status !== "VOID");
      const sum = (rows: typeof live) => roundMoney(rows.reduce((t, p) => t + Number(p.amount), 0));
      return [
        inv.id,
        {
          status: inv.status,
          credit: sum(live.filter((p) => p.method === "ADVANCE" || p.method === "CREDIT_NOTE")),
          over: sum(live) > roundMoney(Number(inv.total)) + 0.001,
        },
      ];
    }),
  );
}
