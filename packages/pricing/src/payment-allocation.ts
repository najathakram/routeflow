import { isWholeCents, roundMoney } from "./pricing";

/**
 * W-1503 A1: the one payment planner. Every screen and service that spreads a payment over open invoices (or
 * bills) uses this order and this arithmetic, so the same payment lands the same way everywhere.
 *
 * Order: `issuedAt`, then `createdAt` (epoch milliseconds), then `number`, then `id` (UTF-16 code unit, never
 * `localeCompare`, so the order does not depend on the device's language). Field names are neutral so bills
 * (`billDate`, `billNumber`) use the same planner; each caller maps its own columns.
 *
 * Plan: pins first, each at its `roundMoney` value; then, when `fillRest` is on, the greedy waterfall over the
 * remaining targets in order with the remaining total. Every figure passes through `roundMoney`; targets whose
 * balance is 0 or less get no row; at most `MAX_ALLOCATION_ROWS` targets are planned. The excess (total not
 * placed) is returned unlabelled: the server decides whether it becomes an advance.
 */
export const MAX_ALLOCATION_ROWS = 200;
export const ALLOCATION_ORDER = ["issuedAt", "createdAt", "number", "id"] as const;

/** Stored figures only. There is no `items` field, so a boxed line can never be re-derived here. */
export interface AllocationTarget {
  id: string;
  /** invoiceNumber (bills: billNumber) */
  number: string;
  /** issueDate (bills: billDate) */
  issuedAt: string | Date;
  createdAt: string | Date;
  /** The stored balance (classifyInvoiceBalance's figure), never qty × price. */
  balance: number;
}

export type AllocationPlanErrorCode =
  "PIN_UNKNOWN_TARGET" | "PIN_OVER_BALANCE" | "PIN_NEGATIVE" | "PINS_OVER_TOTAL";

export class AllocationPlanError extends Error {
  readonly code: AllocationPlanErrorCode;
  constructor(code: AllocationPlanErrorCode, message: string) {
    super(message);
    this.name = "AllocationPlanError";
    this.code = code;
  }
}

const ms = (d: string | Date): number => {
  const n = (d instanceof Date ? d : new Date(d)).getTime();
  return Number.isFinite(n) ? n : 0;
};
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The one allocation order: issuedAt, createdAt, number, id. */
export function compareForAllocation(a: AllocationTarget, b: AllocationTarget): number {
  return (
    ms(a.issuedAt) - ms(b.issuedAt) ||
    ms(a.createdAt) - ms(b.createdAt) ||
    byCodeUnit(a.number, b.number) ||
    byCodeUnit(a.id, b.id)
  );
}

/** A sorted copy; the input is never mutated. */
export function sortForAllocation<T extends AllocationTarget>(rows: readonly T[]): T[] {
  return [...rows].sort(compareForAllocation);
}

export interface AllocationPlan {
  rows: { id: string; amount: number }[];
  allocated: number;
  excess: number;
  /** True when more than MAX_ALLOCATION_ROWS targets came in; only the first ones (in order) were planned. */
  truncated: boolean;
}

export function planAllocation(input: {
  total: number;
  targets: readonly AllocationTarget[];
  pinned?: ReadonlyArray<{ id: string; amount: number }>;
  fillRest: boolean;
}): AllocationPlan {
  const total = roundMoney(Math.max(0, input.total));
  const sorted = sortForAllocation(input.targets);
  const truncated = sorted.length > MAX_ALLOCATION_ROWS;
  const planned = sorted.slice(0, MAX_ALLOCATION_ROWS);
  const byId = new Map(planned.map((t) => [t.id, t]));

  const rows: { id: string; amount: number }[] = [];
  const pinnedIds = new Set<string>();
  let pinSum = 0;
  for (const pin of input.pinned ?? []) {
    const target = byId.get(pin.id);
    if (!target) {
      throw new AllocationPlanError("PIN_UNKNOWN_TARGET", `pin on unknown target ${pin.id}`);
    }
    const amount = roundMoney(pin.amount);
    if (amount < 0) throw new AllocationPlanError("PIN_NEGATIVE", `negative pin on ${pin.id}`);
    if (amount > roundMoney(target.balance)) {
      throw new AllocationPlanError(
        "PIN_OVER_BALANCE",
        `pin ${amount} on ${pin.id} is above its balance ${roundMoney(target.balance)}`,
      );
    }
    pinSum = roundMoney(pinSum + amount);
    if (pinSum > total) {
      throw new AllocationPlanError(
        "PINS_OVER_TOTAL",
        `pins sum ${pinSum} above the total ${total}`,
      );
    }
    pinnedIds.add(pin.id);
    if (amount > 0) rows.push({ id: pin.id, amount });
  }

  if (input.fillRest) {
    let remaining = roundMoney(total - pinSum);
    for (const t of planned) {
      if (remaining <= 0) break;
      if (pinnedIds.has(t.id)) continue;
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
  return { rows, allocated, excess: roundMoney(Math.max(0, total - allocated)), truncated };
}

/** When a payment stopped counting: voidedAt, else bouncedAt, else null. Never createdAt or updatedAt. */
export function voidDateOf(p: {
  voidedAt?: string | Date | null;
  bouncedAt?: string | Date | null;
}): Date | null {
  const d = p.voidedAt ?? p.bouncedAt ?? null;
  return d == null ? null : d instanceof Date ? d : new Date(d);
}
