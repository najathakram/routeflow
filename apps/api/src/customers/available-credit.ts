import type { PaymentStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { AdvanceUnavailableReason } from "@routeflow/types";
import { RETURN_BACKS_ANY_NOTE_WHERE } from "../credit-notes/return-backed-note";
import {
  LIVE_ADVANCE_USE_WHERE,
  REVERSED_SUFFIX,
  isFrozenByBouncedCheck,
} from "./advance-balance-write";
import { paidRefundsOfAdvances } from "../refunds/refund-reader";

/**
 * SA-1208 D7 (M1-05): the ONE answer to "how much credit does this customer have available".
 *
 * Credit is two kinds of money the customer holds with the seller: the unused remainder of open, non-expired,
 * non-VOID credit notes, and the balance of advance payments. Every statement surface (the buyer's own statement,
 * the monthly statement, the account statement behind the portal and the PDF) reads it here, so a $300 unused note
 * plus a $200 advance reads $500 everywhere. Before this, two of the three surfaces counted notes only.
 *
 * Credit is applied by staff and is NEVER netted against the open balance (SA-1197): callers show it on its own row.
 * The sites pin (available-credit.sites.spec.ts) fails when a statement file recomputes it.
 */

/** A remainder at or under this is dust, not credit (the epsilon the open-note predicate has always used). */
const OPEN_CREDIT_EPSILON = 0.001;

export interface CreditNoteLike {
  id?: string;
  status?: string | null;
  amount: unknown;
  amountUsed: unknown;
  expiresAt?: Date | string | null;
}

export interface AdvanceLike {
  balance: unknown;
  /** The InvoicePayment this advance was created from (a group's excess), a plain id with no relation. */
  sourcePaymentId?: string | null;
}

/**
 * B839 (read half): is this advance spendable credit? No source payment: yes (as always). A source payment: only
 * when it is PAID (confirmed). A DRAFT or PENDING group's excess, or a VOID one, is never shown as credit.
 * `sourceStatus` is the linked payment's status as `loadAdvanceSourceStatuses` reads it (its whole group's status when
 * grouped, W-1473 C1), undefined when the advance has no source or the row is gone.
 */
export function isAdvanceAvailable(
  advance: AdvanceLike,
  sourceStatus: string | null | undefined,
): boolean {
  if (!advance.sourcePaymentId) return true;
  return sourceStatus === "PAID";
}

/** What is left on a credit note: 0 for a VOID, expired or used-up note, else amount - amountUsed to the cent. */
export function creditNoteRemaining(note: CreditNoteLike, now: Date): number {
  if (note.status === "VOID") return 0;
  if (note.expiresAt && new Date(note.expiresAt) <= now) return 0;
  const remaining = roundMoney(Number(note.amount) - Number(note.amountUsed));
  return remaining > OPEN_CREDIT_EPSILON ? remaining : 0;
}

/** What is left on an advance payment: its balance to the cent, 0 when empty. */
export function advanceRemaining(advance: AdvanceLike): number {
  const remaining = roundMoney(Number(advance.balance));
  return remaining > OPEN_CREDIT_EPSILON ? remaining : 0;
}

/** One spendable credit row, newest first in `AvailableCredit.items`. `number` is a note's credit-note number. */
export interface CreditItem {
  kind: "NOTE" | "ADVANCE";
  id: string;
  date: Date;
  remaining: number;
  number?: string;
}

export interface AvailableCredit {
  /** Unused remainder of open credit notes. */
  notes: number;
  /**
   * W-1473 PR-A: `notes` split by origin, staff tile only (the buyer wire strips both). Return credit: notes a return
   * minted (a `Return.creditNoteId` points at them). Other adjustments: every other note. They always sum to `notes`.
   */
  noteReturnCredit: number;
  noteOtherAdjustments: number;
  /** Advance payment balances. */
  advances: number;
  /**
   * W-1473 C5 (R-948): `advances` split by origin, for the staff tile only (the buyer wire strips both).
   * Kept from overpayments: spendable advances WITH a `sourcePaymentId` (a payment's excess). Paid in advance: spendable
   * advances with none. They always sum to `advances`, so notes + both === `total`.
   */
  advancesFromOverpayment: number;
  advancesPrepaid: number;
  /**
   * W-1473 C5 (ruling B, panel veto + R-1314 amendment): "Frozen: check returned". NOT spendable: never in `total` or a
   * bucket. Staff only. Nothing stores it (the reversal sets balance to 0), so it is DERIVED per reversed advance that
   * `isFrozenByBouncedCheck` accepts (data only, never the note): amount minus the sum of its LIVE uses (ADVANCE rows
   * not VOID) and its PAID refunds (W-2034). A use the bounce skipped on a WRITTEN_OFF invoice (C3 A6) stays live and stays subtracted. Never the raw
   * amount, which over-states the freeze whenever a use was skipped. Each advance is floored at 0; the sum is rounded.
   */
  frozenByBouncedCheck: number;
  /** notes + advances, the figure every surface shows as "available credit". */
  total: number;
  /** The rows behind the sums (remaining > 0), newest first: the buyer's credit list reads these, never a re-read. */
  items: CreditItem[];
}

/** Sum the credit of rows already read for ONE customer. Pure; the caller owns the tenant and customer scope. */
export function sumAvailableCredit(input: {
  notes: ReadonlyArray<CreditNoteLike>;
  advances: ReadonlyArray<AdvanceLike & { id?: string; receivedAt?: Date }>;
  /** Linked source-payment statuses by id (B839); an advance with no source never needs one. */
  sourceStatuses?: ReadonlyMap<string, string>;
  /**
   * Reversed advances already accepted by `isFrozenByBouncedCheck`, each with `liveUsed`, the sum of its live uses.
   * Summed apart as amount - liveUsed, never into `total`.
   */
  frozen?: ReadonlyArray<{ amount: unknown; liveUsed: unknown }>;
  /** W-1473 PR-A: ids of the notes a return minted (`Return.creditNoteId`); a note not in it is an other adjustment. */
  returnNoteIds?: ReadonlySet<string>;
  now: Date;
}): AvailableCredit {
  const spendable = input.advances.filter((a) =>
    isAdvanceAvailable(
      a,
      a.sourcePaymentId ? input.sourceStatuses?.get(a.sourcePaymentId) : undefined,
    ),
  );
  const notes = roundMoney(
    input.notes.reduce((sum, n) => sum + creditNoteRemaining(n, input.now), 0),
  );
  const noteReturnCredit = roundMoney(
    input.notes.reduce(
      (sum, n) =>
        sum + (input.returnNoteIds?.has(String(n.id)) ? creditNoteRemaining(n, input.now) : 0),
      0,
    ),
  );
  // The other bucket is notes minus the return part in cents, so the two always add to `notes` exactly.
  const noteOtherAdjustments = roundMoney(notes - noteReturnCredit);
  const advances = roundMoney(spendable.reduce((sum, a) => sum + advanceRemaining(a), 0));
  const advancesFromOverpayment = roundMoney(
    spendable.reduce((sum, a) => sum + (a.sourcePaymentId ? advanceRemaining(a) : 0), 0),
  );
  const advancesPrepaid = roundMoney(
    spendable.reduce((sum, a) => sum + (a.sourcePaymentId ? 0 : advanceRemaining(a)), 0),
  );
  const frozenByBouncedCheck = roundMoney(
    (input.frozen ?? []).reduce(
      (sum, a) => sum + Math.max(0, roundMoney(Number(a.amount) - Number(a.liveUsed))),
      0,
    ),
  );
  const items: CreditItem[] = [
    ...input.notes.map((n: any) => ({
      kind: "NOTE" as const,
      id: String(n.id),
      date: new Date(n.createdAt),
      remaining: creditNoteRemaining(n, input.now),
      number: n.creditNoteNumber as string | undefined,
    })),
    ...spendable.map((a) => ({
      kind: "ADVANCE" as const,
      id: String(a.id),
      date: new Date(a.receivedAt as Date),
      remaining: advanceRemaining(a),
    })),
  ]
    .filter((i) => i.remaining > 0)
    .sort((x, y) => y.date.getTime() - x.date.getTime());
  return {
    notes,
    noteReturnCredit,
    noteOtherAdjustments,
    advances,
    advancesFromOverpayment,
    advancesPrepaid,
    frozenByBouncedCheck,
    total: roundMoney(notes + advances),
    items,
  };
}

/** The tenant-scoped client the loader needs: pass `prisma.forTenant()`, never a bare client. */
export interface AvailableCreditDb {
  creditNote: { findMany: (args: any) => Promise<any[]> };
  advancePayment: { findMany: (args: any) => Promise<any[]> };
  invoicePayment: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
  };
  /** W-1473 PR-A: which notes a live return backs (`RETURN_BACKS_ANY_NOTE_WHERE`). */
  return: { findMany: (args: any) => Promise<any[]> };
}

