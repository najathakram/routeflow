import { roundMoney } from "@routeflow/pricing";

/**
 * W-2583: a save was refused or lost and the page read the invoice again. Decides what that read means for the typing.
 * Takes hydrated form lines, so a unit line's `qty` counts its unit.
 */
interface Line {
  id?: string;
  orderItemId?: string | null;
  productId?: string | null;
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
  payments: ReadonlyArray<{ id: string; amount: number | string; status?: string }>;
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

export function rebaseInvoiceEdit<L extends Line>(
  base: RebaseServer<L>,
  mine: State<L>,
  fresh: RebaseServer<L>,
) {
  const known = new Set(base.payments.map((p) => p.id));
  const paid = roundMoney(
    fresh.payments
      .filter((p) => !known.has(p.id) && p.status !== "VOID")
      .reduce((sum, p) => sum + Number(p.amount), 0),
  );
  if (fresh.updatedAt === base.updatedAt && !paid) return { kind: "unchanged" as const };
  if (content(mine) === content(fresh) && content(mine) !== content(base))
    return { kind: "saved" as const };
  if (paid && content(base) === content(fresh)) return { kind: "payment" as const, amount: paid };

  // Three-way merge: what the person changed stays theirs; what they left alone takes the stored value.
  const header = Object.fromEntries(
    Object.entries(mine.header).map(([k, v]) => [
      k,
      v.trim() === base.header[k].trim() ? fresh.header[k] : v,
    ]),
  );
  const baseKeys = new Set(base.lines.map(keyOf));
  const lines = mine.lines.flatMap((m) => {
    const b = m.id ? base.lines.find((l) => l.id === m.id) : undefined;
    if (!b) return [m]; // added here
    const theirs = fresh.lines.find((l) => keyOf(l) === keyOf(b));
    if (figures(m) === figures(b)) return theirs ? [theirs] : [];
    // The page cannot edit a line note, so the stored one always wins.
    return [{ ...m, id: theirs?.id, orderItemId: theirs?.orderItemId, notes: theirs?.notes }];
  });
  lines.push(...fresh.lines.filter((l) => !baseKeys.has(keyOf(l)))); // added by the other person
  return { kind: "changed" as const, state: { header, lines } };
}
