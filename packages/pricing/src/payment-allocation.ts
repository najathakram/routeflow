import { isWholeCents, roundMoney } from "./pricing";

/**
 * W-1503 A1: the one payment planner. Every screen and service that spreads a payment over open invoices (or
 * bills) uses this order and this arithmetic, so the same payment lands the same way everywhere.
 *
 * Order: `issuedAt` (or `createdAt` when a target has none, e.g. a bill with no bill date), then `createdAt`
 * (epoch milliseconds), then `number`, then `id` (UTF-16 code unit, never `localeCompare`, so the order does
 * not depend on the device's language). Field names are neutral so bills use the same planner; each document
 * maps its own columns through ONE adapter here (`invoiceAllocationTarget`, `billAllocationTarget`, SA-1320 §1).
 *
 * Plan: pins first, each at its `roundMoney` value; then, when `fillRest` is on, the greedy waterfall over the
 * remaining targets in order with the remaining total. Every figure passes through `roundMoney`; targets whose
 * balance is 0 or less get no row; at most `MAX_ALLOCATION_ROWS` targets are planned. The excess (total not
 * placed) is returned unlabelled: the server decides whether it becomes an advance.
 *
 * A plan a person can ask for but that cannot be made (a pin over its balance, two pins on one invoice, ...) is
 * RETURNED as `{ ok: false, code, pinId? }`, so a preview or an offline planner shows it on the pin's row with
 * no try/catch (SA-1320 §2). Only a programmer error throws, as a `RangeError`: a non-finite or negative total,
 * a non-finite balance or pin, or a date that is present but does not parse.
 */
export const MAX_ALLOCATION_ROWS = 200;
export const ALLOCATION_ORDER = ["issuedAt", "createdAt", "number", "id"] as const;

type When = string | Date;

/** Stored figures only. There is no `items` field, so a boxed line can never be re-derived here. */
export interface AllocationTarget {
  id: string;
  /** invoiceNumber (bills: billNumber) */
  number: string;
  /** issueDate (bills: billDate, which may be absent). Absent sorts by `createdAt`, never first. */
  issuedAt: When | null | undefined;
  createdAt: When;
  /** The stored balance (classifyInvoiceBalance's figure; bills: totalOwed - totalPaid), never qty x price. */
  balance: number;
}

/** An invoice as the planner reads it. `Invoice.issueDate` is NOT NULL. */
export function invoiceAllocationTarget(inv: {
  id: string;
  invoiceNumber: string;
  issueDate: When;
  createdAt: When;
  /** The stored, classified balance (SA-1315's basis). */
  balanceDue: number;
}): AllocationTarget {
  return {
    id: inv.id,
    number: inv.invoiceNumber,
    issuedAt: inv.issueDate,
    createdAt: inv.createdAt,
    balance: inv.balanceDue,
  };
}

/** A supplier bill as the planner reads it. A null `billDate` passes through; the planner falls back, once. */
export function billAllocationTarget(bill: {
  id: string;
  billNumber: string;
  billDate: When | null | undefined;
  createdAt: When;
  /** The stored totalOwed - totalPaid. */
  balance: number;
}): AllocationTarget {
  return {
    id: bill.id,
    number: bill.billNumber,
    issuedAt: bill.billDate ?? null,
    createdAt: bill.createdAt,
    balance: bill.balance,
  };
}

export type AllocationRefusalCode =
  | "PIN_UNKNOWN_TARGET"
  | "PIN_NEGATIVE"
  | "PIN_OVER_BALANCE"
  | "PINS_OVER_TOTAL"
  | "PIN_DUPLICATE"
  | "TARGET_DUPLICATE"
  | "TARGET_CAP";

export interface AllocationPlanOk {
  ok: true;
  rows: { id: string; amount: number }[];
  allocated: number;
  excess: number;
  /** True when more than MAX_ALLOCATION_ROWS targets came in; only the first ones (in order) were planned. */
  truncated: boolean;
}

export interface AllocationRefusal {
  ok: false;
  code: AllocationRefusalCode;
  /** The pin the refusal belongs to; absent for TARGET_DUPLICATE. */
  pinId?: string;
}