/** The batch loaders sum notes and advances only (no return split), so they need no `return` delegate. */
export type AvailableCreditBatchDb = Omit<AvailableCreditDb, "return">;

/**
 * W-1473 C1: which status speaks for a payment group that is not all PAID. VOID first (a bounced check becomes VOID and
 * never clears), then PENDING, then DRAFT (both can still clear). PAID only when every row is PAID.
 */
const GROUP_STATUS_RANK: Record<PaymentStatus, number> = { VOID: 0, PENDING: 1, DRAFT: 2, PAID: 3 };
const rankOf = (status: string) => GROUP_STATUS_RANK[status as PaymentStatus] ?? -1; // an unknown status is never PAID
/** W-1503 K2b: a leg voided as MISAPPLIED reads PAID here: its money arrived, on the wrong invoice. A bounce or a staff void stays VOID. */
const moneyStatus = (r: { status: string; voidReason?: string | null }): string =>
  r.status === "VOID" && r.voidReason === "MISAPPLIED" ? "PAID" : r.status;

/**
 * B839 + W-1473 C1: the status that decides whether each source payment's excess is credit, keyed by source payment id.
 *
 * A group's excess is sourced to the group's FIRST row only, but the money came from the whole group: a bounced check
 * on any other row of it means the excess was never received. So a grouped source row reads as its GROUP's status:
 * PAID only when every row of the group is PAID, otherwise the weakest row's status (VOID before PENDING before DRAFT).
 * An ungrouped source row reads as itself. Two tenant-scoped reads at most: the source rows (`id in`), then their
 * groups' rows (`paymentGroupId in`, only when a source is grouped). None when nothing is linked.
 */
