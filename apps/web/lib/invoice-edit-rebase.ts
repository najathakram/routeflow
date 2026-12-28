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
  unitLabel?: string;
  notes?: string;
  taxRate?: number;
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
  JSON.stringify([l.productId, l.qty, roundMoney(l.unitPrice), l.notes ?? "", l.unitLabel ?? ""]);
const keyOf = (l?: Line) => l?.orderItemId ?? l?.id;
const wordsOf = (l: Line) => (l.description ?? "").trim();
/** Same content whatever the row ids: a save may rewrite the invoice's rows. W-3288: with the words of the lines both hold. */
const content = <L extends Line>(s: State<L>, base: State<L>) =>
  JSON.stringify([
    Object.keys(s.header)
      .sort()
      .map((k) => s.header[k].trim()),
    s.lines.map(figures).sort(),
    s.lines
      .filter(
        (l) =>
          l.id &&
          base.lines.some(
            (b) =>
              keyOf(b) === keyOf(l) && b.productId === l.productId && (l.unitLabel || !b.unitLabel), // not back on the plain pack: a new line
          ),
      )
      .map((l) => JSON.stringify([keyOf(l), wordsOf(l)]))
      .sort(),
  ]);

/** The line fields compared; the server rebuilds tax rate and discount. */
const figure = (l: Line) => ({
  productId: l.productId,
  qty: l.qty,
  unitPrice: roundMoney(l.unitPrice),
  notes: l.notes ?? "",
  unitLabel: l.unitLabel ?? "",
  description: wordsOf(l),
});
type Figure = keyof ReturnType<typeof figure>;
const differs = (a: Line, b: Line, k: Figure) => figure(a)[k] !== figure(b)[k];

const FIELD_NAMES: Record<string, string> = {
  issueDate: "the issue date",
  dueDate: "the due date",
  discount: "the invoice discount",
  shippingFee: "the shipping fee",
  notes: "the notes",
  terms: "the terms",
  paymentTermsLabel: "the payment terms",
  referenceNumber: "the reference number",
  subject: "the subject",
};

/** A change both people made, to the same value. */
export interface SameChange {
  name: string;
  orderItemId?: string | null;
  qty?: number;
  lowered?: boolean;
  /** Also named as a clash (the cut matched, another figure didn't). */
  clashed?: boolean;
}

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
  const [was, typing, now] = [base, mine, fresh].map((s) => content(s, base));
  if (unanswered && typing === now && typing !== was) return { kind: "saved" as const };
  if ((paid || credit) && was === now) return { kind: "payment" as const, paid, credit };

  // Three-way merge, field by field: start from the stored value, lay on only what this person changed.
  const clash: string[] = []; // both changed it, to different values
  const same: SameChange[] = []; // both changed it, to the same value
  const unkept: string[] = []; // W-3288: my new name is lost: the save makes a new line, with the product's name
  const header = Object.fromEntries(
    Object.entries(mine.header).map(([k, v]) => {
      const was = base.header[k].trim();
      const now = fresh.header[k].trim();
      if (v.trim() === was) return [k, fresh.header[k]];
      const name = FIELD_NAMES[k] ?? k;
      if (now !== was) {
        if (now === v.trim()) same.push({ name });
        else clash.push(name);
      }
      return [k, v];
    }),
  );
  const baseKeys = new Set(base.lines.map(keyOf));
  const added = fresh.lines.filter((l) => !baseKeys.has(keyOf(l)));
  const lines = mine.lines.flatMap((m) => {
    const b = m.id ? base.lines.find((l) => l.id === m.id) : undefined;
    if (!b) {
      // Added here: if our unanswered save stored it, take that row's id, or the next save bills it twice.
      // After an answered refusal nothing of ours was stored, so a same-product line there is theirs: keep both.
      // A charge has no product (W-2653): its name is what tells it apart.
      const i = added.findIndex(
        (l) =>
          unanswered &&
          (m.productId
            ? l.productId === m.productId
            : // the server stores a charge's name trimmed
              !l.productId &&
              !!m.description?.trim() &&
              l.description?.trim() === m.description.trim()),
      );
      if (i < 0) return [m];
      const [stored] = added.splice(i, 1);
      if (differs(stored, m, "qty")) clash.push(m.description ?? "a line"); // someone set another count
      // and the stored rate: a form row added here holds 0, which a taxed sale refuses on every later save
      const { id, orderItemId, notes, taxRate } = stored;
      return [{ ...m, id, orderItemId, notes, ...(taxRate != null ? { taxRate } : {}) }];
    }
    const theirs = fresh.lines.find((l) => keyOf(l) === keyOf(b));
    const typed = Object.fromEntries(
      Object.entries(m).filter(
        ([k, v]) => JSON.stringify(v) !== JSON.stringify((b as unknown as typeof m)[k as keyof L]),
      ),
    );
    const mineChanged = (Object.keys(figure(m)) as Figure[]).filter((k) => differs(m, b, k));
    const name = b.description ?? "a line";
    const renamed = mineChanged.includes("description");
    const touched = mineChanged.some((k) => k !== "description");
    if (!theirs) {
      if (!touched && renamed) same.push({ name, qty: 0, lowered: true });
      if (!touched) return []; // new words alone never bill a line again
      clash.push(name);
      if (renamed && b.productId) unkept.push(name);
      const { description } = b.productId ? b : m;
      return [{ ...m, id: undefined, orderItemId: undefined, description }];
    }
    // W-3151: a count and a price belong to their unit, so a line whose unit moved is taken whole, never by field.
    // W-3288: only its words go apart, but a line back on the plain pack can't take new ones
    const unit = (l: Line) => l.unitLabel ?? "";
    if (unit(m) !== unit(b) || unit(theirs) !== unit(b)) {
      const whole = touched ? m : theirs;
      const own = m.productId !== b.productId || (renamed && (unit(whole) || !unit(theirs)));
      if (
        (touched && figures(theirs) !== figures(b) && figures(theirs) !== figures(m)) ||
        (renamed && differs(theirs, b, "description") && differs(m, theirs, "description"))
      )
        clash.push(name);
      if (renamed && !own) unkept.push(name);
      const { id, orderItemId } = theirs;
      return [{ ...whole, id, orderItemId, description: (own ? m : theirs).description }];
    }
    const both = mineChanged.filter((k) => differs(theirs, b, k));
    const clashed = both.some((k) => differs(m, theirs, k));
    // An equal cut is told on its own: it decides the shelf question even when the prices differ.
    const lowered = both.includes("qty") && !differs(m, theirs, "qty") && m.qty < b.qty;
    if (clashed) clash.push(name);
    if (lowered || (both.length && !clashed))
      same.push({ name, orderItemId: b.orderItemId, qty: m.qty, lowered, clashed });
    return [{ ...theirs, ...typed }];
  });
  // Lines I took off.
  const kept = new Set(mine.lines.map((l) => l.id));
  for (const b of base.lines.filter((l) => !kept.has(l.id))) {
    const theirs = fresh.lines.find((l) => keyOf(l) === keyOf(b));
    const name = b.description ?? "a line";
    if (!theirs) same.push({ name, orderItemId: b.orderItemId, qty: 0, lowered: true });
    else if (figures(theirs) !== figures(b)) clash.push(name);
  }
  lines.push(...added); // added by the other person
  return { kind: "changed" as const, state: { header, lines }, clash, same, unkept };
}
