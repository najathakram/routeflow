import { UserRole } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { resolveZone } from "../common/tenant-time-zone";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import {
  moveInvoiceExcessToCreditInTx,
  type ExcessMoves,
  type MovedMoney,
} from "./excess-to-credit";
import { useOwnCreditInTx } from "./own-credit";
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
 *  3. an invoice that went up takes back its own unspent credit.
 * What moved lands on the rebuilt row and in `excess.moved` (the dry run reads that), so a preview and a save agree.
 */
export async function settleRestatedMoneyInTx(
  tx: any,
  c: {
    deps: RestatedMoneyDeps;
    orderId: string;
    tenantId: string | null;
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
  if (creditNotes) {
    const held = await creditHeld(tx, c.rebuilt);
    if ([...held.values()].some((h) => h.credit > 0 && h.over)) {
      await creditNotes.settleOrderCreditsInTx(tx, c.orderId, SYSTEM_RECORDER, c.tenantId);
      for (const [id, now] of await creditHeld(tx, c.rebuilt)) {
        const creditReturned = roundMoney((held.get(id)?.credit ?? 0) - now.credit);
        if (creditReturned > 0) note(id, now.status, { creditReturned });
      }
    }
  }

  for (const move of c.excess.pending.splice(0)) {
    const done = await moveInvoiceExcessToCreditInTx(tx, await ctx(), move);
    note(move.invoiceId, done.status, { creditCreated: done.credit });
  }

  // The same people whose cut makes credit (`judgeTail`): signed-in staff, never a driver, a buyer or a job.
  const staff = c.user?.role === UserRole.TENANT_ADMIN || c.user?.role === UserRole.OPERATOR;
  if (!staff || !c.user?.sub) return;
  for (const row of c.rebuilt) {
    if (!row.restatedFrom) continue;
    const raise = roundMoney(Number(row.total) - row.restatedFrom.total);
    if (!(raise >= 0.01)) continue;
    const done = await useOwnCreditInTx(tx, await ctx(), row.id, raise);
    if (!done) continue;
    note(row.id, done.status, { creditUsed: done.used });
    await c.deps.commissionEngine?.syncInvoiceCommissionSafe(row.id, tx);
  }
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