export async function loadAdvanceSourceStatuses(
  db: Pick<AvailableCreditDb, "invoicePayment">,
  advances: ReadonlyArray<AdvanceLike>,
): Promise<Map<string, string>> {
  const ids = [...new Set(advances.map((a) => a.sourcePaymentId).filter(Boolean))] as string[];
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const rows: Array<{
    id: string;
    status: string;
    voidReason?: string | null;
    paymentGroupId?: string | null;
  }> = await db.invoicePayment.findMany({
    where: { id: { in: ids } },
    select: { id: true, status: true, voidReason: true, paymentGroupId: true },
  });
  for (const r of rows) out.set(r.id, moneyStatus(r));

  const groupIds = [...new Set(rows.map((r) => r.paymentGroupId).filter(Boolean))] as string[];
  if (groupIds.length === 0) return out;
  const members: Array<{
    status: string;
    voidReason?: string | null;
    paymentGroupId: string | null;
  }> = await db.invoicePayment.findMany({
    where: { paymentGroupId: { in: groupIds } },
    select: { status: true, voidReason: true, paymentGroupId: true },
  });
  const groupStatus = new Map<string, string>();
  for (const m of members) {
    if (!m.paymentGroupId) continue;
    const seen = groupStatus.get(m.paymentGroupId);
    const status = moneyStatus(m);
    if (seen === undefined || rankOf(status) < rankOf(seen))
      groupStatus.set(m.paymentGroupId, status);
  }
  for (const r of rows) {
    const g = r.paymentGroupId ? groupStatus.get(r.paymentGroupId) : undefined;
    if (g !== undefined && rankOf(g) < rankOf(moneyStatus(r))) out.set(r.id, g);
  }
  return out;
}

/** Can a source payment in this status still clear? A status this build does not know never promises it. */
const STILL_CLEARS: Record<PaymentStatus, boolean> = {
  DRAFT: true,
  PENDING: true,
  PAID: false,
  VOID: false,
};

/**
 * B1613: the ONE spendability read. Every site that asks "is this advance spendable credit" (the lists, the
 * statements, the apply and the debit) loads its sources here and asks `spendable(a)`; none pairs the status load with
 * `isAdvanceAvailable` by hand. `statusOf` is the source status for a reason line; `statuses` feeds `sumAvailableCredit`.
 * `reasonOf` (SA-C 7316766137, W-1896) says why an advance is not spendable: `pending` while its source can still clear
 * (DRAFT/PENDING), `void` otherwise (VOID, a bounce, a gone source); null when spendable.
 * The rule itself stays `isAdvanceAvailable`. It never looks at an amount: an overpay's excess stays credit.
 */