export type AllocationPlan = AllocationPlanOk | AllocationRefusal;

/** Epoch ms of a date that must parse; a present date that does not is a programmer error. */
const ms = (d: When, what: string): number => {
  const n = (d instanceof Date ? d : new Date(d)).getTime();
  if (!Number.isFinite(n))
    throw new RangeError(`planAllocation: ${what} "${String(d)}" is not a date`);
  return n;
};
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The sort key: the issue date, or createdAt when the target has none (the one fallback, R-478 item 2). */
const keyOf = (t: AllocationTarget): { issued: number; created: number } => {
  const created = ms(t.createdAt, `createdAt of ${t.id}`);
  return {
    issued: t.issuedAt == null ? created : ms(t.issuedAt, `issuedAt of ${t.id}`),
    created,
  };
};

/** The one allocation order: issuedAt (else createdAt), createdAt, number, id. */
export function compareForAllocation(a: AllocationTarget, b: AllocationTarget): number {
  const ka = keyOf(a);
  const kb = keyOf(b);
  return (
    ka.issued - kb.issued ||
    ka.created - kb.created ||
    byCodeUnit(a.number, b.number) ||
    byCodeUnit(a.id, b.id)
  );
}

/** A sorted copy; the input is never mutated. */
export function sortForAllocation<T extends AllocationTarget>(rows: readonly T[]): T[] {
  return [...rows].sort(compareForAllocation);
}

const finite = (n: number, what: string): void => {
  if (!Number.isFinite(n))
    throw new RangeError(`planAllocation: ${what} ${n} is not a finite number`);
};

export function planAllocation(input: {
  total: number;
  targets: readonly AllocationTarget[];
  pinned?: ReadonlyArray<{ id: string; amount: number }>;
  fillRest: boolean;
  /**
   * W-2139: a server "first invoice". After the pins, that target gets min(its balance, what is left) before the
   * waterfall, and is placed ahead of the row cap. Ignored when it is pinned, is not a target, or would get 0; it
   * is never a pin, so it never refuses and its row is not hand-set.
   */
  firstId?: string;
}): AllocationPlan {
  // Programmer errors first: these throw, whatever else is wrong with the plan.
  finite(input.total, "total");
  if (input.total < 0) throw new RangeError(`planAllocation: total ${input.total} is negative`);
  for (const t of input.targets) {
    finite(t.balance, `balance of ${t.id}`);
    keyOf(t);
  }
  const pins = input.pinned ?? [];
  for (const p of pins) finite(p.amount, `pin on ${p.id}`);

  // R-478 HIGH: a repeated target or pin would place money on one invoice twice.
  const targetIds = new Set<string>();
  for (const t of input.targets) {
    if (targetIds.has(t.id)) return { ok: false, code: "TARGET_DUPLICATE" };
    targetIds.add(t.id);
  }
  const pinIds = new Set<string>();
  for (const p of pins) {
    if (pinIds.has(p.id)) return { ok: false, code: "PIN_DUPLICATE", pinId: p.id };
    pinIds.add(p.id);
  }

  const total = roundMoney(input.total);
  const sorted = sortForAllocation(input.targets);
  const truncated = sorted.length > MAX_ALLOCATION_ROWS;
  const planned = sorted.slice(0, MAX_ALLOCATION_ROWS);
  const byId = new Map(planned.map((t) => [t.id, t]));

  const rows: { id: string; amount: number }[] = [];
  let pinSum = 0;
  for (const pin of pins) {
    const target = byId.get(pin.id);
    if (!target) {
      // A real target past the cap is not an unknown one.
      const code = targetIds.has(pin.id) ? "TARGET_CAP" : "PIN_UNKNOWN_TARGET";
      return { ok: false, code, pinId: pin.id };
    }
    const amount = roundMoney(pin.amount);
    if (amount < 0) return { ok: false, code: "PIN_NEGATIVE", pinId: pin.id };
    // A zero pin keeps its target out of the waterfall and places nothing, whatever the balance.
    if (amount > 0 && amount > roundMoney(target.balance)) {
      return { ok: false, code: "PIN_OVER_BALANCE", pinId: pin.id };
    }
    pinSum = roundMoney(pinSum + amount);
    if (pinSum > total) return { ok: false, code: "PINS_OVER_TOTAL", pinId: pin.id };
    if (amount > 0) rows.push({ id: pin.id, amount });
  }

  let remaining = roundMoney(total - pinSum);
  let firstPlaced: string | null = null;
  const first =
    input.firstId && !pinIds.has(input.firstId)
      ? sorted.find((t) => t.id === input.firstId)
      : undefined;
  if (first) {
    const amount = roundMoney(Math.min(roundMoney(first.balance), remaining));
    if (amount > 0) {
      rows.unshift({ id: first.id, amount });
      firstPlaced = first.id;
      remaining = roundMoney(remaining - amount);
    }
  }

  if (input.fillRest) {
    // A first invoice from past the cap takes the last slot, so the plan never has more than the cap's rows.
    const room =
      firstPlaced && !byId.has(firstPlaced) ? MAX_ALLOCATION_ROWS - 1 : MAX_ALLOCATION_ROWS;
    for (const t of planned.slice(0, room)) {
      if (remaining <= 0) break;
      if (pinIds.has(t.id) || t.id === firstPlaced) continue;
      const due = roundMoney(Math.max(0, t.balance));
      if (due <= 0) continue;
      const apply = roundMoney(Math.min(remaining, due));
      if (apply <= 0) continue;
      rows.push({ id: t.id, amount: apply });
      remaining = roundMoney(remaining - apply);
    }
  }

  const allocated = roundMoney(rows.reduce((s, r) => s + r.amount, 0));
  for (const r of rows) {
    if (!isWholeCents(r.amount))
      throw new RangeError(`planAllocation: ${r.amount} is not whole cents`);
  }
  return {
    ok: true,
    rows,
    allocated,
    excess: roundMoney(Math.max(0, total - allocated)),
    truncated,
  };
}

