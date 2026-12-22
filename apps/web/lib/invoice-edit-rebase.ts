import { roundMoney, splitConfirmed, type ConfirmablePaymentRow } from "@routeflow/pricing";

/**
 * W-2583: a save was refused or lost and the page read the invoice again. Decides what that read means for the typing.
 * Takes hydrated form lines, so a unit line's `qty` counts its unit.
 */
interface Line {
  id?: string;
  orderItemId?: string | null;
  productId?: string | null;
  description?: string;
  qty: number;
  unitPrice: number;
  notes?: string;
}
interface State<L> {
  header: Record<string, string>;
  lines: L[];
}
export interface RebaseServer<L> extends State<L> {
  updatedAt: string;
  payments: ReadonlyArray<ConfirmablePaymentRow>;
}

const figures = (l: Line) =>
  JSON.stringify([l.productId, l.qty, roundMoney(l.unitPrice), l.notes ?? ""]);
const keyOf = (l?: Line) => l?.orderItemId ?? l?.id;
/** Same content whatever the row ids: a save may rewrite the invoice's rows. */
const content = <L extends Line>(s: State<L>) =>
  JSON.stringify([
    Object.keys(s.header)
      .sort()
      .map((k) => s.header[k].trim()),
    s.lines.map(figures).sort(),
  ]);

/** Confirmed money only, so an unconfirmed check is never named; credit and advance are not a payment. */
const money = (payments: ReadonlyArray<ConfirmablePaymentRow>) => {
  const { cash, creditApplied, advanceApplied } = splitConfirmed(payments);
  return { cash, credit: roundMoney(creditApplied + advanceApplied) };
};

export function rebaseInvoiceEdit<L extends Line>(
  base: RebaseServer<L>,
  mine: State<L>,
  fresh: RebaseServer<L>,
  /** A save on this page got no answer, so the stored invoice may already hold what was typed. */
  unanswered = false,
) {
  const before = money(base.payments);
  const after = money(fresh.payments);
  const paid = Math.max(0, roundMoney(after.cash - before.cash));
  const credit = Math.max(0, roundMoney(after.credit - before.credit));
  if (fresh.updatedAt === base.updatedAt && !paid && !credit) return { kind: "unchanged" as const };
  if (unanswered && content(mine) === content(fresh) && content(mine) !== content(base))
    return { kind: "saved" as const };
  if ((paid || credit) && content(base) === content(fresh))
    return { kind: "payment" as const, paid, credit };

  // Three-way merge, field by field: start from the stored value, lay on only what this person changed.
  const header = Object.fromEntries(
    Object.entries(mine.header).map(([k, v]) => [
      k,
      v.trim() === base.header[k].trim() ? fresh.header[k] : v,
    ]),
  );
  const baseKeys = new Set(base.lines.map(keyOf));
  const added = fresh.lines.filter((l) => !baseKeys.has(keyOf(l)));
  let clash: string | undefined; // a line where both changed the same field
  const lines = mine.lines.flatMap((m) => {
    const b = m.id ? base.lines.find((l) => l.id === m.id) : undefined;
    if (!b) {
      // Added here: if our unanswered save stored it, take that row's id, or the next save bills it twice.
      // After an answered refusal nothing of ours was stored, so a same-product line there is theirs: keep both.
      const i = added.findIndex((l) => unanswered && m.productId && l.productId === m.productId);
      if (i < 0) return [m];
      const [stored] = added.splice(i, 1);
      return [{ ...m, id: stored.id, orderItemId: stored.orderItemId, notes: stored.notes }];
    }
    const theirs = fresh.lines.find((l) => keyOf(l) === keyOf(b));
    const typed = Object.fromEntries(
      Object.entries(m).filter(
        ([k, v]) => JSON.stringify(v) !== JSON.stringify((b as unknown as typeof m)[k as keyof L]),
      ),
    );
    const both = (k: string) =>
      JSON.stringify((theirs as unknown as Record<string, unknown>)[k]) !==
      JSON.stringify((b as unknown as Record<string, unknown>)[k]);
    if (theirs && Object.keys(typed).some(both)) clash ??= m.description;
    if (theirs) return [{ ...theirs, ...typed }];
    return Object.keys(typed).length ? [{ ...m, id: undefined, orderItemId: undefined }] : [];
  });
  lines.push(...added); // added by the other person
  const untouched = content(base) === content(fresh);
  return { kind: "changed" as const, state: { header, lines }, clash, untouched };
}