export async function loadAdvanceSpendability<T extends AdvanceLike>(
  db: Pick<AvailableCreditDb, "invoicePayment">,
  advances: ReadonlyArray<T>,
) {
  const statuses = await loadAdvanceSourceStatuses(db, advances);
  const statusOf = (a: AdvanceLike): string | undefined =>
    a.sourcePaymentId ? statuses.get(a.sourcePaymentId) : undefined;
  const spendable = (a: AdvanceLike) => isAdvanceAvailable(a, statusOf(a));
  const reasonOf = (a: AdvanceLike): AdvanceUnavailableReason | null => {
    if (spendable(a)) return null;
    return (STILL_CLEARS as Partial<Record<string, boolean>>)[statusOf(a) ?? ""] === true
      ? "pending"
      : "void";
  };
  return { statuses, statusOf, spendable, reasonOf };
}

/**
 * B1385: the ONE filter every "can this advance be offered or spent" site runs: the apply list, the apply write and
 * the Payments tile keep only the rows `isAdvanceAvailable` accepts, so a DRAFT or PENDING group's excess is never
 * offered, applied or summed. One tenant-scoped `id in` read for the source statuses (none when nothing is linked).
 */
export async function filterAvailableAdvances<T extends AdvanceLike>(
  db: Pick<AvailableCreditDb, "invoicePayment">,
  advances: ReadonlyArray<T>,
): Promise<T[]> {
  const { spendable } = await loadAdvanceSpendability(db, advances);
  return advances.filter(spendable);
}

/**
 * Read and sum one customer's available credit. Both reads are scoped to `customerId` and run on the caller's
 * tenant-scoped client, so another customer's credit, or another tenant's, never enters the sum.
 */
export async function loadAvailableCredit(
  db: AvailableCreditDb,
  customerId: string,
  now: Date = new Date(),
): Promise<AvailableCredit> {
  const [notes, advances, reversed, returnRows] = await Promise.all([
    db.creditNote.findMany({
      where: { customerId, status: { not: "VOID" } },
      select: {
        id: true,
        creditNoteNumber: true,
        createdAt: true,
        amount: true,
        amountUsed: true,
        status: true,
        expiresAt: true,
      },
    }),
    db.advancePayment.findMany({
      where: { customerId, balance: { gt: 0 } },
      select: { id: true, balance: true, receivedAt: true, sourcePaymentId: true },
    }),
    // W-1473 C5 (ruling B): the candidates for "Frozen: check returned" (reversed, with a source); the rule itself is
    // isFrozenByBouncedCheck below, which reads the source group's data and never the note.
    db.advancePayment.findMany({
      where: {
        customerId,
        reference: { endsWith: REVERSED_SUFFIX },
        // W-1649: or a check kept whole as credit (no source row), judged by isBounceableKeptWholeCheck below
        OR: [{ sourcePaymentId: { not: null } }, { sourcePaymentId: null, method: "CHECK" }],
      },
      select: {
        id: true,
        tenantId: true,
        amount: true,
        reference: true,
        sourcePaymentId: true,
        method: true,
        legacyDocumentId: true,
        balance: true,
      },
    }),
    // W-1473 PR-A: the notes a live return backs, read beside the others (the shared rule, never a copy).
    db.return.findMany({
      where: { customerId, ...RETURN_BACKS_ANY_NOTE_WHERE },
      select: { creditNoteId: true },
    }) as Promise<Array<{ creditNoteId: string | null }>>,
  ]);
  const candidates = reversed as Array<{
    id: string;
    tenantId: string | null;
    amount: unknown;
    reference: string | null;
    sourcePaymentId: string | null;
    method: string | null;
    legacyDocumentId: string | null;
  }>;
  const [sourceStatuses, frozenFlags] = await Promise.all([
    loadAdvanceSourceStatuses(db, advances),
    Promise.all(candidates.map((a) => isFrozenByBouncedCheck(db, a))),
  ]);
  const frozenRows = candidates.filter((_, i) => frozenFlags[i]);
  // R-1314: the frozen figure subtracts each advance's LIVE uses (the same predicate C3's bounce reconciles with).
  type LiveUse = { advancePaymentId: string; amount: unknown };
  const liveUses =
    frozenRows.length === 0
      ? []
      : ((await db.invoicePayment.findMany({
          where: {
            advancePaymentId: { in: frozenRows.map((a) => a.id) },
            ...LIVE_ADVANCE_USE_WHERE,
          },
          select: { advancePaymentId: true, amount: true },
        })) as LiveUse[]);
  const usedBy = new Map<string, number>();
  // W-2034: a paid refund took that part out, so it is not frozen. Every row here is one customer's, so one business's.
  const refunds = frozenRows[0]?.tenantId
    ? await paidRefundsOfAdvances(
        db,
        frozenRows[0].tenantId,
        frozenRows.map((a) => a.id),
      )
    : [];
  for (const u of [...liveUses, ...refunds])
    usedBy.set(u.advancePaymentId, (usedBy.get(u.advancePaymentId) ?? 0) + Number(u.amount));
  const frozen = frozenRows.map((a) => ({ amount: a.amount, liveUsed: usedBy.get(a.id) ?? 0 }));
  const returnNoteIds = new Set(returnRows.map((r) => r.creditNoteId).filter(Boolean) as string[]);
  return sumAvailableCredit({ notes, advances, sourceStatuses, frozen, returnNoteIds, now });
}

