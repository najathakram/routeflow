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

/** The line fields compared; the server rebuilds tax rate, discount and description. */
const figure = (l: Line) => ({
  productId: l.productId,
  qty: l.qty,
  unitPrice: roundMoney(l.unitPrice),
  notes: l.notes ?? "",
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
  if (unanswered && content(mine) === content(fresh) && content(mine) !== content(base))
    return { kind: "saved" as const };
  if ((paid || credit) && content(base) === content(fresh))
    return { kind: "payment" as const, paid, credit };

  // Three-way merge, field by field: start from the stored value, lay on only what this person changed.
  const clash: string[] = []; // both changed it, to different values
  const same: SameChange[] = []; // both changed it, to the same value
  // A save lands whole or not at all: it landed only if the stored invoice holds every change of mine.
  let landed = unanswered;
  const header = Object.fromEntries(
    Object.entries(mine.header).map(([k, v]) => {
      const was = base.header[k].trim();
      const now = fresh.header[k].trim();
      if (v.trim() === was) return [k, fresh.header[k]];
      if (now !== v.trim()) landed = false;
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
      const i = added.findIndex((l) => unanswered && m.productId && l.productId === m.productId);
      if (i < 0) {
        landed = false;
        return [m];
      }
      const [stored] = added.splice(i, 1);
      if (differs(m, stored, "qty") || differs(m, stored, "unitPrice")) landed = false;
      return [{ ...m, id: stored.id, orderItemId: stored.orderItemId, notes: stored.notes }];
    }
    const theirs = fresh.lines.find((l) => keyOf(l) === keyOf(b));
    const typed = Object.fromEntries(
      Object.entries(m).filter(
        ([k, v]) => JSON.stringify(v) !== JSON.stringify((b as unknown as typeof m)[k as keyof L]),
      ),
    );
    const mineChanged = (Object.keys(figure(m)) as Figure[]).filter((k) => differs(m, b, k));
    const name = b.description ?? "a line";
    if (!theirs) {
      if (mineChanged.length) {
        clash.push(name);
        landed = false;
      }
      return Object.keys(typed).length ? [{ ...m, id: undefined, orderItemId: undefined }] : [];
    }
    if (mineChanged.some((k) => differs(m, theirs, k))) landed = false;
    const both = mineChanged.filter((k) => differs(theirs, b, k));
    if (both.some((k) => differs(m, theirs, k))) clash.push(name);
    else if (both.length)
      same.push({
        name,
        orderItemId: b.orderItemId,
        qty: m.qty,
        lowered: both.includes("qty") && m.qty < b.qty,
      });
    return [{ ...theirs, ...typed }];
  });
  // Lines I took off.
  const kept = new Set(mine.lines.map((l) => l.id));
  for (const b of base.lines.filter((l) => !kept.has(l.id))) {
    const theirs = fresh.lines.find((l) => keyOf(l) === keyOf(b));
    const name = b.description ?? "a line";
    if (!theirs) same.push({ name });
    else {
      landed = false;
      if (figures(theirs) !== figures(b)) clash.push(name);
    }
  }
  lines.push(...added); // added by the other person
  // My own landed save is not "someone" making the same change.
  return {
    kind: "changed" as const,
    state: { header, lines },
    clash,
    same: landed ? [] : same,
    untouched: landed || content(base) === content(fresh),
  };
}
