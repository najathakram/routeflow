import { collectedDayOf } from "../common/calendar-date";

const LONG_NUMBER = /^\d(\.\d+)?e\+?\d+$/i;
/** A check or reference number without "check", punctuation and leading zeros. */
export const paymentRefKey = (ref?: string | null): string => {
  const raw = (ref ?? "").trim();
  if (LONG_NUMBER.test(raw)) return raw.toLowerCase();
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/^(cheque|check|chk|ck)(number|no)?(?=\d|$)/, "")
    .replace(/^0+(?=.)/, "");
};

export type PlanPayment = {
  amount: unknown;
  method: string;
  reference: string | null;
  notes?: string | null;
  createdAt: Date;
  paidAt?: Date | null;
  checkDate?: Date | null;
  recordedVia?: string | null;
};
export type PlanRow = {
  amount: number;
  method: string;
  createdAt: Date;
  ref: string | null;
  /** The source's own payment ID, "" when the file has none. */
  id: string;
  /** It names another customer than the invoice's. */
  other: boolean;
  /** An earlier press finished this row: it holds its payment and writes nothing. */
  settled: boolean;
  /** The answers of this file: undefined = never asked, "" = asked and still open. */
  payment?: string;
  payer?: string;
};
export type RowPlan<P> =
  /** Already here. `null`: the person said "same", and no other payment here matches it. */
  | { is: "same"; here: P | null }
  /** The file has this source ID in an earlier row. */
  | { is: "twice"; row: number }
  | { is: "ask"; here: P[] }
  | { is: "new" };

// How a row and a payment fit. OVER: two imported payments with two numbers are two payments, unless the invoice is then overpaid.
const [NO, OVER, ASK, LOOSE, NEAR, EXACT, ID] = [0, 1, 2, 3, 4, 5, 6];
const CREDITS = ["CREDIT_NOTE", "ADVANCE"];
/** The import reads "Credit Card" and "Bank Transfer" as OTHER: a file's "Other" may be one of these. */
const READ_AS_OTHER = ["CREDIT_CARD", "ACH"];

const byHand = (p: PlanPayment) => !!p.recordedVia && p.recordedVia !== "IMPORT";
// an import keeps the file's number in the note: `reference` may hold the source's own payment ID
const refsOf = (p: PlanPayment) =>
  (byHand(p) ? [p.reference] : p.recordedVia ? [p.notes] : [p.reference, p.notes])
    .map(paymentRefKey)
    .filter(Boolean);
/** The payment's own day: an import has the file's day in `createdAt`, a payment by hand in `paidAt`. */
export const paymentDay = (p: PlanPayment, zone: string | null): string =>
  collectedDayOf((byHand(p) && p.paidAt) || p.createdAt, zone);

type Day = (d?: Date | null) => number;
function fit(
  r: PlanRow,
  p: PlanPayment,
  ref: string,
  refs: string[],
  rowDay: number,
  day: Day,
): number {
  if (r.id && p.reference === r.id) return ID;
  if (Math.abs(Number(p.amount) - r.amount) >= 0.005 || CREDITS.includes(p.method)) return NO;
  const named = !!ref && refs.includes(ref);
  const differ = !!ref && !!refs.length && !named;
  const imported = p.recordedVia === "IMPORT";
  // two IDs of the source are two payments; one of no known origin counts as imported, unless the numbers are equal
  const hasId = !byHand(p) && p.reference !== (p.notes ?? null) && (imported || !named);
  if (r.id && hasId) return NO;
  const on = (...days: (Date | null | undefined)[]) =>
    Math.min(...days.map((d) => Math.abs(day(d) - rowDay)));
  const off = byHand(p) ? on(p.paidAt ?? p.createdAt, p.checkDate) : on(p.createdAt);
  const sameMethod = p.method === r.method;
  if (sameMethod && off <= 1) {
    if (named) return off ? NEAR : EXACT;
    if (differ) return imported && ![ref, ...refs].some((x) => LONG_NUMBER.test(x)) ? OVER : ASK;
    if (r.id || off) return ASK;
    if (!ref && !refs.length) return EXACT;
    return on(p.createdAt) <= 1 ? LOOSE : ASK; // typed on another day, and no number to tell: a person knows
  }
  if (imported || differ) return NO;
  // one thing doesn't fit: the day (another day of the payment does, or the numbers are equal), or the method
  if (sameMethod) return on(p.createdAt, p.paidAt) <= 1 || (named && /\d/.test(ref)) ? ASK : NO;
  return r.method === "OTHER" && off <= 1 && (named || READ_AS_OTHER.includes(p.method)) ? ASK : NO;
}

/**
 * W-3478 rule 6: what every row of ONE invoice is, decided together. `here`: the invoice's payments without void ones and
 * the import's stand-in; `owed`: what it still owes. A payment stands for one row. Which rows are asked never depends on
 * another row's answer, so an open question stays open; "same" never writes, and a written row finds its own copy again.
 */