function groupByCustomer<T extends { customerId: string }>(
  rows: ReadonlyArray<T>,
): Map<string, T[]> {
  const by = new Map<string, T[]>();
  for (const r of rows) {
    const list = by.get(r.customerId);
    if (list) list.push(r);
    else by.set(r.customerId, [r]);
  }
  return by;
}

/**
 * The same figures for a PAGE of customers (the staff list, the CSV): three bounded tenant-scoped `in` reads (notes,
 * advances, advance sources), never a query per customer. Every id gets an entry, zeros when it holds no credit.
 */
export async function loadAvailableCreditByCustomer(
  db: AvailableCreditBatchDb,
  customerIds: ReadonlyArray<string>,
  now: Date = new Date(),
): Promise<Map<string, Pick<AvailableCredit, "notes" | "advances" | "total">>> {
  const out = new Map<string, Pick<AvailableCredit, "notes" | "advances" | "total">>();
  if (customerIds.length === 0) return out;
  const [notes, advances] = await Promise.all([
    db.creditNote.findMany({
      where: { customerId: { in: [...customerIds] }, status: { not: "VOID" } },
      select: { customerId: true, amount: true, amountUsed: true, status: true, expiresAt: true },
    }),
    db.advancePayment.findMany({
      where: { customerId: { in: [...customerIds] }, balance: { gt: 0 } },
      select: { customerId: true, balance: true, sourcePaymentId: true },
    }),
  ]);
  const { statuses: sourceStatuses } = await loadAdvanceSpendability(db, advances);
  // SA-1225 MED-2: group once, then one pass per customer (never a filter over all rows per customer).
  const notesBy = groupByCustomer(notes);
  const advancesBy = groupByCustomer(advances);
  for (const id of customerIds) {
    const {
      notes: n,
      advances: a,
      total,
    } = sumAvailableCredit({
      notes: notesBy.get(id) ?? [],
      advances: advancesBy.get(id) ?? [],
      sourceStatuses,
      now,
    });
    out.set(id, { notes: n, advances: a, total });
  }
  return out;
}

/**
 * W-1473 C7: every customer of the tenant who holds credit right now, with the same figures as
 * `loadAvailableCreditByCustomer` (it does the sum). Two bounded reads find who holds any open note or advance;
 * a customer whose credit sums to 0 (a used-up or expired note, a frozen or unconfirmed advance) is left out.
 */
export async function loadCreditHeldByCustomer(
  db: AvailableCreditBatchDb,
  now: Date = new Date(),
): Promise<Map<string, Pick<AvailableCredit, "notes" | "advances" | "total">>> {
  const [noteHolders, advanceHolders] = await Promise.all([
    db.creditNote.findMany({
      where: { status: { not: "VOID" } },
      distinct: ["customerId"],
      select: { customerId: true },
    }),
    db.advancePayment.findMany({
      where: { balance: { gt: 0 } },
      distinct: ["customerId"],
      select: { customerId: true },
    }),
  ]);
  const holders = [...noteHolders, ...advanceHolders] as Array<{ customerId: string }>;
  const ids = [...new Set(holders.map((r) => r.customerId))];
  const all = await loadAvailableCreditByCustomer(db, ids, now);
  for (const [id, credit] of all) if (credit.total <= 0) all.delete(id);
  return all;
}