/**
 * When a payment stopped counting: voidedAt, else bouncedAt, else null. Never createdAt or updatedAt. A present
 * date that does not parse is a programmer error and throws a RangeError (R-599): an Invalid Date would compare
 * as no date at all.
 */
export function voidDateOf(p: {
  voidedAt?: string | Date | null;
  bouncedAt?: string | Date | null;
}): Date | null {
  const d = p.voidedAt ?? p.bouncedAt ?? null;
  if (d == null) return null;
  const date = d instanceof Date ? d : new Date(d);
  if (!Number.isFinite(date.getTime()))
    throw new RangeError(`voidDateOf: "${String(d)}" is not a date`);
  return date;
}

/**
 * W-1491 P3 (D9): one customer's advances spread over their open invoices. A thin composer with no order or split
 * rule of its own: `planAllocation` runs once per source, in the order given, each target's balance being the cents
 * left after the earlier sources. `seenBalance` is the target's balance when that source's row is applied.
 */
export interface SourcePlanRow {
  id: string;
  amount: number;
  seenBalance: number;
}
export function planAllocationForSources(
  sources: ReadonlyArray<{ id: string; amount: number }>,
  targets: readonly AllocationTarget[],
): { ok: true; sources: { id: string; rows: SourcePlanRow[] }[] } | AllocationRefusal {
  let left = targets.map((t) => ({ ...t }));
  const out: { id: string; rows: SourcePlanRow[] }[] = [];
  for (const s of sources) {
    const plan = planAllocation({ total: s.amount, targets: left, fillRest: true });
    if (!plan.ok) return plan;
    const seen = new Map(left.map((t) => [t.id, t.balance]));
    out.push({
      id: s.id,
      rows: plan.rows.map((r) => ({ id: r.id, amount: r.amount, seenBalance: seen.get(r.id)! })),
    });
    left = left.map((t) => {
      const placed = plan.rows.find((r) => r.id === t.id)?.amount ?? 0;
      return { ...t, balance: roundMoney(t.balance - placed) };
    });
  }
  return { ok: true, sources: out };
}