export function planPayments<P extends PlanPayment>(
  owed: number,
  here: readonly P[],
  rows: readonly PlanRow[],
  zone: string | null,
): RowPlan<P>[] {
  const plan: (RowPlan<P> | undefined)[] = rows.map((r, i) => {
    const first = r.id ? rows.findIndex((o) => o.id === r.id) : i;
    return first < i ? { is: "twice", row: first } : undefined;
  });
  const days = new Map<number, number>();
  /** The day's number in the business's zone; no date is no day. */
  const day: Day = (d) => {
    if (!d) return Infinity;
    const at = d.getTime();
    if (!days.has(at)) days.set(at, Date.parse(collectedDayOf(d, zone)) / 86_400_000);
    return days.get(at)!;
  };
  const refs = here.map(refsOf);
  const ref = rows.map((r) => paymentRefKey(r.ref));
  const fits = rows.map((r, i) =>
    here.map((p, j) => (plan[i] ? NO : fit(r, p, ref[i], refs[j], day(r.createdAt), day))),
  );
  const names = (i: number, j: number) => refs[j].includes(ref[i]);

  // who has a payment of his own here already: finished rows, then recorded ones, then open ones, "same" last
  const rank = (r: PlanRow) => {
    const said = [r.payer, r.payment].filter((a) => a !== undefined);
    if (said.includes("skip")) return 4;
    if (said.includes("same")) return 3;
    if (r.settled) return 0;
    if (said.includes("")) return 2;
    return said.length ? 1 : r.other ? 2 : 0;
  };
  const turn = [...rows.keys()].sort((a, b) => rank(rows[a]) - rank(rows[b]) || a - b);
  const holder = here.map(() => -1);
  /** Gives row i a payment that fits at least `least`; rows that hold one may move to another (Kuhn's matching). */
  const pair = (i: number, least: number, tried = new Set<number>()): boolean => {
    let j = fits[i].findIndex((f, k) => f >= least && holder[k] < 0);
    if (j < 0)
      j = fits[i].findIndex(
        (f, k) => f >= least && !tried.has(k) && !!tried.add(k) && pair(holder[k], least, tried),
      );
    if (j >= 0) holder[j] = i;
    return j >= 0;
  };
  const settle = (least: number, who: (i: number) => boolean) => {
    for (const i of turn) if (!plan[i] && !holder.includes(i) && who(i)) pair(i, least);
    holder.forEach((i, j) => i >= 0 && (plan[i] = { is: "same", here: here[j] }));
  };

  // 1. beyond question: the source's ID, then the same number (or none on both sides), its own day first
  for (const least of [ID, EXACT, NEAR]) settle(least, (i) => rank(rows[i]) < 4);
  // what is left: no payment that is taken, and none that another row names
  const left = [...rows.keys()].filter((i) => !plan[i]);
  const taken = holder.map((i) => i >= 0);
  const named = here.map((_, j) => rows.some((_r, i) => fits[i][j] && names(i, j)));
  for (const i of left)
    fits[i] = fits[i].map((f, j) => (taken[j] || (named[j] && !names(i, j)) ? NO : f));

  // 2. two numbers of two imports: only asked about when all rows together would overpay the invoice
  let sum = 0;
  for (const i of left) if (!pair(i, LOOSE)) sum += rows[i].amount;
  holder.forEach((_, j) => taken[j] || (holder[j] = -1)); // that was only to count
  if (sum <= owed + 0.005)
    for (const i of left) fits[i] = fits[i].map((f) => (f === OVER ? NO : f));

  // 3. a number on one side only is the same payment, unless another row may be it: then both are asked
  const choices = new Map(left.map((i) => [i, here.filter((_, j) => fits[i][j])]));
  const unsure = (i: number) => fits[i].some((f) => f === OVER || f === ASK);
  for (let more = true; more;) {
    more = false;
    here.forEach((_, j) => {
      const who = left.filter((i) => fits[i][j]);
      if (who.length < 2 || !who.some(unsure)) return;
      for (const i of who) if (fits[i][j] === LOOSE) [fits[i][j], more] = [ASK, true];
    });
  }
  settle(LOOSE, (i) => rows[i].payment === undefined && rank(rows[i]) < 4);

  // 4. the answers
  settle(OVER, (i) => rows[i].payment === "same");
  return rows.map((r, i): RowPlan<P> => {
    if (plan[i]) return plan[i];
    if (r.payment === "same") return { is: "same", here: null };
    // equal rows share a payment: the first is the same and the others are new; a row that was asked stays asked
    const open = r.payment === "" || unsure(i);
    return r.payment !== "another" && open && choices.get(i)!.length
      ? { is: "ask", here: choices.get(i)! }
      : { is: "new" };
  });
}
