import { receiptLineDetail } from "@routeflow/pricing";
import type { InvoiceItem } from "@/lib/api/invoices";

/** W-2705: the lines an edit changes, in words. An amount is given (stored, or the form's), never worked out here. */
export type LineChange = { key: string; title: string; detail: string };
type Line = Pick<InvoiceItem, "description" | "qty" | "unitPrice" | "boxes" | "pieces"> & {
  discount?: number;
  taxRate?: number;
  id?: string;
  key?: string;
};

export function lineWords(l: Line, amount: unknown) {
  // The receipt's words: a split line reads boxes + pieces at the box price, whatever its pack (2 only picks that form).
  const said = receiptLineDetail({
    unitPrice: Number(l.unitPrice),
    qty: Number(l.qty),
    boxes: l.boxes,
    pieces: l.pieces,
    unitsPerBox: l.boxes == null ? 1 : 2,
    unitLabel: null,
  });
  const [qty, price] = said.replace(/[$,]/g, "").split(" × ");
  const words = [
    l.description.trim(),
    qty,
    price,
    amount == null ? "-" : Number(amount).toFixed(2),
  ];
  // What the save compares to keep a row. No unitsPerBox: a pack size alone re-prices nothing.
  const money = [l.qty, l.boxes, l.pieces, l.unitPrice, l.discount ?? 0, l.taxRate ?? 0]
    .map((v) => (v == null ? "" : Number(v)))
    .join();
  return { id: l.id, key: l.key ?? l.id!, words, money };
}
type Words = ReturnType<typeof lineWords>;

function change(was?: Words, now?: Words): LineChange {
  const say = (i: number) => {
    const [a, b = a] = [was?.words[i], now?.words[i]].filter((w) => w !== undefined);
    return a === b ? a! : `${a} → ${b}`;
  };
  return {
    key: (now ?? was)!.key,
    title: say(0) + (!was ? " (added)" : !now ? " (removed)" : ""),
    detail: `Qty ${say(1)} · Price ${say(2)} · Amount ${say(3)}`,
  };
}

export function lineChangesOf(stored: Words[], typed: Words[]) {
  const find = (list: Words[], id?: string) => (id ? list.find((l) => l.id === id) : undefined);
  const same = (a: Words | undefined, b: Words) => a?.words.join() === b.words.join();
  // While its money fields equal the stored row's, the save keeps that row, amount included: only the name can differ.
  const saved = (l: Words) => {
    const was = find(stored, l.id);
    const kept = was?.money === l.money;
    return [was, was && kept ? { ...l, words: [l.words[0], ...was.words.slice(1)] } : l] as const;
  };
  return [
    ...typed
      .map(saved)
      .filter(([was, now]) => !same(was, now))
      .map(([was, now]) => change(was, now)),
    ...stored.filter((l) => !find(typed, l.id)).map((l) => change(l)),
  ];
}
